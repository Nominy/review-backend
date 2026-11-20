import { createHash, timingSafeEqual } from "node:crypto";
import type { AnyElysia, Context } from "elysia";
import type { Server } from "bun";
import { getErrorMessage, getErrorStatus } from "../../shared/http";
import {
  HELPER_DIAGNOSTICS_ORIGINS,
  HELPER_DIAGNOSTICS_PATH,
  HelperDiagnosticsStore,
  ReportRateLimiter,
  parseHelperDiagnosticsReport
} from "./helper-diagnostics";
import type { LookupUsageSnapshot } from "../helper/lookup-usage";
import type { RouteStats } from "./route-stats";

const MAX_STATS_HOURS = 8 * 24;
const DEFAULT_SUMMARY_DAYS = 7;
const LOOPBACK: Record<string, true> = { "127.0.0.1": true, "::1": true, "::ffff:127.0.0.1": true };

export type OpsRouteOptions = {
  stats: RouteStats;
  diagnostics: HelperDiagnosticsStore;
  rateLimiter: ReportRateLimiter;
  /** Bearer token of the read routes; empty disables them (503). */
  watchToken: string;
  /** What the Helper lookup's model calls used, for the `helperLookup` key of the stats answer. */
  helperLookup: () => LookupUsageSnapshot;
  /**
   * Spend and limit of the server-paid OpenRouter key (Helper lookup and appeal suggestions), as
   * OpenRouter reports them; null when the server has no such key. Rejects when OpenRouter cannot be read.
   */
  helperKeyBudget: () => Promise<Record<string, number | string | boolean | null> | null>;
};

/**
 * CORS of the listed Helper routes only: the Helper service worker's extension origin and the dashboard.
 * Registered before the app-wide CORS plugin, which answers every other preflight with its own origin list.
 */
export function helperRouteCors(paths: readonly string[]) {
  return ({ request, set }: Pick<Context, "request" | "set">) => {
    if (!paths.includes(new URL(request.url).pathname)) return;
    const origin = request.headers.get("origin");
    if (origin && HELPER_DIAGNOSTICS_ORIGINS.includes(origin)) set.headers["access-control-allow-origin"] = origin;
    set.headers.vary = "Origin";
    if (request.method !== "OPTIONS") return;
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-methods": "POST",
        "access-control-allow-headers": "Content-Type",
        "access-control-max-age": "86400"
      }
    });
  };
}

/** The client address: the socket peer, or behind the local reverse proxy (Caddy) its X-Forwarded-For entry. */
export function clientIp(request: Request, server: Server<unknown> | null): string {
  const peer = server?.requestIP(request)?.address ?? "";
  const forwarded = request.headers.get("x-forwarded-for");
  if ((!peer || LOOPBACK[peer]) && forwarded) {
    return forwarded.split(",").at(-1)!.trim() || peer || "unknown";
  }
  return peer || "unknown";
}

/** An error response when the request lacks the ops bearer token; undefined when authorized. */
function requireWatchToken(authorization: string | undefined, token: string, set: Context["set"]) {
  if (!token) {
    set.status = 503;
    return { error: "OPS_WATCH_TOKEN is not configured on this server." };
  }
  const supplied = /^Bearer (.+)$/.exec(authorization ?? "")?.[1] ?? "";
  const sha256 = (value: string) => createHash("sha256").update(value).digest();
  if (!timingSafeEqual(sha256(supplied), sha256(token))) {
    set.status = 401;
    set.headers["www-authenticate"] = "Bearer";
    return { error: "A valid ops bearer token is required." };
  }
}

export function registerOpsRoutes(app: AnyElysia, options: OpsRouteOptions): void {
  app.post(HELPER_DIAGNOSTICS_PATH, ({ body, request, server, set }) => {
    const retryAfter = options.rateLimiter.retryAfter(clientIp(request, server), Date.now());
    if (retryAfter) {
      set.status = 429;
      set.headers["retry-after"] = String(retryAfter);
      return { error: "Too many diagnostics reports from this address; retry later." };
    }
    try {
      options.diagnostics.record(parseHelperDiagnosticsReport(body));
    } catch (error) {
      set.status = getErrorStatus(error);
      return { error: getErrorMessage(error) };
    }
    set.status = 204;
  });

  app.get(`${HELPER_DIAGNOSTICS_PATH}/summary`, ({ headers, query, set }) => {
    const blocked = requireWatchToken(headers.authorization, options.watchToken, set);
    if (blocked) return blocked;
    const since = query.since === undefined ? Date.now() - DEFAULT_SUMMARY_DAYS * 86_400_000 : Date.parse(String(query.since));
    if (!Number.isFinite(since)) {
      set.status = 400;
      return { error: "since must be an ISO date or timestamp." };
    }
    return options.diagnostics.summary(since);
  });

  app.get("/api/ops/stats", ({ headers, query, set }) => {
    const blocked = requireWatchToken(headers.authorization, options.watchToken, set);
    if (blocked) return blocked;
    const hours = query.hours === undefined ? 48 : Number(query.hours);
    if (!Number.isInteger(hours) || hours < 1 || hours > MAX_STATS_HOURS) {
      set.status = 400;
      return { error: `hours must be an integer from 1 to ${MAX_STATS_HOURS}.` };
    }
    return { ...options.stats.snapshot(hours), helperLookup: options.helperLookup() };
  });

  app.get("/api/ops/budget", async ({ headers, set }) => {
    const blocked = requireWatchToken(headers.authorization, options.watchToken, set);
    if (blocked) return blocked;
    try {
      return { helperKey: await options.helperKeyBudget() };
    } catch (error) {
      set.status = 502;
      return { error: getErrorMessage(error) };
    }
  });
}
