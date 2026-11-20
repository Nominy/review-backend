import { fileURLToPath } from "node:url";
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { registerBrokerRoutes } from "./apps/drafting/broker-routes";
import { registerDraftingRoutes } from "./apps/drafting/routes";
import { registerReviewRoutes } from "./apps/review/routes";
import { registerGradingRoutes } from "./apps/grading/routes";
import { registerCommunityRoutes } from "./apps/community/feed";
import { registerLoadingTipsRoutes } from "./apps/community/loading-tips";
import { HELPER_DIAGNOSTICS_MAX_BYTES, HELPER_DIAGNOSTICS_PATH, HelperDiagnosticsStore, ReportRateLimiter } from "./apps/ops/helper-diagnostics";
import { RouteStats, SMOKE_HEADER } from "./apps/ops/route-stats";
import { helperRouteCors, registerOpsRoutes } from "./apps/ops/routes";
import { AppealDailyLimiter, HELPER_APPEAL_MAX_BYTES, HELPER_APPEAL_PATH } from "./apps/helper/appeal";
import { invalidAppealBody, registerHelperAppealRoutes } from "./apps/helper/routes";
import { HELPER_LOOKUP_MAX_BYTES, HELPER_LOOKUP_PATH } from "./apps/helper/lookup";
import { helperLookupRouteOptions, registerHelperLookupRoutes, type HelperLookupOverrides } from "./apps/helper/lookup-routes";
import { config } from "./config";
import { keyUsage } from "./shared/review-key";
import { getBuildInfo } from "./build-info";
import { BACKEND_VERSION } from "./version";

const PRIVACY_PAGE_PATH = fileURLToPath(new URL("./public/privacy.html", import.meta.url));
const GOLD_DRAFTING_PRIVACY_PAGE_PATH = fileURLToPath(
  new URL("./public/gold-drafting-privacy.html", import.meta.url)
);
type AnyElysia = Elysia<any, any, any, any, any, any, any>;
/**
 * Review, grading and Lab requests are JSON transcripts (well under 1 MiB in practice) that are
 * persisted to session files and analytics logs, so they get a far tighter cap than drafting and
 * broker requests, whose audio uploads keep the server-wide `config.maxRequestBodySize`.
 */
export const MAX_JSON_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const JSON_BODY_LIMITS: Record<string, number> = {
  [HELPER_DIAGNOSTICS_PATH]: HELPER_DIAGNOSTICS_MAX_BYTES,
  [HELPER_APPEAL_PATH]: HELPER_APPEAL_MAX_BYTES,
  [HELPER_LOOKUP_PATH]: HELPER_LOOKUP_MAX_BYTES
};
const AUDIO_UPLOAD_ROUTE_PREFIXES = ["/api/draft/", "/api/broker/"];

class PayloadTooLargeError extends Error {
  constructor(limit: number) {
    super(`Request body is too large (limit ${limit >= 1024 * 1024 ? `${limit / 1024 / 1024} MiB` : `${limit / 1024} KiB`}).`);
  }
}

async function readBoundedJson(request: Request, limit: number): Promise<unknown> {
  if (Number(request.headers.get("content-length")) > limit) {
    throw new PayloadTooLargeError(limit);
  }
  // Bun.serve's maxRequestBodySize bounds chunked uploads while the body is buffered here.
  const bytes = await request.arrayBuffer();
  if (bytes.byteLength > limit) {
    throw new PayloadTooLargeError(limit);
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

export type AppOptions = {
  /** Route counters and Helper diagnostics aggregates; defaults to `OPS_DATA_DIR`. */
  opsDataDir?: string;
  /** Bearer token of the ops read routes; defaults to `OPS_WATCH_TOKEN`. */
  opsWatchToken?: string;
  /** Server-paid OpenRouter key of the Helper appeal and lookup routes; defaults to `HELPER_APPEAL_OPENROUTER_API_KEY`. */
  helperAppealApiKey?: string;
  /** Reads the server-paid key's spend and limit for `GET /api/ops/budget`; defaults to asking OpenRouter. */
  helperKeyBudget?: (key: string) => Promise<Record<string, number | string | boolean | null>>;
  /** Outside calls and settings of the Helper lookup route; defaults are the network, `HELPER_RULES_BASE_URL` and `HELPER_LOOKUP_MODEL`. */
  helperLookup?: HelperLookupOverrides;
  /** Merge hourly route counters into the data dir (the served process); tests keep them in memory. */
  persistRouteStats?: boolean;
  now?: () => number;
};

export type CreatedApp = AnyElysia & { routeStats: RouteStats };

export function createApp(options: AppOptions = {}): CreatedApp {
  const opsDataDir = options.opsDataDir ?? config.opsDataDir;
  const now = options.now ?? Date.now;
  const routeStats = new RouteStats(options.persistRouteStats ? opsDataDir : null, now);
  // Requests the framework answered itself (parse, validation, not found, uncaught errors): "bare" responses.
  const frameworkAnswered = new WeakSet<Request>();
  const app = new Elysia()
    .onRequest(helperRouteCors([HELPER_DIAGNOSTICS_PATH, HELPER_APPEAL_PATH, HELPER_LOOKUP_PATH]))
    .use(
      cors({
        origin: config.corsOrigin,
        methods: ["GET", "POST", "OPTIONS"],
        allowedHeaders: ["Content-Type", "Authorization", "X-OpenRouter-Key", "X-OpenRouter-Model"],
        // Clients send keys in headers, never cookies; allowing credentials would let any allowed (or, by
        // default, every) origin read Lab responses using the browser's cached Basic credentials.
        credentials: false
      })
    )
    .onParse(({ request }, contentType) => {
      // Elysia's parse context has no `path`; reading it threw for every JSON request (a bare 400).
      const path = new URL(request.url).pathname;
      if (
        !request.body ||
        !contentType.startsWith("application/json") ||
        AUDIO_UPLOAD_ROUTE_PREFIXES.some((prefix) => path.startsWith(prefix))
      ) {
        return;
      }
      return readBoundedJson(request, JSON_BODY_LIMITS[path] ?? MAX_JSON_REQUEST_BODY_BYTES);
    })
    .onError(({ code, error, request, set }) => {
      if (code === "PARSE" && [HELPER_APPEAL_PATH, HELPER_LOOKUP_PATH].includes(new URL(request.url).pathname)) {
        // Malformed or oversized JSON gets these routes' own documented 400, not a bare one or a 413.
        set.status = 400;
        return invalidAppealBody("body");
      }
      if (code === "PARSE" && error.cause instanceof PayloadTooLargeError) {
        set.status = 413;
        return { error: error.cause.message };
      }
      frameworkAnswered.add(request);
    })
    .onAfterResponse(({ request, route, set, responseValue }) => {
      const status = responseValue instanceof Response ? responseValue.status : Number(set.status) || 200;
      routeStats.record(request.method, route, status, {
        bare: frameworkAnswered.has(request),
        smoke: request.headers.get(SMOKE_HEADER) === "1"
      });
    })
    .get("/", () => ({
      ok: true,
      service: "babel-review-backend",
      docs: "/health",
      privacy: "/privacy",
      goldDraftingPrivacy: "/gold-drafting-privacy",
      now: new Date().toISOString()
    }))
    .get("/privacy", () => Bun.file(PRIVACY_PAGE_PATH))
    .get("/gold-drafting-privacy", () => Bun.file(GOLD_DRAFTING_PRIVACY_PAGE_PATH))
    .get("/health", async () => {
      return {
        ok: true,
        service: "babel-review-backend",
        backendVersion: BACKEND_VERSION,
        build: getBuildInfo(),
        testMode: config.openRouterTestMode,
        now: new Date().toISOString(),
        credentialMode: "user-key-required"
      };
    });

  registerReviewRoutes(app);
  registerGradingRoutes(app);
  registerDraftingRoutes(app);
  registerBrokerRoutes(app);
  registerCommunityRoutes(app);
  registerLoadingTipsRoutes(app);
  const helperLookup = helperLookupRouteOptions(
    options.helperAppealApiKey ?? config.helperAppealOpenRouterApiKey,
    now,
    options.helperLookup
  );
  registerOpsRoutes(app, {
    stats: routeStats,
    diagnostics: new HelperDiagnosticsStore(opsDataDir, config.helperDiagnosticsRetentionDays, now),
    rateLimiter: new ReportRateLimiter(),
    watchToken: options.opsWatchToken ?? config.opsWatchToken,
    helperLookup: () => helperLookup.usage.snapshot(),
    helperKeyBudget: async () => {
      const key = options.helperAppealApiKey ?? config.helperAppealOpenRouterApiKey;
      return key ? (options.helperKeyBudget ?? keyUsage)(key) : null;
    }
  });
  registerHelperAppealRoutes(app, {
    apiKey: options.helperAppealApiKey ?? config.helperAppealOpenRouterApiKey,
    limiter: new AppealDailyLimiter(),
    now
  });
  registerHelperLookupRoutes(app, helperLookup);

  return Object.assign(app as AnyElysia, { routeStats });
}
