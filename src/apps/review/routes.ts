import { requestApiKey, requestModel, keyUsage } from "../../shared/review-key";
import { reviewGuidelines, CATEGORY_LABELS } from "../../shared/guidelines";
import { gradingPolicy } from '../grading/policy';
import { fileURLToPath } from "node:url";
import { createHash, timingSafeEqual } from "node:crypto";
import type { AnyElysia, InferContext } from "elysia";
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
import { listReviewHistory, toEventType } from "./history";
import { labPromptSettings, replayLabTask } from "./lab-service";
import { savePromptSettings, validatePromptSettings } from "../../shared/prompt-settings";
import { listTemplatesLabData, saveTemplatesLabDraft } from "./template-admin";
import type { BabelDiffPayload, NormalizedState } from "./types";
import {
  type RouteSet,
  getErrorMessage,
  getErrorStatus,
  isObject
} from "../../shared/http";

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
  "/templates-lab/layout.js": "layout.js"
};

function assertPrepareBody(body: unknown): asserts body is PrepareBody {
  if (!isObject(body)) throw new Error("Body must be an object.");
  if (typeof body.reviewActionId !== "string" || !body.reviewActionId.trim()) {
    throw new Error("reviewActionId is required.");
  }
  if (!isObject(body.original) || !isObject(body.current)) {
    throw new Error("original and current are required.");
  }
  if (body.babelDiff !== undefined && body.babelDiff !== null && !isObject(body.babelDiff)) {
    throw new Error("babelDiff must be an object when provided.");
  }
}

function assertSubmitTranscriptReviewActionBody(
  body: unknown
): asserts body is SubmitTranscriptReviewActionBody {
  assertPrepareBody(body);
  const candidate = body as SubmitTranscriptReviewActionBody;
  if (candidate.inputBoxes !== undefined && !isObject(candidate.inputBoxes)) {
    throw new Error("inputBoxes must be an object when provided.");
  }
  if (candidate.metadata !== undefined && !isObject(candidate.metadata)) {
    throw new Error("metadata must be an object when provided.");
  }
}

function assertTemplatesLabSaveBody(body: unknown): asserts body is TemplatesLabSaveBody {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  if (!Array.isArray(body.categories)) {
    throw new Error("categories is required.");
  }
}

function assertReviewSessionCommentsBody(body: unknown): asserts body is ReviewSessionCommentsBody {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  if (body.cardComments !== undefined && !isObject(body.cardComments)) {
    throw new Error("cardComments must be an object when provided.");
  }
  if (body.sessionComment !== undefined && typeof body.sessionComment !== "string") {
    throw new Error("sessionComment must be a string when provided.");
  }
}

function assertReviewSessionTemplateMatchBody(
  body: unknown
): asserts body is ReviewSessionTemplateMatchBody {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  if (typeof body.templateId !== "string" || !body.templateId.trim()) {
    throw new Error("templateId must be a non-empty string.");
  }
}

function assertTemplateSuggestionDecisionBody(
  body: unknown
): asserts body is TemplateSuggestionDecisionBody {
  if (!isObject(body) || (body.decision !== "approved" && body.decision !== "rejected")) {
    throw new Error("decision must be either approved or rejected.");
  }
}

function assertFinalizeReviewSessionBody(
  body: unknown
): asserts body is FinalizeReviewSessionBody {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }
  if (body.mode !== undefined && body.mode !== "skip" && body.mode !== "apply") {
    throw new Error("mode must be skip or apply when provided.");
  }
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

async function submitTranscriptReviewAction({ body, set }: InferContext<AnyElysia>) {
  try {
    assertSubmitTranscriptReviewActionBody(body);
    return await submitTranscriptReviewActionAnalytics({
      reviewActionId: body.reviewActionId,
      original: body.original,
      current: body.current,
      babelDiff: body.babelDiff ?? null,
      inputBoxes: body.inputBoxes,
      aiReview: body.aiReview,
      metadata: body.metadata
    });
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error);
    set.status = msg.includes("required") || msg.includes("Body") ? 400 : 500;
    return { error: msg };
  }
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
  app.get('/api/templates-lab/recent', async ({ headers, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    try { return await listLabTasks(); }
    catch (error) { set.status = 500; return { error: getErrorMessage(error) }; }
  }).post('/api/templates-lab/pin', async ({ headers, body, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    try {
      if (!isObject(body) || typeof body.pinned !== 'boolean' || (body.pinned ? typeof body.historyId !== 'string' : typeof body.reviewActionId !== 'string')) throw new Error('Pin state and task identifier are required.');
      return await setLabTaskPin(body as { pinned: boolean; historyId?: string; reviewActionId?: string });
    } catch (error) { set.status = 400; return { error: getErrorMessage(error) }; }
  }).get('/api/templates-lab/prompts', ({ headers, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    try { return labPromptSettings(); }
    catch (error) { set.status = 500; return { error: getErrorMessage(error) }; }
  }).post('/api/templates-lab/prompts', ({ headers, body, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    try {
      if (!isObject(body) || typeof body.revision !== 'string') throw new Error('Prompt revision is required.');
      validatePromptSettings(body.settings);
      return savePromptSettings(body.settings, body.revision);
    } catch (error) { set.status = getErrorStatus(error, 400); return { error: getErrorMessage(error) }; }
  }).post('/api/templates-lab/replay', async ({ headers, body, set }) => {
    const blocked = requireTemplatesLabAccess(headers.authorization, set);
    if (blocked) return blocked;
    try { return await replayLabTask(body, isObject(body) && body.previewOnly === true ? '' : requestApiKey(headers), requestModel(headers)); }
    catch (error) { set.status = getErrorStatus(error, 502); return { error: getErrorMessage(error) }; }
  });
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
  app.get('/api/review/key-usage', async ({ headers, set }) => {
    try { return await keyUsage(headers['x-openrouter-key']); }
    catch (error) { set.status = 400; return { error: getErrorMessage(error) }; }
  });
  app
    .post("/api/review/generate", async ({ body, headers, set }) => {
      try {
        assertPrepareBody(body);
        return await generateFeedback({
          reviewActionId: body.reviewActionId,
          original: body.original,
          current: body.current,
          babelDiff: body.babelDiff ?? null
        }, requestApiKey(headers), requestModel(headers));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = msg.includes("required") || msg.includes("Body") ? 400 : 500;
        return { error: msg };
      }
    })
    .post("/api/review/sessions", async ({ body, headers, set }) => {
      try {
        assertPrepareBody(body);
        return await createInteractiveReviewSession({
          reviewActionId: body.reviewActionId,
          original: body.original,
          current: body.current,
          babelDiff: body.babelDiff ?? null
        }, requestApiKey(headers), requestModel(headers));
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        set.status = msg.includes("required") || msg.includes("Body") ? 400 : 500;
        return { error: msg };
      }
    })
    .get("/api/review/sessions/:sessionId", async ({ params, set }) => {
      try {
        return await getInteractiveReviewSession(params.sessionId);
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found") ? 404 : 500;
        return { error: message };
      }
    })
    .get("/api/review/templates/search", ({ query, set }) => {
      try {
        return searchTemplates(
          typeof query.q === "string" ? query.q : "",
          Number(query.limit)
        );
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = getErrorStatus(error, 500);
        return { error: message };
      }
    })
    .post("/api/review/sessions/:sessionId/comments", async ({ params, body, set }) => {
      try {
        assertReviewSessionCommentsBody(body);
        return await updateInteractiveReviewSessionComments({
          sessionId: params.sessionId,
          cardComments: body.cardComments,
          sessionComment: body.sessionComment
        });
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found")
          ? 404
          : getErrorStatus(error, message.includes("Body") ? 400 : 500);
        return { error: message };
      }
    })
    .post("/api/review/sessions/:sessionId/cards/:cardId/template-match", async ({ params, body, set }) => {
      try {
        assertReviewSessionTemplateMatchBody(body);
        return await updateInteractiveReviewSessionCardTemplateMatch({
          sessionId: params.sessionId,
          cardId: params.cardId,
          templateId: body.templateId.trim()
        });
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found")
          ? 404
          : getErrorStatus(error, message.includes("Body") ? 400 : 500);
        return { error: message };
      }
    })
    .post("/api/review/sessions/:sessionId/cards/:cardId/template-clear", async ({ params, set }) => {
      try {
        return await clearInteractiveReviewSessionCardTemplateMatch({
          sessionId: params.sessionId,
          cardId: params.cardId
        });
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found") ? 404 : getErrorStatus(error, 500);
        return { error: message };
      }
    })
    .post("/api/review/sessions/:sessionId/template-suggestions", async ({ params, headers, set }) => {
      try {
        return await generateInteractiveTemplateSuggestions({
          sessionId: params.sessionId
        }, requestApiKey(headers));
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found") ? 404 : getErrorStatus(error, 500);
        return { error: message };
      }
    })
    .post(
      "/api/review/sessions/:sessionId/template-suggestions/:proposalId/decision",
      async ({ params, body, set }) => {
        try {
          assertTemplateSuggestionDecisionBody(body);
          return await decideInteractiveTemplateSuggestion({
            sessionId: params.sessionId,
            proposalId: params.proposalId,
            decision: body.decision
          });
        } catch (error) {
          const message = getErrorMessage(error);
          set.status = message.includes("not found") ? 404 : getErrorStatus(error, 500);
          return { error: message };
        }
      }
    )
    .post("/api/review/sessions/:sessionId/finalize", async ({ params, body, set }) => {
      try {
        assertFinalizeReviewSessionBody(body);
        return await finalizeInteractiveReviewSession({
          sessionId: params.sessionId,
          mode: body.mode === "skip" ? "skip" : "apply"
        });
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found") ? 404 : getErrorStatus(error, 500);
        return { error: message };
      }
    })
    .get("/api/review-history", async ({ headers, query, set }) => {
      const blocked = requireTemplatesLabAccess(headers.authorization, set);
      if (blocked) {
        return blocked;
      }

      try {
        return await listReviewHistory({
          logPath: config.analyticsLogPath,
          limit: Number(query.limit),
          reviewActionId: typeof query.reviewActionId === "string" ? query.reviewActionId : "",
          eventType: toEventType(query.eventType) || "",
          query: typeof query.query === "string" ? query.query : ""
        });
      } catch (error) {
        set.status = getErrorStatus(error, 500);
        return { error: getErrorMessage(error) };
      }
    })
    .get("/api/review-history/:historyId", async ({ headers, params, set }) => {
      const blocked = requireTemplatesLabAccess(headers.authorization, set);
      if (blocked) {
        return blocked;
      }

      try {
        return await getLabTask(params.historyId);
      } catch (error) {
        const message = getErrorMessage(error);
        set.status = message.includes("not found") || message.includes("Invalid history ID") ? 404 : 500;
        return { error: message };
      }
    })
    .get("/api/templates-lab/templates", async ({ headers, set }) => {
      const blocked = requireTemplatesLabAccess(headers.authorization, set);
      if (blocked) {
        return blocked;
      }

      try {
        return await listTemplatesLabData();
      } catch (error) {
        set.status = getErrorStatus(error);
        return { error: getErrorMessage(error) };
      }
    })
    .post("/api/templates-lab/save", async ({ body, headers, set }) => {
      const blocked = requireTemplatesLabAccess(headers.authorization, set);
      if (blocked) {
        return blocked;
      }

      try {
        assertTemplatesLabSaveBody(body);
        return await saveTemplatesLabDraft({
          categories: body.categories as Parameters<typeof saveTemplatesLabDraft>[0]["categories"]
        });
      } catch (error) {
        set.status = getErrorStatus(
          error,
          getErrorMessage(error).includes("required") || getErrorMessage(error).includes("Body")
            ? 400
            : 500
        );
        return { error: getErrorMessage(error) };
      }
    })
    .post("/api/trpc/transcriptions.submitTranscriptReviewAction", submitTranscriptReviewAction);

  return app;
}
