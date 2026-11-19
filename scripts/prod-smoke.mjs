#!/usr/bin/env node
// Production smoke for the review backend: real requests over the public URL, shaped like Babel's.
//
//   node scripts/prod-smoke.mjs [--base https://reviewgen.ovh] [--expect-commit <sha>] [--wait-seconds 90]
//
// Checks: /health (and its build commit when --expect-commit is given; polled until it matches or the wait
// ends), the Community feed and loading tips, review generate + grade with a Babel-shaped body that includes a JSON-number
// segment content and a fake OpenRouter key (must reach OpenRouter's auth rejection, never a 400), draft
// generate validation, and the Helper diagnostics preflight + POST from the extension origin.
// Every request carries X-Babel-Prod-Smoke: 1, so the backend's route counters keep smoke traffic apart.
// Exit 0 when every check passes, 1 otherwise. Writes a Markdown table to $GITHUB_STEP_SUMMARY when set.
import { appendFileSync } from "node:fs";

const args = process.argv.slice(2);
function option(name, fallback) {
  const index = args.indexOf(`--${name}`);
  return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}
const base = option("base", process.env.SMOKE_BASE_URL || "https://reviewgen.ovh").replace(/\/+$/, "");
const expectCommit = option("expect-commit", process.env.EXPECT_COMMIT || "");
const waitSeconds = Number(option("wait-seconds", "90"));
const REQUEST_TIMEOUT_MS = 30_000;
const EXTENSION_ORIGIN = "chrome-extension://dldjgploldmldipplklepcpjdjhehald";
const SMOKE_HEADERS = { "X-Babel-Prod-Smoke": "1", "User-Agent": "babel-prod-smoke/1" };
// An OpenRouter-shaped key OpenRouter rejects with 401; the routes must get that far.
const FAKE_KEY = "sk-or-v1-0000000000000000000000000000000000000000000000000000000000000000";

const results = [];

async function request(path, init = {}) {
  const started = Date.now();
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { ...SMOKE_HEADERS, ...init.headers },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "manual"
  });
  const text = await response.text();
  let json;
  try {
    json = text ? JSON.parse(text) : undefined;
  } catch {
    json = undefined;
  }
  return { status: response.status, headers: response.headers, text, json, ms: Date.now() - started };
}

async function check(name, run) {
  const started = Date.now();
  try {
    const detail = await run();
    results.push({ name, ok: true, detail: detail ?? "", ms: Date.now() - started });
    console.log(`PASS ${name} (${Date.now() - started} ms)${detail ? `: ${detail}` : ""}`);
  } catch (error) {
    results.push({ name, ok: false, detail: error.message, ms: Date.now() - started });
    console.log(`FAIL ${name} (${Date.now() - started} ms): ${error.message}`);
  }
}

function expect(condition, message) {
  if (!condition) throw new Error(message);
}

function describe(response) {
  return `HTTP ${response.status} ${response.text.slice(0, 200).replace(/\s+/g, " ")}`;
}

/** A Babel-shaped L1 -> L2 review: segment a2 is digit-only text, which Babel delivers as a JSON number. */
function babelReview() {
  const original = crypto.randomUUID();
  const current = crypto.randomUUID();
  const recording = crypto.randomUUID();
  const annotation = (id, content, start, end) => ({
    id, content, processedRecordingId: recording, startTimeInSeconds: start, endTimeInSeconds: end,
    type: "TRANSCRIPTION", speaker: "Speaker 1"
  });
  const state = (actionId, actionLevel, first) => ({
    actionId, actionLevel, actionDecision: "", lintErrors: [], capturedAt: new Date().toISOString(),
    recordings: [{ id: recording }],
    annotations: [annotation(crypto.randomUUID(), first, 0, 1.6), annotation("a2", 11, 1.6, 2.4)]
  });
  const review = { reviewActionId: current, original: state(original, 1, "so we went there"), current: state(current, 2, "So we went there.") };
  review.current.annotations[0].id = review.original.annotations[0].id;
  return review;
}

async function reachesOpenRouterAuth(path) {
  const response = await request(path, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-OpenRouter-Key": FAKE_KEY },
    body: JSON.stringify(babelReview())
  });
  expect(response.status !== 400, `answered 400 to a valid Babel-shaped body: ${describe(response)}`);
  expect(response.json && typeof response.json.error === "string", `no JSON error body: ${describe(response)}`);
  expect(/OpenRouter/.test(response.json.error) && /\b401\b/.test(response.json.error),
    `did not reach OpenRouter's auth rejection: ${describe(response)}`);
  return `HTTP ${response.status} (OpenRouter 401 as expected, ${response.ms} ms)`;
}

await check("health", async () => {
  const deadline = Date.now() + waitSeconds * 1000;
  for (;;) {
    let response;
    try {
      response = await request("/health");
    } catch (error) {
      response = { status: 0, text: String(error.message), json: undefined };
    }
    const commit = response.json?.build?.commit;
    if (response.status === 200 && response.json?.ok === true && (!expectCommit || commit === expectCommit)) {
      return `commit ${commit}`;
    }
    if (Date.now() >= deadline) {
      throw new Error(expectCommit && response.status === 200
        ? `serving commit ${commit}, expected ${expectCommit}`
        : `unhealthy: ${describe(response)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
});

await check("community feed", async () => {
  const response = await request("/community/feed.json", { headers: { Origin: "https://dashboard.babel.audio" } });
  expect(response.status === 200 && response.json && typeof response.json === "object", `feed: ${describe(response)}`);
  return `HTTP 200, ${response.text.length} bytes`;
});

await check("loading tips", async () => {
  const response = await request("/community/loading-tips.json", { headers: { Origin: "https://dashboard.babel.audio" } });
  expect(response.status === 200 && response.json?.schema === "babel-loading-tips-v1"
    && Array.isArray(response.json.tips) && response.json.tips.length > 0, `loading tips: ${describe(response)}`);
  return `HTTP 200, ${response.json.tips.length} tips`;
});

await check("review generate (numeric content, fake key)", () => reachesOpenRouterAuth("/api/review/generate"));
await check("review grade (numeric content, fake key)", () => reachesOpenRouterAuth("/api/review/grade"));

await check("draft generate validation", async () => {
  const response = await request("/api/draft/generate", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ rows: [] })
  });
  expect(response.status === 400 && typeof response.json?.error === "string" && /projectPreset/.test(response.json.error),
    `expected the route's projectPreset validation error: ${describe(response)}`);
  return `HTTP 400 "${response.json.error}"`;
});

await check("helper diagnostics preflight + POST (extension origin)", async () => {
  const preflight = await request("/api/helper/diagnostics", {
    method: "OPTIONS",
    headers: { Origin: EXTENSION_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
  });
  expect(preflight.status === 204 && preflight.headers.get("access-control-allow-origin") === EXTENSION_ORIGIN,
    `preflight: HTTP ${preflight.status}, allow-origin ${preflight.headers.get("access-control-allow-origin")}`);
  // Version 0.0.0 marks smoke reports; it never becomes the "latest Helper version" the watch inspects.
  const posted = await request("/api/helper/diagnostics", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: EXTENSION_ORIGIN },
    body: JSON.stringify({
      schema: "babel-helper-diagnostics-v1", helperVersion: "0.0.0", goldVersion: null, browserMajor: null,
      checks: [{ id: "prod-smoke", status: "warning", reason: "smoke" }]
    })
  });
  expect(posted.status === 204 && posted.headers.get("access-control-allow-origin") === EXTENSION_ORIGIN,
    `POST: ${describe(posted)}, allow-origin ${posted.headers.get("access-control-allow-origin")}`);
  return "preflight 204, POST 204";
});

const failed = results.filter((result) => !result.ok);
console.log(`${failed.length ? "FAILED" : "PASSED"}: ${results.length - failed.length}/${results.length} checks against ${base}`);
if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = results.map((r) => `| ${r.ok ? "✅" : "❌"} | ${r.name} | ${r.ms} ms | ${String(r.detail).replace(/\|/g, "\\|")} |`);
  appendFileSync(process.env.GITHUB_STEP_SUMMARY,
    [`### Production smoke: ${base}`, "", "| | Check | Time | Detail |", "|---|---|---|---|", ...rows, ""].join("\n") + "\n");
}
process.exitCode = failed.length ? 1 : 0;
