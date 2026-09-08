import type { CategoryName, TemplateSuggestionOperation } from "./types";

export const CATEGORIES = [
  "Word Accuracy",
  "Timestamp Accuracy",
  "Punctuation & Formatting",
  "Tags & Emphasis",
  "Segmentation"
] as const;

/** A record with one fresh value per category, keyed in canonical category order. */
export function createCategoryRecord<T>(factory: (category: CategoryName) => T): Record<CategoryName, T> {
  return Object.fromEntries(CATEGORIES.map((category) => [category, factory(category)])) as Record<CategoryName, T>;
}

/** Stored and model-proposed template suggestions share one operation vocabulary. */
export function isTemplateSuggestionOperation(value: unknown): value is TemplateSuggestionOperation {
  return value === "create_template" || value === "update_template" || value === "disable_template";
}
