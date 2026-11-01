import { computeReviewMetrics } from "./metrics";
import { effectivePrompt } from "../../shared/prompt-settings";
import { composeReviewSystemPrompt } from "../../shared/guidelines";
import { buildPrompts } from "./prompt";
import { sendToOpenRouter } from "./openrouter";
import { runDeterministicRules } from "./deterministic-rules";
import { config } from "../../config";
import { logReviewAnalytics, logReviewTextPair } from "./analytics-logger";
import { getTemplateRegistry, type LoadedTemplateRegistry } from "./template-registry";
import {
  createReviewSession as createStoredReviewSession,
  getReviewSession,
  updateReviewSession
} from "./review-sessions";
import { appendPendingTemplateProposal } from "./pending-template-proposals";
import { persistApprovedTemplateSuggestion, templateExists } from "./template-admin";
import { badRequest } from "../../shared/http";
import { clipNote, renderFeedbackFromTemplateMatches, renderTemplateOpinionText } from "./template-renderer";
import { extractChanges } from "./change-extractor";
import { generateTemplateSuggestions } from "./template-suggestion-engine";
import { CATEGORIES, createCategoryRecord } from "./rules";
import { BACKEND_VERSION } from "../../version";
import type {
  AnalyticsEventType,
  BabelDiffPayload,
  CategoryName,
  CreateReviewSessionResponse,
  FinalizeReviewSessionResponse,
  GenerateResponse,
  NormalizedState,
  PendingTemplateProposalQueueItem,
  PreparedPayload,
  ReviewClassification,
  ReviewSessionCard,
  ReviewSessionRecord,
  SubmitTranscriptReviewAnalyticsResponse,
  TemplateSuggestionProposal
} from "./types";

type ReviewInput = {
  reviewActionId: string;
  original: NormalizedState;
  current: NormalizedState;
  babelDiff?: BabelDiffPayload | null;
};

const NO_ISSUE_OPINION = "No system issue selected.";
const NO_ISSUE_RATIONALE = "No system issue selected for this change yet.";

export function buildPreparedPayload(input: ReviewInput): PreparedPayload {
  const computed = computeReviewMetrics(
    input.original,
    input.current,
    input.reviewActionId,
    input.babelDiff
  );
  const prompts = buildPrompts(computed.promptPacket, getTemplateRegistry().promptCatalog);
  const systemPrompt = composeReviewSystemPrompt(effectivePrompt('classifier', prompts.systemPrompt));

  return {
    preparedAt: new Date().toISOString(),
    stats: computed.stats,
    featurePacket: computed.featurePacket,
    promptPacket: computed.promptPacket,
    metricsVersion: computed.metricsVersion,
    promptVersion: computed.promptPacket.session.promptVersion,
    prompts: {
      systemPrompt,
      userPrompt: prompts.userPrompt,
      preview: `SYSTEM:\n${systemPrompt}\n\nUSER:\n${prompts.userPrompt}`
    }
  };
}

/** Logging must never fail a review request; failures are reported and swallowed. */
async function bestEffort(what: string, write: () => Promise<void>): Promise<void> {
  try {
    await write();
  } catch (error) {
    console.error(
      `[babel-review-backend] failed to write ${what}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

function safeLogAnalytics(input: Parameters<typeof logReviewAnalytics>[0]): Promise<void> {
  return bestEffort("analytics log", () => logReviewAnalytics(input));
}

/** Logs an interactive-session step with the session's snapshots; metadata always leads with the session ID. */
function logSessionEvent(
  session: ReviewSessionRecord,
  eventType: AnalyticsEventType,
  metadata: Record<string, unknown>,
  aiReview?: unknown
): Promise<void> {
  return safeLogAnalytics({
    eventType,
    reviewActionId: session.reviewActionId,
    original: session.original,
    current: session.current,
    babelDiff: session.babelDiff,
    prepared: session.prepared,
    aiReview,
    metadata: { sessionId: session.sessionId, ...metadata }
  });
}

async function requireSession(sessionId: string): Promise<ReviewSessionRecord> {
  const session = await getReviewSession(config.reviewSessionsDir, sessionId);
  if (!session) {
    throw new Error("Review session not found.");
  }
  return session;
}

/** Replaces one card and recomputes the session's derived feedback; unknown cards are a 404. */
function updateSessionCard(
  sessionId: string,
  cardId: string,
  update: (card: ReviewSessionCard, session: ReviewSessionRecord) => ReviewSessionCard
): Promise<ReviewSessionRecord> {
  return updateReviewSession(config.reviewSessionsDir, sessionId, (current) => {
    if (!current.cards.some((card) => card.id === cardId)) {
      throw new Error("Review card not found.");
    }
    const cards = current.cards.map((card) => (card.id === cardId ? update(card, current) : card));
    return recalculateSessionDerivedState(current, cards);
  });
}

function sessionAiReview(session: ReviewSessionRecord): CreateReviewSessionResponse["aiReview"] {
  return {
    feedback: session.categoryFeedback,
    rawContent: "",
    model: config.openRouterTestMode ? "session-store" : config.reviewDecisionModel,
    latencyMs: 0,
    receivedAt: session.updatedAt,
    matchedTemplateIds: session.matchedTemplateIds,
    classifications: session.classifications,
    templateRegistryVersion: getTemplateRegistry().registryVersion
  };
}

function toSessionResponse(session: ReviewSessionRecord): CreateReviewSessionResponse {
  return {
    sessionId: session.sessionId,
    reviewActionId: session.reviewActionId,
    backendVersion: BACKEND_VERSION,
    prepared: session.prepared,
    changes: session.changes,
    cards: session.cards,
    categoryFeedback: session.categoryFeedback,
    comments: session.comments,
    suggestions: session.proposals,
    proposals: session.proposals,
    aiReview: sessionAiReview(session)
  };
}

function buildCardRationale(card: Pick<ReviewSessionCard, "matchedTemplateId" | "templateTitle" | "templateDescription">): string {
  if (!card.matchedTemplateId) {
    return NO_ISSUE_RATIONALE;
  }
  if (card.templateTitle && card.templateDescription) {
    return `${card.templateTitle}: ${card.templateDescription}`;
  }
  return card.templateTitle || card.templateDescription || `Matched template ${card.matchedTemplateId}.`;
}

/** Points a card at a reviewer-chosen template (a registry template or a session-local proposal). */
function matchCardManually(
  card: ReviewSessionCard,
  match: { category: CategoryName; templateId: string; title: string; description: string; opinionText: string }
): ReviewSessionCard {
  const next: ReviewSessionCard = {
    ...card,
    categories: [match.category],
    matchedTemplateId: match.templateId,
    templateTitle: match.title,
    templateDescription: match.description,
    matchSource: "manual",
    opinionText: match.opinionText
  };
  return { ...next, rationale: buildCardRationale(next) };
}

function clearTemplateMatchFromCard(card: ReviewSessionCard): ReviewSessionCard {
  return {
    ...card,
    matchedTemplateId: null,
    templateTitle: null,
    templateDescription: null,
    matchSource: card.matchSource === "manual" || card.matchSource === "model" ? "manual_cleared" : "unmatched",
    opinionText: NO_ISSUE_OPINION,
    rationale: NO_ISSUE_RATIONALE
  };
}

function recalculateSessionDerivedState(
  session: ReviewSessionRecord,
  cards: ReviewSessionCard[]
): ReviewSessionRecord {
  const registry = getTemplateRegistry();
  const notesByCategory = createCategoryRecord<string[]>(() => []);
  for (const card of cards) {
    const note = String(card.opinionText || "").trim();
    if (!card.matchedTemplateId || !note) {
      continue;
    }
    for (const category of card.categories) {
      const bucket = notesByCategory[category];
      if (!bucket.includes(note)) {
        bucket.push(note);
      }
    }
  }

  const matched = cards.filter(
    (card): card is ReviewSessionCard & { matchedTemplateId: string } => !!card.matchedTemplateId
  );
  return {
    ...session,
    cards,
    categoryFeedback: CATEGORIES.map((category) => ({
      category,
      score: 1,
      note: notesByCategory[category].length
        ? clipNote(notesByCategory[category].join(" "))
        : registry.defaultTextByCategory[category]
    })),
    matchedTemplateIds: [...new Set(matched.map((card) => card.matchedTemplateId))],
    classifications: matched
      .filter((card) => !card.matchedTemplateId.startsWith("local."))
      .map((card) => ({ change: card.changeIndex, templateId: card.matchedTemplateId }))
      .sort((left, right) => left.change - right.change)
  };
}

function applyApprovedProposalToSession(
  session: ReviewSessionRecord,
  proposal: TemplateSuggestionProposal
): ReviewSessionRecord {
  const proposalCardIds = new Set(proposal.sourceCardIds || []);
  const targetTemplateId = String(proposal.targetTemplateId || "").trim();
  const firstReportText = Array.isArray(proposal.reportTexts)
    ? proposal.reportTexts.map((item) => String(item || "").trim()).find(Boolean)
    : undefined;

  const cards = session.cards.map((card) => {
    const affectsSourceCard = proposalCardIds.has(card.id);
    const affectsMatchedTemplate =
      proposal.operation !== "create_template" && !!targetTemplateId && card.matchedTemplateId === targetTemplateId;
    if (!affectsSourceCard && !affectsMatchedTemplate) {
      return card;
    }

    if (proposal.operation === "disable_template") {
      return clearTemplateMatchFromCard({ ...card, categories: [proposal.category] });
    }

    return matchCardManually(card, {
      category: proposal.category,
      templateId: targetTemplateId || `local.${proposal.proposalId}`,
      title: proposal.title,
      description: proposal.description,
      opinionText: clipNote(firstReportText || card.opinionText || proposal.description || NO_ISSUE_OPINION)
    });
  });

  return recalculateSessionDerivedState(session, cards);
}

function buildSessionCards(input: {
  reviewActionId: string;
  changes: CreateReviewSessionResponse["changes"];
  classifications: ReviewClassification[];
  registry: LoadedTemplateRegistry;
}): ReviewSessionCard[] {
  const byChange = new Map<number, ReviewClassification>();
  for (const classification of input.classifications) {
    if (!byChange.has(classification.change)) {
      byChange.set(classification.change, classification);
    }
  }

  return input.changes.map((change) => {
    const match = byChange.get(change.index);
    const template = match ? input.registry.templatesById.get(match.templateId) : undefined;
    const matched = {
      matchedTemplateId: template?.id || null,
      templateTitle: template?.title || null,
      templateDescription: template?.description || null
    };
    return {
      id: `change-${change.index}`,
      changeIndex: change.index,
      type: change.type,
      summary: change.summary,
      evidence: change.evidence,
      ...(change.evidenceDetail ? { evidenceDetail: change.evidenceDetail } : {}),
      categories: template ? [template.category] : change.categories,
      ...matched,
      initialMatchedTemplateId: matched.matchedTemplateId,
      initialTemplateTitle: matched.templateTitle,
      initialTemplateDescription: matched.templateDescription,
      matchSource: template ? "model" : "unmatched",
      opinionText: template ? renderTemplateOpinionText(template, input.reviewActionId) : NO_ISSUE_OPINION,
      rationale: buildCardRationale(matched)
    };
  });
}

async function computeReviewOutcome(input: ReviewInput, apiKey: string, requestedModel: string): Promise<{
  prepared: PreparedPayload;
  llm: GenerateResponse["llm"];
  changes: CreateReviewSessionResponse["changes"];
  cards: ReviewSessionCard[];
}> {
  const prepared = buildPreparedPayload(input);
  const registry = getTemplateRegistry();
  const deterministicFindings = runDeterministicRules(prepared.promptPacket);
  const changes = extractChanges(prepared.promptPacket);
  const selection = config.openRouterTestMode
    ? {
        rawContent: JSON.stringify({ classifications: [] }),
        model: "test-mode",
        latencyMs: 0,
        receivedAt: new Date().toISOString(),
        classifications: [],
        findings: []
      }
    : await sendToOpenRouter({ apiKey, model: requestedModel, prompts: prepared.prompts, changes, registry });

  // The renderer keeps the first occurrence of each known template, so deterministic findings lead.
  const rendered = renderFeedbackFromTemplateMatches(
    input.reviewActionId,
    [...deterministicFindings, ...selection.findings],
    registry
  );

  return {
    prepared,
    llm: {
      feedback: rendered.feedback,
      rawContent: selection.rawContent,
      model: selection.model,
      latencyMs: selection.latencyMs,
      receivedAt: selection.receivedAt,
      matchedTemplateIds: rendered.matchedTemplateIds,
      classifications: selection.classifications,
      templateRegistryVersion: registry.registryVersion
    },
    changes,
    cards: buildSessionCards({
      reviewActionId: input.reviewActionId,
      changes,
      classifications: selection.classifications,
      registry
    })
  };
}

export async function generateFeedback(input: ReviewInput, apiKey: string, model: string): Promise<GenerateResponse> {
  await bestEffort("review pair log", () =>
    logReviewTextPair({
      reviewActionId: input.reviewActionId,
      original: input.original,
      current: input.current
    })
  );

  const { prepared, llm } = await computeReviewOutcome(input, apiKey, model);

  await safeLogAnalytics({
    eventType: "review_generate",
    reviewActionId: input.reviewActionId,
    original: input.original,
    current: input.current,
    babelDiff: input.babelDiff,
    prepared,
    aiReview: llm,
    metadata: {
      source: "generateFeedback",
      testMode: config.openRouterTestMode,
      templateRegistryVersion: llm.templateRegistryVersion
    }
  });

  return { prepared, llm };
}

export async function createInteractiveReviewSession(
  input: ReviewInput,
  apiKey: string,
  model: string
): Promise<CreateReviewSessionResponse> {
  const outcome = await computeReviewOutcome(input, apiKey, model);
  const session = await createStoredReviewSession(config.reviewSessionsDir, {
    reviewActionId: input.reviewActionId,
    original: input.original,
    current: input.current,
    babelDiff: input.babelDiff,
    prepared: outcome.prepared,
    changes: outcome.changes,
    cards: outcome.cards,
    categoryFeedback: outcome.llm.feedback,
    matchedTemplateIds: outcome.llm.matchedTemplateIds,
    classifications: outcome.llm.classifications
  }, config.reviewSessionRetentionDays * 24 * 60 * 60 * 1000);

  await safeLogAnalytics({
    eventType: "review_session_created",
    reviewActionId: input.reviewActionId,
    original: input.original,
    current: input.current,
    babelDiff: input.babelDiff,
    prepared: outcome.prepared,
    aiReview: {
      feedback: outcome.llm.feedback,
      matchedTemplateIds: outcome.llm.matchedTemplateIds,
      classifications: outcome.llm.classifications,
      templateRegistryVersion: outcome.llm.templateRegistryVersion
    },
    metadata: {
      sessionId: session.sessionId,
      cardCount: session.cards.length
    }
  });

  return toSessionResponse(session);
}

export async function getInteractiveReviewSession(sessionId: string): Promise<CreateReviewSessionResponse> {
  const session = await requireSession(sessionId);

  await logSessionEvent(session, "review_session_opened", {}, {
    feedback: session.categoryFeedback,
    matchedTemplateIds: session.matchedTemplateIds,
    classifications: session.classifications
  });

  return toSessionResponse(session);
}

export async function updateInteractiveReviewSessionComments(input: {
  sessionId: string;
  cardComments?: Record<string, unknown>;
  sessionComment?: string;
}): Promise<CreateReviewSessionResponse> {
  const session = await updateReviewSession(config.reviewSessionsDir, input.sessionId, (current) => {
    const cardComments = { ...current.comments.cardComments };
    for (const [cardId, value] of Object.entries(input.cardComments || {})) {
      const text = typeof value === "string" ? value.trim() : "";
      if (text) {
        cardComments[cardId] = text;
      } else {
        delete cardComments[cardId];
      }
    }

    return {
      ...current,
      comments: {
        sessionComment: input.sessionComment?.trim() ?? current.comments.sessionComment,
        cardComments
      }
    };
  });

  await logSessionEvent(session, "review_card_commented", {
    commentedCardIds: Object.keys(input.cardComments || {}),
    hasSessionComment: !!input.sessionComment?.trim()
  });

  return toSessionResponse(session);
}

export async function updateInteractiveReviewSessionCardTemplateMatch(input: {
  sessionId: string;
  cardId: string;
  templateId: string;
}): Promise<CreateReviewSessionResponse> {
  const template = getTemplateRegistry().templatesById.get(input.templateId);
  if (!template) {
    throw new Error(`Template ${input.templateId} not found.`);
  }

  const session = await updateSessionCard(input.sessionId, input.cardId, (card, current) =>
    matchCardManually(card, {
      category: template.category,
      templateId: template.id,
      title: template.title,
      description: template.description,
      opinionText: renderTemplateOpinionText(template, current.reviewActionId)
    })
  );

  await logSessionEvent(session, "review_card_commented", {
    cardId: input.cardId,
    templateId: input.templateId,
    matchAction: "manual_select"
  });

  return toSessionResponse(session);
}

export async function clearInteractiveReviewSessionCardTemplateMatch(input: {
  sessionId: string;
  cardId: string;
}): Promise<CreateReviewSessionResponse> {
  const session = await updateSessionCard(input.sessionId, input.cardId, clearTemplateMatchFromCard);

  await logSessionEvent(session, "review_card_commented", {
    cardId: input.cardId,
    matchAction: "manual_clear"
  });

  return toSessionResponse(session);
}

/** Per-session suggestion generations in flight; `applied` is the sequence whose list the session holds. */
const suggestionGenerations = new Map<string, { inFlight: number; applied: number }>();
let suggestionGenerationSequence = 0;

export async function generateInteractiveTemplateSuggestions(input: {
  sessionId: string;
}, apiKey: string): Promise<CreateReviewSessionResponse> {
  const sequence = ++suggestionGenerationSequence;
  const generations = suggestionGenerations.get(input.sessionId) ?? { inFlight: 0, applied: 0 };
  suggestionGenerations.set(input.sessionId, generations);
  generations.inFlight += 1;
  let superseded = false;
  let session: ReviewSessionRecord;
  try {
    const proposals = await generateTemplateSuggestions({
      session: await requireSession(input.sessionId),
      openRouterApiKey: apiKey,
      testMode: config.openRouterTestMode
    });

    // An older request that finishes after a newer one must not replace the newer list.
    session = await updateReviewSession(config.reviewSessionsDir, input.sessionId, (current) => {
      if (sequence < generations.applied) {
        superseded = true;
        return current;
      }
      generations.applied = sequence;
      return { ...current, proposals };
    });
  } finally {
    generations.inFlight -= 1;
    if (!generations.inFlight) suggestionGenerations.delete(input.sessionId);
  }

  if (!superseded) {
    await logSessionEvent(session, "template_suggestions_generated", {
      proposalCount: session.proposals.length
    }, { proposals: session.proposals });
  }

  return toSessionResponse(session);
}

/**
 * Approval may only touch templates this session's cards actually matched, and cite this session's cards
 * (or the session-level comment), so a forged or hallucinated proposal cannot rewrite unrelated templates.
 */
function assertProposalScopedToSession(session: ReviewSessionRecord, proposal: TemplateSuggestionProposal): void {
  const cardIds = new Set(["session", ...session.cards.map((card) => card.id)]);
  const foreignSource = (proposal.sourceCardIds || []).find((id) => !cardIds.has(id));
  if (foreignSource !== undefined) {
    throw badRequest(`Template suggestion cites card ${foreignSource} outside this session.`);
  }
  if (proposal.operation === "create_template") {
    return;
  }
  const targetTemplateId = String(proposal.targetTemplateId || "").trim();
  const sessionTemplateIds = new Set(
    session.cards.flatMap((card) => [card.matchedTemplateId, card.initialMatchedTemplateId]).filter(Boolean)
  );
  if (!sessionTemplateIds.has(targetTemplateId)) {
    throw badRequest(`Template ${targetTemplateId} is not matched by any card in this session.`);
  }
}

export async function decideInteractiveTemplateSuggestion(input: {
  sessionId: string;
  proposalId: string;
  decision: "approved" | "rejected";
}): Promise<CreateReviewSessionResponse> {
  let decided!: TemplateSuggestionProposal;
  // Unknown proposals and missing approval targets throw inside the updater so a failed decision never rewrites the session.
  const session = await updateReviewSession(config.reviewSessionsDir, input.sessionId, (current) => {
    const proposal = current.proposals.find((item) => item.proposalId === input.proposalId);
    if (!proposal) {
      throw new Error("Template suggestion not found.");
    }
    // Approving an update or disable of a template that no file defines would otherwise change nothing yet report success.
    if (input.decision === "approved" && proposal.operation !== "create_template"
      && !templateExists(String(proposal.targetTemplateId || "").trim())) {
      throw new Error(`Template ${proposal.targetTemplateId} not found.`);
    }
    if (input.decision === "approved") {
      assertProposalScopedToSession(current, proposal);
    }
    const decidedAt = new Date().toISOString();
    const proposals = current.proposals.map((item) =>
      item.proposalId === input.proposalId ? { ...item, decision: input.decision, decidedAt } : item
    );
    decided = proposals.find((item) => item.proposalId === input.proposalId)!;
    const next: ReviewSessionRecord = { ...current, proposals };
    return input.decision === "approved" ? applyApprovedProposalToSession(next, decided) : next;
  });

  if (input.decision === "approved") {
    const queueItem: PendingTemplateProposalQueueItem = {
      queueId: decided.proposalId,
      approvedAt: decided.decidedAt!,
      sessionId: session.sessionId,
      reviewActionId: session.reviewActionId,
      proposal: decided
    };
    try {
      await persistApprovedTemplateSuggestion(queueItem);
    } catch {
      await appendPendingTemplateProposal(config.pendingTemplateProposalPath, queueItem);
    }
  }

  await logSessionEvent(
    session,
    input.decision === "approved" ? "template_suggestion_approved" : "template_suggestion_rejected",
    { proposalId: decided.proposalId, operation: decided.operation },
    { proposal: decided }
  );

  return toSessionResponse(session);
}

export async function finalizeInteractiveReviewSession(input: {
  sessionId: string;
  mode: "skip" | "apply";
}): Promise<FinalizeReviewSessionResponse> {
  const session = await requireSession(input.sessionId);

  await logSessionEvent(
    session,
    input.mode === "skip" ? "interactive_session_skipped" : "interactive_review_applied",
    { mode: input.mode },
    { feedback: session.categoryFeedback, proposals: session.proposals }
  );

  return {
    sessionId: session.sessionId,
    reviewActionId: session.reviewActionId,
    backendVersion: BACKEND_VERSION,
    categoryFeedback: session.categoryFeedback,
    appliedAt: new Date().toISOString(),
    mode: input.mode,
    aiReview: sessionAiReview(session)
  };
}

export async function submitTranscriptReviewActionAnalytics(input: ReviewInput & {
  inputBoxes?: Record<string, unknown>;
  aiReview?: unknown;
  metadata?: Record<string, unknown>;
}): Promise<SubmitTranscriptReviewAnalyticsResponse> {
  const prepared = buildPreparedPayload(input);

  await safeLogAnalytics({
    eventType: "submit_transcript_review_action",
    reviewActionId: input.reviewActionId,
    original: input.original,
    current: input.current,
    babelDiff: input.babelDiff,
    prepared,
    aiReview: input.aiReview ?? null,
    inputBoxes: input.inputBoxes ?? {},
    metadata: input.metadata ?? {}
  });

  return {
    ok: true,
    savedAt: new Date().toISOString(),
    reviewActionId: input.reviewActionId,
    prepared
  };
}
