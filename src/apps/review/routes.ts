import { requestApiKey, requestModel, keyUsage } from "../../shared/review-key";
import { reviewGuidelines, CATEGORY_LABELS } from "../../shared/guidelines";
import { gradingPolicy } from '../grading/policy';
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AnyElysia } from "elysia";
import {
  createInteractiveReviewSession,
  clearInteractiveReviewSessionCardTemplateMatch,
  decideInteractiveTemplateSuggestion,
  finalizeInteractiveReviewSession,
  generateFeedback,
  generateInteractiveTemplateSuggestions,
  getInteractiveReviewSession,
  submitTranscriptReviewActionAnalytics,
  updateInteractiveReviewSessionCardTemplateMatch,
  updateInteractiveReviewSessionComments
} from "./service";
import { searchTemplates } from "./template-search";
import { config } from "../../config";
import { getLabTask, listLabTasks, setLabTaskPin } from "./lab-pins";
import { currentLoadingTips, restoreBuiltInLoadingTips, saveLoadingTips } from "../community/loading-tips";
import { listReviewHistory, toEventType } from "./history";
import { labPromptSettings, replayLabTask } from "./lab-service";
import { savePromptSettings, validatePromptSettings } from "../../shared/prompt-settings";
import { listTemplatesLabData, saveTemplatesLabDraft } from "./template-admin";
import type { BabelDiffPayload, NormalizedState } from "./types";
import {
  type RouteSet,
  badRequest,
  getErrorMessage,
  getErrorStatus,
  isObject,
  respond
} from "../../shared/http";
import { normalizeAnnotationContents } from "../../shared/annotation-content";

type PrepareBody = {
  reviewActionId: string;
  original: NormalizedState;
  current: NormalizedState;
  babelDiff?: BabelDiffPayload | null;
};

type SubmitTranscriptReviewActionBody = PrepareBody & {
  inputBoxes?: Record<string, unknown>;
  aiReview?: unknown;
  metadata?: Record<string, unknown>;
};

type ReviewSessionCommentsBody = {
  cardComments?: Record<string, unknown>;
  sessionComment?: string;
};

type ReviewSessionTemplateMatchBody = {
  templateId: string;
};

type TemplateSuggestionDecisionBody = {
  decision: "approved" | "rejected";
};

type FinalizeReviewSessionBody = {
  mode?: "skip" | "apply";
};

type TemplatesLabSaveBody = {
  categories: unknown[];
};

const TEMPLATES_LAB_FILES: Record<string, string> = {
  "/templates-lab": "index.html",
  "/templates-lab/styles.css": "styles.css",
  "/templates-lab/app.js": "app.js",
  "/templates-lab/workspace.js": "workspace.js",
  "/templates-lab/layout.js": "layout.js",
  "/templates-lab/tips.js": "tips.js"
};

function assertPrepareBody(body: unknown): asserts body is PrepareBody {
  if (!isObject(body)) throw badRequest("Body must be an object.");
  if (typeof body.reviewActionId !== "string" || !body.reviewActionId.trim()) {
    throw badRequest("reviewActionId is required.");
  }
  if (!isObject(body.original) || !isObject(body.current)) {
    throw badRequest("original and current are required.");
  }
  for (const name of ["original", "current"] as const) {
    const annotations = (body[name] as Record<string, unknown>).annotations;
    if (annotations === undefined) continue;
    normalizeAnnotationContents(annotations);
    // Metrics and analytics read these fields of every annotation; a malformed one must not reach them or the model.
    if (!Array.isArray(annotations) || !annotations.every((annotation) =>
      isObject(annotation) && typeof annotation.id === "string" && typeof annotation.content === "string"
      && Number.isFinite(annotation.startTimeInSeconds) && Number.isFinite(annotation.endTimeInSeconds))) {
      throw badRequest(`${name}.annotations must be an array of annotations with string id and content and numeric times.`);
    }
  }
  if (body.babelDiff !== undefined && body.babelDiff !== null && !isObject(body.babelDiff)) {
    throw badRequest("babelDiff must be an object when provided.");
  }
}

function assertSubmitTranscriptReviewActionBody(
  body: unknown
): asserts body is SubmitTranscriptReviewActionBody {
  assertPrepareBody(body);
  const candidate = body as SubmitTranscriptReviewActionBody;
  if (candidate.inputBoxes !== undefined && !isObject(candidate.inputBoxes)) {
    throw badRequest("inputBoxes must be an object when provided.");
  }
  if (candidate.metadata !== undefined && !isObject(candidate.metadata)) {
    throw badRequest("metadata must be an object when provided.");
  }
}

function assertTemplatesLabSaveBody(body: unknown): asserts body is TemplatesLabSaveBody {
  if (!isObject(body)) {
    throw badRequest("Body must be an object.");
  }
  if (!Array.isArray(body.categories)) {
    throw badRequest("categories is required.");
  }
}

function assertReviewSessionCommentsBody(body: unknown): asserts body is ReviewSessionCommentsBody {
  if (!isObject(body)) {
    throw badRequest("Body must be an object.");
  }
  if (body.cardComments !== undefined && !isObject(body.cardComments)) {
    throw badRequest("cardComments must be an object when provided.");
  }
  if (body.sessionComment !== undefined && typeof body.sessionComment !== "string") {
    throw badRequest("sessionComment must be a string when provided.");
  }
}

function assertReviewSessionTemplateMatchBody(
  body: unknown
): asserts body is ReviewSessionTemplateMatchBody {
  if (!isObject(body)) {
    throw badRequest("Body must be an object.");
  }
  if (typeof body.templateId !== "string" || !body.templateId.trim()) {
    throw badRequest("templateId must be a non-empty string.");
  }
}

function assertTemplateSuggestionDecisionBody(
  body: unknown
): asserts body is TemplateSuggestionDecisionBody {
  if (!isObject(body) || (body.decision !== "approved" && body.decision !== "rejected")) {
    throw badRequest("decision must be either approved or rejected.");
  }
}

function assertFinalizeReviewSessionBody(
  body: unknown
): asserts body is FinalizeReviewSessionBody {
  if (!isObject(body)) {
    throw badRequest("Body must be an object.");
  }
  if (body.mode !== undefined && body.mode !== "skip" && body.mode !== "apply") {
    throw badRequest("mode must be skip or apply when provided.");
  }
}

/** Missing inputs outside body validation (such as the OpenRouter key) say "required". */
function prepareRouteStatus(error: unknown): number {
  return getErrorStatus(error, getErrorMessage(error).includes("required") ? 400 : 500);
}

/** Session routes report unknown sessions, cards, templates and proposals as 404. */
function sessionRouteStatus(error: unknown): number {
  return getErrorMessage(error).includes("not found") ? 404 : getErrorStatus(error, 500);
}

/** Unknown or malformed history IDs are 404s. */
function isUnknownHistoryError(error: unknown): boolean {
  const message = getErrorMessage(error);
  return message.includes("not found") || message.includes("Invalid history ID");
}

/** Compares SHA-256 digests so timing reveals neither where a credential differs nor its length. */
function credentialMatches(supplied: string, expected: string): boolean {
  const digest = (value: string) => createHash("sha256").update(value, "utf8").digest();
  return timingSafeEqual(digest(supplied), digest(expected));
}

function requireTemplatesLabAccess(
  authorization: string | undefined,
  set: RouteSet
): { error: string } | null {
  if (!config.templatesLabEnabled) {
    set.status = 404;
    return { error: "Templates Lab is disabled." };
  }

  const header = String(authorization || "").trim();
  if (!header.startsWith("Basic ")) {
    set.status = 401;
    set.headers = { ...(set.headers || {}), "WWW-Authenticate": 'Basic realm="Templates Lab"' };
    return { error: "Unauthorized" };
  }

  try {
    const decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf8");
    const separator = decoded.indexOf(":");
    const username = separator >= 0 ? decoded.slice(0, separator) : decoded;
    const password = separator >= 0 ? decoded.slice(separator + 1) : "";

    // Compare both fields unconditionally so a wrong username takes as long as a wrong password.
    const usernameMatches = credentialMatches(username, config.templatesLabUsername);
    const passwordMatches = credentialMatches(password, config.templatesLabPassword);
    if (usernameMatches && passwordMatches) {
      return null;
    }
  } catch {
    // fall through
  }

  set.status = 401;
  set.headers = { ...(set.headers || {}), "WWW-Authenticate": 'Basic realm="Templates Lab"' };
  return { error: "Unauthorized" };
}

/** A Templates Lab JSON route: access-checked, then answered like any other route. */
function labApi<T>(
  headers: Record<string, string | undefined>,
  set: RouteSet,
  statusFor: (error: unknown) => number,
  run: () => T | Promise<T>
) {
  return requireTemplatesLabAccess(headers.authorization, set) || respond(set, statusFor, run);
}

export function registerReviewRoutes(app: AnyElysia): AnyElysia {
  app.get('/api/templates-lab/guidelines', ({ headers, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    return blocked || { ...reviewGuidelines(), grading: gradingPolicy(), categoryLabels: CATEGORY_LABELS };
  });
  app.get('/templates-lab/recreation/*', async ({ headers, params, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    const asset = params['*'];
    if (!/^(archive\.html|favicon\.svg|assets\/[a-zA-Z0-9_.-]+)$/.test(asset)) { set.status = 404; return { error: 'Asset not found.' }; }
    const file = Bun.file(fileURLToPath(new URL('../../../dist/recreation/' + asset, import.meta.url)));
    if (!(await file.exists())) { set.status = 503; return { error: 'Babel recreation assets are not installed. Run npm run build:lab on the backend checkout.' }; }
    return file;
  });
  app.get('/api/templates-lab/recent', ({ headers, set }) =>
    labApi(headers, set, () => 500, listLabTasks)
  ).post('/api/templates-lab/pin', ({ headers, body, set }) =>
    labApi(headers, set, () => 400, () => {
      if (!isObject(body) || typeof body.pinned !== 'boolean' || (body.pinned ? typeof body.historyId !== 'string' : typeof body.reviewActionId !== 'string')) throw new Error('Pin state and task identifier are required.');
      return setLabTaskPin(body as { pinned: boolean; historyId?: string; reviewActionId?: string });
    })
  ).get('/api/templates-lab/prompts', ({ headers, set }) =>
    labApi(headers, set, () => 500, labPromptSettings)
  ).post('/api/templates-lab/prompts', ({ headers, body, set }) =>
    labApi(headers, set, (error) => getErrorStatus(error, 400), () => {
      if (!isObject(body) || typeof body.revision !== 'string') throw new Error('Prompt revision is required.');
      validatePromptSettings(body.settings);
      return savePromptSettings(body.settings, body.revision);
    })
  ).post('/api/templates-lab/replay', ({ headers, body, set }) =>
    labApi(headers, set, (error) => getErrorStatus(error, isUnknownHistoryError(error) ? 404 : 502), () =>
      replayLabTask(body, isObject(body) && body.previewOnly === true ? '' : requestApiKey(headers), requestModel(headers)))
  ).get('/api/templates-lab/loading-tips', ({ headers, set }) =>
    labApi(headers, set, () => 500, currentLoadingTips)
  ).put('/api/templates-lab/loading-tips', ({ headers, body, set }) =>
    labApi(headers, set, getErrorStatus, () => saveLoadingTips(body))
  ).delete('/api/templates-lab/loading-tips', ({ headers, set }) =>
    labApi(headers, set, () => 500, restoreBuiltInLoadingTips)
  );
  for (const [path, file] of Object.entries(TEMPLATES_LAB_FILES)) app.get(path, ({ headers, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    return blocked || Bun.file(fileURLToPath(new URL("./templates-lab/" + file, import.meta.url)));
  });
  for (const extension of ['css', 'js']) app.get('/templates-lab/shared-ui.' + extension, async ({ headers, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    const file = Bun.file(fileURLToPath(new URL('../../../dist/lab-ui.' + extension, import.meta.url)));
    if (!(await file.exists())) { set.status = 503; return { error: 'Run npm run build:lab to install Review Lab assets.' }; }
    return file;
  });
  app.get('/api/review/key-usage', ({ headers, set }) =>
    respond(set, () => 400, () => keyUsage(headers['x-openrouter-key']))
  );
  for (const [path, run] of [
    ["/api/review/generate", generateFeedback],
    ["/api/review/sessions", createInteractiveReviewSession]
  ] as const) {
    app.post(path, ({ body, headers, set }) =>
      respond(set, prepareRouteStatus, async () => {
        assertPrepareBody(body);
        return run({
          reviewActionId: body.reviewActionId,
          original: body.original,
          current: body.current,
          babelDiff: body.babelDiff ?? null
        }, requestApiKey(headers), requestModel(headers));
      })
    );
  }
  app
    .get("/api/review/sessions/:sessionId", ({ params, set }) =>
      respond(set, sessionRouteStatus, () => getInteractiveReviewSession(params.sessionId))
    )
    .get("/api/review/templates/search", ({ query, set }) =>
      respond(set, getErrorStatus, () =>
        searchTemplates(typeof query.q === "string" ? query.q : "", Number(query.limit))
      )
    )
    .post("/api/review/sessions/:sessionId/comments", ({ params, body, set }) =>
      respond(set, sessionRouteStatus, () => {
        assertReviewSessionCommentsBody(body);
        return updateInteractiveReviewSessionComments({
          sessionId: params.sessionId,
          cardComments: body.cardComments,
          sessionComment: body.sessionComment
        });
      })
    )
    .post("/api/review/sessions/:sessionId/cards/:cardId/template-match", ({ params, body, set }) =>
      respond(set, sessionRouteStatus, () => {
        assertReviewSessionTemplateMatchBody(body);
        return updateInteractiveReviewSessionCardTemplateMatch({
          sessionId: params.sessionId,
          cardId: params.cardId,
          templateId: body.templateId.trim()
        });
      })
    )
    .post("/api/review/sessions/:sessionId/cards/:cardId/template-clear", ({ params, set }) =>
      respond(set, sessionRouteStatus, () =>
        clearInteractiveReviewSessionCardTemplateMatch({ sessionId: params.sessionId, cardId: params.cardId })
      )
    )
    .post("/api/review/sessions/:sessionId/template-suggestions", ({ params, headers, set }) =>
      respond(set, sessionRouteStatus, () =>
        generateInteractiveTemplateSuggestions({ sessionId: params.sessionId }, requestApiKey(headers))
      )
    )
    .post("/api/review/sessions/:sessionId/template-suggestions/:proposalId/decision", ({ params, body, set }) =>
      respond(set, sessionRouteStatus, () => {
        assertTemplateSuggestionDecisionBody(body);
        return decideInteractiveTemplateSuggestion({
          sessionId: params.sessionId,
          proposalId: params.proposalId,
          decision: body.decision
        });
      })
    )
    .post("/api/review/sessions/:sessionId/finalize", ({ params, body, set }) =>
      respond(set, sessionRouteStatus, () => {
        assertFinalizeReviewSessionBody(body);
        return finalizeInteractiveReviewSession({
          sessionId: params.sessionId,
          mode: body.mode === "skip" ? "skip" : "apply"
        });
      })
    )
    .get("/api/review-history", ({ headers, query, set }) =>
      labApi(headers, set, getErrorStatus, () =>
        listReviewHistory({
          logPath: config.analyticsLogPath,
          limit: Number(query.limit),
          reviewActionId: typeof query.reviewActionId === "string" ? query.reviewActionId : "",
          eventType: toEventType(query.eventType) || "",
          query: typeof query.query === "string" ? query.query : ""
        })
      )
    )
    .get("/api/review-history/:historyId", ({ headers, params, set }) =>
      labApi(headers, set, (error) => (isUnknownHistoryError(error) ? 404 : 500), () => getLabTask(params.historyId))
    )
    .get("/api/templates-lab/templates", ({ headers, set }) =>
      labApi(headers, set, getErrorStatus, listTemplatesLabData)
    )
    .post("/api/templates-lab/save", ({ body, headers, set }) =>
      labApi(headers, set, prepareRouteStatus, () => {
        assertTemplatesLabSaveBody(body);
        return saveTemplatesLabDraft({
          categories: body.categories as Parameters<typeof saveTemplatesLabDraft>[0]["categories"]
        });
      })
    )
    .post("/api/trpc/transcriptions.submitTranscriptReviewAction", ({ body, set }) =>
      respond(set, prepareRouteStatus, () => {
        assertSubmitTranscriptReviewActionBody(body);
        return submitTranscriptReviewActionAnalytics({
          reviewActionId: body.reviewActionId,
          original: body.original,
          current: body.current,
          babelDiff: body.babelDiff ?? null,
          inputBoxes: body.inputBoxes,
          aiReview: body.aiReview,
          metadata: body.metadata
        });
      })
    );

  return app;
}
