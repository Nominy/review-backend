import { CATEGORIES } from "./rules";
import { createCategoryRecord, sortTemplates, type LoadedTemplateRegistry } from "./template-registry";
import type { FeedbackItem, ReviewTemplate } from "./types";

const MAX_NOTE_LENGTH = 500;

/** Trims a note to at most 500 characters, cutting at the last word boundary when there is one. */
export function clipNote(note: string): string {
  const clean = note.trim();
  if (clean.length <= MAX_NOTE_LENGTH) {
    return clean;
  }

  const candidate = clean.slice(0, MAX_NOTE_LENGTH);
  const cutIndex = candidate.lastIndexOf(" ");
  if (cutIndex >= 0) {
    return candidate.slice(0, cutIndex).trim();
  }
  return candidate.trim();
}

function hash32(input: string): number {
  let hash = 2166136261;
  for (let index = 0; index < input.length; index += 1) {
    hash ^= input.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function pickTemplateVariant(template: ReviewTemplate, reviewActionId: string): string {
  const variants = template.reportTexts.map((item) => item.trim()).filter(Boolean);
  if (!variants.length) {
    return "";
  }
  // Stable per review and template, so regenerating feedback never reshuffles the wording.
  return variants[hash32(`${reviewActionId}:${template.id}`) % variants.length];
}

export function renderTemplateOpinionText(
  template: ReviewTemplate,
  reviewActionId: string
): string {
  return clipNote(pickTemplateVariant(template, reviewActionId));
}

export function renderFeedbackFromTemplateMatches(
  reviewActionId: string,
  matchedTemplateIds: string[],
  registry: LoadedTemplateRegistry
): {
  feedback: FeedbackItem[];
  matchedTemplateIds: string[];
} {
  const matchedTemplatesByCategory = createCategoryRecord<ReviewTemplate[]>(() => []);
  const normalizedMatchedTemplateIds: string[] = [];

  for (const rawId of matchedTemplateIds) {
    const templateId = rawId.trim();
    const template = registry.templatesById.get(templateId);
    if (!template || normalizedMatchedTemplateIds.includes(templateId)) {
      continue;
    }
    normalizedMatchedTemplateIds.push(templateId);
    matchedTemplatesByCategory[template.category].push(template);
  }

  return {
    feedback: CATEGORIES.map((category) => {
      const matches = matchedTemplatesByCategory[category].sort(sortTemplates);
      return {
        category,
        score: 1,
        note: clipNote(
          matches.length
            ? matches.map((template) => pickTemplateVariant(template, reviewActionId)).filter(Boolean).join(" ")
            : registry.defaultTextByCategory[category]
        )
      };
    }),
    matchedTemplateIds: normalizedMatchedTemplateIds
  };
}
