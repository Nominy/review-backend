import { join } from "node:path";
import { readJsonFileSync, writeFileAtomicSync } from "../../shared/file-store";
import { isObject } from "../../shared/http";

export const ROUTE_STATS_SCHEMA = "babel-route-stats-v1";
/** Route of a request no handler matched (scanners, typos); one bucket keeps the counters low-cardinality. */
export const UNMATCHED_ROUTE = "(unmatched)";
/** Requests carrying this header are the deploy/watch smoke; counted apart so they never mask or fake traffic. */
export const SMOKE_HEADER = "x-babel-prod-smoke";
const HOURLY_RETENTION_HOURS = 8 * 24;

type Counter = { count: number; bare: number; smoke: number };

/**
 * Responses of one method+route+status. `count` excludes smoke requests; `bare` is the part of `count` the
 * framework answered itself (parse/validation/not-found/uncaught errors) instead of the route's `{ error }`;
 * `smoke` counts smoke requests.
 */
export type RouteCount = { method: string; route: string; status: number } & Counter;
export type HourlyRouteCounts = { hour: string; routes: RouteCount[] };
type HourlyFile = { schema: typeof ROUTE_STATS_SCHEMA; hours: Record<string, Record<string, Counter>> };

/** The UTC hour of `ms` as `YYYY-MM-DDTHH`. */
export function hourKey(ms: number): string {
  return new Date(ms).toISOString().slice(0, 13);
}

/** Counter keys are `METHOD STATUS route`; the route goes last so it may contain spaces. */
function parseCounterKey(key: string): { method: string; route: string; status: number } {
  const first = key.indexOf(" ");
  const second = key.indexOf(" ", first + 1);
  return { method: key.slice(0, first), status: Number(key.slice(first + 1, second)), route: key.slice(second + 1) };
}

function addTo(target: Record<string, Counter>, key: string, value: Counter): void {
  const counter = (target[key] ??= { count: 0, bare: 0, smoke: 0 });
  counter.count += value.count;
  counter.bare += value.bare;
  counter.smoke += value.smoke;
}

function toRouteCounts(counters: Record<string, Counter>): RouteCount[] {
  return Object.entries(counters)
    .map(([key, counter]) => ({ ...parseCounterKey(key), ...counter }))
    .sort((a, b) => a.route.localeCompare(b.route) || a.method.localeCompare(b.method) || a.status - b.status);
}

function isCounter(value: unknown): value is Counter {
  return isObject(value) && [value.count, value.bare, value.smoke].every((n) => Number.isSafeInteger(n) && (n as number) >= 0);
}

/**
 * Per route+status response counters: since process start (memory) and per UTC hour. With a data directory the
 * hourly buckets are merged into `route-stats-hourly.json` on `flush()`, which also marks the current hour as
 * covered (the process was up), so the watch can tell "no traffic" from "no data" across restarts.
 */
export class RouteStats {
  readonly startedAt: number;
  private readonly sinceStart: Record<string, Counter> = {};
  private pending: Record<string, Record<string, Counter>> = {};
  private readonly path: string | null;

  constructor(dataDir: string | null, private readonly now: () => number = Date.now) {
    this.path = dataDir ? join(dataDir, "route-stats-hourly.json") : null;
    this.startedAt = now();
  }

  record(method: string, route: string | null | undefined, status: number, kind: { bare: boolean; smoke: boolean }): void {
    const key = `${method} ${status} ${route || UNMATCHED_ROUTE}`;
    const value = kind.smoke ? { count: 0, bare: 0, smoke: 1 } : { count: 1, bare: kind.bare ? 1 : 0, smoke: 0 };
    addTo(this.sinceStart, key, value);
    addTo((this.pending[hourKey(this.now())] ??= {}), key, value);
  }

  private readFile(): HourlyFile {
    const empty: HourlyFile = { schema: ROUTE_STATS_SCHEMA, hours: {} };
    if (!this.path) return empty;
    let parsed: unknown;
    try {
      parsed = readJsonFileSync(this.path, empty);
    } catch (error) {
      console.error(`[route-stats] ignoring unreadable ${this.path}: ${(error as Error).message}`);
      return empty;
    }
    if (!isObject(parsed) || parsed.schema !== ROUTE_STATS_SCHEMA || !isObject(parsed.hours)) return empty;
    const hours: HourlyFile["hours"] = {};
    for (const [hour, counters] of Object.entries(parsed.hours)) {
      if (!/^\d{4}-\d{2}-\d{2}T\d{2}$/.test(hour) || !isObject(counters)) continue;
      hours[hour] = Object.fromEntries(Object.entries(counters).filter(([, counter]) => isCounter(counter))) as Record<string, Counter>;
    }
    return { schema: ROUTE_STATS_SCHEMA, hours };
  }

  /** Merges the pending hourly counters into the data file; a no-op without a data directory. */
  flush(): void {
    if (!this.path) return;
    const file = this.readFile();
    const now = this.now();
    file.hours[hourKey(now)] ??= {};
    for (const [hour, counters] of Object.entries(this.pending)) {
      const target = (file.hours[hour] ??= {});
      for (const [key, counter] of Object.entries(counters)) addTo(target, key, counter);
    }
    const oldest = hourKey(now - HOURLY_RETENTION_HOURS * 3_600_000);
    for (const hour of Object.keys(file.hours)) if (hour < oldest) delete file.hours[hour];
    writeFileAtomicSync(this.path, `${JSON.stringify(file)}\n`);
    this.pending = {};
  }

  /** Counters since start plus the last `hours` UTC hours (persisted and not yet flushed), newest first. */
  snapshot(hours: number) {
    const now = this.now();
    const file = this.readFile();
    file.hours[hourKey(now)] ??= {};
    for (const [hour, counters] of Object.entries(this.pending)) {
      const target = (file.hours[hour] ??= {});
      for (const [key, counter] of Object.entries(counters)) addTo(target, key, counter);
    }
    const oldest = hourKey(now - (hours - 1) * 3_600_000);
    const recorded = Object.keys(file.hours).sort();
    return {
      schema: ROUTE_STATS_SCHEMA,
      now: new Date(now).toISOString(),
      startedAt: new Date(this.startedAt).toISOString(),
      uptimeSeconds: Math.floor((now - this.startedAt) / 1000),
      persisted: this.path !== null,
      /** First hour with recorded data; hours since then without a bucket had the process down. */
      historyStart: recorded[0] ?? null,
      sinceStart: toRouteCounts(this.sinceStart),
      hourly: recorded
        .filter((hour) => hour >= oldest)
        .reverse()
        .map((hour): HourlyRouteCounts => ({ hour, routes: toRouteCounts(file.hours[hour]) }))
    };
  }
}
