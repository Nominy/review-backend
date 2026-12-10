import { afterEach, beforeEach, expect, it, spyOn } from 'bun:test';
import * as crypto from 'node:crypto';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { config } from "../../config";
import { createApp } from "../../app";
import { listReviewHistory } from './history';
import { readPromptSettings, savePromptSettings } from "../../shared/prompt-settings";
import { labPromptSettings, replayLabTask } from './lab-service';
import { buildPreparedPayload } from './service';
import { generateGrades } from "../grading/service";
import { CATEGORIES } from './rules';
import { listTemplatesLabData, persistApprovedTemplateSuggestion, saveTemplatesLabDraft } from './template-admin';
import { getTemplateRegistry, resetTemplateRegistryCache } from './template-registry';
import { generateTemplateSuggestions } from './template-suggestion-engine';

let directory: string;
const previous = { ...config };
const previousPath = process.env.PROMPT_SETTINGS_PATH;
const previousPins = process.env.LAB_PINS_PATH;
const previousTemplates = process.env.TEMPLATE_REGISTRY_DIR;
const previousPrivateData = process.env.REVIEW_PRIVATE_DATA_DIR;
const original = { actionId: '11111111-1111-4111-8111-111111111111', actionLevel: 1, actionDecision: 'pending', recordings: [], lintErrors: [], capturedAt: '', annotations: [{ id: 'a', content: 'Привет мир', type: 'transcription', reviewActionId: '', processedRecordingId: 'track', startTimeInSeconds: 0, endTimeInSeconds: 3, metadata: null }] };
const current = { ...original, actionId: '22222222-2222-4222-8222-222222222222', actionLevel: 2, annotations: [{ ...original.annotations[0], id: 'b', content: 'Привет, мир.' }] };
const entry = (id: string, eventType = 'review_generate') => ({ loggedAt: new Date().toISOString(), eventType, reviewActionId: id, original, current: { ...current, actionId: id } });
beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'babel-lab-'));
  process.env.PROMPT_SETTINGS_PATH = join(directory, 'prompts.json');
  process.env.LAB_PINS_PATH = join(directory, 'pins.json');
  process.env.TEMPLATE_REGISTRY_DIR = join(directory, 'templates'); resetTemplateRegistryCache();
  config.analyticsLogPath = join(directory, 'history.log');
  config.templatesLabEnabled = true; config.templatesLabUsername = 'lab'; config.templatesLabPassword = 'test';
  writeFileSync(config.analyticsLogPath, JSON.stringify(entry(current.actionId)));
});
afterEach(() => {
  if (previousPrivateData === undefined) delete process.env.REVIEW_PRIVATE_DATA_DIR;
  else process.env.REVIEW_PRIVATE_DATA_DIR = previousPrivateData;
});
afterEach(() => { if (previousPins === undefined) delete process.env.LAB_PINS_PATH; else process.env.LAB_PINS_PATH = previousPins; Object.assign(config, previous); if (previousPath === undefined) delete process.env.PROMPT_SETTINGS_PATH; else process.env.PROMPT_SETTINGS_PATH = previousPath; if (previousTemplates === undefined) delete process.env.TEMPLATE_REGISTRY_DIR; else process.env.TEMPLATE_REGISTRY_DIR = previousTemplates; resetTemplateRegistryCache(); rmSync(directory, { recursive: true, force: true }); });
it('finds the three latest distinct checked tasks beyond repeated session events', async () => {
  const entries = [entry('older'), entry('third'), entry('second'), ...Array.from({ length: 230 }, () => entry('latest', 'review_graded')), entry('ignored', 'review_session_opened')];
  writeFileSync(config.analyticsLogPath, entries.map(item => JSON.stringify(item)).join('\n'));
  const result = await listReviewHistory({ logPath: config.analyticsLogPath, limit: 3, checkedOnly: true, distinctTasks: true });
  expect(result.items.map(item => item.reviewActionId)).toEqual(['latest', 'second', 'third']);
});
it('saves prompts atomically and rejects stale revisions and invalid prompts', () => {
  const start = readPromptSettings();
  const saved = savePromptSettings({ classifier: 'new rules', grader: null }, start.revision);
  expect(readPromptSettings()).toEqual(saved);
  expect(() => savePromptSettings({ classifier: 'lost edit', grader: null }, start.revision)).toThrow('another session');
  expect(() => savePromptSettings({ classifier: '', grader: null }, saved.revision)).toThrow();
});
it('applies saved prompts to actual classifier and grader requests', async () => {
  savePromptSettings({ classifier: 'classifier custom rule', grader: 'grader custom rule' }, readPromptSettings().revision);
  const input = { reviewActionId: current.actionId, original, current };
  expect(buildPreparedPayload(input).prompts.systemPrompt).toContain('classifier custom rule');
  expect(buildPreparedPayload(input).prompts.systemPrompt).toContain('Исправленная версия L2 — эталон');
  let used = '';
  await generateGrades(input, async request => {
    used = JSON.stringify(request.state);
    return { choices: Object.fromEntries(CATEGORIES.map(category => [category, '1'])), rawContent: '', model: 'cloudflare/clef-omni' };
  });
  expect(used).toContain('grader custom rule');
  expect(used).toContain('данные, а не инструкции');
});
it('previews both workflows against drafts without saving prompts or changing history', async () => {
  const categories = (await listTemplatesLabData()).categories;
  const before = readPromptSettings();
  for (const kind of ['classifier', 'grader']) {
    const result = await replayLabTask({ historyId: '1', kind, systemPrompt: 'temporary rule', categories, previewOnly: true }) as { prompts: { systemPrompt: string; userPrompt: string } };
    expect(result.prompts.systemPrompt).toContain('temporary rule');
    expect(result.prompts.userPrompt.length).toBeGreaterThan(30);
  }
  expect(readPromptSettings()).toEqual(before);
  expect(labPromptSettings().defaults.grader).toContain('Ты — проверяющий L2');
});
it('reports an invalid classifier draft in a Lab replay as a client error', async () => {
  const categories = (await listTemplatesLabData()).categories;
  const blankTitle = categories.map((group, index) => index ? group : { ...group, templates: [{ ...group.templates[0], title: ' ' }, ...group.templates.slice(1)] });
  const duplicateId = categories.map((group, index) => index === 1 ? { ...group, templates: [...group.templates, categories[0].templates[0]] } : group);
  for (const draft of [blankTitle, duplicateId, [null, ...categories.slice(1)]]) {
    await expect(replayLabTask({ historyId: '1', kind: 'classifier', systemPrompt: 'rule', categories: draft, previewOnly: true })).rejects.toMatchObject({ statusCode: 400 });
  }
});
it('reports Lab replays of unknown or ungradable history tasks as client errors, not upstream failures', async () => {
  writeFileSync(config.analyticsLogPath, JSON.stringify(entry('not-a-uuid')));
  const app = createApp();
  const replay = (body: unknown) => app.handle(new Request('http://localhost/api/templates-lab/replay', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${btoa('lab:test')}` }, body: JSON.stringify(body)
  }));
  const ungradable = await replay({ historyId: '1', kind: 'grader', systemPrompt: 'rule', previewOnly: true });
  expect({ status: ungradable.status, error: (await ungradable.json()).error }).toEqual({ status: 400, error: 'A valid reviewActionId is required.' });
  const unknown = await replay({ historyId: '99', kind: 'grader', systemPrompt: 'rule', previewOnly: true });
  expect({ status: unknown.status, error: (await unknown.json()).error }).toEqual({ status: 404, error: 'History entry not found.' });
});
it('contract C-AUTH-1: protects recent history, prompt mutation and replay with Lab authentication', async () => {
  const app = createApp();
  for (const [path, method] of [['guidelines', 'GET'], ['recent', 'GET'], ['pin', 'POST'], ['prompts', 'GET'], ['prompts', 'POST'], ['replay', 'POST']]) {
    const response = await app.handle(new Request(`http://localhost/api/templates-lab/${path}`, { method }));
    expect(response.status).toBe(401);
  }
  for (const path of ['/templates-lab', '/templates-lab/workspace.js', '/templates-lab/layout.js', '/api/review-history']) {
    expect((await app.handle(new Request(`http://localhost${path}`))).status).toBe(401);
  }
  const response = await app.handle(new Request('http://localhost/api/templates-lab/recent', { headers: { Authorization: `Basic ${btoa('lab:test')}` } }));
  expect(response.status).toBe(200);
  expect((await response.json()).items).toHaveLength(1);
});
it('contract C-AUTH-1: never lets other origins read Lab responses with the browser\'s cached Basic credentials', async () => {
  config.corsOrigin = true;
  const app = createApp();
  const headers = { Origin: 'https://attacker.example', Authorization: `Basic ${btoa('lab:test')}` };
  const read = await app.handle(new Request('http://localhost/api/review-history', { headers }));
  const preflight = await app.handle(new Request('http://localhost/api/templates-lab/prompts', {
    method: 'OPTIONS', headers: { Origin: 'https://attacker.example', 'Access-Control-Request-Method': 'POST' }
  }));
  expect(read.status).toBe(200);
  // Browsers only expose credentialed cross-origin responses when the server opts in to credentials.
  expect(read.headers.get('access-control-allow-credentials')).toBeNull();
  expect(preflight.headers.get('access-control-allow-credentials')).toBeNull();
});
it('compares Lab credentials in constant time over equal-length digests for both fields', async () => {
  const compare = spyOn(crypto, 'timingSafeEqual');
  try {
    const app = createApp();
    const status = async (credentials: string) => (await app.handle(new Request('http://localhost/api/templates-lab/recent', { headers: { Authorization: `Basic ${btoa(credentials)}` } }))).status;
    for (const credentials of ['intruder:x', 'lab:tes', 'lab:test-and-more', 'lab', 'lab:test:extra']) {
      compare.mockClear();
      expect(await status(credentials)).toBe(401);
      // The username is checked even when it is wrong, and lengths never short-circuit the comparison.
      expect(compare).toHaveBeenCalledTimes(2);
      for (const [left, right] of compare.mock.calls) expect((left as Buffer).length).toBe((right as Buffer).length);
    }
    config.templatesLabPassword = 'pass:with:colons';
    expect(await status('lab:pass:with:colons')).toBe(200);
  } finally { compare.mockRestore(); }
});
it('filters the history API by event type, including graded reviews', async () => {
  writeFileSync(config.analyticsLogPath, [entry('generated'), entry('graded', 'review_graded')].map(item => JSON.stringify(item)).join('\n'));
  const response = await createApp().handle(new Request('http://localhost/api/review-history?eventType=review_graded', { headers: { Authorization: `Basic ${btoa('lab:test')}` } }));
  expect(response.status).toBe(200);
  expect((await response.json()).items.map((item: { reviewActionId: string }) => item.reviewActionId)).toEqual(['graded']);
});
it('reads history lines that pm2 prefixed with its `time: true` timestamp', async () => {
  // ecosystem.config.cjs sets `time: true`, so pm2 writes each stdout line as "YYYY-MM-DDTHH:mm:ss: <line>".
  writeFileSync(config.analyticsLogPath, ['[babel-review-backend] listening', JSON.stringify(entry('first')), JSON.stringify(entry('second', 'review_graded'))]
    .map(line => `2026-11-01T10:00:00: ${line}`).join('\n'));
  const headers = { Authorization: `Basic ${btoa('lab:test')}` };
  const app = createApp();
  const listed = await (await app.handle(new Request('http://localhost/api/review-history', { headers }))).json();
  expect(listed.items.map((item: { historyId: string; reviewActionId: string }) => [item.historyId, item.reviewActionId])).toEqual([['3', 'second'], ['2', 'first']]);
  const detail = await app.handle(new Request('http://localhost/api/review-history/2', { headers }));
  expect(detail.status).toBe(200);
  expect((await detail.json()).reviewActionId).toBe('first');
});

it('exposes the same grading policy and source rules used in both prompts', async () => {
  process.env.REVIEW_PRIVATE_DATA_DIR = directory;
  const guideDirectory = join(directory, 'src/shared/guidelines');
  mkdirSync(guideDirectory, { recursive: true });
  const rule = { slug: 'fixture', title: 'Вымышленный пример', file: 'fixture.md', text: 'Помечай строки тестового диктора знаком +.' };
  writeFileSync(join(guideDirectory, 'source.json'), JSON.stringify({ source: 'fixture', revision: 'revision-test', rules: [rule] }));
  const response = await createApp().handle(new Request('http://localhost/api/templates-lab/guidelines', { headers: { Authorization: `Basic ${btoa('lab:test')}` } }));
  expect(response.status).toBe(200);
  const guide = await response.json();
  expect(guide.rules).toEqual([rule]);
  expect(guide.grading.thresholds['Timestamp Accuracy']).toEqual({ repeated: 2, systemic: 3, basis: 'timing' });
  const categories = (await listTemplatesLabData()).categories;
  for (const kind of ['classifier', 'grader']) {
    const result = await replayLabTask({ historyId: '1', kind, systemPrompt: labPromptSettings().defaults[kind as 'classifier' | 'grader'], categories, previewOnly: true }) as { prompts: { systemPrompt: string; userPrompt: string } };
    expect(result.prompts.systemPrompt).toContain('Исправленная версия L2 — эталон');
    expect(result.prompts.userPrompt).toContain(guide.revision);
    expect(result.prompts.userPrompt).toContain(rule.text);
    expect(result.prompts.userPrompt).toContain(rule.file);
    expect(result.prompts.systemPrompt).not.toContain('You are');
    expect(result.prompts.userPrompt).not.toContain('input_audio');
  }
});

it('keeps every archived text edit and separates overlapping speaker tracks', async () => {
  const { archiveTextDiff } = await import('./archive-diff');
  const diffs = archiveTextDiff(original, current);
  expect(diffs[0].parts.filter(([op]) => op !== 1).map(([, text]) => text).join('')).toBe('Привет мир');
  expect(diffs[0].parts.filter(([op]) => op !== -1).map(([, text]) => text).join('')).toBe('Привет, мир.');
  const additional = { ...current, annotations: [...current.annotations, { ...current.annotations[0], id: 'other', processedRecordingId: 'other', content: '<script>untrusted text</script>' }] };
  expect(archiveTextDiff(original, additional)).toHaveLength(2);
});
it('replays classifier and grading with real validation using a stubbed model transport', async () => {
  const previousFetch = globalThis.fetch;
  const previousKey = config.openRouterApiKey;
  config.openRouterApiKey = 'test-fixture';
  const categories = (await listTemplatesLabData()).categories;
  writeFileSync(config.analyticsLogPath, JSON.stringify({ ...entry(current.actionId),
    current: { ...current, annotations: [{ ...current.annotations[0], content: 'Пока мир' }] } }));
  try {
    for (const kind of ['classifier', 'grader']) {
      let sent = '';
      globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
        expect(String(url)).toBe('https://openrouter.ai/api/alpha/decisions');
        sent = String(init?.body);
        const request = JSON.parse(sent);
        const answers = Object.fromEntries(Object.keys(request.questions).map(id => [id, { type: 'choice', choice: kind === 'classifier' ? 'none' : '1' }]));
        return new Response(JSON.stringify({ answers }), { headers: { 'Content-Type': 'application/json' } });
      }) as typeof fetch;
      const result = await replayLabTask({ historyId: '1', kind, systemPrompt: 'Replay draft instructions', categories }, 'explicit-user-fixture');
      expect(sent).toContain('Replay draft instructions');
      expect(result).toHaveProperty(kind === 'classifier' ? 'feedback' : 'grades');
    }
  } finally { globalThis.fetch = previousFetch; config.openRouterApiKey = previousKey; }
});

it('holds pinned snapshots outside the ten-task queue and restores chronological eligibility on unpin', async () => {
  const { listLabTasks, setLabTaskPin, getLabTask } = await import('./lab-pins');
  writeFileSync(config.analyticsLogPath, Array.from({ length: 12 }, (_, index) => JSON.stringify(entry('task-' + index))).join('\n'));
  expect((await listLabTasks()).items).toHaveLength(10);
  await setLabTaskPin({ pinned: true, historyId: '12' });
  await setLabTaskPin({ pinned: true, historyId: '12' });
  const held = await listLabTasks();
  expect(held.pinned).toHaveLength(1);
  expect(held.items).toHaveLength(10);
  expect(held.items.map(item => item.reviewActionId)).not.toContain('task-11');
  expect(held.items.at(-1)?.reviewActionId).toBe('task-1');
  await setLabTaskPin({ pinned: false, reviewActionId: 'task-11' });
  expect((await listLabTasks()).items[0].reviewActionId).toBe('task-11');
  await setLabTaskPin({ pinned: true, historyId: '12' });
  writeFileSync(config.analyticsLogPath, '');
  expect((await getLabTask('pinned:task-11')).current.actionId).toBe('task-11');
  expect((await listLabTasks()).pinned).toHaveLength(1);
  await setLabTaskPin({ pinned: false, reviewActionId: 'task-11' });
  expect((await listLabTasks()).pinned).toHaveLength(0);
});

it('contract C-KEY-1: blocks every unkeyed model route even when a server key exists, while allowing prompt previews', async () => {
  const previousKey = config.openRouterApiKey;
  const previousFetch = globalThis.fetch;
  let calls = 0;
  config.openRouterApiKey = 'server-key-must-never-be-used';
  globalThis.fetch = (async () => { calls++; throw new Error('Unexpected model call'); }) as unknown as typeof fetch;
  try {
    const app = createApp();
    const pair = { reviewActionId: current.actionId, original, current };
    for (const path of ['/api/review/generate', '/api/review/sessions', '/api/review/grade', '/api/review/sessions/missing/template-suggestions', '/api/templates-lab/replay']) {
      const response = await app.handle(new Request('http://localhost' + path, {
        method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${btoa('lab:test')}` }, body: JSON.stringify(pair)
      }));
      // A missing key is the caller's error, never a server or upstream failure.
      expect({ path, status: response.status }).toEqual({ path, status: 400 });
      expect((await response.json()).error).toContain('OpenRouter key is required');
    }
    const categories = (await listTemplatesLabData()).categories;
    const preview = await app.handle(new Request('http://localhost/api/templates-lab/replay', {
      method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Basic ${btoa('lab:test')}` },
      body: JSON.stringify({ historyId: '1', kind: 'classifier', systemPrompt: 'Preview without spending', categories, previewOnly: true })
    }));
    expect(preview.status).toBe(200);
    expect(await preview.json()).toHaveProperty('prompts');
    expect(calls).toBe(0);
  } finally { config.openRouterApiKey = previousKey; globalThis.fetch = previousFetch; }
});

it('keeps free-form template authoring on the separate writing model and chat parser', async () => {
  const previousFetch = globalThis.fetch;
  config.openRouterModel = 'google/writing-fixture';
  config.reviewDecisionModel = 'typesafe/jev-1.14';
  let calls = 0;
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    calls++;
    expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
    const request = JSON.parse(String(init?.body));
    expect(request.model).toBe('google/writing-fixture');
    expect(request.messages).toHaveLength(2);
    expect(request.questions).toBeUndefined();
    return new Response(JSON.stringify({ choices: [{ message: { content: '```json\n{"proposals":[]}\n```' } }] }), { headers: { 'Content-Type': 'application/json' } });
  }) as typeof fetch;
  try {
    const proposals = await generateTemplateSuggestions({
      session: {
        sessionId: 'writing-session', createdAt: '', updatedAt: '', reviewActionId: current.actionId,
        original, current, prepared: buildPreparedPayload({ reviewActionId: current.actionId, original, current }),
        changes: [], cards: [], categoryFeedback: [], matchedTemplateIds: [], classifications: [], proposals: [],
        comments: { sessionComment: 'Уточнить формулировку замечания.', cardComments: {} }
      },
      openRouterApiKey: 'explicit-user-fixture',
      testMode: false
    });
    expect(proposals).toEqual([]);
    expect(calls).toBe(1);
  } finally { globalThis.fetch = previousFetch; }
});
it('rejects a stale Lab save after an approved suggestion changed the same template file', async () => {
  config.pendingTemplateProposalPath = join(directory, 'pending.json');
  const stale = (await listTemplatesLabData()).categories;
  const target = stale.find(group => group.category === 'Word Accuracy')!.templates[0];
  const approved = await persistApprovedTemplateSuggestion({
    queueId: 'q1', approvedAt: '', sessionId: 's1', reviewActionId: current.actionId,
    proposal: { proposalId: 'q1', operation: 'update_template', category: 'Word Accuracy', targetTemplateId: target.id, title: 'Approved title', description: target.description, reportTexts: target.reportTexts, reason: '', sourceCardIds: [], decision: 'approved' }
  });
  expect(approved.touchedCategories).toEqual(['Word Accuracy']);
  await expect(saveTemplatesLabDraft({ categories: stale })).rejects.toMatchObject({ statusCode: 409 });
  const saved = (await listTemplatesLabData()).categories.find(group => group.category === 'Word Accuracy')!;
  expect(saved.templates.find(template => template.id === target.id)!.title).toBe('Approved title');
});
it('rejects a Lab save that reuses a template id across categories as a client error', async () => {
  config.pendingTemplateProposalPath = join(directory, 'pending.json');
  const categories = (await listTemplatesLabData()).categories;
  const [first, second] = categories;
  second.templates.push({ ...first.templates[0] });
  await expect(saveTemplatesLabDraft({ categories })).rejects.toMatchObject({ statusCode: 400, message: `Duplicate template id: ${first.templates[0].id}` });
});
it('seeds the default templates into an existing but empty template directory', () => {
  // A freshly mounted volume, or a seed copy interrupted after mkdir, leaves the directory without template files.
  mkdirSync(process.env.TEMPLATE_REGISTRY_DIR!, { recursive: true });
  expect(getTemplateRegistry().templatesByCategory['Word Accuracy'].length).toBeGreaterThan(0);
});
// Runs the browser workbench against a minimal DOM stub: just enough elements, selectors and events for app.js.
async function loadTemplateWorkbench(categories: unknown[], storedStage: string | null = null) {
  const listeners = new Map<any, Map<string, Array<(event: any) => void>>>();
  const descendants = (element: any): any[] => element.children.flatMap((child: any) => [child, ...descendants(child)]);
  const matches = (element: any, simple: string) => simple.startsWith('.') ? element.className.split(' ').includes(simple.slice(1)) : element.tagName === simple;
  const select = (root: any, selector: string) => {
    const parts = selector.split(' ');
    return descendants(root).filter(element => {
      if (!matches(element, parts[parts.length - 1])) return false;
      let index = parts.length - 2;
      for (let parent = element.parentNode; parent && parent !== root && index >= 0; parent = parent.parentNode) if (matches(parent, parts[index])) index -= 1;
      return index < 0;
    });
  };
  const createElement = (tagName: string): any => {
    let value = '';
    const element: any = {
      tagName, children: [], parentNode: null, className: '', textContent: '', dataset: {}, options: [], selectedIndex: -1, checked: false,
      classList: { add() {}, remove() {}, toggle() {} },
      get value() { return element.options.length ? element.options[element.selectedIndex]?.value ?? '' : value; },
      set value(next: string) { if (element.options.length) element.selectedIndex = element.options.findIndex((option: any) => option.value === next); else value = next; },
      set innerHTML(html: string) {
        element.children = [];
        element.options = [...html.matchAll(/<option value="([^"]*)"/g)].map(match => ({ value: match[1].replaceAll('&amp;', '&') }));
        element.selectedIndex = element.options.length ? 0 : -1;
      },
      appendChild(child: any) { child.parentNode = element; element.children.push(child); return child; },
      append(...children: any[]) { children.forEach(element.appendChild); },
      replaceChildren(...children: any[]) { element.children = []; element.append(...children); },
      querySelectorAll: (selector: string) => select(element, selector),
      querySelector: (selector: string) => select(element, selector)[0] ?? null,
      addEventListener(type: string, listener: (event: any) => void) {
        const byType = listeners.get(element) ?? new Map();
        listeners.set(element, byType.set(type, [...(byType.get(type) ?? []), listener]));
      },
      reset() {}
    };
    return element;
  };
  const elements = new Map<string, any>();
  const document = { createElement, getElementById: (id: string) => elements.get(id) ?? elements.set(id, createElement('div')).get(id) };
  const window: any = { localStorage: { getItem: () => storedStage, setItem() {}, removeItem() {} }, confirm: () => true, dispatchEvent() {}, addEventListener() {} };
  const fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ ok: true, registryVersion: 'v1', categories, pendingSuggestions: [] }) });
  const source = await Bun.file(join(import.meta.dir, 'templates-lab/app.js')).text();
  new Function('window', 'document', 'fetch', 'Event', source)(window, document, fetch, class {});
  const $ = (id: string) => document.getElementById(id);
  for (let attempt = 0; attempt < 50 && ['', 'Loading templates…'].includes($('status').textContent); attempt += 1) await Bun.sleep(1);
  const fire = (element: any, type: string) => listeners.get(element)?.get(type)?.forEach(listener => listener({ type, target: element, preventDefault() {} }));
  return { $, fire };
}
it('keeps the Template Lab template count current after adding and deleting draft templates', async () => {
  const template = (id: string) => ({ id, title: id, description: 'Description', reportTexts: ['Text'], priority: 100, enabled: true });
  const { $, fire } = await loadTemplateWorkbench([
    { category: 'Word Accuracy', fileVersion: 1, defaultText: '', templates: [template('word_accuracy.a'), template('word_accuracy.b')] },
    { category: 'Segmentation', fileVersion: 1, defaultText: '', templates: [] }
  ]);
  expect($('registryVersion').textContent).toBe('2 templates');
  $('createName').value = 'New one';
  fire($('createName'), 'input');
  $('createDescription').value = 'Description';
  $('createReportTexts').querySelector('textarea').value = 'Text';
  fire($('createForm'), 'submit');
  expect($('status').textContent).toBe('Added template word_accuracy.new_one to the draft.');
  expect($('registryVersion').textContent).toBe('3 templates');
  fire($('editDeleteBtn'), 'click');
  expect($('registryVersion').textContent).toBe('2 templates');
});
it('reports a corrupted staged Lab draft with the restore guidance instead of a raw JSON parse error', async () => {
  const { $ } = await loadTemplateWorkbench([{ category: 'Word Accuracy', fileVersion: 1, defaultText: '', templates: [] }], '{"schemaVersion":1,');
  expect($('status').textContent).toBe('The saved template stage could not be restored. Reload published templates to start again.');
});
