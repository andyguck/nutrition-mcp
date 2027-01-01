import { env } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { NutritionStore } from "../src/store.js";
import type { FoodLog } from "../src/catalog.js";

beforeAll(async () => {
  const testEnv = env as typeof env & { TEST_MIGRATIONS: D1Migration[] };
  await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
});

const account = () => new NutritionStore(env.DB, crypto.randomUUID());
const fixture = () => ({
  idempotency_key: crypto.randomUUID(), name: `Plain yogurt ${crypto.randomUUID()}`, brand: "Test Dairy",
  serving: { amount: 170, unit: "g" }, nutrients: { calories: 120, carbs_g: 6, fat_g: 0 },
  source: { kind: "label" as const, reference: "Synthetic plain yogurt label" },
});
const snack = (id: string): FoodLog => ({
  id, expected_version: 1, portion: { grams: 85 }, meal_type: "snack", idempotency_key: crypto.randomUUID(),
});

describe("household reference data and private meal receipts", () => {
  it("scales both sourced fruit references by edible weight without inventing added sugars", async () => {
    const { catalog } = account();
    for (const [term, record, calories, fiber] of [["blueberry", "171711", 85.5, 3.6], ["strawberry", "167762", 48, 3]] as const) {
      const { foods } = await catalog.search({ query: term });
      expect(foods).toHaveLength(1);
      const { food, portion } = await catalog.get({ id: foods[0].id, portion: { grams: 150 } });
      expect(food.source.url).toBe(`https://fdc.nal.usda.gov/food-details/${record}/nutrients`);
      expect(portion).toMatchObject({ servings: 1.5, nutrients: { calories, fiber_g: fiber, added_sugar_g: null, trans_fat_g: 0 } });
    }
  });

  it("deduplicates concurrent creates per person, preserves the receipt across edits, and rejects product collisions", async () => {
    const a = account().catalog;
    const b = account().catalog;
    const input = fixture();
    const creates = await Promise.all([a.create(input), a.create(input), a.create(input)]);
    expect(creates.filter((result) => !result.deduplicated)).toHaveLength(1);
    const id = creates[0].food.id;
    expect(creates.every((result) => result.food.id === id)).toBe(true);
    await expect(b.create({ ...input, name: input.name.toUpperCase(), brand: "  test   dairy  " })).rejects.toMatchObject({ code: "conflict" });
    const distinct = await b.create({ ...input, brand: "Another brand" });
    await expect(a.create({ ...input, name: "Another product" })).rejects.toMatchObject({ code: "conflict" });
    await expect(a.update({ id, expected_version: 1, changes: { brand: distinct.food.brand } })).rejects.toMatchObject({ code: "conflict" });
    await b.update({ id, expected_version: 1, changes: { name: "Corrected product name" } });
    expect(await a.create(input)).toMatchObject({ food: { id, version: 2, name: "Corrected product name" }, deduplicated: true });
    expect((await a.search({ query: input.name })).foods.map((food) => food.id)).toEqual([distinct.food.id]);
  });

  it("allows exactly one concurrent correction and rejects a stale log even when the edit lands during logging", async () => {
    const a = account();
    const b = account();
    const { food } = await a.catalog.create(fixture());
    const attempts = await Promise.allSettled([a, b].map((actor, i) => actor.catalog.update({
      id: food.id, expected_version: 1, changes: { aliases: [`variety ${i}`] },
    })));
    expect(attempts.filter((v) => v.status === "fulfilled")).toHaveLength(1);
    expect(attempts.find((v) => v.status === "rejected")).toMatchObject({ reason: { code: "conflict" } });
    const original = a.catalog.mealSnapshot.bind(a.catalog);
    vi.spyOn(a.catalog, "mealSnapshot").mockImplementationOnce(async (input) => {
      const meal = await original(input);
      await b.catalog.update({ id: food.id, expected_version: 2, changes: { aliases: ["corrected"] } });
      return meal;
    });
    const request = snack(food.id);
    await expect(a.logHouseholdFood({ ...request, expected_version: 2 })).rejects.toMatchObject({ code: "conflict" });
    expect((await a.exportPage()).meals).toHaveLength(0);
    expect((await a.logHouseholdFood({ ...request, expected_version: 3 })).deduplicated).toBe(false);
  });

  it("reconciles a winning retry even if a shared correction lands before the other request reads the food", async () => {
    const store = account();
    const { food } = await store.catalog.create(fixture());
    const request = snack(food.id);
    const original = store.catalog.mealSnapshot.bind(store.catalog);
    vi.spyOn(store.catalog, "mealSnapshot").mockImplementationOnce(async (input) => {
      const winner = await store.logHouseholdFood(input);
      expect(winner.deduplicated).toBe(false);
      await account().catalog.update({ id: food.id, expected_version: 1, changes: { name: "Corrected yogurt" } });
      return original(input);
    });
    const retry = await store.logHouseholdFood(request);
    expect(retry.deduplicated).toBe(true);
    expect((await store.exportPage()).meals).toEqual([retry.meal]);
  });

  it("keeps private receipts after deletion, prevents cross-tool key reuse, and labels estimated weights", async () => {
    const a = account();
    const b = account();
    const { food } = await a.catalog.create(fixture());
    const request = { ...snack(food.id), portion_estimated: true };
    const logs = await Promise.all([a.logHouseholdFood(request), a.logHouseholdFood(request)]);
    expect(logs.filter((result) => !result.deduplicated)).toHaveLength(1);
    const { meal } = logs[0];
    expect(meal).toMatchObject({ nutrition_source: "estimate", calories: 60, fat_g: 0, protein_g: null });
    expect(meal.description).toContain("estimated 85 g");
    await expect(a.logHouseholdFood({ ...request, portion: { grams: 100 } })).rejects.toMatchObject({ code: "conflict" });
    await expect(a.logMeal({ description: "Conflicting meal", meal_type: "lunch", idempotency_key: request.idempotency_key })).rejects.toMatchObject({ code: "conflict" });
    expect((await b.logHouseholdFood(request)).meal.id).not.toBe(meal.id);
    expect((await a.deleteMeal(meal.id, meal.version)).deleted).toBe(true);
    await expect(a.logHouseholdFood(request)).rejects.toMatchObject({ code: "conflict" });
    expect((await a.exportPage()).meals).toEqual([]);
    expect((await b.exportPage()).meals).toHaveLength(1);
  });

  it("requires sourced facts and an unambiguous serving basis, and never guesses a weight", async () => {
    const store = account();
    const input = fixture();
    const invalid = [
      { source: undefined }, { source: { kind: "estimate", reference: "Guess" } },
      { source: { ...input.source, url: "https://user:password@example.com/food" } },
      { source: { ...input.source, url: "javascript:alert(1)" } },
      { source: { ...input.source, reference: " " } }, { nutrients: { protein_g: 1 } },
      { nutrients: { calories: 100, sugar_g: 4, added_sugar_g: 10 } },
      { serving: { amount: 0, unit: "cups" } }, { serving: { amount: 170, unit: "g", grams: 10 } },
    ];
    for (const override of invalid) {
      // @ts-expect-error Exercises malformed callers at the storage boundary.
      await expect(store.catalog.create({ ...input, ...override })).rejects.toMatchObject({ code: "invalid_input" });
    }
    const { food } = await store.catalog.create({ ...input, serving: { amount: 2, unit: "slices" } });
    const id = food.id;
    await expect(store.logHouseholdFood(snack(id))).rejects.toMatchObject({ code: "invalid_input" });
    expect((await store.catalog.get({ id, portion: { servings: 0.5 } })).portion).toMatchObject({ grams: null, nutrients: { calories: 60 } });
    for (const changes of [{}, { nutrients: { calories: 100 } }, { serving: { amount: 1, unit: "slice" } }]) {
      await expect(store.catalog.update({ id, expected_version: 1, changes })).rejects.toMatchObject({ code: "invalid_input" });
    }
    expect((await store.catalog.get({ id })).food.version).toBe(1);
    expect((await store.exportPage()).meals).toEqual([]);
  });

  it("bounds Unicode pages, treats wildcards literally and rejects a cursor under another filter", async () => {
    const { catalog } = account();
    const marker = crypto.randomUUID();
    const base = fixture();
    const ids = new Set<string>();
    for (let i = 0; i < 18; i++) {
      const { food } = await catalog.create({
        ...base, name: `Crème 100%_ ${marker} ${i}`, idempotency_key: crypto.randomUUID(),
        aliases: Array.from({ length: 8 }, (_, j) => "果".repeat(78) + j),
        source: { ...base.source, reference: "果".repeat(499) },
      });
      ids.add(food.id);
    }
    await catalog.create({ ...fixture(), name: `Crème 100XY ${marker}` });
    const query = `100%_ CRÈME ${marker}`;
    const first = await catalog.search({ query, limit: 20 });
    expect(first.next_cursor).toBeTruthy();
    expect(new TextEncoder().encode(JSON.stringify(first)).length).toBeLessThan(50 * 1024);
    const second = await catalog.search({ query, limit: 20, cursor: first.next_cursor! });
    expect(second.next_cursor).toBeNull();
    expect(new Set([...first.foods, ...second.foods].map((food) => food.id))).toEqual(ids);
    await expect(catalog.search({ query: "different", cursor: first.next_cursor! })).rejects.toMatchObject({ code: "invalid_input" });
    await expect(catalog.search({ query, cursor: "malformed" })).rejects.toMatchObject({ code: "invalid_input" });
  });
});
