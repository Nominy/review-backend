import { config } from "../../config";
import { getErrorMessage } from "../../shared/http";
import { OpenRouterError } from "../../shared/openrouter-client";
import {
  appendMapValue,
  loadAudioCueTagSystem,
  normalizeSpeakerKey,
  selectAudioTracksForRow,
  sliceAudioTracksForRows,
  type SliceAudioArgs,
  type SliceAudioBatchArgs,
  type SliceAudioBatchResult
} from "./audio-cues";
import { rewriteRowWithModel } from "./openrouter";
import { buildSystemPrompt } from "./prompt";
import { loadProjectPreset } from "./project-presets";
import { resolveModel, resolveReasoningEffort, resolveServiceTier } from "./request-parsing";
import type {
  AudioCueAudioTrackInput,
  DraftingTranscriptRowInput,
  DraftRowResult,
  DraftSummary,
  GenerateDraftRequest,
  GenerateDraftResponse,
  RowRewriteContext
} from "./types";
import { validateRewrittenRow } from "./validators";

type GenerateDraftDeps = {
  rewriteRow?: (context: RowRewriteContext) => Promise<string>;
  audioTracks?: AudioCueAudioTrackInput[];
  sliceAudioBatch?: (args: SliceAudioBatchArgs) => Promise<SliceAudioBatchResult>;
  testMode?: boolean;
  maxAttemptsPerRow?: number;
  rowConcurrency?: number;
  onRowComplete?: (args: {
    row: DraftRowResult;
    completedRows: number;
    totalRows: number;
    summary: DraftSummary;
  }) => void | Promise<void>;
};

type RowNeighbors = {
  previousRow?: DraftingTranscriptRowInput;
  nextRow?: DraftingTranscriptRowInput;
};

const TEMPORAL_PUNCTUATION_CLEANUP = "temporal_punctuation_cleanup";
/** Whitespace and [..]/<..>/{..} tags that may trail a row's final punctuation. */
const TRAILING_TAGS = String.raw`(?:\s|\[[^[\]\r\n]+\]|<[^<>\r\n]+>|\{[^{}\r\n]+\})*`;
const DUPLICATED_TERMINAL_PUNCTUATION = new RegExp(`,([.!?])(${TRAILING_TAGS})$`, "u");
const TERMINAL_COMMA = new RegExp(`,(${TRAILING_TAGS})$`, "u");

function summarizeDraftRows(draftRows: DraftRowResult[]): DraftSummary {
  const anomalyCounts: Record<string, number> = {};
  let rewrittenRows = 0;
  let unchangedRows = 0;
  let failedRows = 0;

  for (const row of draftRows) {
    if (row.status === "rewritten") {
      rewrittenRows += 1;
    } else if (row.status === "unchanged") {
      unchangedRows += 1;
    } else {
      failedRows += 1;
    }

    for (const warning of row.warnings) {
      anomalyCounts[warning] = (anomalyCounts[warning] || 0) + 1;
    }
  }

  return {
    totalRows: draftRows.length,
    rewrittenRows,
    unchangedRows,
    failedRows,
    anomalyCounts
  };
}

async function rewriteRowWithRetry(
  rewriteRow: (context: RowRewriteContext) => Promise<string>,
  context: RowRewriteContext,
  maxAttempts: number
): Promise<string> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await rewriteRow(context);
    } catch (error) {
      if ((error instanceof OpenRouterError && !error.retryable) || attempt >= maxAttempts) {
        throw error;
      }
    }
  }
}

/** Selected lanes for the row, keeping one lane per speaker when the capture produced duplicates. */
function uniqueSelectedAudioTracks(
  audioTracks: AudioCueAudioTrackInput[],
  row: DraftingTranscriptRowInput
): AudioCueAudioTrackInput[] {
  const seenTrackKeys = new Set<string>();

  return selectAudioTracksForRow(audioTracks, row).filter((track) => {
    const trackKey =
      normalizeSpeakerKey(track.speakerKey) ||
      normalizeSpeakerKey(track.trackLabel) ||
      normalizeSpeakerKey(track.trackId) ||
      track.trackId.trim();
    if (!trackKey) {
      return true;
    }
    if (seenTrackKeys.has(trackKey)) {
      return false;
    }
    seenTrackKeys.add(trackKey);
    return true;
  });
}

async function runWithConcurrency<T>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number, isStopped: () => boolean) => Promise<void>
): Promise<void> {
  let nextIndex = 0;
  let stopped = false;
  const isStopped = () => stopped;
  const workerCount = Math.min(items.length, concurrency);

  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!stopped && nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          await worker(items[index]!, index, isStopped);
        } catch (error) {
          stopped = true;
          throw error;
        }
      }
    })
  );
}

function compareRowsByTime(left: DraftingTranscriptRowInput, right: DraftingTranscriptRowInput): number {
  const leftStart = left.startSeconds;
  const rightStart = right.startSeconds;
  if (leftStart !== null && rightStart !== null && leftStart !== rightStart) {
    return leftStart - rightStart;
  }
  if (leftStart !== null && rightStart === null) {
    return -1;
  }
  if (leftStart === null && rightStart !== null) {
    return 1;
  }
  return left.index - right.index;
}

/** Chronological previous/next rows of the same speaker. */
function buildRowNeighbors(rows: DraftingTranscriptRowInput[]): Map<DraftingTranscriptRowInput, RowNeighbors> {
  const rowsBySpeaker = new Map<string, DraftingTranscriptRowInput[]>();
  for (const row of rows) {
    appendMapValue(rowsBySpeaker, row.speakerKey, row);
  }

  const neighbors = new Map<DraftingTranscriptRowInput, RowNeighbors>();
  for (const speakerRows of rowsBySpeaker.values()) {
    speakerRows.sort(compareRowsByTime);
    for (let index = 0; index < speakerRows.length; index += 1) {
      neighbors.set(speakerRows[index]!, {
        ...(index > 0 ? { previousRow: speakerRows[index - 1] } : {}),
        ...(index + 1 < speakerRows.length ? { nextRow: speakerRows[index + 1] } : {})
      });
    }
  }
  return neighbors;
}

function leadingVisibleContentOffset(text: string): number {
  let offset = 0;
  while (offset < text.length) {
    while (offset < text.length && /\s/u.test(text[offset]!)) {
      offset += 1;
    }
    const opening = text[offset];
    const closing = opening === "[" ? "]" : opening === "<" ? ">" : opening === "{" ? "}" : null;
    if (!closing) {
      break;
    }
    const closingOffset = text.indexOf(closing, offset + 1);
    if (closingOffset < 0) {
      break;
    }
    offset = closingOffset + 1;
  }
  while (offset < text.length && /\s/u.test(text[offset]!)) {
    offset += 1;
  }
  return offset;
}

function trailingVisibleContentEnd(text: string): number {
  let end = text.length;
  while (end > 0) {
    while (end > 0 && /\s/u.test(text[end - 1]!)) {
      end -= 1;
    }
    if (end === 0) {
      break;
    }
    const closing = text[end - 1];
    const opening = closing === "]" ? "[" : closing === ">" ? "<" : closing === "}" ? "{" : null;
    if (!opening) {
      break;
    }
    const openingOffset = text.lastIndexOf(opening, end - 2);
    if (openingOffset < 0) {
      break;
    }
    end = openingOffset;
  }
  return end;
}

/**
 * Drops a leading ellipsis (re-adding "..." only for a legal continuation) and turns every other
 * ellipsis into a "--" cut marker, so no "..." can survive past the visible row start.
 */
function stripIllegalEllipses(text: string, allowLeadingContinuation: boolean): string {
  const leadingOffset = leadingVisibleContentOffset(text);
  const head = text.slice(0, leadingOffset);
  let body = text.slice(leadingOffset);
  let leadingPrefix = "";

  const leadingMatch = body.match(/^(?:\.\.\.|…)\s*/u);
  if (leadingMatch) {
    body = body.slice(leadingMatch[0].length);
    if (allowLeadingContinuation) {
      leadingPrefix = "...";
    }
  }

  // Any remaining ellipsis is illegal (mid/end). Prefer cut-off mark.
  body = body.replace(/(?:\.\.\.|…)/gu, "--");
  // Collapse accidental "----" from adjacent replacements.
  body = body.replace(/-{3,}/g, "--");
  // Normalize spaces around mid-row cut markers: "word--word" -> "word-- word"
  body = body.replace(/(\S)--(\S)/g, "$1-- $2");

  return head + leadingPrefix + body;
}

function gapSeconds(earlierEnd: number | null | undefined, laterStart: number | null | undefined): number | null {
  return typeof earlierEnd === "number" && typeof laterStart === "number" ? laterStart - earlierEnd : null;
}

function stabilizeTemporalPunctuation(
  text: string,
  currentRow: DraftingTranscriptRowInput,
  neighbors: RowNeighbors
): { text: string; changed: boolean } {
  const previousGap = gapSeconds(neighbors.previousRow?.endSeconds, currentRow.startSeconds);
  const previousText = neighbors.previousRow?.text ?? "";
  const allowLeadingContinuation =
    previousGap !== null &&
    previousGap <= 1 &&
    previousText.slice(0, trailingVisibleContentEnd(previousText)).endsWith("--");
  let stabilized = stripIllegalEllipses(text, allowLeadingContinuation);

  const duplicatedTerminalPunctuation = stabilized.match(DUPLICATED_TERMINAL_PUNCTUATION);
  if (duplicatedTerminalPunctuation?.index !== undefined) {
    stabilized =
      stabilized.slice(0, duplicatedTerminalPunctuation.index) +
      duplicatedTerminalPunctuation[1] +
      duplicatedTerminalPunctuation[2];
  }

  const nextGap = gapSeconds(currentRow.endSeconds, neighbors.nextRow?.startSeconds);
  const closesBeforeLongGap = neighbors.nextRow === undefined || (nextGap !== null && nextGap > 1);
  if (closesBeforeLongGap) {
    const terminalComma = stabilized.match(TERMINAL_COMMA);
    if (terminalComma?.index !== undefined) {
      stabilized = stabilized.slice(0, terminalComma.index) + "." + stabilized.slice(terminalComma.index + 1);
    }
  }

  return { text: stabilized, changed: stabilized !== text };
}

/** Plans every row's lane clips up front and slices them in one batch; row problems become per-row errors. */
async function prepareBatchedAudioInputs(
  rows: DraftingTranscriptRowInput[],
  audioTracks: AudioCueAudioTrackInput[],
  sliceAudioBatch: (args: SliceAudioBatchArgs) => Promise<SliceAudioBatchResult>
): Promise<SliceAudioBatchResult> {
  const tasks: SliceAudioArgs[] = [];
  const errorsByRowId = new Map<string, string[]>();

  for (const row of rows) {
    if (row.startSeconds === null || row.endSeconds === null || row.endSeconds <= row.startSeconds) {
      appendMapValue(errorsByRowId, row.rowId, "missing_row_timing");
      continue;
    }
    const selectedTracks = uniqueSelectedAudioTracks(audioTracks, row);
    if (!selectedTracks.length) {
      appendMapValue(errorsByRowId, row.rowId, `missing_speaker_audio:${row.speakerKey}`);
      continue;
    }
    for (const track of selectedTracks) {
      tasks.push({ track, row });
    }
  }

  if (!tasks.length) {
    return { clipsByRowId: new Map(), errorsByRowId };
  }

  try {
    const batchResult = await sliceAudioBatch({ tasks });
    for (const [rowId, errors] of batchResult.errorsByRowId) {
      for (const error of errors) {
        appendMapValue(errorsByRowId, rowId, error);
      }
    }
    return { clipsByRowId: batchResult.clipsByRowId, errorsByRowId };
  } catch (error) {
    const message = getErrorMessage(error);
    for (const task of tasks) {
      appendMapValue(errorsByRowId, task.row.rowId, message);
    }
    return { clipsByRowId: new Map(), errorsByRowId };
  }
}

export async function generateDraft(
  request: GenerateDraftRequest,
  deps: GenerateDraftDeps = {}
): Promise<GenerateDraftResponse> {
  const preset = loadProjectPreset(request.projectPreset);
  const model = resolveModel(request.model);
  const testMode = deps.testMode ?? config.openRouterTestMode;
  const rewriteRowDeps = {
    apiKey: request.openRouterApiKey.trim(),
    model,
    reasoningEffort: resolveReasoningEffort(request.reasoningEffort, "low"),
    serviceTier: resolveServiceTier(request.serviceTier),
    systemPrompt: buildSystemPrompt(preset),
    testMode
  };
  const rewriteRow = deps.rewriteRow ?? ((context: RowRewriteContext) => rewriteRowWithModel(context, rewriteRowDeps));

  const audioTracks = deps.audioTracks ?? [];
  const tagSystem = audioTracks.length ? await loadAudioCueTagSystem() : undefined;
  const audio = audioTracks.length
    ? await prepareBatchedAudioInputs(request.rows, audioTracks, deps.sliceAudioBatch ?? sliceAudioTracksForRows)
    : undefined;

  const maxAttemptsPerRow = Math.max(1, deps.maxAttemptsPerRow ?? 2);
  const requestedConcurrency = deps.rowConcurrency ?? Number(process.env.DRAFT_ROW_CONCURRENCY || NaN);
  const rowConcurrency = Number.isFinite(requestedConcurrency)
    ? Math.max(1, Math.floor(requestedConcurrency))
    : request.rows.length;
  const neighborsByRow = buildRowNeighbors(request.rows);

  const draftRows: Array<DraftRowResult | undefined> = new Array(request.rows.length);
  const completedDraftRows = () => draftRows.filter((row): row is DraftRowResult => row !== undefined);
  let completedRowCount = 0;

  await runWithConcurrency(request.rows, rowConcurrency, async (currentRow, index, isStopped) => {
    const audioClips = audio?.clipsByRowId.get(currentRow.rowId);
    const audioWarnings = [
      ...(audio?.errorsByRowId.get(currentRow.rowId) ?? []).map((message) => `audio_input_error:${message}`),
      ...(audioClips?.some((clip) => clip.truncatedAtEnd) ? ["audio_truncated_at_end"] : [])
    ];
    const neighbors = neighborsByRow.get(currentRow) ?? {};
    const context: RowRewriteContext = {
      currentRow,
      ...neighbors,
      ...(audioClips?.length ? { audioClips, tagSystem } : {})
    };

    const rowResult = await rewriteRowWithRetry(rewriteRow, context, maxAttemptsPerRow).then(
      (candidate): DraftRowResult => {
        const stabilized = stabilizeTemporalPunctuation(candidate, currentRow, neighbors);
        const validation = validateRewrittenRow(currentRow.text, stabilized.text);
        return {
          rowId: currentRow.rowId,
          rewrittenText: validation.acceptedText,
          status: validation.status,
          warnings: [
            ...validation.warnings,
            ...(stabilized.changed ? [TEMPORAL_PUNCTUATION_CLEANUP] : []),
            ...audioWarnings
          ]
        };
      },
      (error: unknown): DraftRowResult => {
        if (error instanceof OpenRouterError && !error.retryable) {
          throw error;
        }
        // The model failed for this row only; keep the deterministic punctuation cleanup of the source text.
        const fallback = stabilizeTemporalPunctuation(currentRow.text, currentRow, neighbors);
        return {
          rowId: currentRow.rowId,
          rewrittenText: fallback.text,
          status: fallback.changed ? "rewritten" : "failed",
          warnings: [
            "rewrite_error",
            getErrorMessage(error),
            ...(fallback.changed ? [TEMPORAL_PUNCTUATION_CLEANUP] : []),
            ...audioWarnings
          ]
        };
      }
    );

    if (isStopped()) {
      return;
    }

    draftRows[index] = rowResult;
    completedRowCount += 1;
    await deps.onRowComplete?.({
      row: rowResult,
      completedRows: completedRowCount,
      totalRows: request.rows.length,
      summary: summarizeDraftRows(completedDraftRows())
    });
  });

  const finalRows = completedDraftRows();
  return {
    draftRows: finalRows,
    summary: summarizeDraftRows(finalRows),
    generationMeta: {
      model: testMode ? `${model}:test-mode` : model,
      rulePackVersion: preset.version,
      generatedAt: new Date().toISOString()
    }
  };
}
