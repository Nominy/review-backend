import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../app";
import { config } from "../../config";
import { resetTemplateRegistryCache } from "./template-registry";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

/** A Babel-shaped L1 -> L2 review pair; `content` of segment a2 is whatever Babel delivered. */
function babelReview(content: unknown) {
  const original = crypto.randomUUID();
  const current = crypto.randomUUID();
  const recording = crypto.randomUUID();
  const annotation = (id: string, text: unknown, start: number, end: number) => ({
    id, ...(text === undefined ? {} : { content: text }), processedRecordingId: recording,
    startTimeInSeconds: start, endTimeInSeconds: end, type: "TRANSCRIPTION", speaker: "Speaker 1"
  });
  const state = (actionId: string, actionLevel: number, first: string) => ({
    actionId, actionLevel, actionDecision: "", lintErrors: [], capturedAt: new Date().toISOString(),
    recordings: [{ id: recording }],
    annotations: [annotation("a1", first, 0, 1.5), annotation("a2", content, 1.5, 2.2)]
  });
  return { reviewActionId: current, original: state(original, 1, "hello there"), current: state(current, 2, "Hello there.") };
}

describe("Babel segment content over served HTTP", () => {
  it("contract C-TEXT-1: review generate and grade take numeric (11 -> \"11\") and missing (\"\") segment content as text and reach OpenRouter", async () => {
    const directory = mkdtempSync(join(tmpdir(), "numeric-content-"));
    const previous = { templates: process.env.TEMPLATE_REGISTRY_DIR, testMode: config.openRouterTestMode, sessions: config.reviewSessionsDir };
    process.env.TEMPLATE_REGISTRY_DIR = join(directory, "templates");
    config.reviewSessionsDir = join(directory, "sessions");
    config.openRouterTestMode = false;
    resetTemplateRegistryCache();
    const logged = spyOn(console, "log").mockImplementation(() => {});
    const upstreamBodies: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      if (!String(input).startsWith("https://openrouter.ai/")) return originalFetch(input, init);
      upstreamBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ error: { message: "No auth credentials found", code: 401 } }), { status: 401 });
    }) as typeof fetch;
    const app = createApp({ opsDataDir: join(directory, "ops") }).listen({ port: 0, hostname: "127.0.0.1" });
    try {
      for (const content of [11, undefined, null]) {
        for (const path of ["/api/review/generate", "/api/review/grade"]) {
          const before = upstreamBodies.length;
          const response = await originalFetch(`http://127.0.0.1:${app.server!.port}${path}`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-v1-invalid-test-key" },
            body: JSON.stringify(babelReview(content))
          });
          const payload = await response.json();
          expect({ path, content, status: response.status }).toEqual({ path, content, status: path.endsWith("grade") ? 502 : 500 });
          expect(payload.error).toContain("HTTP 401");
          expect(upstreamBodies.length).toBeGreaterThan(before);
        }
      }
      // Non-text content is still malformed.
      const rejected = await originalFetch(`http://127.0.0.1:${app.server!.port}/api/review/grade`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-OpenRouter-Key": "sk-or-v1-invalid-test-key" },
        body: JSON.stringify(babelReview({ text: "11" }))
      });
      expect(rejected.status).toBe(400);
    } finally {
      app.stop();
      logged.mockRestore();
      config.openRouterTestMode = previous.testMode;
      config.reviewSessionsDir = previous.sessions;
      if (previous.templates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR;
      else process.env.TEMPLATE_REGISTRY_DIR = previous.templates;
      resetTemplateRegistryCache();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
