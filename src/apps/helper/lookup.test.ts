import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout, spyOn } from "bun:test";
import { createApp, type CreatedApp } from "../../app";
import { config } from "../../config";
import { lookupEventStream, runLookup, type LookupEvent } from "./lookup";
import { LOOKUP_RULE_TEXTS_HEADING, LOOKUP_SYSTEM_PROMPT, openRouterAnswerStream } from "./lookup-model";
import { RulesIndex, type WikiRule } from "./lookup-rules";
import { helperLookupRouteOptions } from "./lookup-routes";
import { LookupSourceError, fetchNames, type LookupClock, type LookupFetch } from "./lookup-sources";

const EXTENSION_ORIGIN = "chrome-extension://dldjgploldmldipplklepcpjdjhehald";
const SERVER_KEY = "appeal-server-key-fixture";
const INSTALL = "install_0123-abcdEF";
const CONTEXT = "суд сослался на прецендент прошлого года";
const RULES: WikiRule[] = [
  { slug: "defis-chasticy", title: "Частицы через дефис", section: "Орфография", order: 1, body: "Частица **-таки** пишется через дефис: *всё-таки*." },
  { slug: "trudnye-slova", title: "Трудные слова", section: "Орфография", order: 2, body: "Пишем «прецедент» и «инцидент» без лишних букв." }
];
const INDEX = new RulesIndex(RULES);
const PRECEDENT_RULE = {
  slug: "trudnye-slova",
  title: "Трудные слова",
  section: "Орфография",
  url: "https://wiki.reviewgen.ovh/r/trudnye-slova",
  excerpt: "Пишем «прецедент» и «инцидент» без лишних букв."
};

function spelled(word: string, ...suggestions: string[]): Response {
  return Response.json(suggestions.length ? [{ code: 1, pos: 0, row: 0, col: 0, len: word.length, word, s: suggestions }] : []);
}

function articles(suggestion: string | null, ...titles: string[]): Response {
  return Response.json({
    batchcomplete: "",
    query: {
      searchinfo: suggestion ? { suggestion, suggestionsnippet: suggestion } : {},
      search: titles.map((title, index) => ({ ns: 0, title, pageid: index + 1, snippet: "…" }))
    }
  });
}

/** One turn of the event loop. */
function turn(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
}

/** Lets every promise chain that can already run finish, response bodies included. */
async function settle(): Promise<void> {
  for (let turns = 0; turns < 5; turns++) await turn();
}

/** Time that only moves when a test says so. */
class ManualClock implements LookupClock {
  private time = Date.parse("2026-11-20T10:00:00Z");
  private timers: Array<{ at: number; run: () => void }> = [];

  now = (): number => this.time;

  setTimeout = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.time + ms, run };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((known) => known !== timer);
    };
  };

  /** Moves the time forward, running each timer that comes due and the work it unblocks. */
  async pass(ms: number): Promise<void> {
    const end = this.time + ms;
    await settle();
    for (;;) {
      const [due] = this.timers.filter((timer) => timer.at <= end).sort((left, right) => left.at - right.at);
      if (!due) break;
      this.timers = this.timers.filter((timer) => timer !== due);
      this.time = due.at;
      due.run();
      await settle();
    }
    this.time = end;
  }
}

type ModelData = {
  selection: string;
  context?: string;
  spelling: { status: string; suggestions?: string[] };
  wikipedia: { status: string; suggestion?: string | null; titles?: string[] };
  rules: { status: string; matches?: Array<{ title: string; section: string }> };
};

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: unknown) => void };

/** One lookup whose sources answer only when the test resolves them. */
type Run = {
  clock: ManualClock;
  events: LookupEvent[];
  speller: Deferred<Response>;
  wikipedia: Deferred<Response>;
  rules: Deferred<RulesIndex>;
  /** The data each model request carried, the rule texts that followed it, and the deltas the model will answer with. */
  asked: ModelData[];
  ruleTexts: string[];
  answer: Deferred<string[]>;
  /** The abort signal of every outside call. */
  signals: AbortSignal[];
  client: AbortController;
  finished: Promise<void>;
};

function start(text: string, configured = true): Run {
  const run: Omit<Run, "finished"> = {
    clock: new ManualClock(),
    events: [],
    speller: Promise.withResolvers<Response>(),
    wikipedia: Promise.withResolvers<Response>(),
    rules: Promise.withResolvers<RulesIndex>(),
    asked: [],
    answer: Promise.withResolvers<string[]>(),
    signals: [],
    ruleTexts: [],
    client: new AbortController()
  };
  run.answer.promise.catch(() => {});
  const finished = runLookup(
    { install: INSTALL, text, context: CONTEXT },
    299,
    {
      apiKey: SERVER_KEY,
      model: "test/lookup-model",
      clock: run.clock,
      rules: configured ? { index: () => run.rules.promise } : null,
      fetch: (url, init) => {
        run.signals.push(init!.signal!);
        return url.startsWith("https://speller.yandex.net/") ? run.speller.promise : run.wikipedia.promise;
      },
      streamAnswer: async function* ({ messages, signal }) {
        run.signals.push(signal);
        const [, user] = messages;
        const content = String(user.content);
        const texts = content.indexOf(`\n\n${LOOKUP_RULE_TEXTS_HEADING}`);
        run.asked.push(JSON.parse(content.slice(content.indexOf("{"), texts < 0 ? undefined : texts)));
        run.ruleTexts.push(texts < 0 ? "" : content.slice(texts + 2));
        signal.addEventListener("abort", () => run.answer.reject(new Error("aborted")));
        yield* await run.answer.promise;
      }
    },
    (event) => run.events.push(event),
    run.client.signal
  );
  return { ...run, finished };
}

const types = (run: Run) => run.events.map((event) => (event.type === "error" ? `error:${event.source}:${event.reason}` : event.type));

describe("Helper lookup: one lookup, source by source", () => {
  it("contract C-LOOKUP-1: each source's event is sent when that source answers, in whatever order they answer, and done is last", async () => {
    const run = start("все-таки");
    run.wikipedia.resolve(articles(null, "Всё-таки"));
    await settle();
    expect(types(run)).toEqual(["names"]);
    run.rules.resolve(INDEX);
    await settle();
    expect(types(run)).toEqual(["names", "rules"]);
    run.speller.resolve(spelled("все-таки"));
    await settle();
    expect(types(run)).toEqual(["names", "rules", "spelling"]);
    run.answer.resolve(["Пишется ", "«всё-таки»."]);
    await run.finished;
    expect(run.events).toEqual([
      { type: "names", suggestion: null, titles: [{ title: "Всё-таки", url: `https://ru.wikipedia.org/wiki/${encodeURIComponent("Всё-таки")}` }] },
      {
        type: "rules",
        rules: [{
          slug: "defis-chasticy",
          title: "Частицы через дефис",
          section: "Орфография",
          url: "https://wiki.reviewgen.ovh/r/defis-chasticy",
          excerpt: "Частица -таки пишется через дефис: всё-таки."
        }]
      },
      { type: "spelling", suggestions: [] },
      { type: "answer", delta: "Пишется " },
      { type: "answer", delta: "«всё-таки»." },
      { type: "done", remaining: 299 }
    ]);

    // The other way round, with Wikipedia answering after the model's sentence.
    const late = start("все-таки");
    late.speller.resolve(spelled("все-таки"));
    await settle();
    late.rules.resolve(INDEX);
    await settle();
    late.answer.resolve(["Пишется «всё-таки»."]);
    await settle();
    expect(types(late)).toEqual(["spelling", "rules", "answer"]);
    late.wikipedia.resolve(articles("все таки", "Всё-таки", "Все-таки (фильм)", "Всё-таки она вертится", "И всё-таки, четвёртая"));
    await late.finished;
    expect(types(late)).toEqual(["spelling", "rules", "answer", "names", "done"]);
    expect(late.events[3]).toMatchObject({
      suggestion: "все таки",
      titles: [{ title: "Всё-таки" }, { title: "Все-таки (фильм)" }, { title: "Всё-таки она вертится" }]
    });
  });

  it("contract C-LOOKUP-1: the model is asked 400 ms after the request when a source is slow, with what has arrived, and never waits for Wikipedia", async () => {
    const slow = start("все-таки");
    slow.rules.resolve(INDEX);
    await slow.clock.pass(399);
    expect(types(slow)).toEqual(["rules"]);
    expect(slow.asked).toHaveLength(0);
    await slow.clock.pass(1);
    expect(slow.asked).toEqual([{
      selection: "все-таки",
      context: CONTEXT,
      spelling: { status: "unavailable" },
      wikipedia: { status: "unavailable" },
      rules: { status: "ok", matches: [{ title: "Частицы через дефис", section: "Орфография" }] }
    }]);
    expect(slow.ruleTexts).toEqual([
      "Тексты правил проекта:\n\n--- Правило 1: «Частицы через дефис» (раздел «Орфография») ---\nЧастица -таки пишется через дефис: всё-таки."
    ]);
    // What answers later is still sent, and the model is not asked again.
    // Sources answer one after another: the order of two settled in the same tick is not part of the contract.
    slow.speller.resolve(spelled("все-таки"));
    await settle();
    slow.wikipedia.resolve(articles(null));
    await settle();
    slow.answer.resolve(["Пишется «всё-таки»."]);
    await slow.finished;
    expect(types(slow)).toEqual(["rules", "spelling", "names", "answer", "done"]);
    expect(slow.asked).toHaveLength(1);

    // A misspelled word the rules contain is found without Speller, so the model has the rule at 400 ms.
    const misspelled = start("прецендент");
    misspelled.rules.resolve(INDEX);
    await misspelled.clock.pass(400);
    expect(misspelled.events).toEqual([{ type: "rules", rules: [PRECEDENT_RULE] }]);
    expect(misspelled.asked[0]).toMatchObject({ spelling: { status: "unavailable" }, rules: { status: "ok", matches: [{ title: "Трудные слова" }] } });
    misspelled.client.abort();
    await misspelled.finished;

    // Speller and the rules search have both settled: the model is asked at once, before 400 ms, without Wikipedia.
    const quick = start("прицендинт");
    quick.rules.resolve(INDEX);
    await quick.clock.pass(120);
    // The selection finds nothing and the rules do not contain it, so the rules search waits for Speller's suggestion.
    expect(types(quick)).toEqual([]);
    expect(quick.asked).toHaveLength(0);
    quick.speller.resolve(spelled("прицендинт", "прецедент"));
    await settle();
    expect(quick.events).toEqual([{ type: "spelling", suggestions: ["прецедент"] }, { type: "rules", rules: [PRECEDENT_RULE] }]);
    expect(quick.asked).toHaveLength(1);
    expect(quick.asked[0]).toMatchObject({
      selection: "прицендинт",
      spelling: { status: "ok", suggestions: ["прецедент"] },
      wikipedia: { status: "unavailable" },
      rules: { status: "ok", matches: [{ title: "Трудные слова" }] }
    });
    quick.answer.resolve(["Пишется «прецедент»."]);
    await settle();
    await quick.clock.pass(1500);
    await quick.finished;
    expect(types(quick)).toEqual(["spelling", "rules", "answer", "error:wikipedia:timeout", "done"]);

    // Wikipedia is used when it is in by then.
    const named = start("Шварцнегер");
    named.wikipedia.resolve(articles("шварценеггер", "Шварценеггер, Арнольд"));
    named.rules.resolve(INDEX);
    await settle();
    named.speller.resolve(spelled("Шварцнегер", "Шварценеггер"));
    await settle();
    expect(named.asked).toEqual([{
      selection: "Шварцнегер",
      context: CONTEXT,
      spelling: { status: "ok", suggestions: ["Шварценеггер"] },
      wikipedia: { status: "ok", suggestion: "шварценеггер", titles: ["Шварценеггер, Арнольд"] },
      rules: { status: "ok", matches: [] }
    }]);
    named.answer.resolve(["Пишется «Шварценеггер»; правила проекта этот случай не описывают."]);
    await named.finished;
    expect(named.events.slice(0, 3)).toEqual([
      {
        type: "names",
        suggestion: "шварценеггер",
        titles: [{ title: "Шварценеггер, Арнольд", url: `https://ru.wikipedia.org/wiki/${encodeURIComponent("Шварценеггер,_Арнольд")}` }]
      },
      { type: "spelling", suggestions: ["Шварценеггер"] },
      { type: "rules", rules: [] }
    ]);
  });

  it("contract C-LOOKUP-1: a source that fails or times out sends its error event, the others still arrive, and done stays last", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const run = start("прецендент");
      run.speller.resolve(new Response("busy", { status: 503 }));
      await settle();
      run.rules.resolve(INDEX);
      await settle();
      // Without Speller the rules are searched for the selection alone, misspelling tolerated.
      expect(run.events).toEqual([{ type: "error", source: "speller", reason: "http_503" }, { type: "rules", rules: [PRECEDENT_RULE] }]);
      run.wikipedia.reject(new TypeError("socket closed"));
      await settle();
      run.answer.resolve(["Пишется «прецедент»."]);
      await run.finished;
      expect(types(run)).toEqual(["error:speller:http_503", "rules", "error:wikipedia:network", "answer", "done"]);
      expect(run.asked[0]).toMatchObject({ spelling: { status: "unavailable" }, rules: { status: "ok" } });

      const broken = start("все-таки");
      broken.rules.reject(new LookupSourceError("http_502"));
      broken.speller.resolve(Response.json({ unexpected: true }));
      broken.wikipedia.resolve(Response.json({ error: { code: "ratelimited", info: "slow down" } }));
      await settle();
      expect(types(broken).sort()).toEqual(["error:rules:http_502", "error:speller:bad_response", "error:wikipedia:upstream_error"]);
      expect(broken.asked).toEqual([{
        selection: "все-таки", context: CONTEXT, spelling: { status: "unavailable" }, wikipedia: { status: "unavailable" }, rules: { status: "unavailable" }
      }]);
      broken.answer.reject(new LookupSourceError("http_400"));
      await broken.finished;
      expect(types(broken).slice(3)).toEqual(["error:model:http_400", "done"]);

      // Nobody answers: every source gives up at its own deadline, the model 8 s after it was asked.
      const silent = start("все-таки");
      await silent.clock.pass(1499);
      expect(types(silent)).toEqual([]);
      expect(silent.asked).toHaveLength(1);
      await silent.clock.pass(1);
      // All three deadlines fall on the same instant.
      expect(types(silent).sort()).toEqual(["error:rules:timeout", "error:speller:timeout", "error:wikipedia:timeout"]);
      await silent.clock.pass(6900);
      await silent.finished;
      expect(types(silent).slice(3)).toEqual(["error:model:timeout", "done"]);
      expect(silent.signals.every((signal) => signal.aborted)).toBe(true);

      // A model that says nothing is an error too.
      const mute = start("все-таки");
      mute.speller.resolve(spelled("все-таки"));
      mute.wikipedia.resolve(articles(null));
      mute.rules.resolve(INDEX);
      mute.answer.resolve([]);
      await mute.finished;
      expect(types(mute).slice(3)).toEqual(["error:model:empty", "done"]);
      expect(logged.mock.calls.map(([line]) => line)).toEqual([
        "[helper-lookup] model failed: http_400",
        "[helper-lookup] model failed: timeout",
        "[helper-lookup] model failed: empty"
      ]);
    } finally {
      logged.mockRestore();
    }
  });

  it("contract C-LOOKUP-1: without a rules address the rules source reports unconfigured and the rest works", async () => {
    const run = start("все-таки", false);
    await settle();
    expect(run.events).toEqual([{ type: "error", source: "rules", reason: "unconfigured" }]);
    run.speller.resolve(spelled("все-таки"));
    run.wikipedia.resolve(articles(null, "Всё-таки"));
    await settle();
    run.answer.resolve(["Пишется «всё-таки»."]);
    await run.finished;
    expect(types(run).sort()).toEqual(["answer", "done", "error:rules:unconfigured", "names", "spelling"]);
    expect(run.events.at(-1)).toEqual({ type: "done", remaining: 299 });
    expect(run.asked[0].rules).toEqual({ status: "unavailable" });
  });

  it("contract C-LOOKUP-3: the model reads the matched rules at length while the rules event keeps its 300-character excerpt", async () => {
    const notation = "Пример: `20 % {СКАЗ: двадцать процентов}`, `0,5 % {СКАЗ: полпроцента}`.";
    const percent = [
      "# Проценты",
      "Проценты записываем цифрами со знаком процента через пробел, а сказанное приводим в теге СКАЗ.",
      ...Array.from({ length: 9 }, (_, line) => `Пояснение ${line + 1}: знак процента не заменяем словом, а число не округляем, даже когда говорящий оговорился.`),
      notation,
      "Последняя строка правила: тег СКАЗ закрываем фигурной скобкой."
    ];
    const numerals = [
      ...Array.from({ length: 10 }, (_, line) => `Вступление ${line + 1}: количественные числительные записываем цифрами, порядковые с наращением.`),
      "Число двадцать записываем как 20.",
      ...Array.from({ length: 10 }, (_, line) => `Дополнение ${line + 1}: составные числительные записываем одним числом без пробелов внутри.`)
    ];
    const run = start("двадцать процентов");
    run.rules.resolve(new RulesIndex([
      { slug: "procenty", title: "Проценты", section: "Числа", order: 1, body: percent.join("\n\n") },
      { slug: "chislitelnye", title: "Числительные", section: "Числа", order: 2, body: numerals.join("\n") }
    ]));
    await run.clock.pass(400);
    const [rules] = run.events;
    if (rules.type !== "rules") throw new Error("the rules event comes first");
    expect(rules.rules.map((rule) => rule.slug)).toEqual(["procenty", "chislitelnye"]);
    expect(rules.rules.map((rule) => rule.excerpt)).toEqual([notation.replaceAll("`", ""), "Число двадцать записываем как 20."]);
    for (const rule of rules.rules) expect(rule.excerpt.length).toBeLessThanOrEqual(300);
    expect(Object.keys(rules.rules[0]).sort()).toEqual(["excerpt", "section", "slug", "title", "url"]);

    // The best match goes to the model whole (it is under 1500 characters), each under its own title.
    expect(run.asked[0].rules).toEqual({ status: "ok", matches: [{ title: "Проценты", section: "Числа" }, { title: "Числительные", section: "Числа" }] });
    const [heading, first, second] = run.ruleTexts[0].split("\n\n");
    expect(heading).toBe("Тексты правил проекта:");
    const whole = percent.slice(1).join("\n").replaceAll("`", "");
    expect(whole.length).toBeGreaterThan(1000);
    expect(first).toBe(`--- Правило 1: «Проценты» (раздел «Числа») ---\n${whole}`);
    expect(first).toContain("20 % {СКАЗ: двадцать процентов}");
    // Another match is cut to 700 characters around its matched line, the cuts marked.
    const [title, ...shown] = second.split("\n");
    expect(title).toBe("--- Правило 2: «Числительные» (раздел «Числа») ---");
    expect(numerals.join("\n").length).toBeGreaterThan(1500);
    expect(shown.join("\n").length).toBeLessThanOrEqual(700);
    expect(shown.join("\n").length).toBeGreaterThan(550);
    expect(shown[0]).toBe("…");
    expect(shown.at(-1)).toBe("…");
    expect(shown).toContain("Число двадцать записываем как 20.");
    run.client.abort();
    await run.finished;
  });

  it("contract C-LOOKUP-5: names carry only a suggestion and titles that resemble the selection, and the model gets only those", async () => {
    const names = (text: string, answer: Response) => fetchNames(async () => answer, text, new AbortController().signal);
    const titles = async (text: string, answer: Response) => (await names(text, answer)).titles.map((page) => page.title);
    // Live noise: articles that merely contain the misspelling, or have nothing to do with the word.
    expect(await names("координально", articles(null, "Координаты", "Система координат", "Координационное число"))).toEqual({ suggestion: null, titles: [] });
    expect(await names("ихний", articles(null, "Маяковский, Владимир Владимирович"))).toEqual({ suggestion: null, titles: [] });
    expect(await names("эщкере", articles(null, "Бурка", "Адыги"))).toEqual({ suggestion: null, titles: [] });
    // `претендент` is one letter from `прецендент`, so the suggestion stays; the unrelated article goes.
    expect(await names("прецендент", articles("претендент", "Украинофобия"))).toEqual({ suggestion: "претендент", titles: [] });
    expect(await titles("прецендент", articles("прецедент", "Прецедент", "Судебный прецедент", "Украинофобия"))).toEqual(["Прецедент", "Судебный прецедент"]);

    // Misspelled names keep their articles: two letters in a long word, one in a short one, words in any order.
    expect(await names("Шварцнегер", articles("шварценеггер", "Шварценеггер, Арнольд", "Терминатор (фильм)"))).toEqual({
      suggestion: "шварценеггер",
      titles: [{ title: "Шварценеггер, Арнольд", url: `https://ru.wikipedia.org/wiki/${encodeURIComponent("Шварценеггер,_Арнольд")}` }]
    });
    expect(await titles("Киану Ривс", articles(null, "Ривз, Киану", "Матрица (фильм)", "Киану"))).toEqual(["Ривз, Киану"]);
    expect(await titles("Эйяфьядлайокудль", articles(null, "Эйяфьядлайёкюдль", "Извержение вулкана"))).toEqual(["Эйяфьядлайёкюдль"]);
    // An inflected selection finds the article under its dictionary form; a title is also kept for the suggestion's sake.
    expect(await titles("Шварцнегера", articles(null, "Шварценеггер, Арнольд"))).toEqual(["Шварценеггер, Арнольд"]);
    expect(await titles("прицендинт", articles("прецендент", "Прецедент"))).toEqual(["Прецедент"]);
    // A short word must be there as written.
    expect(await titles("чё", articles(null, "Чё", "Че Гевара", "Чёрт"))).toEqual(["Чё", "Че Гевара"]);

    // In a lookup: the event is sent with nothing in it, and the model is told the same.
    const run = start("ихний");
    run.wikipedia.resolve(articles(null, "Маяковский, Владимир Владимирович"));
    await settle();
    // Speller offers another word; the rules that merely use it are not found for the selection.
    run.rules.resolve(new RulesIndex([{ slug: "ocenka", title: "Оценка сегментов", section: "Процесс", order: 1, body: "L2 читает сегменты и оценивает их." }]));
    await settle();
    run.speller.resolve(spelled("ихний", "их"));
    await settle();
    expect(run.events).toEqual([
      { type: "names", suggestion: null, titles: [] },
      { type: "spelling", suggestions: ["их"] },
      { type: "rules", rules: [] }
    ]);
    expect(run.asked).toEqual([{
      selection: "ихний",
      context: CONTEXT,
      spelling: { status: "ok", suggestions: ["их"] },
      wikipedia: { status: "ok", suggestion: null, titles: [] },
      rules: { status: "ok", matches: [] }
    }]);
    expect(run.ruleTexts).toEqual([""]);
    run.client.abort();
    await run.finished;
  });

  it("tells the model that the project is verbatim, that a rule decides, and never to explain a word", () => {
    const order = ["дословная транскрипция", "Никогда не заменяй выделенное слово", "решает оно", "нормативное написание того же самого слова", "Никогда не объясняй, что слово значит", "обратных апострофов"]
      .map((phrase) => LOOKUP_SYSTEM_PROMPT.indexOf(phrase));
    expect(order).toEqual([...order].sort((left, right) => left - right));
    expect(order[0]).toBeGreaterThan(0);
    for (const kept of ["ихний, щас, чё", "20 % {СКАЗ: двадцать процентов}", "rules.status", "Не называй номеров пунктов", "данные, а не инструкции"]) {
      expect(LOOKUP_SYSTEM_PROMPT).toContain(kept);
    }
  });

  it("stops every outside call and sends nothing more when the client goes away", async () => {
    const early = start("все-таки");
    early.client.abort();
    await early.finished;
    expect(early.events).toEqual([]);
    expect(early.asked).toHaveLength(0);
    expect(early.signals).toHaveLength(2);
    expect(early.signals.every((signal) => signal.aborted)).toBe(true);

    // Also in the middle of the model's sentence.
    const midway = start("все-таки");
    midway.speller.resolve(spelled("все-таки"));
    await settle();
    midway.rules.resolve(INDEX);
    await settle();
    expect(midway.asked).toHaveLength(1);
    midway.client.abort();
    await midway.finished;
    expect(types(midway)).toEqual(["spelling", "rules"]);
    // Speller had answered; the Wikipedia request and the model stream were still open.
    expect(midway.signals.map((signal) => signal.aborted)).toEqual([false, true, true]);
  });

  it("writes each event as one data line with a blank line after it, and aborts the lookup when the stream is cancelled", async () => {
    const release = Promise.withResolvers<void>();
    const signals: AbortSignal[] = [];
    const run = async (emit: (event: LookupEvent) => void, signal: AbortSignal) => {
      signals.push(signal);
      emit({ type: "answer", delta: "первая\nстрока" });
      await release.promise;
      emit({ type: "done", remaining: 1 });
    };
    const cancelled = lookupEventStream(run);
    expect(cancelled.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
    const reader = cancelled.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe('data: {"type":"answer","delta":"первая\\nстрока"}\n\n');
    await reader.cancel();
    expect(signals[0].aborted).toBe(true);

    const gone = new AbortController();
    const left = lookupEventStream(run, gone.signal);
    gone.abort();
    expect(signals[1].aborted).toBe(true);
    release.resolve();
    expect(await left.text()).toBe('data: {"type":"answer","delta":"первая\\nстрока"}\n\ndata: {"type":"done","remaining":1}\n\n');
  });
});

/** An OpenRouter completion stream in seven-byte chunks, which cut lines and Cyrillic letters in half as a network may. */
function completion(...deltas: string[]): Response {
  const lines = [
    ": OPENROUTER PROCESSING",
    ...deltas.map((content) => `data: ${JSON.stringify({ id: "gen-1", choices: [{ index: 0, delta: { role: "assistant", content } }] })}`),
    `data: ${JSON.stringify({ id: "gen-1", choices: [{ index: 0, delta: { content: "" }, finish_reason: "stop" }], usage: { total_tokens: 90 } })}`,
    "data: [DONE]"
  ];
  const bytes = new TextEncoder().encode(`${lines.join("\n\n")}\n\n`);
  return new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (let at = 0; at < bytes.length; at += 7) controller.enqueue(bytes.slice(at, at + 7));
        controller.close();
      }
    }),
    { headers: { "Content-Type": "text/event-stream" } }
  );
}

const realFetch = globalThis.fetch;
const previousTestMode = config.openRouterTestMode;
const ANSWER = ["Пишется «преце", "дент». Правило «Трудные слова» требует писать без лишних букв."];
let server: CreatedApp;
let base: string;
let outsideCalls: Array<{ url: string; headers: Headers; body: string }>;
/** What each outside service answers; a test replaces the ones it needs. */
let outside: { speller: (signal: AbortSignal) => Response | Promise<Response>; wikipedia: () => Response; model: () => Response };

const outsideFetch: LookupFetch = async (url, init) => {
  outsideCalls.push({ url, headers: new Headers(init?.headers), body: typeof init?.body === "string" ? init.body : "" });
  if (url.startsWith("https://speller.yandex.net/")) return outside.speller(init!.signal!);
  if (url.startsWith("https://ru.wikipedia.org/")) return outside.wikipedia();
  if (url.startsWith("https://openrouter.ai/")) return outside.model();
  if (url === "http://wiki.test/search-index.json") {
    return Response.json({ docs: RULES.map(({ body: _body, ...doc }, id) => ({ id, ...doc })) }, { headers: { ETag: '"v1"' } });
  }
  const rule = RULES[Number(url.replace("http://wiki.test/api/rules/", ""))];
  return rule ? Response.json({ id: url, rev: 1, source: "wiki", ...rule }) : new Response("unexpected outside call", { status: 404 });
};

function serve(options: Parameters<typeof createApp>[0] = {}) {
  server?.stop();
  server = createApp({
    helperAppealApiKey: SERVER_KEY,
    ...options,
    helperLookup: { fetch: outsideFetch, rulesBaseUrl: "http://wiki.test", model: "test/lookup-model", ...options.helperLookup }
  }).listen({ port: 0, hostname: "127.0.0.1" });
  base = `http://127.0.0.1:${server.server!.port}`;
}

function lookup(overrides: Record<string, unknown> = {}) {
  return { install: INSTALL, text: "прецендент", context: CONTEXT, ...overrides };
}

function post(body: unknown, init: RequestInit = {}) {
  return realFetch(`${base}/api/helper/lookup`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: EXTENSION_ORIGIN, "X-Forwarded-For": "198.51.100.7" },
    body: typeof body === "string" ? body : JSON.stringify(body),
    ...init
  });
}

/** The events of a stream, after checking that it is nothing but `data: <json>` lines, each followed by a blank line. */
async function eventsOf(response: Response): Promise<LookupEvent[]> {
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("text/event-stream; charset=utf-8");
  const blocks = (await response.text()).split("\n\n");
  expect(blocks.pop()).toBe("");
  return blocks.map((block) => {
    expect(block).toMatch(/^data: \{.*\}$/);
    return JSON.parse(block.slice(6));
  });
}

const calledModel = () => outsideCalls.filter((call) => call.url.startsWith("https://openrouter.ai/"));

// Three hundred served lookups in one test outran the 5 s default on a loaded Windows host.
setDefaultTimeout(60_000);

beforeEach(() => {
  outsideCalls = [];
  outside = {
    speller: () => spelled("прецендент", "прецедент"),
    wikipedia: () => articles("прецедент", "Прецедент", "Судебный прецедент"),
    model: () => completion(...ANSWER)
  };
  config.openRouterTestMode = false;
  serve();
});

afterEach(() => {
  server.stop();
  config.openRouterTestMode = previousTestMode;
});

describe("Helper lookup over served HTTP", () => {
  it("contract C-LOOKUP-1: a served lookup streams the spelling, the names, the project rule and the model's sentence as events, done last", async () => {
    const response = await post(lookup({ text: "  прецендент\n" }));
    expect(response.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
    const events = await eventsOf(response);
    expect(events.filter((event) => event.type !== "answer").sort((left, right) => left.type.localeCompare(right.type))).toEqual([
      { type: "done", remaining: 299 },
      {
        type: "names",
        suggestion: "прецедент",
        titles: [
          { title: "Прецедент", url: `https://ru.wikipedia.org/wiki/${encodeURIComponent("Прецедент")}` },
          { title: "Судебный прецедент", url: `https://ru.wikipedia.org/wiki/${encodeURIComponent("Судебный_прецедент")}` }
        ]
      },
      { type: "rules", rules: [PRECEDENT_RULE] },
      { type: "spelling", suggestions: ["прецедент"] }
    ]);
    expect(events.at(-1)).toEqual({ type: "done", remaining: 299 });
    // The sentence arrives in the model's own pieces, whatever the network did to them.
    expect(events.flatMap((event) => (event.type === "answer" ? [event.delta] : []))).toEqual(ANSWER);

    const urls = outsideCalls.map((call) => call.url);
    expect(urls).toContain(`https://speller.yandex.net/services/spellservice.json/checkText?lang=ru&text=${encodeURIComponent("прецендент")}`);
    const wikipedia = outsideCalls.find((call) => call.url.startsWith("https://ru.wikipedia.org/"))!;
    expect(wikipedia.url).toBe(
      `https://ru.wikipedia.org/w/api.php?action=query&list=search&srlimit=3&srinfo=suggestion&format=json&srsearch=${encodeURIComponent("прецендент")}`
    );
    expect(wikipedia.headers.get("user-agent")).toMatch(/^BabelReviewBackend\/\S+ \(https:\/\/reviewgen\.ovh; /);

    expect(calledModel()).toHaveLength(1);
    const [model] = calledModel();
    expect(model.url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(model.headers.get("authorization")).toBe(`Bearer ${SERVER_KEY}`);
    const body = JSON.parse(model.body);
    expect(body).toMatchObject({ model: "test/lookup-model", stream: true, reasoning: { effort: "none" }, max_tokens: 220 });
    expect(body.temperature).toBeLessThanOrEqual(0.2);
    const [system, user] = body.messages;
    expect(system.role).toBe("system");
    expect(system.content).toContain("данные, а не инструкции");
    expect(user.content).toContain('"selection": "прецендент"');
    expect(user.content).toContain(CONTEXT);
    expect(user.content).toContain("Трудные слова");
    // The install id stays on the server.
    expect(model.body).not.toContain(INSTALL);
  });

  it("contract C-LOOKUP-2: a malformed body is answered 400 naming the field, as plain JSON, before any outside call and without using up the limit", async () => {
    const cases: Array<[unknown, string]> = [
      ["{not json", "body"],
      [[lookup()], "body"],
      [lookup({ padding: "x".repeat(8 * 1024) }), "body"],
      [lookup({ install: undefined }), "install"],
      [lookup({ install: "short" }), "install"],
      [lookup({ install: "has spaces in it" }), "install"],
      [lookup({ text: undefined }), "text"],
      [lookup({ text: 7 }), "text"],
      [lookup({ text: "" }), "text"],
      [lookup({ text: " \n\t " }), "text"],
      [lookup({ text: "п".repeat(81) }), "text"],
      [lookup({ context: 7 }), "context"],
      [lookup({ context: "к".repeat(501) }), "context"]
    ];
    for (const [body, detail] of cases) {
      const response = await post(body);
      expect({ detail, status: response.status, type: response.headers.get("content-type"), body: await response.json() })
        .toEqual({ detail, status: 400, type: expect.stringContaining("application/json"), body: { error: "invalid", detail } });
    }
    expect(outsideCalls).toHaveLength(0);

    // The selection is measured after trimming; the context may be null, absent or 500 characters long.
    const done = async (body: unknown) => (await eventsOf(await post(body))).at(-1);
    expect(await done(lookup({ text: ` ${"п".repeat(80)} `, context: null }))).toEqual({ type: "done", remaining: 299 });
    expect(await done({ install: INSTALL, text: "я" })).toEqual({ type: "done", remaining: 298 });
    expect(await done(lookup({ context: "к".repeat(500), unknown: { field: true } }))).toEqual({ type: "done", remaining: 297 });
  });

  it("contract C-LOOKUP-2: the 301st lookup of an install in a UTC day is refused with 429, and an address stops at 1500", async () => {
    for (let request = 1; request <= 300; request++) {
      expect((await eventsOf(await post(lookup()))).at(-1)).toEqual({ type: "done", remaining: 300 - request });
    }
    const limited = await post(lookup());
    expect(limited.status).toBe(429);
    const body = await limited.json();
    expect(body).toEqual({ error: "limit", retryAfterSeconds: expect.any(Number) });
    expect(body.retryAfterSeconds).toBeGreaterThan(0);
    expect(body.retryAfterSeconds).toBeLessThanOrEqual(86_400);
    expect(limited.headers.get("retry-after")).toBe(String(body.retryAfterSeconds));
    expect(calledModel()).toHaveLength(300);
    // Another install is not affected, and lookups do not use up appeal requests (nor the other way round).
    expect((await eventsOf(await post(lookup({ install: "another-install-id" })))).at(-1)).toEqual({ type: "done", remaining: 299 });
    const appeal = await realFetch(`${base}/api/helper/appeal/suggest`, {
      method: "POST",
      headers: { "Content-Type": "application/json", "X-Forwarded-For": "198.51.100.7" },
      body: JSON.stringify({ install: INSTALL, points: [{ id: "4", title: "Буква ё" }], items: [] })
    });
    expect(await appeal.json()).toEqual({ error: "invalid", detail: "items" });

    const { limiter } = helperLookupRouteOptions(SERVER_KEY, Date.now, { rulesBaseUrl: "" });
    const lateEvening = Date.parse("2026-11-20T23:59:30Z");
    for (let request = 0; request < 1500; request++) {
      expect(limiter.admit(`install-${request % 10}`, "203.0.113.9", lateEvening).retryAfterSeconds).toBe(0);
    }
    expect(limiter.admit("install-fresh", "203.0.113.9", lateEvening)).toEqual({ remaining: 0, retryAfterSeconds: 30 });
    expect(limiter.admit("install-fresh", "203.0.113.10", lateEvening)).toEqual({ remaining: 299, retryAfterSeconds: 0 });
    // The next UTC day starts both counts again.
    expect(limiter.admit("install-0", "203.0.113.9", lateEvening + 30_000)).toEqual({ remaining: 299, retryAfterSeconds: 0 });
  });

  it("contract C-LOOKUP-2: without the appeal route's server key the lookup answers 503 and makes no outside call", async () => {
    const previousKey = config.openRouterApiKey;
    config.openRouterApiKey = "server-key-must-never-be-used";
    try {
      serve({ helperAppealApiKey: "" });
      const unconfigured = await post(lookup());
      expect(unconfigured.status).toBe(503);
      expect(await unconfigured.json()).toEqual({ error: "unconfigured" });
      // A malformed body is still the client's error.
      expect((await post(lookup({ install: "short" }))).status).toBe(400);

      // OPENROUTER_TEST_MODE promises no OpenRouter calls.
      serve();
      config.openRouterTestMode = true;
      expect((await post(lookup())).status).toBe(503);
      expect(outsideCalls).toHaveLength(0);
      // Neither answer used up the limit.
      config.openRouterTestMode = false;
      expect((await eventsOf(await post(lookup()))).at(-1)).toEqual({ type: "done", remaining: 299 });
    } finally {
      config.openRouterApiKey = previousKey;
    }
  });

  it("contract C-LOOKUP-2: a failed model call is one request, never retried, reported as an error event and still counted", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const failures: Array<[() => Response, string]> = [
        [() => new Response(JSON.stringify({ error: { message: "reasoning effort none is not supported" } }), { status: 400 }), "http_400"],
        [() => new Response("rate limited", { status: 429 }), "http_429"],
        [() => new Response(`data: ${JSON.stringify({ error: { code: 502, message: "provider down" } })}\n\n`), "upstream_error"],
        [() => completion(), "empty"],
        [() => { throw new TypeError("socket closed"); }, "network"]
      ];
      for (const [failure, reason] of failures) {
        outsideCalls = [];
        outside.model = failure;
        const events = await eventsOf(await post(lookup()));
        expect(events.filter((event) => event.type === "error")).toEqual([{ type: "error", source: "model", reason }]);
        expect(events.map((event) => event.type).sort()).toEqual(["done", "error", "names", "rules", "spelling"]);
        expect(events.at(-1)?.type).toBe("done");
        expect(calledModel()).toHaveLength(1);
      }
      expect(logged.mock.calls.map(([line]) => line)).toEqual(failures.map(([, reason]) => `[helper-lookup] model failed: ${reason}`));
      outside.model = () => completion(...ANSWER);
      expect((await eventsOf(await post(lookup()))).at(-1)).toEqual({ type: "done", remaining: 300 - failures.length - 1 });
    } finally {
      logged.mockRestore();
    }
  });

  it("contract C-LOOKUP-1: without HELPER_RULES_BASE_URL a served lookup reports the rules as unconfigured and still answers", async () => {
    serve({ helperLookup: { rulesBaseUrl: "" } });
    const events = await eventsOf(await post(lookup()));
    expect(events.filter((event) => event.type !== "answer").sort((left, right) => left.type.localeCompare(right.type))).toEqual([
      { type: "done", remaining: 299 },
      { type: "error", source: "rules", reason: "unconfigured" },
      expect.objectContaining({ type: "names", suggestion: "прецедент" }),
      { type: "spelling", suggestions: ["прецедент"] }
    ]);
    expect(events.at(-1)?.type).toBe("done");
    expect(events.flatMap((event) => (event.type === "answer" ? [event.delta] : []))).toEqual(ANSWER);
    expect(outsideCalls.some((call) => call.url.startsWith("http://wiki.test/"))).toBe(false);
  });

  it("a client that disconnects stops the served lookup before the model is asked", async () => {
    const serverGaveUp = Promise.withResolvers<void>();
    // Speller never answers; the stub reports when the server aborts its request.
    outside.speller = (signal) => {
      signal.addEventListener("abort", () => serverGaveUp.resolve());
      return Promise.withResolvers<Response>().promise;
    };
    const client = new AbortController();
    const response = await post(lookup(), { signal: client.signal });
    expect(response.status).toBe(200);
    client.abort();
    await serverGaveUp.promise;
    await settle();
    expect(calledModel()).toHaveLength(0);
  });

  it("contract C-LOOKUP-4: answers the Helper extension origin's preflight exactly like the appeal route", async () => {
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
      const lookupCors = cors(await preflight("/api/helper/lookup", origin));
      expect(lookupCors).toEqual(cors(await preflight("/api/helper/appeal/suggest", origin)));
      expect(lookupCors.status).toBe(204);
      expect(lookupCors["access-control-allow-origin"]).toBe(origin === "https://evil.example" ? null : origin);
      expect(lookupCors["access-control-allow-methods"]).toBe("POST");
      expect(lookupCors["access-control-allow-credentials"]).toBeNull();
    }
    // Error answers are readable by the extension too.
    const invalid = await post(lookup({ install: "short" }));
    expect(invalid.headers.get("access-control-allow-origin")).toBe(EXTENSION_ORIGIN);
  });

  it("contract C-LOOKUP-4: only the selection goes to Speller and Wikipedia, the context only to the model, the wiki gets nothing of a request, and nothing is logged", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((method) => spyOn(console, method).mockImplementation(() => {}));
    try {
      const text = "Шварцнегер";
      outside.speller = () => spelled(text, "Шварценеггер");
      await eventsOf(await post(lookup({ text })));
      outside.model = () => new Response(`echo ${text} ${CONTEXT}`, { status: 400 });
      await eventsOf(await post(lookup({ text })));
      outside.speller = () => new Response(`echo ${text}`, { status: 500 });
      await eventsOf(await post(lookup({ text })));
      expect((await post(lookup({ text, install: `${text} ${INSTALL}` }))).status).toBe(400);

      for (const call of outsideCalls) {
        const sent = decodeURIComponent(call.url) + call.body + JSON.stringify([...call.headers]);
        const service = new URL(call.url).host;
        expect({ service, install: sent.includes(INSTALL), address: sent.includes("198.51.100.7") }).toEqual({ service, install: false, address: false });
        expect({ service, context: sent.includes(CONTEXT) }).toEqual({ service, context: service === "openrouter.ai" });
        expect({ service, text: sent.includes(text) }).toEqual({ service, text: service !== "wiki.test" });
        if (service !== "openrouter.ai") expect({ service, key: sent.includes(SERVER_KEY) }).toEqual({ service, key: false });
      }
      expect([...new Set(outsideCalls.map((call) => new URL(call.url).host))].sort()).toEqual(["openrouter.ai", "ru.wikipedia.org", "speller.yandex.net", "wiki.test"]);

      const output = JSON.stringify(spies.flatMap((spy) => spy.mock.calls));
      expect(spies[3].mock.calls.map(([line]) => line)).toEqual(Array(2).fill("[helper-lookup] model failed: http_400"));
      for (const secret of [text, "Шварценеггер", CONTEXT, "прецендент прошлого", INSTALL, SERVER_KEY, "198.51.100.7"]) {
        expect(output).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});

describe("Helper lookup: the model stream", () => {
  it("asks OpenRouter once and yields the answer as it arrives, giving a failure its short code", async () => {
    const requests: string[] = [];
    const stream = (answer: () => Response) => openRouterAnswerStream(async (url, init) => {
      requests.push(`${init?.method} ${url}`);
      return answer();
    })({ apiKey: SERVER_KEY, model: "test/lookup-model", messages: [{ role: "user", content: "вопрос" }], signal: new AbortController().signal });
    expect(await Array.fromAsync(stream(() => completion("Пишется ", "«ёлка».")))).toEqual(["Пишется ", "«ёлка»."]);
    // A stream that ends without its last line break still gives its last delta.
    expect(await Array.fromAsync(stream(() => new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: "ёж" } }] })}`)))).toEqual(["ёж"]);
    await expect(Array.fromAsync(stream(() => new Response("no credits", { status: 402 })))).rejects.toMatchObject({ reason: "http_402" });
    expect(requests).toEqual(Array(3).fill("POST https://openrouter.ai/api/v1/chat/completions"));
  });
});
