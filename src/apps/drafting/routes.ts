import type { Elysia } from "elysia";
import { isObject } from "../../shared/http";
import { positiveIntegerEnv } from "../../shared/env";
import { getOrStartDraftSession } from "./session-store";
import { generateDraft } from "./service";
import { assertModelOptions, parseRequestWithAudioTracks } from "./request-parsing";
import type { AudioCueAudioTrackInput, DraftingTranscriptRowInput, GenerateDraftRequest } from "./types";

type AnyElysia = Elysia<any, any, any, any, any, any, any>;
const encoder = new TextEncoder();
const DEFAULT_DRAFT_STREAM_KEEPALIVE_MS = 15_000;

function toSseChunk(event: string, data: unknown): Uint8Array {
  return encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
}

function toSseCommentChunk(comment: string): Uint8Array {
  return encoder.encode(`: ${comment}\n\n`);
}

function safeEnqueue(controller: ReadableStreamDefaultController<Uint8Array>, chunk: Uint8Array): boolean {
  try {
    controller.enqueue(chunk);
    return true;
  } catch {
    return false;
  }
}

function safeClose(controller: ReadableStreamDefaultController<Uint8Array>): void {
  try {
    controller.close();
  } catch {
    // The client may have already cancelled the stream; the draft session should still finish.
  }
}

function isRow(value: unknown): value is DraftingTranscriptRowInput {
  return (
    isObject(value) &&
    typeof value.rowId === "string" &&
    typeof value.speakerKey === "string" &&
    typeof value.text === "string" &&
    Number.isInteger(value.index)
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

  if (
    "draftSessionId" in body &&
    body.draftSessionId !== undefined &&
    body.draftSessionId !== null &&
    typeof body.draftSessionId !== "string"
  ) {
    throw new Error("draftSessionId must be a string when provided.");
  }
}

async function bodyToGenerateDraftRequest(body: unknown) {
  const { request: payload, audioTracks } = await parseRequestWithAudioTracks(body, assertGenerateDraftBody);
  if (process.env.DEBUG_AUDIO_CUES === "1") {
    console.log(
      "[draft] parsed request",
      JSON.stringify({
        jobId: payload.jobId,
        model: payload.model || "(default)",
        rows: payload.rows.length,
        audioTracks: audioTracks.map((track) => ({
          trackId: track.trackId,
          speakerKey: track.speakerKey,
          trackLabel: track.trackLabel,
          fileName: track.fileName,
          mimeType: track.mimeType,
          bytes: track.bytes.byteLength
        }))
      })
    );
  }

  return { request: payload, audioTracks };
}

function getErrorStatus(message: string): number {
  return message.includes("required") || message.includes("must") || message.includes("Body") ? 400 : 500;
}

export function registerDraftingRoutes(app: AnyElysia): AnyElysia {
  app.post("/api/draft/generate", async ({ body, set }) => {
    if (process.env.DEBUG_AUDIO_CUES === "1") {
      console.log("[draft] generate request");
    }
    try {
      const { request, audioTracks } = await bodyToGenerateDraftRequest(body);
      return await getOrStartDraftSession(request, () =>
        generateDraft(request, {
          audioTracks
        })
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set.status = getErrorStatus(message);
      return { error: message };
    }
  });

  app.post("/api/draft/generate/stream", async ({ body, set }) => {
    if (process.env.DEBUG_AUDIO_CUES === "1") {
      console.log("[draft] generate/stream request");
    }
    let request: GenerateDraftRequest;
    let audioTracks: AudioCueAudioTrackInput[];
    try {
      const parsed = await bodyToGenerateDraftRequest(body);
      request = parsed.request;
      audioTracks = parsed.audioTracks;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      set.status = getErrorStatus(message);
      return { error: message };
    }

    let streamOpen = true;
    let keepalive: ReturnType<typeof setInterval> | undefined;
    const stopKeepalive = (): void => {
      if (keepalive) {
        clearInterval(keepalive);
        keepalive = undefined;
      }
    };
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        const send = (event: string, data: unknown): void => {
          if (!streamOpen) {
            return;
          }
          streamOpen = safeEnqueue(controller, toSseChunk(event, data));
        };

        send("started", {
          jobId: request.jobId,
          totalRows: request.rows.length
        });

        keepalive = setInterval(() => {
          if (!streamOpen) {
            stopKeepalive();
            return;
          }
          streamOpen = safeEnqueue(controller, toSseCommentChunk("keepalive"));
        }, positiveIntegerEnv("DRAFT_STREAM_KEEPALIVE_MS", DEFAULT_DRAFT_STREAM_KEEPALIVE_MS));

        try {
          const response = await getOrStartDraftSession(request, () =>
            generateDraft(request, {
              audioTracks,
              onRowComplete: async ({ row, completedRows, totalRows, summary }) => {
                send("row", {
                  row,
                  completedRows,
                  totalRows,
                  summary
                });
              }
            })
          );

          send("done", response);
          if (process.env.DEBUG_AUDIO_CUES === "1") {
            console.log(
              "[draft] done",
              JSON.stringify({
                totalRows: response.summary.totalRows,
                rewrittenRows: response.summary.rewrittenRows,
                unchangedRows: response.summary.unchangedRows,
                failedRows: response.summary.failedRows
              })
            );
          }
        } catch (error) {
          if (process.env.DEBUG_AUDIO_CUES === "1") {
            console.log(
              "[draft] error",
              JSON.stringify({
                error: error instanceof Error ? error.message : String(error)
              })
            );
          }
          send("error", {
            error: error instanceof Error ? error.message : String(error)
          });
        } finally {
          stopKeepalive();
          streamOpen = false;
          safeClose(controller);
        }
      },
      cancel() {
        stopKeepalive();
        streamOpen = false;
      }
    });

    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-transform",
        Connection: "keep-alive"
      }
    });
  });

  return app;
}
