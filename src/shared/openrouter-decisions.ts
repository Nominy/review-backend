import { OpenRouterError, OpenRouterInFlightBudgetError, parseMaybeJson } from './openrouter-client';
import { acquireOpenRouterSlot, readInFlightBudget } from './openrouter-budget';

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

/** OpenRouter's own `{ error: { message } }` text, so a 4xx says what was rejected; other bodies stay private. */
function upstreamReason(body: unknown, key: string): string {
  const error = body && typeof body === 'object' && 'error' in body ? body.error : undefined;
  const message = error && typeof error === 'object' && 'message' in error && typeof error.message === 'string' ? error.message : '';
  return message.split(key).join('[key]').replace(/\s+/g, ' ').trim().slice(0, 300).replace(/[.!\s]+$/, '');
}

/** A single paid decision request. Invalid/uncertain outcomes never trigger a repair call. */
export async function requestOpenRouterDecisions(input: {
  apiKey: string;
  model: string;
  state: unknown[];
  questions: Record<string, DecisionQuestion>;
  title: string;
}): Promise<DecisionResult> {
  const key = input.apiKey.trim();
  if (!key || /[\s\u0000-\u001f\u007f]/u.test(key)) throw new Error('A valid OpenRouter API key is required.');
  const questionIds = Object.keys(input.questions);
  if (!questionIds.length) return { choices: {}, rawContent: JSON.stringify({ answers: {} }), model: input.model };
  const signal = AbortSignal.timeout(180_000);
  const slot = await acquireOpenRouterSlot(key, signal);
  let payload: unknown;
  try {
    let response: Response;
    try {
      signal.throwIfAborted();
      response = await fetch('https://openrouter.ai/api/alpha/decisions', {
        method: 'POST', headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
          Accept: 'application/json', 'X-Title': input.title },
        body: JSON.stringify({ model: input.model, state: input.state, questions: input.questions, provider: { allow_fallbacks: false } }),
        signal, redirect: 'error'
      });
    } catch {
      throw new OpenRouterError(502, 'OpenRouter decision request failed or timed out. No automatic paid retry was made.');
    }
    if (!response.ok) {
      const body = parseMaybeJson((await response.text().catch(() => '')).slice(0, 8192));
      const budget = readInFlightBudget(response.status, body, response.headers);
      if (budget) {
        if (budget.retryAfterMs !== null) slot.defer(budget.retryAfterMs);
        throw new OpenRouterInFlightBudgetError(budget.retryAfterMs);
      }
      const reason = upstreamReason(body, key);
      throw new OpenRouterError(response.status, `OpenRouter decision request failed (HTTP ${response.status})${reason ? `: ${reason}` : ''}. No automatic paid retry was made.`);
    }
    payload = await response.json();
  } finally {
    slot.release();
  }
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
