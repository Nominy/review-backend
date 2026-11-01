import type { Elysia } from "elysia";
import { getErrorMessage, isObject, respond } from "../../shared/http";
import { positiveIntegerEnv } from "../../shared/env";
import { getOrStartDraftSession } from "./session-store";
import { generateDraft } from "./service";
import { assertModelOptions, draftingErrorStatus, isProvided, parseRequestWithAudioTracks } from "./request-parsing";
import type { AudioCueAudioTrackInput, DraftingTranscriptRowInput, GenerateDraftRequest } from "./types";

type AnyElysia = Elysia<any, any, any, any, any, any, any>;
const encoder = new TextEncoder();
const DEFAULT_DRAFT_STREAM_KEEPALIVE_MS = 15_000;

function debugLog(label: string, data?: unknown): void {
  if (process.env.DEBUG_AUDIO_CUES === "1") {
    console.log(`[draft] ${label}`, ...(data === undefined ? [] : [JSON.stringify(data)]));
  }
}

/** Row timing is a finite number of seconds, or null when the row has no timing. */
function isRow(value: unknown): value is DraftingTranscriptRowInput {
  return (
    isObject(value) &&
    typeof value.rowId === "string" &&
    typeof value.speakerKey === "string" &&
    typeof value.text === "string" &&
    Number.isInteger(value.index) &&
    (value.startSeconds === null || Number.isFinite(value.startSeconds)) &&
    (value.endSeconds === null || Number.isFinite(value.endSeconds))
  );
}

function assertGenerateDraftBody(body: unknown): asserts body is GenerateDraftRequest {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }

  if (body.projectPreset !== "ru-gold-2sp-v1") {
    throw new Error("projectPreset must be ru-gold-2sp-v1.");
  }

  if (typeof body.jobId !== "string" || !body.jobId.trim()) {
    throw new Error("jobId is required.");
  }

  if (!Array.isArray(body.rows) || !body.rows.every(isRow)) {
    throw new Error("rows must be a valid transcript row array.");
  }

  assertModelOptions(body);

  if (isProvided(body.draftSessionId) && typeof body.draftSessionId !== "string") {
    throw new Error("draftSessionId must be a string when provided.");
  }
}

async function parseGenerateDraftBody(body: unknown) {
  const parsed = await parseRequestWithAudioTracks(body, assertGenerateDraftBody);
  debugLog("parsed request", {
    jobId: parsed.request.jobId,
    model: parsed.request.model || "(default)",
    rows: parsed.request.rows.length,
    audioTracks: parsed.audioTracks.map((track) => ({
      trackId: track.trackId,
      speakerKey: track.speakerKey,
      trackLabel: track.trackLabel,
      fileName: track.fileName,
      mimeType: track.mimeType,
      bytes: track.bytes.byteLength
    }))
  });
  return parsed;
}

/** Streams `started`, one `row` per completed row, then `done` or `error`, with SSE keepalive comments between. */
function streamDraft(request: GenerateDraftRequest, audioTracks: AudioCueAudioTrackInput[]): Response {
  let streamOpen = true;
  let keepalive: ReturnType<typeof setInterval> | undefined;
  const closeStream = (): void => {
    clearInterval(keepalive);
    streamOpen = false;
  };
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueue = (chunk: string): void => {
        if (!streamOpen) {
          return;
        }
        try {
          controller.enqueue(encoder.encode(chunk));
        } catch {
          closeStream();
        }
      };
      const send = (event: string, data: unknown): void => enqueue(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);

      send("started", {
        jobId: request.jobId,
        totalRows: request.rows.length
      });

      keepalive = setInterval(
        () => enqueue(": keepalive\n\n"),
        positiveIntegerEnv("DRAFT_STREAM_KEEPALIVE_MS", DEFAULT_DRAFT_STREAM_KEEPALIVE_MS)
      );

      try {
        const response = await getOrStartDraftSession(request, () =>
          generateDraft(request, {
            audioTracks,
            onRowComplete: ({ row, completedRows, totalRows, summary }) => {
              send("row", { row, completedRows, totalRows, summary });
            }
          })
        );

        send("done", response);
        const { totalRows, rewrittenRows, unchangedRows, failedRows } = response.summary;
        debugLog("done", { totalRows, rewrittenRows, unchangedRows, failedRows });
      } catch (error) {
        debugLog("error", { error: getErrorMessage(error) });
        send("error", { error: getErrorMessage(error) });
      } finally {
        closeStream();
        try {
          controller.close();
        } catch {
          // The client may have already cancelled the stream; the draft session should still finish.
        }
      }
    },
    cancel: closeStream
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}

export function registerDraftingRoutes(app: AnyElysia): void {
  app.post("/api/draft/generate", ({ body, set }) => {
    debugLog("generate request");
    return respond(set, draftingErrorStatus, async () => {
      const { request, audioTracks } = await parseGenerateDraftBody(body);
      return getOrStartDraftSession(request, () => generateDraft(request, { audioTracks }));
    });
  });

  app.post("/api/draft/generate/stream", ({ body, set }) => {
    debugLog("generate/stream request");
    return respond(set, draftingErrorStatus, async () => {
      const { request, audioTracks } = await parseGenerateDraftBody(body);
      return streamDraft(request, audioTracks);
    });
  });
}
