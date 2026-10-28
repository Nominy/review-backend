import { OpenRouterError } from './openrouter-client';

export const DEFAULT_REVIEW_DECISION_MODEL = 'cloudflare/clef-omni';
export function resolveReviewDecisionModel(model?: string): string {
  const selected = model?.trim();
  if (!selected) return DEFAULT_REVIEW_DECISION_MODEL;
  if (selected.length > 128 || !/^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._:-]*$/i.test(selected)) {
    throw new Error('Enter a valid OpenRouter decision model ID.');
  }
  return selected;
}
export interface DecisionQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string | Record<string, unknown>>;
}
export interface DecisionResult {
  choices: Record<string, string>;
  rawContent: string;
  model: string;
}

/** A single paid decision request. Invalid/uncertain outcomes never trigger a repair call. */
export async function requestOpenRouterDecisions(input: {
  apiKey: string;
  model: string;
  state: unknown[];
  questions: Record<string, DecisionQuestion>;
  title: string;
  signal?: AbortSignal;
}): Promise<DecisionResult> {
  const key = input.apiKey.trim();
  if (!key || /[\s\u0000-\u001f\u007f]/u.test(key)) throw new Error('A valid OpenRouter API key is required.');
  const questionIds = Object.keys(input.questions);
  if (!questionIds.length) return { choices: {}, rawContent: JSON.stringify({ answers: {} }), model: input.model };
  const timeout = AbortSignal.timeout(180_000);
  const signal = input.signal ? AbortSignal.any([input.signal, timeout]) : timeout;
  let response: Response;
  try {
    response = await fetch('https://openrouter.ai/api/alpha/decisions', {
      method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
        Accept: 'application/json', 'X-Title': input.title },
      body: JSON.stringify({ model: input.model, state: input.state, questions: input.questions, provider: { allow_fallbacks: false } }),
      signal, redirect: 'error'
    });
  } catch {
    input.signal?.throwIfAborted();
    throw new OpenRouterError(502, 'OpenRouter decision request failed or timed out. No automatic paid retry was made.');
  }
  if (!response.ok) throw new OpenRouterError(response.status, `OpenRouter decision request failed (HTTP ${response.status}). No automatic paid retry was made.`);
  const payload: unknown = await response.json();
  const rawContent = JSON.stringify(payload);
  if (rawContent.includes(key)) throw new Error('OpenRouter returned unsafe decision metadata.');
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) || !('answers' in payload)) throw new Error('OpenRouter returned no typed decision answers.');
  const answers = payload.answers;
  if (!answers || typeof answers !== 'object' || Array.isArray(answers) ||
      Object.keys(answers).length !== questionIds.length || Object.keys(answers).some(id => !Object.hasOwn(input.questions, id))) {
    throw new Error('OpenRouter returned an incomplete or unexpected decision questionnaire.');
  }
  const choices: Record<string, string> = {};
  for (const id of questionIds) {
    const answer: unknown = (answers as Record<string, unknown>)[id];
    if (!answer || typeof answer !== 'object' || !('type' in answer) || answer.type !== 'choice' ||
        !('choice' in answer) || typeof answer.choice !== 'string' || !Object.hasOwn(input.questions[id].criteria, answer.choice)) {
      throw new Error(`OpenRouter returned an invalid choice for ${id}.`);
    }
    choices[id] = answer.choice;
  }
  return { choices, rawContent, model: input.model };
}
