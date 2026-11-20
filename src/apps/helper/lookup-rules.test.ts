import { describe, expect, it, spyOn } from "bun:test";
import {
  LOOKUP_RULES_REFRESH_MS,
  LOOKUP_RULES_RETRY_MS,
  LookupRulesCache,
  RulesIndex,
  excerptAround,
  markdownLines,
  type WikiRule
} from "./lookup-rules";
import { systemClock, type LookupClock, type LookupFetch } from "./lookup-sources";
import { editDistance, russianStem } from "./lookup-words";

const WIKI = "http://wiki.test";
const RULES: WikiRule[] = [
  {
    slug: "defis-chasticy",
    title: "Частицы через дефис",
    section: "Орфография",
    order: 1,
    body: [
      "# Частицы через дефис",
      "",
      "Частица **-таки** пишется через дефис: *всё-таки*, `довольно-таки`.",
      "",
      "- Неправильно: ~~все таки~~",
      "- [Подробнее](https://example.com/spravka) в справочнике."
    ].join("\n")
  },
  {
    slug: "trudnye-slova",
    title: "Трудные слова",
    section: "Орфография",
    order: 2,
    body: "Пишем «прецедент», «инцидент» и «агентство» без лишних букв.\n\n| Слово | Как писать |\n|---|---|\n| интернет | со строчной |\n"
  },
  { slug: "bukva-yo", title: "Буква ё", section: "Орфография", order: 3, body: "Букву ё пишем всегда. Слово ёлка тоже пишем через ё." },
  { slug: "prazdniki", title: "Праздники", section: "Лексика", order: 4, body: "Наряжаем ёлки заранее, а код программы не трогаем." }
];
const index = new RulesIndex(RULES);
const slugs = (text: string, suggestions: string[] = []) => index.search(text, suggestions).map((rule) => rule.slug);

describe("Helper lookup: search in the project rules", () => {
  it("contract C-LOOKUP-3: все-таки finds the rule that fixes всё-таки, however the selection spells it", () => {
    for (const selection of ["все-таки", "Всё-таки", "всетаки", "все таки", "ВСЕ‑ТАКИ"]) {
      expect({ selection, slugs: slugs(selection) }).toEqual({ selection, slugs: ["defis-chasticy"] });
    }
    const [rule] = index.search("все-таки");
    expect(rule).toEqual({
      slug: "defis-chasticy",
      title: "Частицы через дефис",
      section: "Орфография",
      url: "https://wiki.reviewgen.ovh/r/defis-chasticy",
      // The line around the match, markdown stripped; not the heading that repeats the title.
      excerpt: "Частица -таки пишется через дефис: всё-таки, довольно-таки."
    });
    // Nothing in these selections can be a misspelling of a rule word, so they are searched without Speller.
    expect(index.knows("все-таки")).toBe(true);
    expect(index.knows("всё-таки и прецендент")).toBe(false);
  });

  it("contract C-LOOKUP-3: a selection one or two edits away from a word in the rules finds that rule", () => {
    // One letter too many, one letter swapped with its neighbour, one letter missing.
    expect(slugs("прецендент")).toEqual(["trudnye-slova"]);
    expect(slugs("инцидетн")).toEqual(["trudnye-slova"]);
    expect(slugs("агенство")).toEqual(["trudnye-slova"]);
    // Two edits, in a word of eight letters or more; also when the misspelling is inflected.
    expect(slugs("прицендент")).toEqual(["trudnye-slova"]);
    expect(slugs("прецендентами")).toEqual(["trudnye-slova"]);
    expect(index.search("инцендент")[0].excerpt).toBe("Пишем «прецедент», «инцидент» и «агентство» без лишних букв.");
    // Speller's suggestion is searched too, and finds what the selection is too far from.
    expect(slugs("прицендинт")).toEqual([]);
    expect(slugs("прицендинт", ["прецедент"])).toEqual(["trudnye-slova"]);
  });

  it("contract C-LOOKUP-3: an unrelated word finds nothing, and a word under six letters matches only itself or its own stem", () => {
    expect(slugs("холодильник")).toEqual([]);
    expect(slugs("Шварценеггер")).toEqual([]);
    expect(slugs("—")).toEqual([]);
    // `кот` is one edit from `код`, `три` shares letters with `трудные`: neither is a match.
    expect(slugs("кот")).toEqual([]);
    expect(slugs("три")).toEqual([]);
    // Five letters: one edit from `слово`, or the start of `интернет`, finds nothing; the word's own forms still do.
    expect(slugs("славо")).toEqual([]);
    expect(slugs("интер")).toEqual([]);
    expect(slugs("слова")).toEqual(["trudnye-slova", "bukva-yo"]);
    // Seven and eight letters, one edit from `заранее` and `инцидент`: found.
    expect(slugs("зарание")).toEqual(["prazdniki"]);
    expect(slugs("инцедент")).toEqual(["trudnye-slova"]);
  });

  it("contract C-LOOKUP-3: function words, and a Speller suggestion that is another word than the selection, find no rule", () => {
    // Live: `ихний` showed these three rules, because Speller offered `их` and their prose happens to use it.
    const prose = new RulesIndex([
      { slug: "poryadok-raboty", title: "Порядок работы L1 и проверки L2", section: "Процесс", order: 1, body: "L2 читает сегменты и оценивает их. Сейчас это не правка, а оценка." },
      { slug: "inostrannaya-rech", title: "Иностранная речь", section: "Текст", order: 2, body: "Иностранные слова пишем так, как их произносят. Слово чай пишем по-русски." },
      { slug: "obedinenie-segmentov", title: "Объединение сегментов", section: "Сегменты", order: 3, body: "Сегменты объединяем, если их разделяет пауза короче секунды, но не для музыки." }
    ]);
    const found = (text: string, suggestions: string[] = []) => prose.search(text, suggestions).map((rule) => rule.slug);
    expect(found("ихний")).toEqual([]);
    expect(found("ихний", ["их"])).toEqual([]);
    // Stop words find nothing, alone or together; beside a real word only that word counts.
    for (const selection of ["их", "Это", "не", "как их", "но не для", "это не так"]) {
      expect({ selection, found: found(selection) }).toEqual({ selection, found: [] });
    }
    expect(found("это не пауза")).toEqual(["obedinenie-segmentov"]);
    // A suggestion that corrects the selection's own spelling is searched: `чяй` is one letter from `чай`.
    expect(found("чяй")).toEqual([]);
    expect(found("чяй", ["чай"])).toEqual(["inostrannaya-rech"]);
    // One that replaces the selection by a different word is not: `щас` is not `сейчас`.
    expect(found("щас", ["сейчас"])).toEqual([]);
    expect(found("сейчас")).toEqual(["poryadok-raboty"]);
  });

  it("contract C-LOOKUP-3: a rule that names the word itself ranks above one that shares its stem", () => {
    expect(slugs("ёлка")).toEqual(["bukva-yo", "prazdniki"]);
    expect(slugs("елки")).toEqual(["prazdniki", "bukva-yo"]);
    // A word in the title outranks the same word in a body; inflected forms and table cells are found.
    expect(slugs("праздники")[0]).toBe("prazdniki");
    expect(slugs("интернета")).toEqual(["trudnye-slova"]);
    expect(index.search("Интернет")[0].excerpt).toBe("интернет — со строчной");
    // A rule found by its title alone shows how its body opens.
    expect(index.search("трудные")[0].excerpt).toBe("Пишем «прецедент», «инцидент» и «агентство» без лишних букв.");
  });

  it("contract C-LOOKUP-7: every rule is in one text for the model, in a fixed order whatever order the rules were loaded in, without HTML comments", () => {
    const rules: WikiRule[] = [
      { slug: "tegi", title: "Теги", section: "Разметка", order: 2, body: "\n<!-- для редакторов: не показывать -->\nТег ставим *отдельно*.\n\n| Тег | Смысл |\n|---|---|\n| `<смех>` | смех |\n" },
      {
        slug: "b-inostrannaya-rech",
        title: "Иностранная речь",
        section: "Лексика",
        order: 1,
        body: 'Пишем `<иностранная-речь="EN"> time to interactive </иностранная-речь>`. <!-- уточнить\nу заказчика --> Латиницей.'
      },
      { slug: "a-sleng", title: "Сленг", section: "Лексика", order: 1, body: "Сленг записываем как слышим." },
      { slug: "obshchee", title: "Без раздела", section: "", order: 9, body: "Общее." },
      { slug: "bukva-yo", title: "Буква ё", section: "Орфография", order: 3, body: "Ё пишем по правилу." },
      { slug: "defis", title: "Дефис", section: "Орфография", order: 1, body: "Через дефис." }
    ];
    // By section, then by the wiki's order, then by slug; the bodies as the wiki has them, but for the comments.
    const corpus = [
      "=== «Без раздела» ===\nОбщее.",
      "=== «Сленг» (раздел «Лексика») ===\nСленг записываем как слышим.",
      '=== «Иностранная речь» (раздел «Лексика») ===\nПишем `<иностранная-речь="EN"> time to interactive </иностранная-речь>`.  Латиницей.',
      "=== «Дефис» (раздел «Орфография») ===\nЧерез дефис.",
      "=== «Буква ё» (раздел «Орфография») ===\nЁ пишем по правилу.",
      "=== «Теги» (раздел «Разметка») ===\nТег ставим *отдельно*.\n\n| Тег | Смысл |\n|---|---|\n| `<смех>` | смех |"
    ].join("\n\n");
    expect(new RulesIndex(rules).corpus).toBe(corpus);
    expect(new RulesIndex([...rules].reverse()).corpus).toBe(corpus);
    expect(new RulesIndex([rules[3], rules[0], rules[5], rules[2], rules[4], rules[1]]).corpus).toBe(corpus);
    // It is the index's own: searching does not touch it, and only another set of rules gives another text.
    const built = new RulesIndex(rules);
    built.search("тег сленг");
    expect(built.corpus).toBe(corpus);
    const edited = rules.map((rule) => (rule.slug === "a-sleng" ? { ...rule, body: "Сленг записываем так, как слышим." } : rule));
    expect(new RulesIndex(edited).corpus).toBe(corpus.replace("записываем как слышим", "записываем так, как слышим"));
    expect(new RulesIndex([]).corpus).toBe("");
  });

  it("returns at most three rules and ignores a word most rules use unless a title names it", () => {
    const many = new RulesIndex(Array.from({ length: 8 }, (_, order): WikiRule => ({
      slug: `rule-${order}`,
      title: order === 5 ? "Слово пишем" : `Правило ${order}`,
      section: "",
      order,
      body: order < 6 ? `Здесь пишем цифрами.${order < 4 ? " А числительное оставляем." : ""}` : "Тег ставим отдельно."
    })));
    expect(many.search("числительное").map((rule) => rule.slug)).toEqual(["rule-0", "rule-1", "rule-2"]);
    expect(many.search("пишем").map((rule) => rule.slug)).toEqual(["rule-5"]);
    expect(many.search("пишем тег").map((rule) => rule.slug)).toEqual(["rule-6", "rule-7", "rule-5"]);
  });

  it("cuts a long line to the sentence around the match, or to 300 characters around it", () => {
    const sentence = "Здесь стоит слово прецедент в середине.";
    const paragraph = `${"Первое предложение про другое. ".repeat(8)}${sentence} ${"Хвост идёт дальше. ".repeat(12)}`;
    expect(excerptAround(paragraph, paragraph.indexOf("прецедент"), paragraph.indexOf("прецедент") + 9)).toBe(sentence);
    const unbroken = `${"слово ".repeat(60)}прецедент ${"хвост ".repeat(60)}`;
    const cut = excerptAround(unbroken, unbroken.indexOf("прецедент"), unbroken.indexOf("прецедент") + 9);
    expect(cut.length).toBeLessThanOrEqual(300);
    expect(cut.length).toBeGreaterThan(250);
    expect(cut).toMatch(/^…слово .* прецедент хвост .* хвост…$/);
    const longRule = new RulesIndex([{ slug: "long", title: "Длинное", section: "", order: 1, body: paragraph }]);
    expect(longRule.search("прецедент")[0].excerpt).toBe(sentence);
  });

  it("strips markdown but keeps quoted transcript tags, and stems and measures words as the search needs", () => {
    expect(markdownLines("> **Важно:** тег `<смех>` и <b>жирный</b> текст\n\n1. Первый_пункт \\*звезда\\*\n```\nкод *как есть*\n```\n---\n![схема](a.png)"))
      .toEqual(["Важно: тег <смех> и жирный текст", "Первый_пункт *звезда*", "код *как есть*", "схема"]);
    expect(["интернет", "интернета", "прецедентами", "елки", "елка", "числительных", "все"].map(russianStem))
      .toEqual(["интернет", "интернет", "прецедент", "елк", "елк", "числительн", "все"]);
    expect([editDistance("прецендент", "прецедент", 2), editDistance("аб", "ба", 1), editDistance("корова", "ворона", 1)]).toEqual([1, 1, 2]);
  });
});

type WikiStub = {
  rules: WikiRule[];
  etag: string;
  calls: Array<{ path: string; ifNoneMatch: string | null }>;
  /** While set, every call waits for it before answering. */
  hold: Promise<void> | null;
  indexStatus: number;
  fetch: LookupFetch;
};

/** A wiki on loopback: answers from `rules` under `etag`, records every call, and can be held or broken. */
function wikiStub(): WikiStub {
  const state: Omit<WikiStub, "fetch"> = { rules: RULES.slice(0, 2), etag: '"v1"', calls: [], hold: null, indexStatus: 200 };
  const fetch: LookupFetch = async (url, init) => {
    const path = decodeURIComponent(new URL(url).pathname);
    const ifNoneMatch = new Headers(init?.headers).get("if-none-match");
    state.calls.push({ path, ifNoneMatch });
    if (state.hold) await state.hold;
    if (path === "/search-index.json") {
      if (state.indexStatus !== 200) return new Response("down", { status: state.indexStatus });
      if (ifNoneMatch === state.etag) return new Response(null, { status: 304, headers: { ETag: state.etag } });
      const docs = state.rules.map(({ body: _body, ...doc }) => ({ id: `id-${doc.slug}`, ...doc }));
      return Response.json({ docs, generatedAt: "2026-11-20" }, { headers: { ETag: state.etag } });
    }
    const rule = state.rules.find((candidate) => path === `/api/rules/id-${candidate.slug}`);
    return rule ? Response.json({ id: `id-${rule.slug}`, source: "wiki", rev: 1, ...rule }) : Response.json({ error: "not found" }, { status: 404 });
  };
  return Object.assign(state, { fetch });
}

function cacheAt(wiki: WikiStub) {
  let time = Date.parse("2026-11-20T10:00:00Z");
  const clock: LookupClock = { ...systemClock(), now: () => time };
  return { cache: new LookupRulesCache(`${WIKI}/`, wiki.fetch, clock), pass: (ms: number) => { time += ms; } };
}

describe("Helper lookup: the rules kept in memory", () => {
  it("contract C-LOOKUP-3: loads the index and every rule body once, then refreshes by ETag at most every five minutes without making a request wait", async () => {
    const wiki = wikiStub();
    const { cache, pass } = cacheAt(wiki);
    const first = await cache.index();
    expect(first.size).toBe(2);
    expect(first.search("прецендент").map((rule) => rule.slug)).toEqual(["trudnye-slova"]);
    expect(first.corpus).toBe(new RulesIndex(RULES.slice(0, 2)).corpus);
    expect(wiki.calls).toEqual([
      { path: "/search-index.json", ifNoneMatch: null },
      { path: "/api/rules/id-defis-chasticy", ifNoneMatch: null },
      { path: "/api/rules/id-trudnye-slova", ifNoneMatch: null }
    ]);

    // Within five minutes every request is answered from memory, with no call at all.
    pass(LOOKUP_RULES_REFRESH_MS - 1);
    expect(await cache.index()).toBe(first);
    expect(wiki.calls).toHaveLength(3);

    // Then one request starts the refresh and is answered from memory while the wiki has not answered yet.
    const release = Promise.withResolvers<void>();
    wiki.hold = release.promise;
    pass(1);
    expect(await cache.index()).toBe(first);
    expect(await cache.index()).toBe(first);
    expect(wiki.calls.slice(3)).toEqual([{ path: "/search-index.json", ifNoneMatch: '"v1"' }]);
    // 304: nothing is re-read.
    wiki.hold = null;
    release.resolve();
    await cache.idle();
    expect(wiki.calls).toHaveLength(4);
    expect(await cache.index()).toBe(first);

    // A changed index is re-read in the background; the request that started it still got the old rules.
    wiki.rules = RULES.slice(1, 4);
    wiki.etag = '"v2"';
    pass(LOOKUP_RULES_REFRESH_MS);
    expect(await cache.index()).toBe(first);
    await cache.idle();
    expect(wiki.calls.slice(4).map((call) => call.path)).toEqual([
      "/search-index.json", "/api/rules/id-trudnye-slova", "/api/rules/id-bukva-yo", "/api/rules/id-prazdniki"
    ]);
    const second = await cache.index();
    expect(second).not.toBe(first);
    // The text the model reads changed with the rules, and only then.
    expect(second.corpus).toBe(new RulesIndex(RULES.slice(1, 4)).corpus);
    expect(second.corpus).not.toBe(first.corpus);
    expect(second.search("ёлка").map((rule) => rule.slug)).toEqual(["bukva-yo", "prazdniki"]);
    expect(second.search("все-таки")).toEqual([]);
    expect(wiki.calls).toHaveLength(8);
    pass(LOOKUP_RULES_REFRESH_MS);
    await cache.index();
    await cache.idle();
    expect(wiki.calls[8]).toEqual({ path: "/search-index.json", ifNoneMatch: '"v2"' });
  });

  it("keeps the rules in memory when a refresh fails, and retries a failed first load after 15 seconds", async () => {
    const logged = spyOn(console, "error").mockImplementation(() => {});
    try {
      const wiki = wikiStub();
      wiki.indexStatus = 502;
      const { cache, pass } = cacheAt(wiki);
      await expect(cache.index()).rejects.toMatchObject({ reason: "http_502" });
      // Until the retry is due a request is told at once, without another call.
      pass(LOOKUP_RULES_RETRY_MS - 1);
      await expect(cache.index()).rejects.toMatchObject({ reason: "http_502" });
      expect(wiki.calls).toHaveLength(1);
      wiki.indexStatus = 200;
      pass(1);
      const loaded = await cache.index();
      expect(loaded.size).toBe(2);

      wiki.indexStatus = 500;
      pass(LOOKUP_RULES_REFRESH_MS);
      expect(await cache.index()).toBe(loaded);
      await cache.idle();
      expect(await cache.index()).toBe(loaded);
      // A rule that vanished between the index and its own request is left out; the rest load.
      wiki.indexStatus = 200;
      wiki.etag = '"v3"';
      const listed = wiki.fetch;
      wiki.fetch = (url, init) => (url.endsWith("id-defis-chasticy") ? Promise.resolve(new Response("gone", { status: 404 })) : listed(url, init));
      const { cache: partial } = cacheAt(wiki);
      expect((await partial.index()).size).toBe(1);
      expect(logged.mock.calls.map(([line]) => line)).toEqual([
        "[helper-lookup] rules load failed: http_502",
        "[helper-lookup] rules load failed: http_500"
      ]);
    } finally {
      logged.mockRestore();
    }
  });
});
