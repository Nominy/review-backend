import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type CreatedApp } from "../../app";
import { config } from "../../config";
import { HelperDiagnosticsStore, parseHelperDiagnosticsReport } from "./helper-diagnostics";

const EXTENSION_ORIGIN = "chrome-extension://dldjgploldmldipplklepcpjdjhehald";
const TOKEN = "test-ops-token-0123456789";
let directory: string;
let server: CreatedApp;
let base: string;

function report(overrides: Record<string, unknown> = {}) {
  return {
    schema: "babel-helper-diagnostics-v1",
    helperVersion: "1.0.320",
    goldVersion: "0.4.5",
    browserMajor: 142,
    checks: [{ id: "segment-content-text", status: "failed", reason: "content-number" }],
    ...overrides
  };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return fetch(`${base}/api/helper/diagnostics`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: EXTENSION_ORIGIN, "X-Forwarded-For": `198.51.100.${Math.floor(Math.random() * 250)}`, ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "helper-diagnostics-"));
  server = createApp({ opsDataDir: directory, opsWatchToken: TOKEN }).listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.server!.port}`;
});

afterEach(() => {
  server.stop();
  rmSync(directory, { recursive: true, force: true });
});

describe("Helper diagnostics over served HTTP", () => {
  it("contract C-DIAG-1: stores only the documented fields as daily counts per helperVersion/check/reason and answers 204", async () => {
    const accepted = await post(report({
      taskId: "secret-task", url: "https://dashboard.babel.audio/task/1", userName: "someone",
      checks: [{ id: "segment-content-text", status: "failed", reason: "content-number", text: "transcript words" }]
    }));
    expect(accepted.status).toBe(204);
    expect(await accepted.text()).toBe("");
    expect((await post(report({ goldVersion: null, browserMajor: null }))).status).toBe(204);
    expect((await post(report({ helperVersion: "1.0.319", checks: [{ id: "esc-pause", status: "warning", reason: "listener-missing" }] }))).status).toBe(204);

    const files = readdirSync(join(directory, "helper-diagnostics"));
    expect(files).toEqual([`${new Date().toISOString().slice(0, 10)}.json`]);
    const stored = readFileSync(join(directory, "helper-diagnostics", files[0]), "utf8");
    for (const leaked of ["secret-task", "dashboard.babel.audio", "someone", "transcript words", "198.51.100"]) {
      expect(stored).not.toContain(leaked);
    }
    const daily = JSON.parse(stored);
    expect(daily.checks).toEqual([
      { helperVersion: "1.0.320", id: "segment-content-text", status: "failed", reason: "content-number", count: 2 },
      { helperVersion: "1.0.319", id: "esc-pause", status: "warning", reason: "listener-missing", count: 1 }
    ]);
    expect(daily.reports).toEqual([
      { helperVersion: "1.0.320", goldVersion: "0.4.5", browserMajor: 142, count: 1 },
      { helperVersion: "1.0.320", goldVersion: null, browserMajor: null, count: 1 },
      { helperVersion: "1.0.319", goldVersion: "0.4.5", browserMajor: 142, count: 1 }
    ]);
  });

  it("contract C-DIAG-2: the summary needs the OPS_WATCH_TOKEN bearer and sums days since `since`", async () => {
    expect((await post(report())).status).toBe(204);
    expect((await post(report({ helperVersion: "1.0.99" }))).status).toBe(204);
    const summary = (headers: Record<string, string>, query = "") =>
      fetch(`${base}/api/helper/diagnostics/summary${query}`, { headers });
    expect((await summary({})).status).toBe(401);
    expect((await summary({ Authorization: "Bearer wrong" })).status).toBe(401);
    expect((await summary({ Authorization: `Bearer ${TOKEN}` }, "?since=yesterday-ish")).status).toBe(400);
    const response = await summary({ Authorization: `Bearer ${TOKEN}` }, `?since=${new Date(Date.now() - 86_400_000).toISOString()}`);
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.latestHelperVersion).toBe("1.0.320");
    expect(body.checks).toEqual([
      { helperVersion: "1.0.320", id: "segment-content-text", status: "failed", reason: "content-number", count: 1 },
      { helperVersion: "1.0.99", id: "segment-content-text", status: "failed", reason: "content-number", count: 1 }
    ]);

    const unconfigured = createApp({ opsDataDir: directory, opsWatchToken: "" }).listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const response = await fetch(`http://127.0.0.1:${unconfigured.server!.port}/api/helper/diagnostics/summary`, { headers: { Authorization: "Bearer " } });
      expect(response.status).toBe(503);
    } finally {
      unconfigured.stop();
    }
  });

  it("contract C-DIAG-3: answers the Helper extension origin's preflight and POST, on this route only", async () => {
    const preflight = await fetch(`${base}/api/helper/diagnostics`, {
      method: "OPTIONS",
      headers: { Origin: EXTENSION_ORIGIN, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
    expect(preflight.headers.get("access-control-allow-methods")).toBe("POST");
    expect(preflight.headers.get("access-control-allow-headers")?.toLowerCase()).toContain("content-type");
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();

    const dashboard = await fetch(`${base}/api/helper/diagnostics`, {
      method: "OPTIONS", headers: { Origin: "https://dashboard.babel.audio", "Access-Control-Request-Method": "POST" }
    });
    expect(dashboard.headers.get("access-control-allow-origin")).toBe("https://dashboard.babel.audio");
    const stranger = await fetch(`${base}/api/helper/diagnostics`, {
      method: "OPTIONS", headers: { Origin: "https://evil.example", "Access-Control-Request-Method": "POST" }
    });
    expect(stranger.headers.get("access-control-allow-origin")).toBeNull();

    const posted = await post(report());
    expect(posted.status).toBe(204);
    expect(posted.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);

    // Other routes keep the app-wide CORS list (production: the dashboard only), which never names the extension.
    const previousCors = config.corsOrigin;
    config.corsOrigin = ["https://dashboard.babel.audio"];
    const restricted = createApp({ opsDataDir: directory, opsWatchToken: TOKEN }).listen({ port: 0, hostname: "127.0.0.1" });
    try {
      const other = await fetch(`http://127.0.0.1:${restricted.server!.port}/api/review/generate`, {
        method: "OPTIONS", headers: { Origin: EXTENSION_ORIGIN, "Access-Control-Request-Method": "POST" }
      });
      expect(other.headers.get("access-control-allow-origin")).toBeNull();
    } finally {
      restricted.stop();
      config.corsOrigin = previousCors;
    }
  });

  it("contract C-DIAG-4: rejects malformed, free-text, oversized and flooding reports", async () => {
    const bad = [
      report({ schema: "other" }),
      report({ helperVersion: "latest" }),
      report({ goldVersion: "https://example.com" }),
      report({ browserMajor: 142.5 }),
      report({ checks: [] }),
      report({ checks: Array.from({ length: 33 }, (_, i) => ({ id: `c${i}`, status: "failed", reason: "x" })) }),
      report({ checks: [{ id: "c", status: "ok", reason: "x" }] }),
      report({ checks: [{ id: "c", status: "failed", reason: "the task https://dashboard.babel.audio/x failed" }] }),
      report({ checks: [{ id: "c", status: "failed", reason: "r".repeat(81) }] })
    ];
    for (const body of bad) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toBeString();
    }
    expect((await post("{not json")).status).toBe(400);
    const oversized = await post(report({ padding: "x".repeat(8 * 1024) }));
    expect(oversized.status).toBe(413);
    expect(existsSync(join(directory, "helper-diagnostics"))).toBe(false);

    const ip = { "X-Forwarded-For": "203.0.113.9" };
    for (let i = 0; i < 20; i++) expect((await post(report(), ip)).status).toBe(204);
    const limited = await post(report(), ip);
    expect(limited.status).toBe(429);
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await post(report(), { "X-Forwarded-For": "203.0.113.10" })).status).toBe(204);
  });

  it("contract C-DIAG-5: deletes daily aggregates older than the retention period", () => {
    const now = Date.parse("2026-11-02T12:00:00Z");
    const folder = join(directory, "helper-diagnostics");
    mkdirSync(folder, { recursive: true });
    for (const day of ["2026-08-04", "2026-08-05", "2026-11-01"]) writeFileSync(join(folder, `${day}.json`), "{}");
    const store = new HelperDiagnosticsStore(directory, 90, () => now);
    store.record(parseHelperDiagnosticsReport(report()));
    expect(readdirSync(folder).sort()).toEqual(["2026-08-05.json", "2026-11-01.json", "2026-11-02.json"]);
  });
});
