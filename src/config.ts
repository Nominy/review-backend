import { DEFAULT_REVIEW_DECISION_MODEL } from "./shared/openrouter-decisions";
import {
  booleanEnv,
  loadDefaultEnvFiles,
  optionalEnv,
  parseCorsOriginEnv,
  positiveIntegerEnv
} from "./shared/env";

loadDefaultEnvFiles();

const openRouterTestMode = booleanEnv("OPENROUTER_TEST_MODE", false);
const port = Number(process.env.PORT || 3001);
const host = optionalEnv("HOST", "127.0.0.1");
const DEFAULT_MAX_REQUEST_BODY_MB = 512;
const defaultPublicBaseUrl = `http://${host === "0.0.0.0" ? "127.0.0.1" : host}:${port}`;

export const config = {
  host,
  port,
  maxRequestBodySize: positiveIntegerEnv("DRAFT_MAX_REQUEST_BODY_MB", DEFAULT_MAX_REQUEST_BODY_MB) * 1024 * 1024,
  openRouterTestMode,
  openRouterApiKey: optionalEnv("OPENROUTER_API_KEY", ""),
  openRouterModel: optionalEnv("OPENROUTER_MODEL", "google/gemini-3.7-flash"),
  reviewDecisionModel: optionalEnv("REVIEW_DECISION_MODEL", DEFAULT_REVIEW_DECISION_MODEL),
  /** Server-paid key of `POST /api/helper/appeal/suggest` and `POST /api/helper/lookup` only; unset disables both (503). Never a fallback elsewhere. */
  helperAppealOpenRouterApiKey: optionalEnv("HELPER_APPEAL_OPENROUTER_API_KEY", ""),
  /** Loopback address of the rules wiki that `POST /api/helper/lookup` searches; unset leaves lookups without project rules. */
  helperRulesBaseUrl: optionalEnv("HELPER_RULES_BASE_URL", ""),
  // Chosen by measurement (README, "Helper lookup"): the fastest model that got every test replacement right.
  helperLookupModel: optionalEnv("HELPER_LOOKUP_MODEL", "openai/gpt-6.1-terra"),
  // The comma check's model (`POST /api/broker/punctuate-text`, on the caller's key), chosen by measurement
  // (README, "Comma check"): the most accurate of the models that answer in about a second.
  punctuationModel: optionalEnv("PUNCTUATION_MODEL", "openai/gpt-6-luna"),
  analyticsLogPath: optionalEnv("ANALYTICS_LOG_PATH", "logs/pm2/review-backend.out.log"),
  reviewSessionsDir: optionalEnv("REVIEW_SESSIONS_DIR", "data/review-sessions"),
  reviewSessionRetentionDays: positiveIntegerEnv("REVIEW_SESSION_RETENTION_DAYS", 90),
  pendingTemplateProposalPath: optionalEnv(
    "PENDING_TEMPLATE_PROPOSAL_PATH",
    "data/prompt-lab/pending-template-proposals.json"
  ),
  publicBaseUrl: optionalEnv("PUBLIC_BASE_URL", defaultPublicBaseUrl),
  corsOrigin: parseCorsOriginEnv("CORS_ALLOWED_ORIGINS"),
  /** Bearer token of the ops read routes (/api/ops/stats, /api/helper/diagnostics/summary); unset disables them. */
  opsWatchToken: optionalEnv("OPS_WATCH_TOKEN", ""),
  /** Route health counters and Helper diagnostics aggregates. */
  opsDataDir: optionalEnv("OPS_DATA_DIR", "data/ops"),
  helperDiagnosticsRetentionDays: positiveIntegerEnv("HELPER_DIAGNOSTICS_RETENTION_DAYS", 90),
  templatesLabUsername: optionalEnv("TEMPLATES_LAB_USERNAME", ""),
  templatesLabPassword: optionalEnv("TEMPLATES_LAB_PASSWORD", ""),
  templatesLabEnabled:
    !!optionalEnv("TEMPLATES_LAB_USERNAME", "") && !!optionalEnv("TEMPLATES_LAB_PASSWORD", "")
};
