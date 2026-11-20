import type { AnyElysia } from "elysia";
import { config } from "../../config";
import { clientIp } from "../ops/routes";
import { AppealDailyLimiter } from "./appeal";
import {
  HELPER_LOOKUP_PATH,
  LOOKUP_ADDRESS_DAILY_LIMIT,
  LOOKUP_INSTALL_DAILY_LIMIT,
  LookupInputError,
  lookupEventStream,
  parseLookupRequest,
  runLookup,
  type LookupDeps,
  type LookupRequest
} from "./lookup";
import { openRouterAnswerStream } from "./lookup-model";
import { LookupRulesCache } from "./lookup-rules";
import { systemClock, type LookupFetch } from "./lookup-sources";
import { LookupUsageStats } from "./lookup-usage";
import { invalidAppealBody } from "./routes";

export type HelperLookupRouteOptions = LookupDeps & {
  /** Its own counters: lookups do not use up appeal requests. */
  limiter: AppealDailyLimiter;
  /** What the model calls used and how much of it came from the provider's cache; shown in `/api/ops/stats`. */
  usage: LookupUsageStats;
};

export type HelperLookupOverrides = Partial<Pick<LookupDeps, "fetch" | "streamAnswer" | "clock" | "model">> & {
  /** Loopback address of the rules wiki; "" leaves the rules source unconfigured. Defaults to `HELPER_RULES_BASE_URL`. */
  rulesBaseUrl?: string;
  /** Load the rules at start instead of on the first lookup (the served process). */
  warmRules?: boolean;
};

/** The route's real dependencies (network, `HELPER_RULES_BASE_URL`, `HELPER_LOOKUP_MODEL`), each replaceable for tests. */
export function helperLookupRouteOptions(apiKey: string, now: () => number, overrides: HelperLookupOverrides = {}): HelperLookupRouteOptions {
  // Resolved per call, so a test that swaps the global fetch is honoured.
  const fetchImpl: LookupFetch = overrides.fetch ?? ((url, init) => fetch(url, init));
  const clock = overrides.clock ?? systemClock(now);
  const rulesBaseUrl = overrides.rulesBaseUrl ?? config.helperRulesBaseUrl;
  const rules = rulesBaseUrl ? new LookupRulesCache(rulesBaseUrl, fetchImpl, clock) : null;
  if (overrides.warmRules) rules?.index().catch(() => {});
  const usage = new LookupUsageStats(clock.now);
  return {
    apiKey,
    model: overrides.model ?? config.helperLookupModel,
    fetch: fetchImpl,
    rules,
    streamAnswer: overrides.streamAnswer ?? openRouterAnswerStream(fetchImpl),
    recordUsage: (reported) => usage.record(reported),
    clock,
    limiter: new AppealDailyLimiter(LOOKUP_INSTALL_DAILY_LIMIT, LOOKUP_ADDRESS_DAILY_LIMIT),
    usage
  };
}

export function registerHelperLookupRoutes(app: AnyElysia, options: HelperLookupRouteOptions): void {
  app.post(HELPER_LOOKUP_PATH, ({ body, request, server, set }) => {
    let lookup: LookupRequest;
    try {
      lookup = parseLookupRequest(body);
    } catch (error) {
      if (!(error instanceof LookupInputError)) throw error;
      set.status = 400;
      return invalidAppealBody(error.field);
    }
    // Test mode promises no OpenRouter calls at all.
    if (!options.apiKey || config.openRouterTestMode) {
      set.status = 503;
      return { error: "unconfigured" };
    }
    const { remaining, retryAfterSeconds } = options.limiter.admit(lookup.install, clientIp(request, server), options.clock.now());
    if (retryAfterSeconds) {
      set.status = 429;
      set.headers["retry-after"] = String(retryAfterSeconds);
      return { error: "limit", retryAfterSeconds };
    }
    return lookupEventStream((emit, signal) => runLookup(lookup, remaining, options, emit, signal), request.signal);
  });
}
