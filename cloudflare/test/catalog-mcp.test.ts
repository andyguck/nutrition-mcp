import { env } from "cloudflare:workers";
import { applyD1Migrations, type D1Migration } from "cloudflare:test";
import type { Client } from "@modelcontextprotocol/client";
import { beforeAll, describe, expect, it } from "vitest";
import type { Meal, MealPage, Nutrients } from "../src/store.js";
import { withClient } from "./client.js";

const testEnv = env as typeof env & { TEST_MIGRATIONS: D1Migration[] };
const READ = ["nutrition:read"];
const READ_WRITE = ["nutrition:read", "nutrition:write"];

beforeAll(async () => {
  await applyD1Migrations(env.DB, testEnv.TEST_MIGRATIONS);
});

interface Food {
  id: string;
  name: string;
  brand: string | null;
  aliases: string[];
  serving: { amount: number; unit: string; grams?: number };
  nutrients: Nutrients;
  source: { kind: string; reference: string; checked_on?: string };
  version: number;
  created_at: string;
  updated_at: string;
}
type FoodPage = { foods: Food[]; next_cursor: string | null };
type FoodPortion = { food: Food; portion: { servings: number; grams: number | null; nutrients: Nutrients } };
type LoggedMeal = { meal: Meal; deduplicated: boolean };

function definition(marker = crypto.randomUUID()) {
  return {
    name: `Vanilla cultured yogurt ${marker}`,
    brand: "Cedar Market",
    aliases: [`Morning cup ${marker}`],
    serving: { amount: 1, unit: "cup", grams: 170 },
    nutrients: { calories: 200, protein_g: 20, fat_g: 0, sodium_mg: null },
    source: { kind: "label", reference: "Synthetic package label", checked_on: "2020-01-01" },
    idempotency_key: crypto.randomUUID(),
  };
}

async function createFood(client: Client, input = definition()): Promise<Food> {
  const result = await data<{ food: Food; deduplicated: boolean }>(client, "create_household_food", input);
  expect(result.deduplicated).toBe(false);
  expect(result.food.version).toBe(1);
  return result.food;
}

async function data<T>(client: Client, name: string, args: Record<string, unknown>): Promise<T> {
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
  return (result.structuredContent as { data: T }).data;
}

async function expectRejected(client: Client, name: string, args: Record<string, unknown>): Promise<void> {
  const outcome = await client.callTool({ name, arguments: args }).then(
    (result) => ({ result }),
    (error: unknown) => ({ error }),
  );
  if ("error" in outcome) expect(outcome.error).toBeInstanceOf(Error);
  else expect(outcome.result.isError).toBe(true);
}

describe("household catalog over real MCP HTTP transport and D1", () => {
  it.each(["legacy", { pin: "2026-07-28" }] as const)("shares definitions from both accounts and searches split words, brands, and aliases on %j", async (mode) => {
    const aliceId = crypto.randomUUID();
    const bobId = crypto.randomUUID();
    const marker = crypto.randomUUID();
    await withClient(aliceId, READ_WRITE, mode, async (alice) => {
      await withClient(bobId, READ_WRITE, mode, async (bob) => {
        const yogurt = await createFood(alice, definition(marker));
        const oats = await createFood(bob, {
          ...definition(marker), name: `Toasted rolled oats ${marker}`, brand: "Maple Mills", aliases: [`Breakfast oats ${marker}`],
        });
        const fromBob = await data<FoodPage>(bob, "search_household_foods", { query: `${marker} CEDAR yogurt` });
        expect(fromBob.foods.map((food) => food.id)).toEqual([yogurt.id]);
        const fromAlice = await data<FoodPage>(alice, "search_household_foods", { query: `mills ${marker} rolled` });
        expect(fromAlice.foods.map((food) => food.id)).toEqual([oats.id]);
        const alias = await data<FoodPage>(bob, "search_household_foods", { query: `${marker} morning cup` });
        expect(alias.foods.map((food) => food.id)).toEqual([yogurt.id]);
        const first = await data<FoodPage>(alice, "search_household_foods", { query: marker, limit: 1 });
        expect(first.foods).toHaveLength(1);
        expect(first.next_cursor).not.toBeNull();
        const second = await data<FoodPage>(alice, "search_household_foods", { query: marker, limit: 1, cursor: first.next_cursor });
        expect(second.foods).toHaveLength(1);
        expect(second.next_cursor).toBeNull();
        expect(new Set([...first.foods, ...second.foods].map((food) => food.id))).toEqual(new Set([yogurt.id, oats.id]));
        expect((await data<FoodPortion>(bob, "get_household_food", { id: yogurt.id })).food).toEqual(yogurt);
        expect((await data<FoodPortion>(alice, "get_household_food", { id: oats.id })).food).toEqual(oats);
        // Public catalog records expose nutrition facts, not private ownership or retry receipts.
        for (const food of [...first.foods, ...second.foods]) {
          for (const key of ["user_id", "owner_id", "created_by", "updated_by", "idempotency_key", "payload_hash"]) {
            expect(food).not.toHaveProperty(key);
          }
          expect(JSON.stringify(food)).not.toContain(aliceId);
          expect(JSON.stringify(food)).not.toContain(bobId);
        }
      });
    });
  });

  it("scales reference servings and total reference grams while preserving unknown nutrients and recorded zero", async () => {
    await withClient(crypto.randomUUID(), READ_WRITE, "legacy", async (client) => {
      const food = await createFood(client, { ...definition(), serving: { amount: 2, unit: "cups", grams: 340 } });
      const reference = await data<FoodPortion>(client, "get_household_food", { id: food.id });
      expect(reference.portion).toMatchObject({ servings: 1, grams: 340, nutrients: { calories: 200, protein_g: 20, fat_g: 0 } });
      const halfByMass = await data<FoodPortion>(client, "get_household_food", { id: food.id, portion: { grams: 170 } });
      const halfByServing = await data<FoodPortion>(client, "get_household_food", { id: food.id, portion: { servings: 0.5 } });
      expect(halfByMass.portion).toEqual(halfByServing.portion);
      expect(halfByMass.portion).toEqual({
        servings: 0.5, grams: 170,
        nutrients: { calories: 100, protein_g: 10, fat_g: 0, carbs_g: null, fiber_g: null, sugar_g: null,
          added_sugar_g: null, saturated_fat_g: null, trans_fat_g: null, sodium_mg: null, caffeine_mg: null },
      });
      expect(halfByMass.food).toEqual(food);
      await expectRejected(client, "get_household_food", { id: food.id, portion: { grams: 170, servings: 0.5 } });
    });
  });

  it("keeps logged portions private and immutable after a shared edit, including an exact log retry", async () => {
    const aliceId = crypto.randomUUID();
    const bobId = crypto.randomUUID();
    await withClient(aliceId, READ_WRITE, "legacy", async (alice) => {
      await withClient(bobId, READ_WRITE, "legacy", async (bob) => {
        const food = await createFood(alice);
        const log = {
          id: food.id, expected_version: food.version, portion: { grams: 85 }, meal_type: "breakfast",
          logged_at: "2020-01-01T12:00:00Z", idempotency_key: crypto.randomUUID(), notes: "Bob's private breakfast",
        };
        const bobLogged = await data<LoggedMeal>(bob, "log_household_food", log);
        expect(bobLogged.deduplicated).toBe(false);
        expect(bobLogged.meal).toMatchObject({ calories: 100, protein_g: 10, fat_g: 0, sodium_mg: null, nutrition_source: "label", notes: log.notes });
        const aliceLogged = await data<LoggedMeal>(alice, "log_household_food", {
          ...log, portion: { servings: 0.25 }, idempotency_key: crypto.randomUUID(), notes: "Alice's private breakfast",
        });
        expect(aliceLogged.meal.calories).toBe(50);
        const changed = await data<{ food: Food }>(alice, "update_household_food", {
          id: food.id, expected_version: 1,
          changes: { name: "Corrected reference serving", nutrients: { calories: 300 }, source: { kind: "manufacturer", reference: "Synthetic corrected nutrition panel" } },
        });
        expect(changed.food.version).toBe(2);
        expect(changed.food.nutrients).toMatchObject({ calories: 300, protein_g: null, fat_g: null });
        expect((await data<FoodPortion>(bob, "get_household_food", { id: food.id })).food).toEqual(changed.food);
        const stale = await bob.callTool({ name: "update_household_food", arguments: { id: food.id, expected_version: 1, changes: { name: "Stale overwrite" } } });
        expect(stale.isError).toBe(true);
        expect(stale.structuredContent).toMatchObject({ error: "conflict" });
        const retried = await data<LoggedMeal>(bob, "log_household_food", log);
        expect(retried).toEqual({ meal: bobLogged.meal, deduplicated: true });
        const staleLog = await bob.callTool({ name: "log_household_food", arguments: { ...log, idempotency_key: crypto.randomUUID() } });
        expect(staleLog.isError).toBe(true);
        expect(staleLog.structuredContent).toMatchObject({ error: "conflict" });
        expect((await data<{ meal: Meal }>(bob, "get_meal", { id: bobLogged.meal.id })).meal).toEqual(bobLogged.meal);
        expect((await data<MealPage>(bob, "export_all_data", {})).meals).toEqual([bobLogged.meal]);
        expect((await data<MealPage>(alice, "export_all_data", {})).meals).toEqual([aliceLogged.meal]);
        await expectRejected(alice, "get_meal", { id: bobLogged.meal.id });
        await expectRejected(bob, "get_meal", { id: aliceLogged.meal.id });
      });
    });
  });

  it("publishes correct scopes and write annotations, and rejects direct writes from a read-only grant", async () => {
    const writerId = crypto.randomUUID();
    const readerId = crypto.randomUUID();
    await withClient(writerId, READ_WRITE, "legacy", async (writer) => {
      const food = await createFood(writer);
      const { tools } = await writer.listTools();
      for (const name of ["search_household_foods", "get_household_food", "create_household_food", "update_household_food", "log_household_food"]) {
        const tool = tools.find((entry) => entry.name === name);
        expect(tool).toBeDefined();
        const write = ["create_household_food", "update_household_food", "log_household_food"].includes(name);
        expect(tool?.annotations).toMatchObject({ readOnlyHint: !write, destructiveHint: name === "update_household_food", openWorldHint: false });
        expect(tool?._meta).toMatchObject({ securitySchemes: [{ type: "oauth2", scopes: write ? READ_WRITE : READ }] });
        expect(tool?.inputSchema.additionalProperties).toBe(false);
      }
      await withClient(readerId, READ, "legacy", async (reader) => {
        const names = (await reader.listTools()).tools.map((tool) => tool.name);
        expect(names).toContain("get_household_food");
        expect(names).toContain("search_household_foods");
        for (const name of ["create_household_food", "update_household_food", "log_household_food"]) expect(names).not.toContain(name);
        expect((await data<FoodPortion>(reader, "get_household_food", { id: food.id })).food).toEqual(food);
        const attempted = definition();
        await expectRejected(reader, "create_household_food", attempted);
        await expectRejected(reader, "update_household_food", { id: food.id, expected_version: food.version, changes: { name: "Forbidden edit" } });
        await expectRejected(reader, "log_household_food", { id: food.id, expected_version: food.version, portion: { servings: 1 }, meal_type: "snack", idempotency_key: crypto.randomUUID() });
        expect((await data<FoodPage>(reader, "search_household_foods", { query: attempted.name })).foods).toEqual([]);
        expect((await data<FoodPortion>(reader, "get_household_food", { id: food.id })).food).toEqual(food);
        expect((await data<MealPage>(reader, "export_all_data", {})).meals).toEqual([]);
      });
      for (const scopes of [[], ["nutrition:write"]]) {
        await withClient(crypto.randomUUID(), scopes, "legacy", async (unauthorized) => {
          expect((await unauthorized.listTools()).tools).toEqual([]);
          await expectRejected(unauthorized, "get_household_food", { id: food.id });
          await expectRejected(unauthorized, "search_household_foods", {});
          await expectRejected(unauthorized, "create_household_food", definition());
        });
      }
    });
  });

  it("rejects caller-supplied account and household selectors on every catalog operation", async () => {
    await withClient(crypto.randomUUID(), READ_WRITE, "legacy", async (client) => {
      const food = await createFood(client);
      const attempted = definition();
      await expectRejected(client, "create_household_food", { ...attempted, household_id: "other-household" });
      await expectRejected(client, "search_household_foods", { owner_id: "another-person" });
      await expectRejected(client, "get_household_food", { id: food.id, user_id: "another-person" });
      await expectRejected(client, "update_household_food", { id: food.id, expected_version: 1, changes: { name: "Forbidden selector", account_id: "another-person" } });
      await expectRejected(client, "log_household_food", {
        id: food.id, expected_version: 1, portion: { servings: 1 }, meal_type: "snack",
        idempotency_key: crypto.randomUUID(), user_id: "another-person",
      });
      expect((await data<FoodPortion>(client, "get_household_food", { id: food.id })).food).toEqual(food);
      expect((await data<FoodPage>(client, "search_household_foods", { query: attempted.name })).foods).toEqual([]);
      expect((await data<MealPage>(client, "export_all_data", {})).meals).toEqual([]);
    });
  });
});
