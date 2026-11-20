import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { createApp, type CreatedApp } from "../../app";
import { config } from "../../config";
import { AppealDailyLimiter } from "./appeal";

const EXTENSION_ORIGIN = "chrome-extension://dldjgploldmldipplklepcpjdjhehald";
const APPEAL_KEY = "appeal-server-key-fixture";
const INSTALL = "install_0123-abcdEF";
const POINTS = [
  { id: "2.7.7", title: "Величины и измерения" },
  { id: "3.1", title: "Теги протяжной речи" },
  { id: "4", title: "Буква ё" }
];
const PRESET_ITEM = {
  key: "seg-17:text",
  kind: "text",
  before: "прошёл 5-й километр за утро",
  after: "прошёл 5 километр за утро",
  detail: "one word changed",
  point: "2.7.7",
  excerpt: "Порядковые числительные записываются цифрами с наращением."
};
const OPEN_ITEM = { key: "seg-18:text", kind: "text", before: "ну да конечно", after: "ну-у да конечно" };

const realFetch = globalThis.fetch;
const previous = { testMode: config.openRouterTestMode, model: config.openRouterModel, serverKey: config.openRouterApiKey };
let server: CreatedApp;
let base: string;
type ChatRequestBody = {
  model: string;
  max_tokens: number;
  response_format: { type: string; json_schema: { strict: boolean } };
  messages: Array<{ role: string; content: string }>;
};
let modelCalls: Array<{ url: string; authorization: string | null; body: ChatRequestBody }>;

// Sixty served requests in one test outran the 5 s default on a loaded Windows host.
setDefaultTimeout(30_000);

function serve(options: Parameters<typeof createApp>[0] = { helperAppealApiKey: APPEAL_KEY }) {
  server?.stop();
  server = createApp(options).listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.server!.port}`;
}

/** Answers every OpenRouter request from `answer`; requests to the served app go to the real fetch. */
function stubModel(answer: () => Response) {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://openrouter.ai/")) return realFetch(input, init);
    modelCalls.push({
      url,
      authorization: new Headers(init?.headers).get("authorization"),
      body: JSON.parse(String(init?.body))
    });
    return Promise.resolve(answer());
  }) as unknown as typeof fetch;
}

function chat(content: string) {
  return new Response(JSON.stringify({ choices: [{ message: { content } }] }), {
    status: 200,
    headers: { "Content-Type": "application/json" }
  });
}

function answers(...items: Array<{ n: number; point: string; note: string }>) {
  return () => chat(JSON.stringify({ items }));
}

function appeal(overrides: Record<string, unknown> = {}) {
  return { install: INSTALL, points: POINTS, items: [PRESET_ITEM, OPEN_ITEM], ...overrides };
}

function post(body: unknown, headers: Record<string, string> = {}) {
  return realFetch(`${base}/api/helper/appeal/suggest`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: EXTENSION_ORIGIN, "X-Forwarded-For": "198.51.100.7", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body)
  });
}

beforeEach(() => {
  modelCalls = [];
  config.openRouterTestMode = false;
  config.openRouterModel = "google/appeal-fixture";
  serve();
});

afterEach(() => {
  server.stop();
  globalThis.fetch = realFetch;
  config.openRouterTestMode = previous.testMode;
  config.openRouterModel = previous.model;
  config.openRouterApiKey = previous.serverKey;
});

describe("Helper appeal suggestions over served HTTP", () => {
  it("contract C-APPEAL-1: answers every item once in request order, keeps a preset point and writes one note each in a single model call", async () => {
    // The model answers out of order, tries to move the preset point and repeats the point number in its note.
    stubModel(answers(
      { n: 2, point: "3.1", note: "добавлен тег\nпротяжной речи (п. 3.1)." },
      { n: 1, point: "4", note: "п. 2.7.7: удалено наращивание числительного" }
    ));
    const response = await post(appeal());
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
    expect(await response.json()).toEqual({
      items: [
        { key: "seg-17:text", point: "2.7.7", note: "удалено наращивание числительного" },
        { key: "seg-18:text", point: "3.1", note: "добавлен тег протяжной речи" }
      ],
      remaining: 59
    });

    expect(modelCalls).toHaveLength(1);
    const [call] = modelCalls;
    expect(call.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(call.authorization).toBe(`Bearer ${APPEAL_KEY}`);
    expect(call.body.model).toBe("google/appeal-fixture");
    expect(call.body.response_format.type).toBe("json_schema");
    expect(call.body.response_format.json_schema.strict).toBe(true);
    expect(call.body.max_tokens).toBeGreaterThan(0);
    const [system, user] = call.body.messages;
    expect(system.content).toContain("удалено наращивание числительного");
    expect(user.content).toContain("3.1 — Теги протяжной речи");
    expect(user.content).toContain(PRESET_ITEM.excerpt);
    expect(user.content).toContain("one word changed");
    // Client keys and the install id stay on the server.
    expect(JSON.stringify(call.body)).not.toContain("seg-17");
    expect(JSON.stringify(call.body)).not.toContain(INSTALL);
  });

  it("contract C-APPEAL-1: a point that was not offered becomes null and a note is cut to 140 characters", async () => {
    stubModel(answers(
      { n: 1, point: "7.7.7", note: "изменено ".repeat(30) },
      { n: 2, point: "", note: "добавлен тег протяжной речи" }
    ));
    const items = [
      { ...OPEN_ITEM, key: "invented" },
      { ...OPEN_ITEM, key: "unsure" },
      { ...OPEN_ITEM, key: "skipped" },
      { ...PRESET_ITEM, key: "skipped-preset" }
    ];
    const response = await post(appeal({ items }));
    expect(response.status).toBe(200);
    const body = await response.json();
    expect(body.items.map((item: { key: string }) => item.key)).toEqual(["invented", "unsure", "skipped", "skipped-preset"]);
    expect(body.items[0].point).toBeNull();
    expect(body.items[0].note.length).toBeLessThanOrEqual(140);
    expect(body.items[0].note.length).toBeGreaterThan(130);
    expect(body.items[1]).toEqual({ key: "unsure", point: null, note: "добавлен тег протяжной речи" });
    // Items the model left out still appear, without a note; a preset point is kept even then.
    expect(body.items[2]).toEqual({ key: "skipped", point: null, note: "" });
    expect(body.items[3]).toEqual({ key: "skipped-preset", point: "2.7.7", note: "" });
    expect(modelCalls).toHaveLength(1);
  });

  it("contract C-APPEAL-2: a malformed body is answered 400 naming the field, before any model call and without using up the limit", async () => {
    stubModel(answers({ n: 1, point: "3.1", note: "добавлен тег протяжной речи" }));
    const item = (overrides: Record<string, unknown>) => ({ items: [{ ...PRESET_ITEM, ...overrides }] });
    const cases: Array<[unknown, string]> = [
      ["{not json", "body"],
      [[appeal()], "body"],
      [appeal({ padding: "x".repeat(64 * 1024) }), "body"],
      [appeal({ install: "short" }), "install"],
      [appeal({ install: "has spaces in it" }), "install"],
      [appeal({ points: [] }), "points"],
      [appeal({ points: Array.from({ length: 401 }, (_, index) => ({ id: `1.${index}`, title: "t" })) }), "points"],
      [appeal({ points: [POINTS[0], { id: "2.7.x", title: "t" }] }), "points[1].id"],
      [appeal({ points: [{ id: "1.2.3.4.5.6", title: "t" }] }), "points[0].id"],
      [appeal({ points: [{ id: "2.7.7", title: "т".repeat(161) }] }), "points[0].title"],
      [appeal({ items: [] }), "items"],
      [appeal({ items: Array.from({ length: 21 }, (_, index) => ({ ...OPEN_ITEM, key: `k${index}` })) }), "items"],
      [appeal({ items: ["text"] }), "items[0]"],
      [appeal(item({ key: "" })), "items[0].key"],
      [appeal(item({ key: "k".repeat(65) })), "items[0].key"],
      [appeal({ items: [OPEN_ITEM, OPEN_ITEM] }), "items[1].key"],
      [appeal(item({ kind: "audio" })), "items[0].kind"],
      [appeal(item({ before: "б".repeat(1201) })), "items[0].before"],
      [appeal(item({ after: 11 })), "items[0].after"],
      [appeal(item({ detail: "d".repeat(301) })), "items[0].detail"],
      [appeal(item({ point: "9.9" })), "items[0].point"],
      [appeal(item({ excerpt: "e".repeat(2501) })), "items[0].excerpt"]
    ];
    for (const [body, detail] of cases) {
      const response = await post(body);
      expect({ detail, status: response.status, body: await response.json() })
        .toEqual({ detail, status: 400, body: { error: "invalid", detail } });
    }
    expect(modelCalls).toHaveLength(0);

    // Optional fields may be null or absent, and texts may be empty.
    const accepted = await post(appeal({ items: [{ key: "k", kind: "timestamp", before: "", after: "", detail: null, point: null, excerpt: null }] }));
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).remaining).toBe(59);
  });

  it("contract C-APPEAL-2: the 61st request of an install in a UTC day is refused with 429, and an address stops at 300", async () => {
    stubModel(answers(
      { n: 1, point: "2.7.7", note: "удалено наращивание числительного" },
      { n: 2, point: "3.1", note: "добавлен тег протяжной речи" }
    ));
    for (let request = 1; request <= 60; request++) {
      const response = await post(appeal());
      expect(response.status).toBe(200);
      expect((await response.json()).remaining).toBe(60 - request);
    }
    const limited = await post(appeal());
    expect(limited.status).toBe(429);
    const body = await limited.json();
    expect(body).toEqual({ error: "limit", retryAfterSeconds: expect.any(Number) });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    expect(limited.headers.get("retry-after")).toBe(String(body.retryAfterSeconds));
    expect(modelCalls).toHaveLength(60);
    // Another install is not affected, also from another address.
    expect((await post(appeal({ install: "another-install-id" }))).status).toBe(200);
    expect((await post(appeal({ install: "third-install-id" }), { "X-Forwarded-For": "198.51.100.8" })).status).toBe(200);

    const limiter = new AppealDailyLimiter();
    const lateEvening = Date.parse("2026-11-20T23:59:30Z");
    for (let request = 0; request < 300; request++) {
      expect(limiter.admit(`install-${request % 5}`, "203.0.113.9", lateEvening).retryAfterSeconds).toBe(0);
    }
    expect(limiter.admit("install-fresh", "203.0.113.9", lateEvening)).toEqual({ remaining: 0, retryAfterSeconds: 30 });
    expect(limiter.admit("install-fresh", "203.0.113.10", lateEvening)).toEqual({ remaining: 59, retryAfterSeconds: 0 });
    // The next UTC day starts both counts again.
    expect(limiter.admit("install-0", "203.0.113.9", lateEvening + 30_000)).toEqual({ remaining: 59, retryAfterSeconds: 0 });
  });

  it("contract C-APPEAL-2: a failed or unusable model answer is 502 after exactly one paid request", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failures = [
        () => new Response(JSON.stringify({ error: { message: "provider down" } }), { status: 500 }),
        () => new Response("rate limited", { status: 429 }),
        () => chat(""),
        () => chat("я не могу ответить в формате JSON"),
        () => chat(JSON.stringify({ items: [{ n: 9, point: "3.1", note: "чужой номер" }] })),
        () => { throw new TypeError("socket closed"); }
      ];
      for (const failure of failures) {
        modelCalls = [];
        stubModel(failure);
        const response = await post(appeal());
        expect(response.status).toBe(502);
        expect(await response.json()).toEqual({ error: "upstream" });
        expect(modelCalls).toHaveLength(1);
      }
      expect(logged).toHaveBeenCalledTimes(failures.length);
      // Each attempt was paid for (or may have been), so it counts against the daily limit.
      stubModel(answers({ n: 1, point: "2.7.7", note: "удалено наращивание числительного" }));
      expect((await (await post(appeal())).json()).remaining).toBe(60 - failures.length - 1);
    } finally {
      logged.mockRestore();
    }
  });

  it("contract C-APPEAL-2: without its own server key the route answers 503 and never spends OPENROUTER_API_KEY", async () => {
    stubModel(answers({ n: 1, point: "2.7.7", note: "удалено наращивание числительного" }));
    config.openRouterApiKey = "server-key-must-never-be-used";
    serve({ helperAppealApiKey: "" });
    const unconfigured = await post(appeal());
    expect(unconfigured.status).toBe(503);
    expect(await unconfigured.json()).toEqual({ error: "unconfigured" });
    // A malformed body is still the client's error.
    expect((await post(appeal({ install: "short" }))).status).toBe(400);

    // OPENROUTER_TEST_MODE promises no OpenRouter calls.
    serve();
    config.openRouterTestMode = true;
    expect((await post(appeal())).status).toBe(503);
    expect(modelCalls).toHaveLength(0);
  });

  it("contract C-APPEAL-3: answers the Helper extension origin's preflight exactly like the diagnostics route", async () => {
    const preflight = (path: string, origin: string) => realFetch(`${base}${path}`, {
      method: "OPTIONS",
      headers: { Origin: origin, "Access-Control-Request-Method": "POST", "Access-Control-Request-Headers": "content-type" }
    });
    const cors = (response: Response): Record<string, string | number | null> => ({
      status: response.status,
      ...Object.fromEntries(["access-control-allow-origin", "access-control-allow-methods", "access-control-allow-headers",
        "access-control-allow-credentials", "access-control-max-age", "vary"].map((name) => [name, response.headers.get(name)]))
    });
    for (const origin of [EXTENSION_ORIGIN, "https://dashboard.babel.audio", "https://evil.example"]) {
      const appealCors = cors(await preflight("/api/helper/appeal/suggest", origin));
      expect(appealCors).toEqual(cors(await preflight("/api/helper/diagnostics", origin)));
      expect(appealCors.status).toBe(204);
      expect(appealCors["access-control-allow-origin"]).toBe(origin === "https://evil.example" ? null : origin);
      expect(appealCors["access-control-allow-methods"]).toBe("POST");
      expect(appealCors["access-control-allow-credentials"]).toBeNull();
    }
    // Error answers are readable by the extension too.
    const invalid = await post(appeal({ install: "short" }));
    expect(invalid.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
  });

  it("contract C-APPEAL-3: request text, keys and install ids are never logged", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      stubModel(answers({ n: 1, point: "2.7.7", note: "удалено наращивание числительного" }));
      expect((await post(appeal())).status).toBe(200);
      stubModel(() => chat(`не JSON: ${PRESET_ITEM.before}`));
      expect((await post(appeal())).status).toBe(502);
      stubModel(() => new Response(`echo ${PRESET_ITEM.before}`, { status: 400 }));
      expect((await post(appeal())).status).toBe(502);
      expect((await post(appeal({ items: [{ ...PRESET_ITEM, kind: PRESET_ITEM.before }] }))).status).toBe(400);

      const output = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      expect(spies[3]).toHaveBeenCalledTimes(2);
      for (const secret of [PRESET_ITEM.before, PRESET_ITEM.after, PRESET_ITEM.excerpt, OPEN_ITEM.after, "seg-17", INSTALL, APPEAL_KEY, "198.51.100.7"]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
