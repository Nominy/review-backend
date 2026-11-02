import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../app";
import { RouteStats } from "./route-stats";

const TOKEN = "test-ops-token-0123456789";
const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function tempDir(): string {
  const directory = mkdtempSync(join(tmpdir(), "route-stats-"));
  directories.push(directory);
  return directory;
}

describe("route health counters over served HTTP", () => {
  it("contract C-OPS-1: counts served responses per route+status, flags framework-answered (bare) ones and keeps smoke apart", async () => {
    const app = createApp({ opsDataDir: tempDir(), opsWatchToken: TOKEN }).listen({ port: 0, hostname: "127.0.0.1" });
    const base = `http://127.0.0.1:${app.server!.port}`;
    const postJson = (path: string, body: string, headers: Record<string, string> = {}) =>
      fetch(`${base}${path}`, { method: "POST", headers: { "Content-Type": "application/json", ...headers }, body });
    try {
      expect((await postJson("/api/review/generate", "{}")).status).toBe(400);
      expect((await postJson("/api/review/generate", "{not json")).status).toBe(400);
      expect((await postJson("/api/review/generate", "{}", { "X-Babel-Prod-Smoke": "1" })).status).toBe(400);
      expect((await fetch(`${base}/health`)).status).toBe(200);
      expect((await fetch(`${base}/no-such-route`)).status).toBe(404);

      expect((await fetch(`${base}/api/ops/stats`)).status).toBe(401);
      const response = await fetch(`${base}/api/ops/stats?hours=2`, { headers: { Authorization: `Bearer ${TOKEN}` } });
      expect(response.status).toBe(200);
      const stats = await response.json();
      expect(stats.uptimeSeconds).toBeGreaterThanOrEqual(0);
      expect(stats.sinceStart).toEqual([
        { method: "GET", route: "(unmatched)", status: 404, count: 1, bare: 1, smoke: 0 },
        { method: "GET", route: "/api/ops/stats", status: 401, count: 1, bare: 0, smoke: 0 },
        { method: "POST", route: "/api/review/generate", status: 400, count: 2, bare: 1, smoke: 1 },
        { method: "GET", route: "/health", status: 200, count: 1, bare: 0, smoke: 0 }
      ]);
      expect(stats.hourly[0].hour).toBe(new Date().toISOString().slice(0, 13));
      expect(stats.hourly[0].routes).toEqual(stats.sinceStart);
    } finally {
      app.stop();
    }
  });

  it("contract C-OPS-1: hourly counters persist across restarts and mark the hours the process was up", () => {
    const directory = tempDir();
    let now = Date.parse("2026-11-02T10:15:00Z");
    const first = new RouteStats(directory, () => now);
    first.record("POST", "/api/review/grade", 200, { bare: false, smoke: false });
    first.flush();
    now = Date.parse("2026-11-02T12:05:00Z");
    const second = new RouteStats(directory, () => now);
    second.record("POST", "/api/review/grade", 502, { bare: false, smoke: false });
    second.flush();
    second.record("POST", "/api/review/grade", 200, { bare: false, smoke: false });

    const snapshot = second.snapshot(3);
    expect(snapshot.historyStart).toBe("2026-11-02T10");
    expect(snapshot.hourly).toEqual([
      { hour: "2026-11-02T12", routes: [
        { method: "POST", route: "/api/review/grade", status: 200, count: 1, bare: 0, smoke: 0 },
        { method: "POST", route: "/api/review/grade", status: 502, count: 1, bare: 0, smoke: 0 }
      ] },
      { hour: "2026-11-02T10", routes: [{ method: "POST", route: "/api/review/grade", status: 200, count: 1, bare: 0, smoke: 0 }] }
    ]);
    const persisted = JSON.parse(readFileSync(join(directory, "route-stats-hourly.json"), "utf8"));
    expect(Object.keys(persisted.hours).sort()).toEqual(["2026-11-02T10", "2026-11-02T12"]);
  });
});
