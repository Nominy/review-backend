import { afterEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { createApp, MAX_JSON_REQUEST_BODY_BYTES } from "./app";
import { clearDraftSessionsForTest } from "./apps/drafting/session-store";
import { createReviewSession, getReviewSession, updateReviewSession } from "./apps/review/review-sessions";
import type { ReviewSessionRecord } from "./apps/review/types";
import { resetBuildInfoCacheForTest } from "./build-info";
import { getTemplateRegistry, resetTemplateRegistryCache } from "./apps/review/template-registry";
import { BACKEND_VERSION } from "./version";
import { config } from "./config";
import { existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const originalFetch = globalThis.fetch;
const originalDraftStreamKeepaliveMs = process.env.DRAFT_STREAM_KEEPALIVE_MS;

// These tests drive whole requests through the session file store. Every async fs call waits for a pool thread,
// which on a loaded Windows host took up to ~1s each, so a ~15-call session flow outran the 5s default timeout;
// the timed-out test then kept running into the next one with its console spy still installed.
setDefaultTimeout(30_000);

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalDraftStreamKeepaliveMs === undefined) {
    delete process.env.DRAFT_STREAM_KEEPALIVE_MS;
  } else {
    process.env.DRAFT_STREAM_KEEPALIVE_MS = originalDraftStreamKeepaliveMs;
  }
  clearDraftSessionsForTest();
});

describe("createApp", () => {
  it("contract C-HEALTH-1: serves the health route with backend metadata", async () => {
    let requests = 0;
    globalThis.fetch = (async () => { requests++; throw new Error('Health must not call OpenRouter'); }) as unknown as typeof fetch;
    // Deploys pin the build through GIT_COMMIT/GIT_BRANCH. Without them the route spawns git twice, which takes
    // seconds per call on a loaded Windows host and blew the 5s test timeout.
    const previous = { commit: process.env.GIT_COMMIT, branch: process.env.GIT_BRANCH };
    process.env.GIT_COMMIT = "0123456789abcdef0123456789abcdef01234567";
    process.env.GIT_BRANCH = "main";
    resetBuildInfoCacheForTest();

    try {
      const response = await createApp().handle(new Request("http://localhost/health"));
      const payload = await response.json();

      expect(response.status).toBe(200);
      expect(payload.ok).toBe(true);
      expect(payload.service).toBe("babel-review-backend");
      expect(payload.backendVersion).toEqual(BACKEND_VERSION);
      expect(payload.build).toEqual({
        commit: "0123456789abcdef0123456789abcdef01234567",
        shortCommit: "0123456789ab",
        branch: "main",
        source: "env"
      });
      expect(payload.credentialMode).toBe("user-key-required");
      expect(payload).not.toHaveProperty("openRouterCredits");
      expect(requests).toBe(0);
    } finally {
      if (previous.commit === undefined) delete process.env.GIT_COMMIT;
      else process.env.GIT_COMMIT = previous.commit;
      if (previous.branch === undefined) delete process.env.GIT_BRANCH;
      else process.env.GIT_BRANCH = previous.branch;
      resetBuildInfoCacheForTest();
    }
  });

  it("keeps the review API mounted under the existing namespace", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/api/review/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("reviewActionId");
  });

  it("mounts the drafting API under /api/draft", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/api/draft/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("projectPreset");
  });

  it("mounts the Helper AI broker API under /api/broker", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/api/broker/redistribute-text", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({})
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("openRouterApiKey");
  });

  it("rejects broker segment transcription when no speaker audio is attached", async () => {
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      throw new Error(`Unexpected fetch ${target}`);
    }) as unknown as typeof fetch;

    const response = await createApp().handle(
      new Request("http://localhost/api/broker/transcribe-segment", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          openRouterApiKey: "sk-or-test",
          model: "google/gemini-3-flash-preview",
          segment: {
            rowId: "r1",
            speakerKey: "Speaker 1",
            startSeconds: 0,
            endSeconds: 1
          }
        })
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("missing_speaker_audio:Speaker 1");
  });

  it("contract C-HTTP-3: rejects drafting rows whose timing is not a number or null before any model call", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      throw new Error("Invalid input must not call OpenRouter");
    }) as unknown as typeof fetch;
    const row = { rowId: "r1", speakerKey: "speaker-1", endSeconds: 1, text: "privet", index: 0 };
    // A row without numeric timing would turn its lane's batched ffmpeg trim into NaN and fail every row on that lane.
    for (const timing of [{ startSeconds: "0" }, {}]) {
      const response = await createApp().handle(
        new Request("http://localhost/api/draft/generate", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ projectPreset: "ru-gold-2sp-v1", jobId: "job-1", rows: [{ ...row, ...timing }], openRouterApiKey: "sk-or-test" })
        })
      );
      expect({ timing, status: response.status }).toEqual({ timing, status: 400 });
      expect((await response.json()).error).toContain("rows must be a valid transcript row array");
    }
    expect(requests).toBe(0);
  });

  it("rejects a broker segment that does not end after it starts as a client error", async () => {
    const form = new FormData();
    form.set("payload", JSON.stringify({ openRouterApiKey: "sk-or-test", segment: { rowId: "r1", speakerKey: "s1", startSeconds: 2, endSeconds: 2 } }));
    form.set("audioTrack:s1", new File([new Uint8Array([1, 2, 3])], "s1.wav", { type: "audio/wav" }));
    form.set("audioTrackMeta:s1", JSON.stringify({ speakerKey: "s1" }));

    const response = await createApp().handle(
      new Request("http://localhost/api/broker/transcribe-segment", { method: "POST", body: form })
    );

    expect(response.status).toBe(400);
    expect((await response.json()).error).toBe("segment endSeconds must be greater than startSeconds.");
  });

  it("rejects unsupported drafting reasoning effort values", async () => {
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      throw new Error("Invalid input must not call OpenRouter");
    }) as unknown as typeof fetch;

    const response = await createApp().handle(
      new Request("http://localhost/api/draft/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectPreset: "ru-gold-2sp-v1",
          jobId: "job-1",
          rows: [
            {
              rowId: "r1",
              speakerKey: "speaker-1",
              startSeconds: 0,
              endSeconds: 1,
              text: "privet",
              index: 0
            }
          ],
          openRouterApiKey: "sk-or-test",
          model: "google/gemini-3-flash-preview",
          reasoningEffort: "auto"
        })
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("reasoningEffort must be default, none, minimal, low, medium, high, or xhigh");
    expect(requests).toBe(0);
  });

  it("parses optional audio cue multipart payload on the default drafting stream route", async () => {
    const form = new FormData();
    form.set(
      "payload",
      JSON.stringify({
        projectPreset: "ru-gold-2sp-v1",
        jobId: "job-1",
        rows: "bad",
        openRouterApiKey: "sk-or-test"
      })
    );
    form.set("audioTrack:audio-1", new File([new Uint8Array([1, 2, 3])], "audio.wav", { type: "audio/wav" }));

    const response = await createApp().handle(
      new Request("http://localhost/api/draft/generate/stream", {
        method: "POST",
        body: form
      })
    );
    const payload = await response.json();

    expect(response.status).toBe(400);
    expect(payload.error).toContain("rows must be a valid transcript row array");
  });

  it("rejects malformed JSON fields in multipart drafting and broker requests as 400", async () => {
    const app = createApp();
    const payloadForm = new FormData();
    payloadForm.set("payload", "{not json");
    const metaForm = new FormData();
    metaForm.set("payload", JSON.stringify({ openRouterApiKey: "sk-or-test", segment: { rowId: "r1", speakerKey: "s1", startSeconds: 0, endSeconds: 1 } }));
    metaForm.set("audioTrackMeta:t1", "{not json");
    for (const [path, body, error] of [
      ["/api/draft/generate", payloadForm, "payload must be valid JSON"],
      ["/api/broker/transcribe-segment", metaForm, "audioTrackMeta:t1 must be valid JSON"]
    ] as const) {
      const response = await app.handle(new Request(`http://localhost${path}`, { method: "POST", body }));
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect((await response.json()).error).toBe(`${error}.`);
    }
  });

  it("does not expose audio cues as a separate drafting endpoint", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/api/draft/audio-cues/stream", {
        method: "POST",
        body: new FormData()
      })
    );

    expect(response.status).toBe(404);
  });

  it("sends an unknown model to completions and surfaces its first permanent rejection", async () => {
    const requests: Array<{ url: string; model: string }> = [];
    globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
      requests.push({ url: String(url), model: JSON.parse(String(init?.body)).model });
      return new Response(JSON.stringify({ error: { code: 404, message: "No endpoints for unlisted/model" } }), {
        status: 404,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const response = await createApp().handle(
      new Request("http://localhost/api/draft/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectPreset: "ru-gold-2sp-v1",
          jobId: "job-unlisted",
          openRouterApiKey: "sk-or-test",
          model: "unlisted/model",
          rows: [{ rowId: "r1", speakerKey: "speaker-1", startSeconds: 0, endSeconds: 1, text: "Да,", index: 0 }]
        })
      })
    );
    const payload = await response.json();

    expect(response.ok).toBe(false);
    expect(payload.error).toContain("No endpoints for unlisted/model");
    expect(payload).not.toHaveProperty("draftRows");
    expect(requests).toEqual([{ url: "https://openrouter.ai/api/v1/chat/completions", model: "unlisted/model" }]);
  });

  it("starts streaming without catalog access and reports permanent rejection as an error event", async () => {
    const requests: string[] = [];
    let finishCompletion!: (response: Response) => void;
    const completion = new Promise<Response>((resolve) => {
      finishCompletion = resolve;
    });
    globalThis.fetch = (async (url: string | URL | Request) => {
      requests.push(String(url));
      return completion;
    }) as unknown as typeof fetch;

    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      const response = await createApp().handle(
        new Request("http://localhost/api/draft/generate/stream", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            projectPreset: "ru-gold-2sp-v1",
            jobId: "job-stream-rejection",
            openRouterApiKey: "sk-or-test",
            model: "unlisted/model",
            rows: [{ rowId: "r1", speakerKey: "speaker-1", startSeconds: 0, endSeconds: 1, text: "Да,", index: 0 }]
          })
        })
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toContain("text/event-stream");
      // The production nginx proxy buffers responses by default, which would hold rows back.
      expect(response.headers.get("x-accel-buffering")).toBe("no");
      reader = response.body!.getReader();
      const first = await reader.read();
      let text = new TextDecoder().decode(first.value);
      expect(text).toContain("event: started");
      expect(text).not.toContain("event: done");

      finishCompletion(new Response(JSON.stringify({ error: { code: 403, message: "Provider access denied" } }), {
        status: 403,
        headers: { "Content-Type": "application/json" }
      }));
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) {
          break;
        }
        text += new TextDecoder().decode(chunk.value);
      }

      expect(text).toContain("event: error");
      expect(text).toContain("Provider access denied");
      expect(text).not.toContain("event: row");
      expect(text).not.toContain("event: done");
      expect(requests).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    } finally {
      finishCompletion(new Response(null, { status: 403 }));
      await reader?.cancel();
    }
  });

  it("contract C-DRAFT-1: reconciles an in-flight draft session through the plain generate route without a second model call", async () => {
    let chatCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("/api/v1/chat/completions")) {
        chatCalls += 1;
        await delay(30);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ rewrittenText: "Privet." })
                }
              }
            ]
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      throw new Error(`Unexpected fetch ${target}`);
    }) as unknown as typeof fetch;

    const payload = {
      projectPreset: "ru-gold-2sp-v1",
      jobId: "job-1",
      draftSessionId: "session-1",
      rows: [
        {
          rowId: "r1",
          speakerKey: "speaker-1",
          startSeconds: 0,
          endSeconds: 1,
          text: "privet",
          index: 0
        }
      ],
      openRouterApiKey: "sk-or-test",
      model: "google/gemini-3-flash-preview"
    };

    const app = createApp();
    const streamResponse = await app.handle(
      new Request("http://localhost/api/draft/generate/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
    );
    const reader = streamResponse.body?.getReader();
    expect(streamResponse.status).toBe(200);
    expect(reader).toBeDefined();
    await reader!.read();

    const reconcileResponse = await app.handle(
      new Request("http://localhost/api/draft/generate", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      })
    );
    const reconciled = await reconcileResponse.json();
    await reader!.cancel().catch(() => {});

    expect(reconcileResponse.status).toBe(200);
    expect(reconciled.draftRows).toEqual([
      {
        rowId: "r1",
        rewrittenText: "Privet.",
        status: "rewritten",
        warnings: ["length_delta"]
      }
    ]);
    expect(chatCalls).toBe(1);
  });

  it("contract C-DRAFT-1: drafts again when a retry reuses the draftSessionId of a failed draft", async () => {
    let chatCalls = 0;
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (!target.includes("/api/v1/chat/completions")) throw new Error(`Unexpected fetch ${target}`);
      chatCalls += 1;
      if (chatCalls === 1) {
        return new Response(JSON.stringify({ error: { code: 404, message: "No endpoints for this model" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ rewrittenText: "Privet." }) } }] }));
    }) as unknown as typeof fetch;
    const payload = {
      projectPreset: "ru-gold-2sp-v1",
      jobId: "job-1",
      draftSessionId: "session-retry",
      rows: [{ rowId: "r1", speakerKey: "speaker-1", startSeconds: 0, endSeconds: 1, text: "privet", index: 0 }],
      openRouterApiKey: "sk-or-test",
      model: "google/gemini-3-flash-preview"
    };
    const app = createApp();
    const generate = () => app.handle(new Request("http://localhost/api/draft/generate", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    }));

    expect((await generate()).ok).toBe(false);
    const retry = await generate();

    expect(retry.status).toBe(200);
    expect((await retry.json()).draftRows[0]).toMatchObject({ rowId: "r1", rewrittenText: "Privet." });
    expect(chatCalls).toBe(2);
  });

  it("contract C-DRAFT-3: keeps long-running draft streams alive while waiting for rows", async () => {
    process.env.DRAFT_STREAM_KEEPALIVE_MS = "1";
    globalThis.fetch = (async (url: string | URL | Request) => {
      const target = String(url);
      if (target.includes("/api/v1/chat/completions")) {
        await delay(25);
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({ rewrittenText: "Privet." })
                }
              }
            ]
          }),
          {
            status: 200,
            headers: { "Content-Type": "application/json" }
          }
        );
      }

      throw new Error(`Unexpected fetch ${target}`);
    }) as unknown as typeof fetch;

    const response = await createApp().handle(
      new Request("http://localhost/api/draft/generate/stream", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          projectPreset: "ru-gold-2sp-v1",
          jobId: "job-keepalive",
          rows: [
            {
              rowId: "r1",
              speakerKey: "speaker-1",
              startSeconds: 0,
              endSeconds: 1,
              text: "privet",
              index: 0
            }
          ],
          openRouterApiKey: "sk-or-test",
          model: "google/gemini-3-flash-preview"
        })
      })
    );
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(text).toContain(": keepalive");
    expect(text).toContain("event: done");
  });

  it("contract C-PRIV-1: serves the dedicated gold drafting privacy page", async () => {
    const response = await createApp().handle(new Request("http://localhost/gold-drafting-privacy"));
    const html = await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("Babel Gold Drafting");
    expect(html).toContain("https://reviewgen.ovh/gold-drafting-privacy");
  });

  it("does not resolve review session IDs outside the session directory", async () => {
    const directory = mkdtempSync(join(tmpdir(), "review-sessions-"));
    const previousDirectory = config.reviewSessionsDir;
    config.reviewSessionsDir = join(directory, "sessions");
    writeFileSync(join(directory, "outside.json"), JSON.stringify({ sessionId: "outside", reviewActionId: "leak" }));
    try {
      const app = createApp();
      const read = await app.handle(new Request("http://localhost/api/review/sessions/..%2Foutside"));
      const write = await app.handle(new Request("http://localhost/api/review/sessions/..%2Foutside/comments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionComment: "overwrite" })
      }));

      expect(read.status).toBe(404);
      expect(write.status).toBe(404);
      expect(readFileSync(join(directory, "outside.json"), "utf8")).not.toContain("overwrite");
    } finally {
      config.reviewSessionsDir = previousDirectory;
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("never reads a review session file while an update is rewriting it", async () => {
    const directory = mkdtempSync(join(tmpdir(), "review-session-race-"));
    try {
      const state = { actionId: "a", actionLevel: 1, actionDecision: "", recordings: [], lintErrors: [], capturedAt: "", annotations: [{ id: "a1", content: "x" }] };
      const input = { reviewActionId: "r", original: state, current: state, prepared: {}, changes: [], cards: [], categoryFeedback: [], matchedTemplateIds: [], classifications: [] };
      const created = await createReviewSession(directory, input as unknown as Parameters<typeof createReviewSession>[1]);
      // Issued while the update holds the file: an unqueued read would race the truncate-and-refill and see
      // the old or a partial file. Asserting on the issue order, not on a large file, keeps this load-independent.
      let read: Promise<ReviewSessionRecord | null> | undefined;
      const updated = await updateReviewSession(directory, created.sessionId, (session) => {
        read = getReviewSession(directory, created.sessionId);
        return { ...session, comments: { sessionComment: "rewritten", cardComments: {} } };
      });
      const seen = await read;
      expect(seen?.updatedAt).toBe(updated.updatedAt);
      expect(seen?.comments.sessionComment).toBe("rewritten");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("deletes review session files older than the retention when a session is created", async () => {
    const directory = mkdtempSync(join(tmpdir(), "review-session-retention-"));
    try {
      const state = { actionId: "a", actionLevel: 1, actionDecision: "", recordings: [], lintErrors: [], capturedAt: "", annotations: [{ id: "a1", content: "x" }] };
      const input = { reviewActionId: "r", original: state, current: state, prepared: {}, changes: [], cards: [], categoryFeedback: [], matchedTemplateIds: [], classifications: [] } as unknown as Parameters<typeof createReviewSession>[1];
      const day = 24 * 60 * 60 * 1000;
      const age = (days: number) => new Date(Date.now() - days * day);
      const expired = await createReviewSession(directory, input);
      const recent = await createReviewSession(directory, input);
      utimesSync(join(directory, `${expired.sessionId}.json`), age(10), age(10));
      utimesSync(join(directory, `${recent.sessionId}.json`), age(2), age(2));
      writeFileSync(join(directory, "unrelated.json"), "{}");
      utimesSync(join(directory, "unrelated.json"), age(10), age(10));

      const created = await createReviewSession(directory, input, 5 * day);
      // The prune is queued behind the creation on the same lock; this read is queued after it.
      expect(await getReviewSession(directory, expired.sessionId)).toBeNull();
      expect((await getReviewSession(directory, recent.sessionId))?.sessionId).toBe(recent.sessionId);
      expect((await getReviewSession(directory, created.sessionId))?.sessionId).toBe(created.sessionId);
      expect(existsSync(join(directory, "unrelated.json"))).toBe(true);
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("contract C-HTTP-3: reports every malformed review request body as a 400 client error", async () => {
    const app = createApp();
    const session = "/api/review/sessions/00000000-0000-4000-8000-000000000000";
    const state = { actionId: "a", annotations: [], recordings: [], lintErrors: [] };
    const cases: Array<[string, unknown, string]> = [
      ["/api/review/generate", { reviewActionId: "r", original: state, current: state, babelDiff: 5 }, "babelDiff must be an object"],
      ["/api/trpc/transcriptions.submitTranscriptReviewAction", { reviewActionId: "r", original: state, current: state, inputBoxes: 5 }, "inputBoxes must be an object"],
      ["/api/review/generate", { reviewActionId: "r", original: { ...state, annotations: [null] }, current: state }, "original.annotations must be an array"],
      ["/api/review/sessions", { reviewActionId: "r", original: state, current: { ...state, annotations: [{ id: "a", content: { text: "x" }, startTimeInSeconds: 0, endTimeInSeconds: 1 }] } }, "current.annotations must be an array"],
      ["/api/trpc/transcriptions.submitTranscriptReviewAction", { reviewActionId: "r", original: { ...state, annotations: "x" }, current: state }, "original.annotations must be an array"],
      [`${session}/comments`, { sessionComment: 5 }, "sessionComment must be a string"],
      [`${session}/cards/card-1/template-match`, { templateId: " " }, "templateId must be a non-empty string"],
      [`${session}/template-suggestions/proposal-1/decision`, { decision: "maybe" }, "decision must be either approved or rejected"],
      [`${session}/finalize`, { mode: "later" }, "mode must be skip or apply"]
    ];
    for (const [path, body, error] of cases) {
      const response = await app.handle(new Request(`http://localhost${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-unit" },
        body: JSON.stringify(body)
      }));
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect((await response.json()).error).toContain(error);
    }
  });

  it("logs each interactive review session step with the session snapshot and its own metadata", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "review-session-flow-"));
    const previous = { sessionsDir: config.reviewSessionsDir, testMode: config.openRouterTestMode, templates: process.env.TEMPLATE_REGISTRY_DIR };
    config.reviewSessionsDir = join(directory, "sessions");
    config.openRouterTestMode = true;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const annotation = { id: "a1", type: "transcription", reviewActionId: "", processedRecordingId: "track", startTimeInSeconds: 0, endTimeInSeconds: 2, metadata: null };
    const state = (actionId: string, actionLevel: number, content: string) => ({
      actionId, actionLevel, actionDecision: "", recordings: [], lintErrors: [], capturedAt: "", annotations: [{ ...annotation, content }]
    });
    const app = createApp();
    const call = async (path: string, body?: unknown) => {
      const response = await app.handle(new Request(`http://localhost/api/review/sessions${path}`, body === undefined ? {} : {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-unit" },
        body: JSON.stringify(body)
      }));
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      const created = await call("", { reviewActionId: "action-2", original: state("action-1", 1, "привет мир"), current: state("action-2", 2, "Привет, мир.") });
      const sessionPath = `/${created.sessionId}`;
      const card = created.cards[0];
      const templateId = [...getTemplateRegistry().templatesById.keys()][0];
      await call(sessionPath);
      const matched = await call(`${sessionPath}/cards/${card.id}/template-match`, { templateId });
      expect(matched.cards[0]).toMatchObject({ matchedTemplateId: templateId, matchSource: "manual" });
      const cleared = await call(`${sessionPath}/cards/${card.id}/template-clear`, {});
      expect(cleared.cards[0]).toMatchObject({ matchedTemplateId: null, matchSource: "manual_cleared" });
      await call(`${sessionPath}/comments`, { sessionComment: "ok", cardComments: { [card.id]: "note" } });
      await call(`${sessionPath}/finalize`, { mode: "skip" });

      const events = logged.mock.calls.map(([line]) => JSON.parse(String(line)));
      for (const event of events) {
        expect(event).toMatchObject({ reviewActionId: "action-2", original: { actionId: "action-1" }, current: { actionId: "action-2" } });
      }
      expect(events.map(({ eventType, metadata }) => [eventType, metadata])).toEqual([
        ["review_session_created", { sessionId: created.sessionId, cardCount: created.cards.length }],
        ["review_session_opened", { sessionId: created.sessionId }],
        ["review_card_commented", { sessionId: created.sessionId, cardId: card.id, templateId, matchAction: "manual_select" }],
        ["review_card_commented", { sessionId: created.sessionId, cardId: card.id, matchAction: "manual_clear" }],
        ["review_card_commented", { sessionId: created.sessionId, commentedCardIds: [card.id], hasSessionComment: true }],
        ["interactive_session_skipped", { sessionId: created.sessionId, mode: "skip" }]
      ]);
      expect(events[1].aiReview).toEqual({ feedback: created.categoryFeedback, matchedTemplateIds: created.aiReview.matchedTemplateIds, classifications: created.aiReview.classifications });
      expect(events[2].aiReview).toBeNull();
      expect(events[5].aiReview).toEqual({ feedback: cleared.categoryFeedback, proposals: [] });
    } finally {
      logged.mockRestore();
      config.reviewSessionsDir = previous.sessionsDir;
      config.openRouterTestMode = previous.testMode;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects a decision on an unknown template suggestion without rewriting the session", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "review-session-decision-"));
    const previous = { sessionsDir: config.reviewSessionsDir, testMode: config.openRouterTestMode, templates: process.env.TEMPLATE_REGISTRY_DIR };
    config.reviewSessionsDir = join(directory, "sessions");
    config.openRouterTestMode = true;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const state = (actionId: string, actionLevel: number) => ({
      actionId, actionLevel, actionDecision: "", annotations: [], recordings: [], lintErrors: [], capturedAt: ""
    });
    try {
      const app = createApp();
      const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost/api/review/sessions${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-unit" },
        body: JSON.stringify(body)
      }));
      const created = await (await post("", { reviewActionId: "action-2", original: state("action-1", 1), current: state("action-2", 2) })).json();
      const file = join(config.reviewSessionsDir, `${created.sessionId}.json`);
      // Pin an old timestamp so any rewrite (which stamps updatedAt) is visible without waiting.
      const before = JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), updatedAt: "2000-01-01T00:00:00.000Z" });
      writeFileSync(file, before);

      const response = await post(`/${created.sessionId}/template-suggestions/missing/decision`, { decision: "approved" });
      expect(response.status).toBe(404);
      expect((await response.json()).error).toBe("Template suggestion not found.");
      expect(readFileSync(file, "utf8")).toBe(before);
    } finally {
      logged.mockRestore();
      config.reviewSessionsDir = previous.sessionsDir;
      config.openRouterTestMode = previous.testMode;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("rejects approving an update or disable suggestion whose target template does not exist", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "review-session-missing-target-"));
    const previous = { sessionsDir: config.reviewSessionsDir, pending: config.pendingTemplateProposalPath, testMode: config.openRouterTestMode, templates: process.env.TEMPLATE_REGISTRY_DIR };
    config.reviewSessionsDir = join(directory, "sessions");
    config.pendingTemplateProposalPath = join(directory, "pending.json");
    config.openRouterTestMode = true;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const state = (actionId: string, actionLevel: number) => ({
      actionId, actionLevel, actionDecision: "", annotations: [], recordings: [], lintErrors: [], capturedAt: ""
    });
    try {
      const app = createApp();
      const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost/api/review/sessions${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-unit" },
        body: JSON.stringify(body)
      }));
      const created = await (await post("", { reviewActionId: "action-2", original: state("action-1", 1), current: state("action-2", 2) })).json();
      const file = join(config.reviewSessionsDir, `${created.sessionId}.json`);
      const proposal = (proposalId: string, operation: string) => ({
        proposalId, operation, category: "Word Accuracy", targetTemplateId: "word_accuracy.missing", title: "T", description: "D",
        reportTexts: ["R"], reason: "why", sourceCardIds: ["session"], decision: "pending"
      });
      const before = JSON.stringify({
        ...JSON.parse(readFileSync(file, "utf8")),
        updatedAt: "2000-01-01T00:00:00.000Z",
        proposals: [proposal("update-1", "update_template"), proposal("disable-1", "disable_template")]
      });
      writeFileSync(file, before);
      const templatesBefore = getTemplateRegistry().registryVersion;

      for (const proposalId of ["update-1", "disable-1"]) {
        const response = await post(`/${created.sessionId}/template-suggestions/${proposalId}/decision`, { decision: "approved" });
        expect({ proposalId, status: response.status }).toEqual({ proposalId, status: 404 });
        expect((await response.json()).error).toBe("Template word_accuracy.missing not found.");
      }
      expect(readFileSync(file, "utf8")).toBe(before);
      expect(getTemplateRegistry().registryVersion).toBe(templatesBefore);
    } finally {
      logged.mockRestore();
      config.reviewSessionsDir = previous.sessionsDir;
      config.pendingTemplateProposalPath = previous.pending;
      config.openRouterTestMode = previous.testMode;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("keeps the newer template suggestion list when an older overlapping generation finishes last", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "review-session-suggestions-"));
    const previous = { sessionsDir: config.reviewSessionsDir, testMode: config.openRouterTestMode, templates: process.env.TEMPLATE_REGISTRY_DIR };
    config.reviewSessionsDir = join(directory, "sessions");
    config.openRouterTestMode = true;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const state = (actionId: string, actionLevel: number) => ({
      actionId, actionLevel, actionDecision: "", annotations: [], recordings: [], lintErrors: [], capturedAt: ""
    });
    const proposal = (title: string) => ({
      operation: "create_template", category: "Word Accuracy", title, description: "d", reportTexts: ["r"], reason: "why", sourceCardIds: ["session"]
    });
    const releases: Array<() => void> = [];
    try {
      const app = createApp();
      const post = (path: string, body: unknown) => app.handle(new Request(`http://localhost/api/review/sessions${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-unit" },
        body: JSON.stringify(body)
      }));
      const created = await (await post("", { reviewActionId: "action-2", original: state("action-1", 1), current: state("action-2", 2) })).json();
      await post(`/${created.sessionId}/comments`, { sessionComment: "needs a template" });
      config.openRouterTestMode = false;
      const titles = ["Older", "Newer"];
      globalThis.fetch = (async () => {
        const title = titles.shift()!;
        const { promise, resolve } = Promise.withResolvers<void>();
        releases.push(resolve);
        await promise;
        return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ proposals: [proposal(title)] }) } }] }));
      }) as unknown as typeof fetch;

      const older = post(`/${created.sessionId}/template-suggestions`, {});
      while (releases.length < 1) await delay(1);
      const newer = post(`/${created.sessionId}/template-suggestions`, {});
      while (releases.length < 2) await delay(1);
      releases[1]();
      expect((await newer).status).toBe(200);
      releases[0]();
      expect((await older).status).toBe(200);

      const stored = await getReviewSession(config.reviewSessionsDir, created.sessionId);
      expect(stored?.proposals.map((item) => item.title)).toEqual(["Newer"]);
    } finally {
      for (const release of releases) release();
      logged.mockRestore();
      config.reviewSessionsDir = previous.sessionsDir;
      config.openRouterTestMode = previous.testMode;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("contract C-HTTP-2: caps JSON bodies outside drafting so oversized payloads never reach the analytics log", async () => {
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "review-body-limit-"));
    const previousTemplates = process.env.TEMPLATE_REGISTRY_DIR;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const state = (actionId: string, actionLevel: number) => ({
      actionId, actionLevel, actionDecision: "", annotations: [], recordings: [], lintErrors: [], capturedAt: ""
    });
    const submission = { reviewActionId: "action-2", original: state("action-1", 1), current: state("action-2", 2) };
    const oversized = JSON.stringify({ ...submission, metadata: { padding: "x".repeat(MAX_JSON_REQUEST_BODY_BYTES) } });
    const app = createApp();
    const post = (path: string, init: RequestInit) => app.handle(new Request(`http://localhost${path}`, {
      method: "POST",
      ...init,
      headers: { "Content-Type": "application/json", ...init.headers }
    }));
    const submit = (init: RequestInit) => post("/api/trpc/transcriptions.submitTranscriptReviewAction", init);
    try {
      const buffered = await submit({ body: oversized });
      expect(buffered.status).toBe(413);
      expect((await buffered.json()).error).toContain("too large");
      // A chunked upload has no Content-Length, so the cap must hold while streaming too.
      const chunked = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(oversized));
          controller.close();
        }
      });
      expect((await submit({ body: chunked, duplex: "half" } as RequestInit)).status).toBe(413);
      expect((await submit({ body: "{}", headers: { "Content-Length": String(MAX_JSON_REQUEST_BODY_BYTES + 1) } })).status).toBe(413);
      expect(logged).not.toHaveBeenCalled();

      const accepted = await submit({ body: JSON.stringify(submission) });
      expect(accepted.status).toBe(200);
      expect(logged).toHaveBeenCalledTimes(1);
      expect((await submit({ body: "{not json" })).status).toBe(400);
      expect(await (await submit({})).json()).toEqual({ error: "Body must be an object." });

      // Drafting requests carry audio and keep the larger server-wide body cap.
      const draft = await post("/api/draft/generate", { body: JSON.stringify({ padding: "x".repeat(MAX_JSON_REQUEST_BODY_BYTES) }) });
      expect(draft.status).toBe(400);
      expect((await draft.json()).error).toContain("projectPreset");
    } finally {
      logged.mockRestore();
      if (previousTemplates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previousTemplates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("contract C-HTTP-1: every JSON route parses JSON bodies of requests served over HTTP, not only through app.handle", async () => {
    // The served parse context lacks fields app.handle provides; a parse hook reading them answered every
    // JSON request with a bare 400 in production while app.handle tests passed. Routes come from the app's own
    // route table, so a newly added body-parsing route is covered without editing this test.
    globalThis.fetch = (async () => { throw new Error("C-HTTP-1 probes must not call OpenRouter"); }) as unknown as typeof fetch;
    const directory = mkdtempSync(join(tmpdir(), "served-json-"));
    const previous = { sessionsDir: config.reviewSessionsDir, templates: process.env.TEMPLATE_REGISTRY_DIR };
    config.reviewSessionsDir = join(directory, "sessions");
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const app = createApp({ opsDataDir: join(directory, "ops") }).listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const bodyRoutes = app.routes.filter((route) => ["POST", "PUT", "PATCH", "DELETE"].includes(route.method));
      expect(bodyRoutes.map((route) => route.path)).toContain("/api/review/generate");
      const answers: Array<{ route: string; status: number; answer: unknown }> = [];
      for (const route of bodyRoutes) {
        const path = route.path.replace(/:[^/]+/g, "contract-probe").replace(/\*/g, "contract-probe");
        const response = await originalFetch(`http://127.0.0.1:${app.server!.port}${path}`, {
          method: route.method, headers: { "Content-Type": "application/json" }, body: "{}"
        });
        const text = await response.text();
        let answer: unknown;
        try { answer = JSON.parse(text); } catch { answer = `non-JSON: ${text.slice(0, 80)}`; }
        answers.push({ route: `${route.method} ${route.path}`, status: response.status, answer });
      }
      // A route that parsed the body answers from its handler with JSON; a failed parse is Elysia's bare
      // non-JSON 400. Routes may still reject the empty probe body, but only with their own `{ error }` message.
      const parseFailures = answers.filter(({ status, answer }) =>
        typeof answer !== "object" || answer === null
        || (status === 400 && !("error" in answer && typeof answer.error === "string" && answer.error.length > 0)));
      expect(parseFailures).toEqual([]);
      expect(answers.find(({ route }) => route === "POST /api/review/generate"))
        .toEqual({ route: "POST /api/review/generate", status: 400, answer: { error: "reviewActionId is required." } });
    } finally {
      app.stop();
      config.reviewSessionsDir = previous.sessionsDir;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("contract C-TEXT-1: reads numeric segment content as its digits and missing content as empty text", async () => {
    // Babel delivers digit-only segment text as a JSON number (`content: 11`) and may omit an empty segment's text.
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const directory = mkdtempSync(join(tmpdir(), "segment-text-"));
    const previousTemplates = process.env.TEMPLATE_REGISTRY_DIR;
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    resetTemplateRegistryCache();
    const segment = (id: string, start: number, content: unknown) => ({
      id, type: "TRANSCRIPTION", processedRecordingId: "track", startTimeInSeconds: start, endTimeInSeconds: start + 1,
      ...(content === undefined ? {} : { content })
    });
    const state = (actionId: string, actionLevel: number, second: unknown) => ({
      actionId, actionLevel, actionDecision: "", recordings: [], lintErrors: [], capturedAt: "",
      annotations: [segment("a1", 0, 11), segment("a2", 1, second)]
    });
    const app = createApp({ opsDataDir: join(directory, "ops") }).listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const response = await originalFetch(`http://127.0.0.1:${app.server!.port}/api/trpc/transcriptions.submitTranscriptReviewAction`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reviewActionId: "action-2", original: state("action-1", 1, "hello"), current: state("action-2", 2, undefined) })
      });
      expect(response.status).toBe(200);
      const entry = logged.mock.calls.map(([line]) => JSON.parse(String(line))).find((item) => item.logType === "review_analytics");
      expect(entry.originalText).toBe("11\nhello");
      expect(entry.currentText).toBe("11");
      expect(entry.original.annotations.map((item: { content: unknown }) => item.content)).toEqual(["11", "hello"]);
      expect(entry.current.annotations.map((item: { content: unknown }) => item.content)).toEqual(["11", ""]);
    } finally {
      app.stop();
      logged.mockRestore();
      if (previousTemplates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previousTemplates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
