import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { privateDataPath, readPrivateText } from "../../shared/private-data";
import { positiveIntegerEnv } from "../../shared/env";
import type {
  AudioCueAudioTrackInput,
  AudioCueClipInput,
  DraftingTranscriptRowInput
} from "./types";

const execFileAsync = promisify(execFile);
const AUDIO_PADDING_SECONDS = 1;
const DEFAULT_AUDIO_TOOL_TIMEOUT_MS = 120_000;
const MIN_AUDIO_SLICE_SECONDS = 0.05;

export type SliceAudioArgs = {
  track: AudioCueAudioTrackInput;
  row: DraftingTranscriptRowInput;
};

export type SliceAudioBatchArgs = {
  tasks: SliceAudioArgs[];
};

export type SliceAudioBatchResult = {
  clipsByRowId: Map<string, AudioCueClipInput[]>;
  errorsByRowId: Map<string, string[]>;
};

type AudioSliceRange = {
  start: number;
  duration: number;
  truncatedAtEnd: boolean;
};

type AudioCueBatchSlice = {
  row: DraftingTranscriptRowInput;
  outputPath: string;
  range: AudioSliceRange;
};

const TAG_SYSTEM_FILE = "docs/reference/russian-transcription-project-res-bank-tags.csv";
let cachedTagSystem: { path: string; text: string } | undefined;

export function loadAudioCueTagSystem(): string {
  const path = privateDataPath(TAG_SYSTEM_FILE);
  if (cachedTagSystem?.path !== path) {
    cachedTagSystem = { path, text: readPrivateText(TAG_SYSTEM_FILE)?.trim() ||
      "No project tag catalog is installed. Preserve existing tags and do not invent new ones." };
  }
  return cachedTagSystem.text;
}

export function appendMapValue<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const current = map.get(key) || [];
  current.push(value);
  map.set(key, current);
}

function audioCueTempBasePath(id: string, fileName: string): { basePath: string; inputPath: string } {
  const rawExtension = path.extname(fileName || "");
  const extension = /^\.[a-z0-9]+$/i.test(rawExtension) ? rawExtension : ".bin";
  const basePath = path.join(tmpdir(), `babel-audio-cue-${id}`);
  return { basePath, inputPath: `${basePath}.input${extension}` };
}

export function buildAudioCueTempPaths(id: string, fileName: string): { inputPath: string; outputPath: string } {
  const { basePath, inputPath } = audioCueTempBasePath(id, fileName);
  return { inputPath, outputPath: `${basePath}.output.wav` };
}

function formatFfmpegSeconds(value: number): string {
  return Number(value.toFixed(6)).toString();
}

/** The padded row window, clamped to the track end when its duration is known. */
function getAudioSliceRange(row: DraftingTranscriptRowInput, trackDurationSeconds: number | null = null): AudioSliceRange {
  if (row.startSeconds === null || row.endSeconds === null || row.endSeconds <= row.startSeconds) {
    throw new Error("missing_row_timing");
  }

  const start = Math.max(0, row.startSeconds - AUDIO_PADDING_SECONDS);
  const requestedEnd = row.endSeconds + AUDIO_PADDING_SECONDS;
  const end = trackDurationSeconds === null ? requestedEnd : Math.min(requestedEnd, trackDurationSeconds);
  return { start, duration: end - start, truncatedAtEnd: end < requestedEnd };
}

export function buildAudioCueBatchPlan(
  slices: Array<{ row: DraftingTranscriptRowInput; outputPath: string }>,
  trackDurationSeconds: number | null = null
): { slices: AudioCueBatchSlice[]; skippedRows: DraftingTranscriptRowInput[] } {
  const plannedSlices: AudioCueBatchSlice[] = [];
  const skippedRows: DraftingTranscriptRowInput[] = [];

  for (const slice of slices) {
    const range = getAudioSliceRange(slice.row, trackDurationSeconds);
    if (range.duration < MIN_AUDIO_SLICE_SECONDS) {
      skippedRows.push(slice.row);
    } else {
      plannedSlices.push({ ...slice, range });
    }
  }

  return {
    slices: plannedSlices,
    skippedRows
  };
}

export function buildAudioCueBatchFfmpegArgs(inputPath: string, slices: AudioCueBatchSlice[]): string[] {
  const filterGraph = slices
    .map(({ range }, index) =>
      `${[
        `[0:a]atrim=start=${formatFfmpegSeconds(range.start)}:duration=${formatFfmpegSeconds(range.duration)}`,
        "asetpts=PTS-STARTPTS",
        "aformat=channel_layouts=mono:sample_rates=24000"
      ].join(",")}[out${index}]`
    )
    .join(";");

  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-y",
    "-i",
    inputPath,
    "-filter_complex",
    filterGraph,
    ...slices.flatMap(({ outputPath }, index) => ["-map", `[out${index}]`, "-f", "wav", outputPath])
  ];
}

async function readClip(track: AudioCueAudioTrackInput, range: AudioSliceRange, wavPath: string): Promise<AudioCueClipInput> {
  const wav = await readFile(wavPath);
  return {
    trackId: track.trackId,
    speakerKey: track.speakerKey,
    trackLabel: track.trackLabel,
    clipStartSeconds: range.start,
    clipEndSeconds: range.start + range.duration,
    truncatedAtEnd: range.truncatedAtEnd,
    format: "wav",
    base64: wav.toString("base64")
  };
}

/**
 * Runs ffmpeg/ffprobe and returns stdout, killing the process after DRAFT_AUDIO_TOOL_TIMEOUT_MS. Fails with stderr
 * only: execFile's own message repeats the whole command line, whose filter graph and output paths grow with the
 * row count, and every affected row reports the message.
 */
export async function runAudioTool(command: string, args: string[]): Promise<string> {
  const name = path.parse(command).name;
  const timeoutMs = positiveIntegerEnv("DRAFT_AUDIO_TOOL_TIMEOUT_MS", DEFAULT_AUDIO_TOOL_TIMEOUT_MS);
  try {
    // execFile settles only once the killed process has exited.
    return (await execFileAsync(command, args, { timeout: timeoutMs, killSignal: "SIGKILL" })).stdout;
  } catch (error) {
    const { killed, code, stderr } = (error ?? {}) as { killed?: unknown; code?: unknown; stderr?: unknown };
    if (killed && code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
      throw new Error(`${name} timed out after ${timeoutMs}ms and was killed`);
    }
    const detail = String(stderr ?? "").trim().slice(0, 500) || (code === undefined ? "unknown error" : String(code));
    throw new Error(`${name} failed: ${detail}`);
  }
}

export async function sliceAudioTrackForRow({ track, row }: SliceAudioArgs): Promise<AudioCueClipInput> {
  const { inputPath, outputPath } = buildAudioCueTempPaths(randomUUID(), track.fileName);
  const range = getAudioSliceRange(row);

  try {
    await writeFile(inputPath, Buffer.from(track.bytes));
    await runAudioTool("ffmpeg", [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-ss",
      String(range.start),
      "-i",
      inputPath,
      "-t",
      String(range.duration),
      "-ac",
      "1",
      "-ar",
      "24000",
      "-f",
      "wav",
      outputPath
    ]);
    return await readClip(track, range, outputPath);
  } finally {
    await Promise.allSettled([unlink(inputPath), unlink(outputPath)]);
  }
}

async function probeAudioDurationSeconds(inputPath: string): Promise<number | null> {
  try {
    const stdout = await runAudioTool("ffprobe", [
      "-v",
      "error",
      "-show_entries",
      "format=duration",
      "-of",
      "default=noprint_wrappers=1:nokey=1",
      inputPath
    ]);
    const duration = Number(stdout.trim());
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch {
    return null;
  }
}

async function sliceAudioTrackForRows(
  track: AudioCueAudioTrackInput,
  rows: DraftingTranscriptRowInput[]
): Promise<Array<{ rowId: string; clip: AudioCueClipInput }>> {
  const { basePath, inputPath } = audioCueTempBasePath(randomUUID(), track.fileName);
  const slices = rows.map((row, index) => ({
    row,
    outputPath: `${basePath}.output-${index}.wav`
  }));

  try {
    await writeFile(inputPath, Buffer.from(track.bytes));
    const plan = buildAudioCueBatchPlan(slices, await probeAudioDurationSeconds(inputPath));
    if (!plan.slices.length) {
      return [];
    }
    await runAudioTool("ffmpeg", buildAudioCueBatchFfmpegArgs(inputPath, plan.slices));
    return await Promise.all(
      plan.slices.map(async ({ row, outputPath, range }) => ({ rowId: row.rowId, clip: await readClip(track, range, outputPath) }))
    );
  } finally {
    await Promise.allSettled([unlink(inputPath), ...slices.map(({ outputPath }) => unlink(outputPath))]);
  }
}

/** Slices every task with one ffmpeg run per track; out-of-range rows and failures become per-row errors. */
export async function sliceAudioTracksForRows({ tasks }: SliceAudioBatchArgs): Promise<SliceAudioBatchResult> {
  const clipsByRowId = new Map<string, AudioCueClipInput[]>();
  const errorsByRowId = new Map<string, string[]>();
  const rowsByTrack = new Map<AudioCueAudioTrackInput, Map<string, DraftingTranscriptRowInput>>();

  for (const { track, row } of tasks) {
    const rows = rowsByTrack.get(track) ?? new Map<string, DraftingTranscriptRowInput>();
    if (!rows.has(row.rowId)) {
      rows.set(row.rowId, row);
    }
    rowsByTrack.set(track, rows);
  }

  await Promise.all(
    Array.from(rowsByTrack, async ([track, rowsById]) => {
      const rows = Array.from(rowsById.values());
      try {
        const clips = await sliceAudioTrackForRows(track, rows);
        const clippedRowIds = new Set(clips.map(({ rowId }) => rowId));
        for (const { rowId, clip } of clips) {
          appendMapValue(clipsByRowId, rowId, clip);
        }
        for (const row of rows) {
          if (!clippedRowIds.has(row.rowId)) {
            appendMapValue(errorsByRowId, row.rowId, `audio_out_of_range:${row.startSeconds}-${row.endSeconds}`);
          }
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        for (const row of rows) {
          appendMapValue(errorsByRowId, row.rowId, message);
        }
      }
    })
  );

  return { clipsByRowId, errorsByRowId };
}

/** Normalizes speaker names/labels for matching rows to lanes ("Speaker 1" → "speaker-1"); keeps letters of any script. */
export function normalizeSpeakerKey(value: string | undefined): string {
  const text = typeof value === "string" ? value.trim().toLocaleLowerCase() : "";
  if (!text) {
    return "";
  }

  const speakerMatch = text.match(/\b(?:speaker|spk|sp)\s*[-_ ]?\s*(\d+)\b/u);
  if (speakerMatch) {
    return `speaker-${speakerMatch[1]}`;
  }

  return text.replace(/[^\p{L}0-9]+/gu, "-").replace(/^-+|-+$/gu, "");
}

function trackSpeakerKeys(track: AudioCueAudioTrackInput): Set<string> {
  if (!track.speakerKey && !track.trackLabel) {
    return new Set();
  }

  return new Set(
    [track.speakerKey, track.trackLabel, track.trackId]
      .map((value) => normalizeSpeakerKey(value))
      .filter(Boolean)
  );
}

export function selectAudioTracksForRow(
  tracks: AudioCueAudioTrackInput[],
  row: DraftingTranscriptRowInput
): AudioCueAudioTrackInput[] {
  const mappedTracks = tracks.filter((track) => trackSpeakerKeys(track).size);
  if (!mappedTracks.length) {
    return tracks;
  }

  const rowSpeaker = normalizeSpeakerKey(row.speakerKey);
  return mappedTracks.filter((track) => trackSpeakerKeys(track).has(rowSpeaker));
}
