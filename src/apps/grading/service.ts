import { config } from '../../config';
import { effectivePrompt } from '../../shared/prompt-settings';
import { requestOpenRouterDecisions, resolveReviewDecisionModel, type DecisionQuestion, type DecisionResult } from '../../shared/openrouter-decisions';
import { computeReviewMetrics } from './metrics';
import { buildGradeQuestions, buildPrompts, SCORE_RUBRIC } from './prompt';
import { CATEGORIES } from '../review/rules';
import type { CategoryName, NormalizedState } from '../review/types';
import type { PromptPacket } from './types';
import { composeReviewSystemPrompt } from '../../shared/guidelines';

const GRADING_VERSION = 'guidelines-2026-10-decisions-v5';
export type GradingInput = { reviewActionId: string; original: NormalizedState; current: NormalizedState };
export type Grade = { category: CategoryName; score: 1 | 2 | 3; note: string };
const evidenceKeys = {
  'Word Accuracy': 'wordAccuracy',
  'Timestamp Accuracy': 'timestampAccuracy',
  'Punctuation & Formatting': 'punctuationFormatting',
  'Tags & Emphasis': 'tagsEmphasis',
  Segmentation: 'segmentation'
} as const;

/** Validate the whole questionnaire before producing any grades, including injected callers. */
export function gradesFromDecisions(choices: Record<string, string>, packet: PromptPacket): Grade[] {
  if (!choices || typeof choices !== 'object' || Array.isArray(choices)
    || Object.keys(choices).length !== CATEGORIES.length
    || Object.keys(choices).some(category => !CATEGORIES.includes(category as CategoryName))) {
    throw new Error('The grader must return exactly all five categories.');
  }
  const questions = buildGradeQuestions(packet);
  for (const category of CATEGORIES) {
    if (!Object.hasOwn(choices, category) || typeof choices[category] !== 'string'
      || !Object.hasOwn(questions[category].criteria, choices[category])) {
      throw new Error(`The grader returned an invalid choice or exceeded the score cap for ${category}.`);
    }
  }
  return CATEGORIES.map(category => {
    const score = Number(choices[category]) as 1 | 2 | 3;
    const evidence = packet.categoryEvidence[evidenceKeys[category]];
    // This is an application-generated rubric explanation, not model-authored prose.
    const note = `По выбранной оценке ${score}: ${SCORE_RUBRIC[score]} В пакете категории: ${evidence.count} первичных правок; верхняя граница оценки: ${packet.scoreCaps[category]}.`;
    return { category, score, note };
  });
}

type ModelCall = (request: { state: unknown[]; questions: Record<string, DecisionQuestion> }) => Promise<DecisionResult>;
export async function generateGrades(input: GradingInput, callModel?: ModelCall, systemPrompt?: string, apiKey = '', model = config.reviewDecisionModel) {
  const computed = computeReviewMetrics(input.original, input.current, input.reviewActionId);
  const prompts = buildPrompts(computed.promptPacket);
  const instructions = composeReviewSystemPrompt(systemPrompt ?? effectivePrompt('grader', prompts.systemPrompt));
  const request = {
    state: [instructions, prompts.userPrompt],
    questions: buildGradeQuestions(computed.promptPacket)
  };
  const decisionModel = resolveReviewDecisionModel(model);
  const startedAt = Date.now();
  const result = callModel ? await callModel(request) : await requestOpenRouterDecisions({
    ...request, apiKey, model: decisionModel, title: 'Babel Review Grader'
  });
  const grades = gradesFromDecisions(result.choices, computed.promptPacket);
  return {
    reviewActionId: input.reviewActionId,
    originalActionId: input.original.actionId,
    version: GRADING_VERSION,
    generatedAt: new Date().toISOString(),
    model: decisionModel, repaired: false, latencyMs: Date.now() - startedAt,
    grades: grades.map(grade => ({ ...grade,
      scoreCap: computed.promptPacket.scoreCaps[grade.category],
      evidence: computed.promptPacket.categoryEvidence[evidenceKeys[grade.category]]
    })),
    footprint: computed.promptPacket.editFootprint
  };
}
