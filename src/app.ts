import { fileURLToPath } from "node:url";
import { Elysia } from "elysia";
import { cors } from "@elysiajs/cors";
import { registerBrokerRoutes } from "./apps/drafting/broker-routes";
import { registerDraftingRoutes } from "./apps/drafting/routes";
import { registerReviewRoutes } from "./apps/review/routes";
import { registerGradingRoutes } from "./apps/grading/routes";
import { registerCommunityRoutes } from "./apps/community/feed";
import { config } from "./config";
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
const AUDIO_UPLOAD_ROUTE_PREFIXES = ["/api/draft/", "/api/broker/"];

class PayloadTooLargeError extends Error {
  constructor() {
    super(`Request body is too large (limit ${MAX_JSON_REQUEST_BODY_BYTES / 1024 / 1024} MiB).`);
  }
}

async function readBoundedJson(body: ReadableStream<Uint8Array>, contentLength: string | null): Promise<unknown> {
  if (Number(contentLength) > MAX_JSON_REQUEST_BODY_BYTES) {
    throw new PayloadTooLargeError();
  }
  // Chunked uploads carry no Content-Length, so the cap is also enforced while streaming.
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += chunk.byteLength;
    if (size > MAX_JSON_REQUEST_BODY_BYTES) {
      throw new PayloadTooLargeError();
    }
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
}

export function createApp(): AnyElysia {
  const app = new Elysia()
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
    .onParse(({ request, path }, contentType) => {
      if (
        !request.body ||
        !contentType.startsWith("application/json") ||
        AUDIO_UPLOAD_ROUTE_PREFIXES.some((prefix) => path.startsWith(prefix))
      ) {
        return;
      }
      return readBoundedJson(request.body, request.headers.get("content-length"));
    })
    .onError(({ code, error, set }) => {
      if (code === "PARSE" && error.cause instanceof PayloadTooLargeError) {
        set.status = 413;
        return { error: error.cause.message };
      }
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

  return app;
}
