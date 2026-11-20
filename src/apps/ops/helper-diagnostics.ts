import { readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { readJsonFileSync, writeFileAtomicSync } from "../../shared/file-store";
import { badRequest, isObject } from "../../shared/http";

export const HELPER_DIAGNOSTICS_PATH = "/api/helper/diagnostics";
export const HELPER_DIAGNOSTICS_SCHEMA = "babel-helper-diagnostics-v1";
export const HELPER_DIAGNOSTICS_MAX_BYTES = 8 * 1024;
/**
 * Helper posts from its service worker without a host permission for this server, so the request is
 * cross-origin from the extension; the dashboard origin covers page-context senders. Only the Helper routes
 * (this one and the appeal route) allow them.
 */
export const HELPER_DIAGNOSTICS_ORIGINS: readonly string[] = [
  "https://dashboard.babel.audio",
  "chrome-extension://dldjgploldmldipplklepcpjdjhehald"
];
const DAILY_SCHEMA = "babel-helper-diagnostics-daily-v1";
const SUMMARY_SCHEMA = "babel-helper-diagnostics-summary-v1";
const VERSION = /^\d{1,6}(?:\.\d{1,6}){1,3}$/;
const CHECK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const REASON = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/;
const MAX_CHECKS = 32;
const RATE_LIMIT_WINDOW_MS = 10 * 60_000;
const RATE_LIMIT_REPORTS = 20;
const PRUNE_INTERVAL_MS = 60 * 60_000;
const DAY_MS = 86_400_000;
const MAX_SUMMARY_DAYS = 92;

export type HelperDiagnosticsCheck = { id: string; status: "failed" | "warning"; reason: string };
export type HelperDiagnosticsReport = {
  helperVersion: string;
  goldVersion: string | null;
  browserMajor: number | null;
  checks: HelperDiagnosticsCheck[];
};
type ReportCount = { helperVersion: string; goldVersion: string | null; browserMajor: number | null; count: number };
type CheckCount = HelperDiagnosticsCheck & { helperVersion: string; count: number };
type DailyFile = { schema: typeof DAILY_SCHEMA; day: string; reports: ReportCount[]; checks: CheckCount[] };

/**
 * The documented fields of a report, validated; every other field (at any level) is dropped unread, so
 * nothing but these short version numbers and machine codes can be stored.
 */
export function parseHelperDiagnosticsReport(body: unknown): HelperDiagnosticsReport {
  if (!isObject(body) || body.schema !== HELPER_DIAGNOSTICS_SCHEMA) {
    throw badRequest(`schema must be "${HELPER_DIAGNOSTICS_SCHEMA}".`);
  }
  if (typeof body.helperVersion !== "string" || !VERSION.test(body.helperVersion)) {
    throw badRequest("helperVersion must be a dotted version number.");
  }
  const goldVersion = body.goldVersion ?? null;
  if (goldVersion !== null && (typeof goldVersion !== "string" || !VERSION.test(goldVersion))) {
    throw badRequest("goldVersion must be a dotted version number or null.");
  }
  const browserMajor = body.browserMajor ?? null;
  if (browserMajor !== null && (!Number.isInteger(browserMajor) || (browserMajor as number) < 1 || (browserMajor as number) > 999)) {
    throw badRequest("browserMajor must be an integer from 1 to 999 or null.");
  }
  if (!Array.isArray(body.checks) || !body.checks.length || body.checks.length > MAX_CHECKS) {
    throw badRequest(`checks must list 1 to ${MAX_CHECKS} startup checks.`);
  }
  const checks = new Map<string, HelperDiagnosticsCheck>();
  for (const check of body.checks) {
    if (!isObject(check) || typeof check.id !== "string" || !CHECK_ID.test(check.id)
      || (check.status !== "failed" && check.status !== "warning")
      || typeof check.reason !== "string" || !REASON.test(check.reason)) {
      throw badRequest("Each check needs an id, a status of failed or warning, and a reason code (at most 80 characters).");
    }
    // A check repeated within one report counts once.
    checks.set(`${check.id}\n${check.status}\n${check.reason}`, { id: check.id, status: check.status, reason: check.reason });
  }
  return { helperVersion: body.helperVersion, goldVersion: goldVersion as string | null, browserMajor: browserMajor as number | null, checks: [...checks.values()] };
}

/** Dotted versions compared numerically per component (1.0.320 > 1.0.99). */
export function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return delta;
  }
  return 0;
}

function dayKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Fixed-window per-IP limit. Addresses live only in this map, for at most one window; they are never written. */
export class ReportRateLimiter {
  private readonly windows = new Map<string, { start: number; count: number }>();

  constructor(private readonly limit = RATE_LIMIT_REPORTS, private readonly windowMs = RATE_LIMIT_WINDOW_MS) {}

  /** Seconds until `ip` may report again, or 0 when this report is admitted. */
  retryAfter(ip: string, now: number): number {
    if (this.windows.size > 10_000) {
      for (const [key, window] of this.windows) if (now - window.start >= this.windowMs) this.windows.delete(key);
    }
    let window = this.windows.get(ip);
    if (!window || now - window.start >= this.windowMs) {
      window = { start: now, count: 0 };
      this.windows.set(ip, window);
    }
    if (window.count >= this.limit) return Math.max(1, Math.ceil((window.start + this.windowMs - now) / 1000));
    window.count++;
    return 0;
  }
}

/** Daily aggregate counts in `<dataDir>/helper-diagnostics/YYYY-MM-DD.json`, deleted after `retentionDays`. */
export class HelperDiagnosticsStore {
  private readonly directory: string;
  private lastPruneAt = -Infinity;

  constructor(dataDir: string, private readonly retentionDays: number, private readonly now: () => number = Date.now) {
    this.directory = join(dataDir, "helper-diagnostics");
  }

  private readDay(day: string): DailyFile {
    const empty: DailyFile = { schema: DAILY_SCHEMA, day, reports: [], checks: [] };
    const parsed = readJsonFileSync(join(this.directory, `${day}.json`), empty);
    if (!isObject(parsed) || parsed.schema !== DAILY_SCHEMA || !Array.isArray(parsed.reports) || !Array.isArray(parsed.checks)) {
      return empty;
    }
    return parsed as DailyFile;
  }

  record(report: HelperDiagnosticsReport): void {
    const now = this.now();
    const day = dayKey(now);
    const file = this.readDay(day);
    const reportCount = file.reports.find((entry) => entry.helperVersion === report.helperVersion
      && entry.goldVersion === report.goldVersion && entry.browserMajor === report.browserMajor);
    if (reportCount) reportCount.count++;
    else file.reports.push({ helperVersion: report.helperVersion, goldVersion: report.goldVersion, browserMajor: report.browserMajor, count: 1 });
    for (const check of report.checks) {
      const checkCount = file.checks.find((entry) => entry.helperVersion === report.helperVersion
        && entry.id === check.id && entry.status === check.status && entry.reason === check.reason);
      if (checkCount) checkCount.count++;
      else file.checks.push({ helperVersion: report.helperVersion, ...check, count: 1 });
    }
    writeFileAtomicSync(join(this.directory, `${day}.json`), `${JSON.stringify(file, null, 2)}\n`);
    if (now - this.lastPruneAt >= PRUNE_INTERVAL_MS) {
      this.lastPruneAt = now;
      this.prune(now);
    }
  }

  /** Deletes daily files older than the retention period. */
  prune(now = this.now()): void {
    const oldestKept = dayKey(now - (this.retentionDays - 1) * DAY_MS);
    let names: string[];
    try {
      names = readdirSync(this.directory);
    } catch {
      return;
    }
    for (const name of names) {
      const match = /^(\d{4}-\d{2}-\d{2})\.json$/.exec(name);
      if (match && match[1] < oldestKept) unlinkSync(join(this.directory, name));
    }
  }

  /** Counts summed over the UTC days from `since` through today (at most 92 days). */
  summary(since: number) {
    const now = this.now();
    const first = Math.max(since, now - (MAX_SUMMARY_DAYS - 1) * DAY_MS);
    const reports = new Map<string, ReportCount>();
    const checks = new Map<string, CheckCount>();
    const days: { day: string; reports: number }[] = [];
    for (let ms = Date.parse(`${dayKey(first)}T00:00:00Z`); dayKey(ms) <= dayKey(now); ms += DAY_MS) {
      const file = this.readDay(dayKey(ms));
      let total = 0;
      for (const entry of file.reports) {
        const key = `${entry.helperVersion}\n${entry.goldVersion}\n${entry.browserMajor}`;
        const sum = reports.get(key) ?? { ...entry, count: 0 };
        sum.count += entry.count;
        reports.set(key, sum);
        total += entry.count;
      }
      for (const entry of file.checks) {
        const key = `${entry.helperVersion}\n${entry.id}\n${entry.status}\n${entry.reason}`;
        const sum = checks.get(key) ?? { ...entry, count: 0 };
        sum.count += entry.count;
        checks.set(key, sum);
      }
      if (total) days.push({ day: dayKey(ms), reports: total });
    }
    const versions = [...new Set([...reports.values()].map((entry) => entry.helperVersion))].sort(compareVersions);
    return {
      schema: SUMMARY_SCHEMA,
      since: dayKey(first),
      until: dayKey(now),
      latestHelperVersion: versions.at(-1) ?? null,
      days,
      reports: [...reports.values()].sort((a, b) => compareVersions(b.helperVersion, a.helperVersion) || b.count - a.count),
      checks: [...checks.values()].sort((a, b) => compareVersions(b.helperVersion, a.helperVersion) || b.count - a.count)
    };
  }
}
