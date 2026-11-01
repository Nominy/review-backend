import { TIMING_THRESHOLDS } from "./policy";
import type { Annotation, CategoryName } from "../review/types";
import type { EditSeverity, PromptSample } from "./types";

export type EditAtom = {
  kind: string;
  ownerCategory: CategoryName;
  severity: EditSeverity;
  annotationId: string;
  linkedAnnotationId?: string;
  note: string;
  before?: string;
  after?: string;
};

const INTERJECTION_TOKENS = new Set([
  "а",
  "ага",
  "ах",
  "да",
  "ну",
  "ой",
  "ох",
  "угу",
  "ух",
  "хм",
  "э",
  "эм",
  "ээ",
  "эээ",
  "мм",
  "ммм",
  "мгм"
]);

function clipText(text: string, maxLen = 220): string {
  const value = (text || "").trim();
  if (value.length <= maxLen) return value;
  return `${value.slice(0, maxLen)}...`;
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function stripServiceTags(text: string): string {
  return normalizeWhitespace(
    text
      .replace(/\[[^\]]+\]/g, " ")
      .replace(/\{[^}]+\}/g, " ")
      .replace(/<\/?[^>]+>/g, " ")
      .replace(/\*/g, "")
  );
}

function lexicalCore(text: string): string {
  return normalizeWhitespace(
    stripServiceTags(text)
      .toLowerCase()
      .replace(/[.,!?;:"'`~@#$%^&_=+\\/|()\[\]{}<>*-]+/g, " ")
  );
}

function tokenize(text: string): string[] {
  return lexicalCore(text).split(" ").filter(Boolean);
}

function normalizeNumberAwareCore(text: string): string {
  // Compare the explicitly preserved spoken form, including compound numbers.
  // Collapsing all numbers to <num> would hide a real correction from five to six.
  return lexicalCore(text.replace(/(?:[+−-]?\d[\d.,:/%°A-Za-zА-Яа-яЁё–—-]*(?:\s+\d[\d.,:/%-]*)*(?:\s*%)?)\s*\{СКАЗ:\s*([^}]+)\}/giu, '$1'));
}

function countTokenDelta(beforeTokens: string[], afterTokens: string[]): number {
  const counts = new Map<string, number>();
  for (const token of beforeTokens) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  for (const token of afterTokens) {
    counts.set(token, (counts.get(token) || 0) - 1);
  }

  let delta = 0;
  for (const value of counts.values()) {
    delta += Math.abs(value);
  }
  return delta;
}

function isInterjectionOnly(beforeTokens: string[], afterTokens: string[]): boolean {
  const filteredBefore = beforeTokens.filter((token) => !INTERJECTION_TOKENS.has(token));
  const filteredAfter = afterTokens.filter((token) => !INTERJECTION_TOKENS.has(token));
  return filteredBefore.join(" ") === filteredAfter.join(" ");
}

function severityFromDelta(delta: number): EditSeverity {
  if (delta >= 5) return "severe";
  if (delta >= 2) return "material";
  return "minor";
}

function severityFromBoundaryShift(shiftMs: number): EditSeverity {
  if (shiftMs >= TIMING_THRESHOLDS.severeMs) return "severe";
  if (shiftMs >= TIMING_THRESHOLDS.materialMs) return "material";
  return "minor";
}

export function classifyStablePair(before: Annotation, after: Annotation): EditAtom | null {
  const beforeContent = before.content || "";
  const afterContent = after.content || "";
  const rawBefore = normalizeWhitespace(beforeContent);
  const rawAfter = normalizeWhitespace(afterContent);
  const atom = (kind: string, ownerCategory: CategoryName, severity: EditSeverity, note: string): EditAtom => ({
    kind,
    ownerCategory,
    severity,
    annotationId: before.id,
    linkedAnnotationId: after.id,
    note,
    before: clipText(rawBefore),
    after: clipText(rawAfter)
  });

  if (rawBefore === rawAfter) {
    const boundaryShiftMs = Math.max(
      Math.abs((after.startTimeInSeconds - before.startTimeInSeconds) * 1000),
      Math.abs((after.endTimeInSeconds - before.endTimeInSeconds) * 1000)
    );
    if (boundaryShiftMs <= TIMING_THRESHOLDS.toleranceMs) {
      return null;
    }
    return atom(
      "timestamp_boundary_adjustment",
      "Timestamp Accuracy",
      severityFromBoundaryShift(boundaryShiftMs),
      `Граница устойчиво сопоставленного сегмента 1:1 сдвинута на ${Math.round(boundaryShiftMs)} мс.`
    );
  }

  const tagStrippedBefore = stripServiceTags(beforeContent);
  const tagStrippedAfter = stripServiceTags(afterContent);
  const hasTagChange = tagStrippedBefore !== rawBefore || tagStrippedAfter !== rawAfter;
  if (hasTagChange && tagStrippedBefore === tagStrippedAfter) {
    return atom("tag_only", "Tags & Emphasis", "minor", "Разметка изменена без изменения произнесённых слов.");
  }
  if (hasTagChange && normalizeNumberAwareCore(beforeContent) === normalizeNumberAwareCore(afterContent)) {
    return atom("number_rendering_tag", "Tags & Emphasis", "minor", "Числовая запись изменена вместе со служебной разметкой.");
  }
  if (lexicalCore(beforeContent) === lexicalCore(afterContent)) {
    return atom("punctuation_only", "Punctuation & Formatting", "minor", "Пунктуация изменена без изменения слов.");
  }

  const beforeTokens = tokenize(beforeContent);
  const afterTokens = tokenize(afterContent);
  return isInterjectionOnly(beforeTokens, afterTokens)
    ? atom(
        "interjection_insert_or_delete",
        "Word Accuracy",
        "minor",
        "Изменено междометие или филлер; зависимая пунктуация относится к той же правке."
      )
    : atom("lexical_change", "Word Accuracy", severityFromDelta(countTokenDelta(beforeTokens, afterTokens)), "Изменены слова.");
}

/** The atom as shown to the grader: everything except its category, which the packet groups by. */
export function toPromptSample({ ownerCategory: _ownerCategory, ...sample }: EditAtom): PromptSample {
  return sample;
}
