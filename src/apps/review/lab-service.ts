import { config } from "../../config";
import { getLabTask } from './lab-pins';
import { readPromptSettings } from "../../shared/prompt-settings";
import { buildSystemPrompt, buildPrompts } from './prompt';
import { computeReviewMetrics } from './metrics';
import { buildGradingPacket } from "../grading/metrics";
import { buildPrompts as gradingPrompts } from "../grading/prompt";
import { generateGrades } from "../grading/service";
import { validateGradingInput } from "../grading/routes";
import { buildTemplateRegistry, validateTemplateRegistryFileData, type LoadedTemplateRegistry } from './template-registry';
import { sendToOpenRouter } from './openrouter';
import { renderFeedbackFromTemplateMatches } from './template-renderer';
import { extractChanges } from './change-extractor';
import type { NormalizedState } from './types';
import { composeReviewSystemPrompt } from "../../shared/guidelines";
import { badRequest, getErrorMessage, isObject } from "../../shared/http";

export function labPromptSettings() {
  const empty: NormalizedState = { actionId: '', actionLevel: 1, actionDecision: '', annotations: [], recordings: [], lintErrors: [], capturedAt: '' };
  return { ...readPromptSettings(), model: config.reviewDecisionModel, defaults: {
    classifier: buildSystemPrompt(), grader: gradingPrompts(buildGradingPacket(empty, empty, '')).systemPrompt
  } };
}

export async function replayLabTask(body: unknown, apiKey = '', model = config.reviewDecisionModel) {
  const input = body as { historyId?: string; kind?: string; systemPrompt?: string; categories?: unknown[]; previewOnly?: boolean };
  if (!input || !['classifier', 'grader'].includes(input.kind || '') || typeof input.historyId !== 'string'
    || typeof input.systemPrompt !== 'string' || !input.systemPrompt.trim() || input.systemPrompt.length > 40000) {
    throw badRequest('A history ID, prompt kind and nonempty system prompt (up to 40000 characters) are required.');
  }
  const task = await getLabTask(input.historyId);
  if (input.kind === 'grader') {
    try {
      validateGradingInput(task);
    } catch (error) {
      throw badRequest(getErrorMessage(error));
    }
    const prompts = gradingPrompts(buildGradingPacket(task.original, task.current, task.reviewActionId));
    if (input.previewOnly) return { prompts: { ...prompts, systemPrompt: composeReviewSystemPrompt(input.systemPrompt) }, model };
    return generateGrades(task, undefined, input.systemPrompt, apiKey, model);
  }
  if (!Array.isArray(input.categories) || input.categories.length !== 5) throw badRequest('All five template categories are required.');
  let registry: LoadedTemplateRegistry;
  try {
    registry = buildTemplateRegistry(input.categories.map((value, index) => {
      if (!isObject(value)) throw new Error(`categories[${index}] must be an object.`);
      return validateTemplateRegistryFileData(`draft-${index}`, { ...value, version: value.fileVersion });
    }));
  } catch (error) {
    throw badRequest(getErrorMessage(error));
  }
  const computed = computeReviewMetrics(task.original, task.current, task.reviewActionId, task.babelDiff);
  const prompts = buildPrompts(computed.promptPacket, registry.promptCatalog);
  prompts.systemPrompt = composeReviewSystemPrompt(input.systemPrompt);
  if (input.previewOnly) return { prompts, model };
  const changes = extractChanges(computed.promptPacket);
  if (changes.length && !apiKey) throw new Error('Replay requires an OpenRouter API key.');
  const result = await sendToOpenRouter({ apiKey, model, prompts, changes, registry });
  return { ...result, ...renderFeedbackFromTemplateMatches(task.reviewActionId, result.findings, registry) };
}
