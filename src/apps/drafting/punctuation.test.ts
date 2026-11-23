import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { createApp, type CreatedApp } from "../../app";
import { config } from "../../config";
import { PUNCTUATION_MAX_CHARS, applyCommas } from "./punctuation";

const CALLER_KEY = "sk-or-caller-key-fixture";
const TEXT = "Да конечно я приду в {5,5 км} [смех] и всё.";

const realFetch = globalThis.fetch;
const previous = { model: config.punctuationModel, serverKey: config.openRouterApiKey, helperKey: config.helperAppealOpenRouterApiKey };
let server: CreatedApp;
let base: string;
let modelCalls: Array<{ authorization: string | null; body: { model: string; temperature?: number; reasoning?: unknown; messages: Array<{ role: string; content: string }> } }>;

/** Answers every OpenRouter request from `answer`; requests to the served app go to the real fetch. */
function stubModel(answer: () => Response) {
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://openrouter.ai/")) return realFetch(input, init);
    modelCalls.push({ authorization: new Headers(init?.headers).get("authorization"), body: JSON.parse(String(init?.body)) });
    return Promise.resolve(answer());
  }) as unknown as typeof fetch;
}

const chat = (content: string) => () =>
  new Response(JSON.stringify({ choices: [{ message: { content } }] }), { status: 200, headers: { "Content-Type": "application/json" } });

/** A JSON body, or, as Gold Drafting sends every broker request, a multipart form with the JSON in `payload`. */
function post(body: unknown, multipart = false) {
  if (!multipart) {
    return realFetch(`${base}/api/broker/punctuate-text`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  }
  const form = new FormData();
  form.set("payload", JSON.stringify(body));
  return realFetch(`${base}/api/broker/punctuate-text`, { method: "POST", body: form });
}

beforeEach(() => {
  modelCalls = [];
  config.punctuationModel = "fixture/commas";
  server = createApp().listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.server!.port}`;
});

afterEach(() => {
  server.stop();
  globalThis.fetch = realFetch;
  config.punctuationModel = previous.model;
  config.openRouterApiKey = previous.serverKey;
  config.helperAppealOpenRouterApiKey = previous.helperKey;
});

describe("Comma check", () => {
  it("contract C-COMMA-1: the answer is the request's text with only its commas changed, in one model call", async () => {
    stubModel(chat("Да, конечно, я приду в {5,5 км} [смех] и всё."));
    for (const multipart of [false, true]) {
      const response = await post({ openRouterApiKey: CALLER_KEY, text: TEXT }, multipart);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ text: "Да, конечно, я приду в {5,5 км} [смех] и всё.", added: 2, removed: 0, model: "fixture/commas" });
    }
    expect(modelCalls).toHaveLength(2);
    // The text travels as the user message, never inside the instructions.
    expect(modelCalls[0].body.messages.at(-1)).toEqual({ role: "user", content: TEXT });
    expect(modelCalls[0].body.messages[0].content).not.toContain("конечно я приду");
  });


  it("contract C-COMMA-1: every character but the commas comes from the request, whatever spacing the model returns", () => {
    // The model's own spacing and trailing line are not copied; the request's are kept, around a comma that stays too.
    expect(applyCommas("  Ну  вот , так вышло.", "Ну вот, так, вышло.\n")).toEqual({ text: "  Ну  вот , так, вышло.", added: 1, removed: 0 });
    // A removed comma leaves the words apart; a decimal comma and the commas inside brackets are not punctuation.
    expect(applyCommas("Купи {5,5 км} и 1,5 литра , воды,сока", "Купи {5,5 км} и 1,5 литра воды сока")).toEqual({ text: "Купи {5,5 км} и 1,5 литра воды сока", added: 0, removed: 2 });
    expect(applyCommas(TEXT, TEXT)).toEqual({ text: TEXT, added: 0, removed: 0 });
  });

  it("contract C-COMMA-1: a comma goes after the word and before a tag, and never where the guides forbid one", () => {
    const fixed = (original: string, answer: string) => applyCommas(original, answer)?.text;
    // After a tag: moved to the word (or the written number) before it.
    expect(fixed("Номер был {207} {СКАЗ: двести семь} помнишь?", "Номер был {207} {СКАЗ: двести семь}, помнишь?"))
      .toBe("Номер был {207}, {СКАЗ: двести семь} помнишь?");
    expect(fixed("Это кажется [кашель] хорошей идеей!", "Это кажется [кашель], хорошей идеей!")).toBe("Это кажется, [кашель] хорошей идеей!");
    expect(fixed('<иностранная-речь="ES"> Mira el *dragón* </иностранная-речь> Лена!', '<иностранная-речь="ES"> Mira el *dragón* </иностранная-речь>, Лена!'))
      .toBe('<иностранная-речь="ES"> Mira el *dragón*, </иностранная-речь> Лена!');
    // No word before the tag: the comma is dropped.
    expect(fixed("[смех] Привет всем", "[смех], Привет, всем")).toBe("[смех] Привет, всем");
    // Never after a stammer dash or another mark, inside an emphasis, or at the end of the text.
    expect(fixed("<заикаясь> п- п- поехали </заикаясь> да да", "<заикаясь> п-, п-, поехали </заикаясь> да, да,")).toBe("<заикаясь> п- п- поехали </заикаясь> да, да");
    expect(fixed("Что? Ну ладно... пойдём", "Что?, Ну, ладно..., пойдём")).toBe("Что? Ну, ладно... пойдём");
    expect(fixed("Хочу *прямо сейчас* хотя бы.", "Хочу *прямо, сейчас*, хотя бы.")).toBe("Хочу *прямо сейчас*, хотя бы.");
  });

  it("contract C-COMMA-1: whatever else the model touched is not taken, and an answer with other words is 502 after exactly one paid request", async () => {
    // The model respelled ё, dropped a stammer dash, turned a period into a comma and a capital into a small letter:
    // only its commas are used, on the request's own characters.
    expect(applyCommas("Короче. Мы всё ну- ну решили да", "Короче, мы все ну ну решили, да")).toEqual({ text: "Короче. Мы всё ну- ну решили, да", added: 1, removed: 0 });
    expect(applyCommas(TEXT, "Да, конечно, я приду в {5.5 км} [Смех] и все!")?.text).toBe("Да, конечно, я приду в {5,5 км} [смех] и всё.");
    for (const answer of [
      "Да, конечна, я приду в {5,5 км} [смех] и всё.", // another word form
      "Да, конечно, я приду в {5,5 км} и всё.", // a tag removed
      "Да, конечно, приду в {5,5 км} [смех] и всё.", // a word removed
      "Да, конечно, я приду в {5,5 км} [смех] и это всё.", // a word added
      "Исправленный текст: Да, конечно, я приду в {5,5 км} [смех] и всё.", // a preface
      "Конечно, я приду!" // an answer to the text instead of the text
    ]) {
      expect(applyCommas(TEXT, answer)).toBeNull();
    }
    stubModel(chat("Да, конечна, я приду в {5,5 км} [смех] и всё."));
    const changed = await post({ openRouterApiKey: CALLER_KEY, text: TEXT });
    expect(changed.status).toBe(502);
    expect(await changed.json()).toEqual({ error: "The model changed more than commas, so nothing was written. Try again." });
    expect(modelCalls).toHaveLength(1);
  });

  it("contract C-COMMA-2: the check runs on the caller's key and the server's choice of model, and no key means no model call", async () => {
    // Server keys exist; neither may pay for a caller.
    config.openRouterApiKey = "server-wide-key-that-must-not-be-used";
    config.helperAppealOpenRouterApiKey = "helper-server-key-that-must-not-be-used";
    stubModel(chat(TEXT));
    for (const body of [{ text: TEXT }, { openRouterApiKey: "   ", text: TEXT }]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "openRouterApiKey is required." });
    }
    expect(modelCalls).toHaveLength(0);
    // The model, the reasoning effort and the absent temperature are the measured ones, whatever the request asks for.
    expect((await post({ openRouterApiKey: ` ${CALLER_KEY} `, text: TEXT, model: "other/model", reasoningEffort: "high" })).status).toBe(200);
    expect(modelCalls).toHaveLength(1);
    expect(modelCalls[0].authorization).toBe(`Bearer ${CALLER_KEY}`);
    expect(modelCalls[0].body.model).toBe("fixture/commas");
    expect(modelCalls[0].body.reasoning).toEqual({ effort: "none", exclude: true });
    expect("temperature" in modelCalls[0].body).toBe(false);
  });

  it("contract C-COMMA-2: a text that is blank, on several lines or over 4000 characters is 400 before any model call", async () => {
    stubModel(chat(TEXT));
    for (const text of [undefined, 7, "   ", "строка\nвторая", "я".repeat(PUNCTUATION_MAX_CHARS + 1)]) {
      const response = await post({ openRouterApiKey: CALLER_KEY, text });
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "text must be 1 to 4000 characters on one line." });
    }
    expect(modelCalls).toHaveLength(0);
    expect((await post({ openRouterApiKey: CALLER_KEY, text: "я".repeat(PUNCTUATION_MAX_CHARS) })).status).toBe(502);
  });

  it("contract C-COMMA-2: a failed model call is 502 with a reason for the person, after exactly one request", async () => {
    const told = async (status: number) => {
      stubModel(() => new Response(`echo ${TEXT}`, { status }));
      const response = await post({ openRouterApiKey: CALLER_KEY, text: TEXT });
      expect(response.status).toBe(502);
      return ((await response.json()) as { error: string }).error;
    };
    expect(await told(401)).toBe("OpenRouter refused the key (status 401). Check the key and its credit in Gold Drafting settings.");
    expect(await told(402)).toBe("OpenRouter refused the key (status 402). Check the key and its credit in Gold Drafting settings.");
    expect(await told(500)).toBe("OpenRouter failed (status 500). Try again.");
    expect(await told(429)).toBe("OpenRouter failed (status 429). Try again.");
    // One request each: a transient status is not retried.
    expect(modelCalls).toHaveLength(4);
  });

  it("contract C-COMMA-3: the segment's text, the answer and the caller's key are never logged or echoed in an error", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      const bodies: string[] = [];
      const run = async (body: unknown) => bodies.push(await (await post(body)).text());
      stubModel(chat("Да, конечно, я приду в {5,5 км} [смех] и всё."));
      await run({ openRouterApiKey: CALLER_KEY, text: TEXT });
      stubModel(chat("Да, конечна, я приду в {5,5 км} [смех] и всё."));
      await run({ openRouterApiKey: CALLER_KEY, text: TEXT });
      stubModel(() => new Response(`echo ${TEXT} ${CALLER_KEY}`, { status: 400 }));
      await run({ openRouterApiKey: CALLER_KEY, text: TEXT });
      await run({ openRouterApiKey: CALLER_KEY, text: `${TEXT}\n` });

      const logged = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      for (const secret of ["конечно", "конечна", "приду", CALLER_KEY]) expect(logged).not.toContain(secret);
      // Only the successful answer carries the text; no answer carries the key.
      expect(bodies.filter((body) => body.includes("приду"))).toHaveLength(1);
      for (const body of bodies) expect(body).not.toContain(CALLER_KEY);
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
