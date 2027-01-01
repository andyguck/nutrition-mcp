import { z } from "zod";
import {
  NUTRIENTS, StoreError, assertNutrients, caloriesSchema, dateSchema, hashPayload, mealInputSchema,
  nutrientShape, nutrientValues, parse, type MealInput, type Nutrients,
} from "./nutrition.js";

const text = (max: number) => z.string().trim().min(1).max(max)
  .refine((value) => !/\p{Cc}/u.test(value), "Use one line without control characters.");
const mass = z.number().min(0.001).max(100_000);
const servingSchema = z.object({
  amount: mass.describe("Number of units in ONE reference serving, e.g. 2 for two slices."),
  unit: text(32).describe("E.g. g, cup, slice, container. Use g for a weight basis."),
  grams: mass.optional().describe("Total weight of the whole reference serving if known, not the weight of one unit."),
}).strict();
const panelSchema = z.object({
  ...nutrientShape, calories: caloriesSchema,
}).strict().describe("Nutrition for one reference serving. Omitted or null nutrients are unknown.");
const sourceSchema = z.object({
  kind: z.enum(["label", "database", "manufacturer"]),
  reference: text(500).describe("Identify the exact package label, database record or manufacturer's nutrition panel. Never include private details."),
  url: z.url({ protocol: /^https$/ }).max(500).refine((value) => {
    try { const url = new URL(value); return !url.username && !url.password; } catch { return false; }
  }, "Use a public HTTPS source without credentials.").optional(),
  checked_on: dateSchema.optional().describe("Date this source was checked, YYYY-MM-DD."),
}).strict();
const definitionSchema = z.object({
  name: text(160).describe("Specific product or food, including flavor, variety and preparation."),
  brand: text(100).nullable().optional(),
  aliases: z.array(text(80)).max(8).optional().describe("Shared alternate names, e.g. store, common nickname or singular form."),
  serving: servingSchema, nutrients: panelSchema, source: sourceSchema,
}).strict();
const identity = { id: z.uuid(), expected_version: z.number().int().positive() };
const portionSchema = z.union([
  z.object({ servings: z.number().min(0.001).max(1000) }).strict(),
  z.object({ grams: mass }).strict(),
]).describe("Specify either a multiple of the entire reference serving or the consumed weight in grams.");
const key = mealInputSchema.shape.idempotency_key;
export const createFoodSchema = definitionSchema.extend({ idempotency_key: key });
export const updateFoodSchema = z.object({
  ...identity,
  changes: definitionSchema.partial().describe("Changed fields only. Replacing serving requires a full nutrient panel. Replacing nutrients requires a source and clears omitted nutrients."),
}).strict();
export const searchFoodsSchema = z.object({
  query: text(200).optional().describe("Words from name, brand or aliases, in any order. Omit to browse."),
  limit: z.number().int().min(1).max(20).default(10),
  cursor: z.string().max(128).optional(),
}).strict();
export const getFoodSchema = z.object({ id: identity.id, portion: portionSchema.optional() }).strict();
export const logFoodSchema = mealInputSchema.pick({
  meal_type: true, logged_at: true, notes: true, idempotency_key: true,
}).extend({
  ...identity, portion: portionSchema,
  portion_estimated: z.boolean().optional().describe("True when the quantity is estimated, including from a photograph."),
});

export type FoodLog = z.input<typeof logFoodSchema>;
type Definition = z.output<typeof definitionSchema>;
type FoodRow = { seq: number; id: string; definition: string; version: number; created_at: string; updated_at: string };
type Food = ReturnType<typeof asFood>;
const COLUMNS = "seq, id, definition, version, created_at, updated_at";

function normalize(value: string): string {
  return value.normalize("NFKC").toLowerCase().trim().replace(/\s+/gu, " ");
}

function definitionForStorage(data: Definition) {
  const { name, brand, aliases, nutrients, source } = data;
  assertNutrients(nutrients);
  const serving = { ...data.serving };
  if (/^(?:g|grams?)$/i.test(serving.unit)) {
    if (serving.grams !== undefined && serving.grams !== serving.amount) {
      throw new StoreError("invalid_input", "The serving amount in grams must match the reference weight.");
    }
    serving.grams = serving.amount;
  }
  const panel = { ...nutrientValues(nutrients), calories: nutrients.calories };
  return { name, brand: brand ?? null, aliases: aliases ?? [], serving, nutrients: panel, source };
}

function fields(data: Definition) {
  const food = definitionForStorage(data);
  const product = JSON.stringify([normalize(food.name), normalize(food.brand ?? "")]);
  const search = normalize([food.name, food.brand, ...food.aliases].join(" "));
  return { product, search, definition: JSON.stringify(food) };
}

function asFood(row: FoodRow) {
  const { id, version, created_at, updated_at } = row;
  const data = definitionForStorage(definitionSchema.parse(JSON.parse(row.definition)));
  return { id, ...data, version, created_at, updated_at };
}

function scale(food: Food, portion: z.output<typeof portionSchema> = { servings: 1 }) {
  const weight = food.serving.grams;
  if ("grams" in portion && weight === undefined) {
    throw new StoreError("invalid_input", "No gram weight is known. Use servings or supply a sourced reference weight first.");
  }
  const servings = "servings" in portion ? portion.servings : portion.grams / weight!;
  const grams = "grams" in portion ? portion.grams : weight === undefined ? null : weight * servings;
  if (servings > 1000 || (grams !== null && grams > 100_000)) {
    throw new StoreError("invalid_input", "Portion is too large. Check the reference serving and units.");
  }
  const nutrients: Nutrients = { ...food.nutrients };
  for (const field of NUTRIENTS) {
    const value = nutrients[field];
    if (value !== null) nutrients[field] = Number((value * servings).toPrecision(12));
  }
  parse(panelSchema, nutrients);
  assertNutrients(nutrients);
  return { servings, grams, nutrients };
}

function duplicateProduct(): never {
  throw new StoreError("conflict", "That name and brand already exist. Search the catalog to update the existing food or specify a distinct variety.");
}

export function changedFood(): never {
  throw new StoreError("conflict", "The household food changed. Read the current version before editing or logging it.");
}

/**
 * This deployment and its allowlist are one household. Only this table is shared.
 * No caller-supplied identity, diary data, usage history or authorship is exposed.
 */
export class HouseholdCatalog {
  constructor(private readonly db: D1Database, private readonly actorId: string) {
    if (!actorId) throw new Error("A verified principal is required.");
  }

  private async read(id: string) {
    const row = await this.db.prepare(`SELECT ${COLUMNS} FROM household_foods WHERE id = ?`).bind(id).first<FoodRow>();
    if (!row) throw new StoreError("not_found", "Household food not found.");
    return asFood(row);
  }

  async create(raw: z.input<typeof createFoodSchema>) {
    const { idempotency_key, ...input } = parse(createFoodSchema, raw);
    const { product, search, definition } = fields(input);
    // Each account can safely use the same operation key. A concurrent writer
    // cannot duplicate a product or overwrite someone else's reference.
    const creationKey = await hashPayload([this.actorId, idempotency_key]);
    const hash = await hashPayload(definition);
    const row = await this.db.prepare(`INSERT INTO household_foods
      (id, product_key, search_text, definition, creation_key, creation_hash)
      VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING ${COLUMNS}`)
      .bind(crypto.randomUUID(), product, search, definition, creationKey, hash).first<FoodRow>();
    if (row) return { food: asFood(row), deduplicated: false };
    const prior = await this.db.prepare(`SELECT ${COLUMNS}, creation_hash FROM household_foods WHERE creation_key = ?`)
      .bind(creationKey).first<FoodRow & { creation_hash: string }>();
    if (!prior) duplicateProduct();
    if (prior.creation_hash !== hash) throw new StoreError("conflict", "This creation key was already used for a different food.");
    return { food: asFood(prior), deduplicated: true };
  }

  async update(raw: z.input<typeof updateFoodSchema>) {
    const { id, expected_version, changes } = parse(updateFoodSchema, raw);
    if (!Object.values(changes).some((value) => value !== undefined)) throw new StoreError("invalid_input", "Supply at least one changed field.");
    if (changes.serving && !changes.nutrients) throw new StoreError("invalid_input", "Include all nutrients for the replacement serving.");
    if (changes.nutrients && !changes.source) throw new StoreError("invalid_input", "Include the source for the replacement nutrition facts.");
    const food = await this.read(id);
    if (food.version !== expected_version) changedFood();
    const { product, search, definition } = fields({ ...food, ...changes });
    // Check the competing name and the version atomically. The unique constraint
    // also covers creations racing this change.
    const row = await this.db.prepare(`UPDATE household_foods SET product_key = ?, search_text = ?, definition = ?,
        version = version + 1, updated_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
      WHERE id = ? AND version = ? AND NOT EXISTS (SELECT 1 FROM household_foods WHERE product_key = ? AND id <> ?)
      RETURNING ${COLUMNS}`).bind(product, search, definition, id, expected_version, product, id).first<FoodRow>();
    if (row) return { food: asFood(row) };
    if ((await this.read(id)).version !== expected_version) changedFood();
    duplicateProduct();
  }

  async search(raw: z.input<typeof searchFoodsSchema>) {
    const { query, limit, cursor } = parse(searchFoodsSchema, raw);
    const terms = query ? [...new Set(normalize(query).split(" "))] : [];
    if (terms.length > 12) throw new StoreError("invalid_input", "Use at most 12 search words.");
    const filter = await hashPayload(terms);
    let after = 0;
    if (cursor !== undefined) {
      const match = /^([1-9]\d{0,15})\.([0-9a-f]{64})$/.exec(cursor);
      if (!match || match[2] !== filter || !Number.isSafeInteger(Number(match[1]))) {
        throw new StoreError("invalid_input", "Invalid cursor or changed search. Start again without the cursor.");
      }
      after = Number(match[1]);
    }
    // seq is immutable across renames. instr treats %, _ and quotes literally.
    const where = ["seq > ?", ...terms.map(() => "instr(search_text, ?) > 0")];
    const { results } = await this.db.prepare(`SELECT ${COLUMNS} FROM household_foods
      WHERE ${where.join(" AND ")} ORDER BY seq LIMIT ?`).bind(after, ...terms, limit + 1).all<FoodRow>();
    const foods: Food[] = [];
    let bytes = 0;
    for (const row of results.slice(0, limit)) {
      const food = asFood(row);
      bytes += new TextEncoder().encode(JSON.stringify(food)).length + 1;
      if (bytes > 48 * 1024) break; // MCP also returns an escaped text copy.
      foods.push(food);
      after = row.seq;
    }
    return { foods, next_cursor: foods.length < results.length ? `${after}.${filter}` : null };
  }

  async get(raw: z.input<typeof getFoodSchema>) {
    const { id, portion } = parse(getFoodSchema, raw);
    const food = await this.read(id);
    return { food, portion: scale(food, portion) };
  }

  async mealSnapshot(input: FoodLog): Promise<MealInput> {
    const food = await this.read(input.id);
    if (food.version !== input.expected_version) changedFood();
    const { nutrients, servings, grams } = scale(food, input.portion);
    const quantity = grams === null
      ? `${Number((servings * food.serving.amount).toPrecision(10))} ${food.serving.unit}`
      : `${Number(grams.toPrecision(10))} g`;
    const product = food.brand ? `${food.brand} – ${food.name}` : food.name;
    return {
      description: `${product} (${input.portion_estimated ? "estimated " : ""}${quantity})`,
      meal_type: input.meal_type, notes: input.notes, logged_at: input.logged_at, idempotency_key: input.idempotency_key,
      nutrition_source: input.portion_estimated ? "estimate" : food.source.kind === "label" ? "label" : "database",
      ...nutrients,
    };
  }
}
