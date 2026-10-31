import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { computeReviewMetrics } from "./metrics";
import type { AnalyticsEventType, BabelDiffPayload, NormalizedState } from "./types";
import { isObject } from "../../shared/http";
import { extractChanges } from './change-extractor';
import { archiveTextDiff } from './archive-diff';

type HistoryMetricsAnalysis = {
  stats?: Record<string, unknown>;
  featurePacket?: Record<string, unknown>;
  promptPacket?: Record<string, unknown>;
  metricsVersion?: string;
  promptVersion?: string;
  promptInputChars?: number;
  templateRegistryVersion?: string | null;
  matchedTemplateIds?: string[];
};

type RawHistoryEntry = {
  loggedAt?: string;
  eventType?: AnalyticsEventType;
  reviewActionId?: string;
  original?: NormalizedState;
  current?: NormalizedState;
  babelDiff?: BabelDiffPayload;
  originalText?: string;
  currentText?: string;
  aiReview?: unknown;
  metadata?: Record<string, unknown>;
  metricsAnalysis?: HistoryMetricsAnalysis;
};

export type ReviewHistorySummary = {
  historyId: string;
  loggedAt: string;
  eventType: AnalyticsEventType;
  reviewActionId: string;
  originalSegments: number;
  currentSegments: number;
};

export type ReviewHistoryDetail = {
  historyId: string;
  loggedAt: string;
  eventType: AnalyticsEventType;
  reviewActionId: string;
  original: NormalizedState;
  current: NormalizedState;
  babelDiff?: BabelDiffPayload;
  originalText: string;
  currentText: string;
  aiReview: unknown;
  metadata: Record<string, unknown>;
  metricsAnalysis: HistoryMetricsAnalysis;
  changes: ReturnType<typeof extractChanges>;
  textDiff: ReturnType<typeof archiveTextDiff>;
};

function isNormalizedState(value: unknown): value is NormalizedState {
  return (
    isObject(value) &&
    typeof value.actionId === "string" &&
    Array.isArray(value.annotations) &&
    Array.isArray(value.recordings) &&
    Array.isArray(value.lintErrors)
  );
}

function toEventType(value: unknown): AnalyticsEventType | null {
  const normalized = typeof value === "string" ? value : "";
  switch (normalized) {
    case "review_generate":
    case "review_graded":
    case "submit_transcript_review_action":
    case "review_session_created":
    case "review_session_opened":
    case "review_card_commented":
    case "template_suggestions_generated":
    case "template_suggestion_approved":
    case "template_suggestion_rejected":
    case "interactive_session_skipped":
    case "interactive_review_applied":
      return normalized;
    default:
      return null;
  }
}

function parseHistoryId(value: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 1) {
    throw new Error("Invalid history ID.");
  }
  return parsed;
}

function parseHistoryEntry(line: string): RawHistoryEntry | null {
  const trimmed = String(line || "").trim();
  if (!trimmed) {
    return null;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return null;
  }

  if (!isObject(parsed)) {
    return null;
  }

  const eventType = toEventType(parsed.eventType);
  const reviewActionId = typeof parsed.reviewActionId === "string" ? parsed.reviewActionId.trim() : "";
  const original = isNormalizedState(parsed.original) ? parsed.original : null;
  const current = isNormalizedState(parsed.current) ? parsed.current : null;
  if (!eventType || !reviewActionId || !original || !current) {
    return null;
  }

  return {
    loggedAt: typeof parsed.loggedAt === "string" ? parsed.loggedAt : "",
    eventType,
    reviewActionId,
    original,
    current,
    babelDiff: isObject(parsed.babelDiff) ? (parsed.babelDiff as BabelDiffPayload) : undefined,
    originalText: typeof parsed.originalText === "string" ? parsed.originalText : "",
    currentText: typeof parsed.currentText === "string" ? parsed.currentText : "",
    aiReview: "aiReview" in parsed ? parsed.aiReview : null,
    metadata: isObject(parsed.metadata) ? parsed.metadata : {},
    metricsAnalysis: isObject(parsed.metricsAnalysis)
      ? (parsed.metricsAnalysis as HistoryMetricsAnalysis)
      : {}
  };
}

async function readHistoryLines(logPath: string): Promise<string[]> {
  const resolved = resolve(logPath);
  try {
    const content = await readFile(resolved, "utf8");
    return content.split(/\r?\n/);
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: unknown }).code === "ENOENT"
    ) {
      return [];
    }
    throw error;
  }
}

function summarizeEntry(entry: RawHistoryEntry, lineNumber: number): ReviewHistorySummary {
  const overview = isObject(entry.metricsAnalysis?.promptPacket?.overview)
    ? (entry.metricsAnalysis?.promptPacket?.overview as Record<string, unknown>)
    : {};

  return {
    historyId: String(lineNumber),
    loggedAt: entry.loggedAt || "",
    eventType: entry.eventType || "review_generate",
    reviewActionId: entry.reviewActionId || "",
    originalSegments: Number(overview.originalSegments) || entry.original?.annotations.length || 0,
    currentSegments: Number(overview.currentSegments) || entry.current?.annotations.length || 0
  };
}

const CHECKED_EVENT_TYPES = [
  "review_generate",
  "review_graded",
  "interactive_review_applied",
  "submit_transcript_review_action"
];

/** Latest checked tasks, newest first, one entry per review action. */
export async function listReviewHistory(input: {
  logPath: string;
  limit: number;
  excludeActionIds?: string[];
}): Promise<{ items: ReviewHistorySummary[] }> {
  const lines = await readHistoryLines(input.logPath);
  const items: ReviewHistorySummary[] = [];
  const seen = new Set<string>();

  for (let index = lines.length - 1; index >= 0 && items.length < input.limit; index -= 1) {
    const entry = parseHistoryEntry(lines[index]);
    if (!entry || !CHECKED_EVENT_TYPES.includes(entry.eventType || "")) continue;
    const reviewActionId = String(entry.reviewActionId || "");
    if (seen.has(reviewActionId) || input.excludeActionIds?.includes(reviewActionId)) continue;
    seen.add(reviewActionId);
    items.push(summarizeEntry(entry, index + 1));
  }

  return { items };
}

export async function getReviewHistoryDetail(input: {
  logPath: string;
  historyId: string;
}): Promise<ReviewHistoryDetail> {
  const lineNumber = parseHistoryId(input.historyId);
  const lines = await readHistoryLines(input.logPath);
  const line = lines[lineNumber - 1];
  const entry = parseHistoryEntry(line);
  if (!entry || !entry.original || !entry.current || !entry.reviewActionId || !entry.eventType) {
    throw new Error("History entry not found.");
  }

  return {
    historyId: String(lineNumber),
    loggedAt: entry.loggedAt || "",
    eventType: entry.eventType,
    reviewActionId: entry.reviewActionId,
    original: entry.original,
    current: entry.current,
    ...(entry.babelDiff ? { babelDiff: entry.babelDiff } : {}),
    originalText: entry.originalText || "",
    currentText: entry.currentText || "",
    aiReview: entry.aiReview ?? null,
    metadata: entry.metadata || {},
    metricsAnalysis: entry.metricsAnalysis || {},
    textDiff: archiveTextDiff(entry.original, entry.current),
    changes: extractChanges(computeReviewMetrics(entry.original, entry.current, entry.reviewActionId, entry.babelDiff).promptPacket)
  };
}
