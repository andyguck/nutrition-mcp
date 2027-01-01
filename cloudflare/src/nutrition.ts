import { z } from "zod";

export const NUTRIENTS = [
  "calories", "protein_g", "carbs_g", "fat_g", "fiber_g", "sugar_g",
  "added_sugar_g", "saturated_fat_g", "trans_fat_g", "sodium_mg", "caffeine_mg",
] as const;
export type Nutrient = typeof NUTRIENTS[number];
export type Nutrients = Record<Nutrient, number | null>;
const grams = z.number().finite().min(0).max(2000).nullable().optional();
export const caloriesSchema = z.number().finite().min(0).max(20000);
export const nutrientShape = {
  calories: caloriesSchema.nullable().optional(),
  protein_g: grams,
  carbs_g: grams,
  fat_g: grams,
  fiber_g: grams,
  sugar_g: grams,
  added_sugar_g: grams,
  saturated_fat_g: grams,
  trans_fat_g: grams,
  sodium_mg: z.number().finite().min(0).max(100000).nullable().optional(),
  caffeine_mg: z.number().finite().min(0).max(10000).nullable().optional(),
};
export const mealShape = {
  description: z.string().trim().min(1).max(2000),
  meal_type: z.enum(["breakfast", "lunch", "dinner", "snack"]),
  logged_at: z.string().min(1).max(80).optional(),
  ...nutrientShape,
  nutrition_source: z.enum(["estimate", "label", "database", "unknown"]).optional(),
  notes: z.string().max(4000).nullable().optional(),
};
export const mealInputSchema = z.object({
  ...mealShape,
  idempotency_key: z.string().min(8).max(128).regex(/^[A-Za-z0-9_.:-]+$/),
}).strict();
export const dateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/).refine((value) => {
  const date = new Date(`${value}T00:00:00.000Z`);
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value && value >= "1900-01-01" && value <= "2100-12-31";
}, "Provide a real calendar date between 1900 and 2100.");
export type MealInput = z.input<typeof mealInputSchema>;

export class StoreError extends Error {
  constructor(public readonly code: "invalid_input" | "not_found" | "conflict", message: string) {
    super(message);
    this.name = "StoreError";
  }
}

export function parse<T extends z.ZodType>(schema: T, input: unknown): z.output<T> {
  const result = schema.safeParse(input);
  if (!result.success) {
    // Do not echo untrusted raw inputs or include health information in errors.
    throw new StoreError("invalid_input", result.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; "));
  }
  return result.data;
}

export function assertNutrients(values: Partial<Nutrients>): void {
  for (const [part, whole] of [["added_sugar_g", "sugar_g"], ["saturated_fat_g", "fat_g"], ["trans_fat_g", "fat_g"]] as const) {
    if (values[part] != null && values[whole] != null && values[part]! > values[whole]!) {
      throw new StoreError("invalid_input", `${part} cannot exceed ${whole}.`);
    }
  }
  if (values.saturated_fat_g != null && values.trans_fat_g != null && values.fat_g != null && values.saturated_fat_g + values.trans_fat_g > values.fat_g + 0.01) {
    throw new StoreError("invalid_input", "Saturated and trans fat together cannot exceed total fat.");
  }
}

export function nutrientValues(input: Partial<Nutrients>): Nutrients {
  return Object.fromEntries(NUTRIENTS.map((key) => [key, input[key] ?? null])) as Nutrients;
}

export async function hashPayload(input: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return [...digest].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}
