import { afterEach, expect, test } from 'bun:test';
import { requestOpenRouterDecisions } from './openrouter-decisions';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const input = { apiKey: 'test-key-private', model: 'cloudflare/clef-omni', title: 'Review',
  state: ['Classify the correction'], questions: { change_7: { type: 'choice' as const,
    instructions: 'Choose a template', criteria: { none: 'No template', template_1: 'Changed ending' } } } };

test('decisions use typed questions and preserve the returned choice without chat or repair', async () => {
  let calls = 0;
  globalThis.fetch = (async (url: string | URL | Request, options?: RequestInit) => {
    calls++;
    expect(String(url)).toBe('https://openrouter.ai/api/alpha/decisions');
    const body = JSON.parse(String(options?.body));
    expect(body).toEqual({ model: input.model, state: input.state, questions: input.questions, provider: { allow_fallbacks: false } });
    expect(new Headers(options?.headers).get('authorization')).toBe('Bearer test-key-private');
    return Response.json({ id: 'decision-1', answers: { change_7: { type: 'choice', choice: 'template_1' } } });
  }) as typeof fetch;
  const result = await requestOpenRouterDecisions(input);
  expect(result.choices).toEqual({ change_7: 'template_1' });
  expect(JSON.parse(result.rawContent).id).toBe('decision-1');
  expect(calls).toBe(1);
});

test('contract C-PAID-1: incomplete or foreign decision answers reject instead of silently losing findings', async () => {
  for (const answers of [{}, { change_7: { type: 'choice', choice: 'foreign' } },
    { change_7: { type: 'text', choice: 'none' } }, { change_8: { type: 'choice', choice: 'none' } },
    { change_7: { type: 'choice', choice: 'none' }, extra: { type: 'choice', choice: 'none' } }]) {
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls++; return Response.json({ answers }); }, { preconnect: originalFetch.preconnect });
    await expect(requestOpenRouterDecisions(input)).rejects.toThrow();
    expect(calls).toBe(1);
  }
});

test('contract C-PAID-1: provider HTTP failure and uncertain transport outcomes do not issue another paid request', async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => { calls++; return new Response('secret upstream data', { status: 503 }); }, { preconnect: originalFetch.preconnect });
  await expect(requestOpenRouterDecisions(input)).rejects.toThrow('HTTP 503');
  expect(calls).toBe(1);
  calls = 0;
  globalThis.fetch = Object.assign(async () => { calls++; throw Error('private network details'); }, { preconnect: originalFetch.preconnect });
  await expect(requestOpenRouterDecisions(input)).rejects.toThrow('No automatic paid retry');
  expect(calls).toBe(1);
});

test('a rejected request reports OpenRouter\'s error message without the key or other upstream bodies', async () => {
  globalThis.fetch = Object.assign(async () => Response.json({ error: { code: 422, message: `Bad criteria for test-key-private\n at change_7` } }, { status: 422 }), { preconnect: originalFetch.preconnect });
  const error = await requestOpenRouterDecisions(input).catch((e: Error) => e);
  expect((error as Error).message).toBe('OpenRouter decision request failed (HTTP 422): Bad criteria for [key] at change_7. No automatic paid retry was made.');
});

test('empty questionnaire makes no provider call and response cannot echo the request credential', async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => { calls++; return Response.json({ answers: { change_7: { type: 'choice', choice: 'none' } }, echoed: input.apiKey }); }, { preconnect: originalFetch.preconnect });
  expect((await requestOpenRouterDecisions({ ...input, questions: {} })).choices).toEqual({});
  expect(calls).toBe(0);
  await expect(requestOpenRouterDecisions(input)).rejects.toThrow('unsafe decision metadata');
});
