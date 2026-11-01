import { reviewEvidenceAnnotations } from "../../shared/guidelines";
import { buildScoreCap } from "./policy";
import { classifyStablePair, toPromptSample, type EditAtom } from "./edit-attribution";
import { CATEGORIES, createCategoryRecord } from "../review/rules";
import type { Annotation, CategoryName, NormalizedState } from "../review/types";
import type { PromptCategoryEvidence, PromptPacket } from "./types";

const METRICS_VERSION = "v4";
const PROMPT_VERSION = "v4-ru-guidelines";

/** The prompt packet's evidence key for each category, in canonical category order. */
export const EVIDENCE_KEYS = {
  "Word Accuracy": "wordAccuracy",
  "Timestamp Accuracy": "timestampAccuracy",
  "Punctuation & Formatting": "punctuationFormatting",
  "Tags & Emphasis": "tagsEmphasis",
  Segmentation: "segmentation"
} as const;

type LinkSummary = {
  oldToNew: Map<string, string[]>;
  newToOld: Map<string, string[]>;
  stablePairs: Array<{ oldId: string; newId: string }>;
};

function clipText(text: string, maxLen: number): string {
  if (text.length <= maxLen) return text;
  return `${text.slice(0, maxLen)}...`;
}

function overlapMs(a: Annotation, b: Annotation): number {
  const start = Math.max(a.startTimeInSeconds, b.startTimeInSeconds);
  const end = Math.min(a.endTimeInSeconds, b.endTimeInSeconds);
  return Math.max(0, (end - start) * 1000);
}

function durationMs(annotation: Annotation): number {
  return Math.max(0, (annotation.endTimeInSeconds - annotation.startTimeInSeconds) * 1000);
}

function buildLinks(oldAnnotations: Annotation[], newAnnotations: Annotation[]): LinkSummary {
  const oldToNew = new Map<string, string[]>(oldAnnotations.map((segment) => [segment.id, []]));
  const newToOld = new Map<string, string[]>(newAnnotations.map((segment) => [segment.id, []]));

  for (const oldSeg of oldAnnotations) {
    for (const newSeg of newAnnotations) {
      // Restored grader: coincident speech on another track is not a matching segment.
      if (oldSeg.processedRecordingId !== newSeg.processedRecordingId) continue;
      const overlap = overlapMs(oldSeg, newSeg);
      const minDuration = Math.min(durationMs(oldSeg), durationMs(newSeg));
      if (overlap < 120 || overlap < minDuration * 0.25) continue;
      oldToNew.get(oldSeg.id)!.push(newSeg.id);
      newToOld.get(newSeg.id)!.push(oldSeg.id);
    }
  }

  // A stable pair is a lone strong link in both directions; split/combine components belong to
  // Segmentation, not lexical or timing grades.
  const stablePairs: Array<{ oldId: string; newId: string }> = [];
  for (const [oldId, newIds] of oldToNew) {
    if (newIds.length === 1 && newToOld.get(newIds[0])!.length === 1) {
      stablePairs.push({ oldId, newId: newIds[0] });
    }
  }

  return { oldToNew, newToOld, stablePairs };
}

function summarizeCategory(atoms: EditAtom[]): PromptCategoryEvidence {
  const kindCounts = new Map<string, number>();
  for (const atom of atoms) {
    kindCounts.set(atom.kind, (kindCounts.get(atom.kind) || 0) + 1);
  }

  return {
    count: atoms.length,
    dominantKinds: [...kindCounts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 3)
      .map(([kind]) => kind),
    samples: atoms.slice(0, 3).map(toPromptSample)
  };
}

/** Builds the grader's evidence packet: primary edits attributed to one category each, plus score caps. */
export function buildGradingPacket(
  original: NormalizedState,
  current: NormalizedState,
  actionId: string
): PromptPacket {
  const oldAnnotations = reviewEvidenceAnnotations(Array.isArray(original.annotations) ? original.annotations : []);
  const newAnnotations = reviewEvidenceAnnotations(Array.isArray(current.annotations) ? current.annotations : []);
  const oldMap = new Map(oldAnnotations.map((annotation) => [annotation.id, annotation]));
  const newMap = new Map(newAnnotations.map((annotation) => [annotation.id, annotation]));
  const links = buildLinks(oldAnnotations, newAnnotations);
  const grouped = createCategoryRecord<EditAtom[]>(() => []);

  const segmentCountDelta = newAnnotations.length - oldAnnotations.length;
  // Count distinct structural events even when a split and combine cancel the net count.
  const visitedOld = new Set<string>();
  const visitedNew = new Set<string>();
  for (const first of oldAnnotations) {
    if (visitedOld.has(first.id)) continue;
    const beforeIds = new Set<string>();
    const afterIds = new Set<string>();
    const pending = [first.id];
    while (pending.length) {
      const id = pending.pop()!;
      if (beforeIds.has(id)) continue;
      beforeIds.add(id); visitedOld.add(id);
      for (const next of links.oldToNew.get(id) ?? []) {
        afterIds.add(next); visitedNew.add(next);
        for (const previous of links.newToOld.get(next) ?? []) if (!beforeIds.has(previous)) pending.push(previous);
      }
    }
    if (beforeIds.size === 1 && afterIds.size === 1) continue;
    const kind = !afterIds.size ? 'segment_deleted' : beforeIds.size === 1 ? 'segment_split' : afterIds.size === 1 ? 'segments_combined' : 'segments_restructured';
    grouped.Segmentation.push({ kind, ownerCategory: 'Segmentation', severity: 'material', annotationId: first.id,
      note: `${beforeIds.size} исходных сегментов преобразованы в ${afterIds.size} проверенных.`,
      before: clipText([...beforeIds].map(id => oldMap.get(id)?.content ?? '').join(' '), 220),
      after: clipText([...afterIds].map(id => newMap.get(id)?.content ?? '').join(' '), 220) });
  }
  for (const segment of newAnnotations) {
    if (visitedNew.has(segment.id)) continue;
    grouped.Segmentation.push({ kind: 'segment_added', ownerCategory: 'Segmentation', severity: 'material', annotationId: segment.id,
      note: 'При проверке добавлен сегмент.', after: clipText(segment.content, 220) });
  }

  let changedSegments = 0;
  for (const pair of links.stablePairs) {
    const before = oldMap.get(pair.oldId)!;
    const after = newMap.get(pair.newId)!;
    if ((before.content || "") !== (after.content || "")) {
      changedSegments += 1;
    }

    const atom = classifyStablePair(before, after);
    if (atom) grouped[atom.ownerCategory].push(atom);
  }

  const stableMatchedSegments = links.stablePairs.length;
  const changedSegmentRatio = stableMatchedSegments ? changedSegments / stableMatchedSegments : 0;
  const totalOwnedEdits = CATEGORIES.reduce((total, category) => total + grouped[category].length, 0);
  const isMicroEdit =
    changedSegmentRatio < 0.1 &&
    Math.abs(segmentCountDelta) <= 1 &&
    totalOwnedEdits <= 2 &&
    !grouped["Timestamp Accuracy"].some((atom) => atom.severity === "severe");

  return {
    session: {
      actionId,
      metricsVersion: METRICS_VERSION,
      promptVersion: PROMPT_VERSION
    },
    editFootprint: {
      stableMatchedSegments,
      changedSegments,
      changedSegmentRatio: Math.round(changedSegmentRatio * 10_000) / 10_000,
      segmentCountDelta,
      isMicroEdit
    },
    ownershipSummary: {
      wordOwned: grouped["Word Accuracy"].length,
      timestampOwned: grouped["Timestamp Accuracy"].length,
      punctuationOwned: grouped["Punctuation & Formatting"].length,
      tagsOwned: grouped["Tags & Emphasis"].length,
      segmentationOwned: grouped.Segmentation.length
    },
    categoryEvidence: Object.fromEntries(
      CATEGORIES.map((category) => [EVIDENCE_KEYS[category], summarizeCategory(grouped[category])])
    ) as PromptPacket["categoryEvidence"],
    scoreCaps: createCategoryRecord((category) => buildScoreCap(category, grouped[category], isMicroEdit))
  };
}
