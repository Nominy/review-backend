import type { AnyElysia } from "elysia";
import { config } from "../../config";
import { clientIp } from "../ops/routes";
import {
  AppealDailyLimiter,
  AppealInputError,
  AppealUpstreamError,
  HELPER_APPEAL_PATH,
  parseAppealRequest,
  suggestAppeal,
  type AppealRequest
} from "./appeal";

export type HelperAppealRouteOptions = {
  /** The server's own OpenRouter key for this route; empty answers 503. */
  apiKey: string;
  limiter: AppealDailyLimiter;
  now: () => number;
};

/** The answer to a body that is not readable JSON of at most 64 KiB, or that breaks the documented shape. */
export function invalidAppealBody(field: string) {
  return { error: "invalid", detail: field };
}

export function registerHelperAppealRoutes(app: AnyElysia, options: HelperAppealRouteOptions): void {
  app.post(HELPER_APPEAL_PATH, async ({ body, request, server, set }) => {
    let appeal: AppealRequest;
    try {
      appeal = parseAppealRequest(body);
    } catch (error) {
      if (!(error instanceof AppealInputError)) throw error;
      set.status = 400;
      return invalidAppealBody(error.field);
    }
    // Test mode promises no OpenRouter calls at all.
    if (!options.apiKey || config.openRouterTestMode) {
      set.status = 503;
      return { error: "unconfigured" };
    }
    const { remaining, retryAfterSeconds } = options.limiter.admit(appeal.install, clientIp(request, server), options.now());
    if (retryAfterSeconds) {
      set.status = 429;
      set.headers["retry-after"] = String(retryAfterSeconds);
      return { error: "limit", retryAfterSeconds };
    }
    try {
      return { items: await suggestAppeal(appeal, options.apiKey, config.openRouterModel), remaining };
    } catch (error) {
      if (!(error instanceof AppealUpstreamError)) throw error;
      // stderr, away from the analytics log on stdout; the message holds a status, never request text.
      console.error(`[helper-appeal] ${error.message}`);
      set.status = 502;
      return { error: "upstream" };
    }
  });
}
