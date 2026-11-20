import { isObject } from "../../shared/http";
import { LookupSourceError, failureReason, lookupGet, lookupJson, withDeadline, type LookupClock, type LookupFetch } from "./lookup-sources";
import { MIN_STEM_CHARS, STOP_WORDS, editDistance, normalizeText, pieces, russianStem } from "./lookup-words";

export const LOOKUP_RULES_REFRESH_MS = 5 * 60_000;
/** How soon a failed first load may be tried again. */
export const LOOKUP_RULES_RETRY_MS = 15_000;
export const LOOKUP_RULE_PUBLIC_URL = "https://wiki.reviewgen.ovh/r/";
export const LOOKUP_EXCERPT_MAX_CHARS = 300;
/** How much of a matched rule the model reads: of the best match, and of each other one. */
const TOP_PASSAGE_MAX_CHARS = 1500;
const PASSAGE_MAX_CHARS = 700;
/** How much the model reads of a rule that applies to every word. */
const PINNED_PASSAGE_MAX_CHARS = 900;
const MAX_MATCHES = 3;
const WIKI_CALL_TIMEOUT_MS = 3000;
const WIKI_PARALLEL_CALLS = 8;

/** How much a match counts: the word itself, a word sharing its stem (or a part of a hyphenated word), a prefix, a misspelling. */
const EXACT = 1;
const STEM = 0.6;
const PREFIX = 0.5;
const ONE_EDIT = 0.45;
const TWO_EDITS = 0.3;
/** A match in the title counts more, but a stem in a title (0.75) stays below the word itself in a body (1). */
const TITLE_BONUS = 1.25;
const TITLE = -1;
/** A word under six letters matches only itself or its own stem: one letter is too much of it to be a misspelling. */
const MIN_LOOSE_CHARS = 6;
const MIN_LOOSE_RULE_WORD_CHARS = 5;
const MIN_TWO_EDIT_CHARS = 8;
/** A Speller suggestion is the selection respelled when it is within a third of the word's letters, at most three. */
const MAX_RESPELLING_EDITS = 3;

export type WikiRule = { slug: string; title: string; section: string; order: number; body: string };
export type RuleMatch = {
  slug: string;
  title: string;
  section: string;
  url: string;
  /** The sentence or line around the match, at most 300 characters. */
  excerpt: string;
  /** For the model only: the whole rule when it is short enough, otherwise the lines around the match. */
  passage: string;
};
/** A rule given to the model whatever the selection is. */
export type PinnedRule = Pick<RuleMatch, "title" | "section" | "passage">;

const HTML_TAG = /<\/?(?:br|b|i|u|s|em|strong|span|div|p|a|sup|sub|mark|code|kbd|small|del|ins|details|summary|img|table|thead|tbody|tr|td|th|ul|ol|li|h[1-6]|hr|font|center)(?:\s[^>]*)?\/?>/gi;

/** One markdown line as plain text. Only known HTML tags are removed, so a quoted transcript tag such as <смех> stays. */
function plainLine(raw: string): string {
  let line = raw.replace(/^\s*(?:>\s*)*/, "");
  if (/^(?:[-*_]\s*){3,}$/.test(line) || /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(line)) return "";
  line = line.replace(/^(?:#{1,6}\s+|(?:[-*+]|\d{1,3}[.)])\s+(?:\[[ xX]\]\s+)?)/, "");
  if (line.startsWith("|")) line = line.trim().replace(/^\||\|$/g, "").replace(/\s*(?<!\\)\|\s*/g, " — ");
  return line
    // Code spans are literal text.
    .split(/(`+[^`]*`+)/)
    .map((part, index) =>
      index % 2
        ? part.replace(/^`+|`+$/g, "")
        : part
            .replace(HTML_TAG, " ")
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/(?<!\\)(?:\*+|~~|(?<![\p{L}\p{N}])_+|_+(?![\p{L}\p{N}]))/gu, "")
            .replace(/&nbsp;/g, " ")
            .replace(/&lt;/g, "<")
            .replace(/&gt;/g, ">")
            .replace(/&quot;/g, '"')
            .replace(/&amp;/g, "&")
            .replace(/\\([\\`*_{}[\]()#+\-.!|<>~])/g, "$1")
    )
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

/** The non-empty lines of a markdown text, markdown stripped. */
export function markdownLines(markdown: string): string[] {
  const lines: string[] = [];
  let fenced = false;
  for (const raw of normalizeText(markdown).split(/\r?\n/)) {
    if (/^\s*(?:```|~~~)/.test(raw)) {
      fenced = !fenced;
      continue;
    }
    const line = fenced ? raw.replace(/\s+/g, " ").trim() : plainLine(raw);
    if (line) lines.push(line);
  }
  return lines;
}

type Term = { key: string; stem: string; exactOnly: boolean };

/**
 * What to look for: every word of the selection, and every two neighbours written together, which finds the
 * rule for `всё-таки` from `все таки`. Numbers and joined pairs match only as written; stop words are left out.
 * A word of a Speller suggestion is added only when it respells a word of the selection (`чяй` as `чай`), not
 * when it puts another word in its place (`ихний` as `их`, `щас` as `сейчас`).
 */
function queryTerms(text: string, suggestions: readonly string[]): Term[] {
  const terms = new Map<string, Term>();
  const selected: string[] = [];
  [text, ...suggestions].forEach((source, sourceIndex) => {
    const words = pieces(normalizeText(source)).filter((piece) => !piece.part);
    words.forEach(({ key }, index) => {
      const pair = index + 1 < words.length ? key + words[index + 1].key : "";
      for (const [candidate, joined] of [[key, false], [pair, true]] as const) {
        if (!candidate) continue;
        if (sourceIndex === 0) selected.push(candidate);
        else if (!selected.some((word) => {
          const allowed = Math.min(MAX_RESPELLING_EDITS, Math.max(1, Math.floor(word.length / 3)));
          return editDistance(word, candidate, allowed) <= allowed;
        })) continue;
        if (candidate.length < (joined ? 4 : 2) || STOP_WORDS[candidate] || terms.has(candidate)) continue;
        terms.set(candidate, { key: candidate, stem: joined ? candidate : russianStem(candidate), exactOnly: joined || /\p{N}/u.test(candidate) });
      }
    });
  });
  return [...terms.values()];
}

type Posting = { rule: number; line: number; start: number; end: number; part: boolean };
type Word = { key: string; stem: string; postings: Posting[] };
type IndexedRule = Omit<WikiRule, "body"> & { lines: string[] };

/** The sentence of `text` around [start, end), or a window around it when that sentence is longer than `max`. */
export function excerptAround(text: string, start: number, end: number, max = LOOKUP_EXCERPT_MAX_CHARS): string {
  if (text.length <= max) return text;
  let from = 0;
  let to = text.length;
  for (const boundary of text.matchAll(/[.!?…]+["»)]*\s+/g)) {
    const next = boundary.index + boundary[0].length;
    if (next <= start) from = next;
    else if (boundary.index >= end) {
      to = boundary.index + boundary[0].trimEnd().length;
      break;
    }
  }
  if (to - from <= max) return text.slice(from, to);
  // Two characters are kept for the ellipses; a third of the room goes before the match.
  const room = max - 2;
  let left = Math.max(from, start - Math.floor(Math.max(0, room - (end - start)) / 3));
  if (left > from) left = Math.min(start, text.indexOf(" ", left) + 1 || left);
  let right = Math.min(to, left + room);
  if (right < to) right = Math.max(end, text.lastIndexOf(" ", right));
  return `${left > from ? "…" : ""}${text.slice(left, right).trim()}${right < to ? "…" : ""}`;
}

/**
 * What the model reads of a matched rule: all of it when it fits in `max` characters, otherwise the matched
 * line with as many lines after and before it as fit, `…` standing for what was left out.
 */
function rulePassage(lines: readonly string[], line: number, start: number, end: number, max: number): string {
  if (lines.join("\n").length <= max) return lines.join("\n");
  const room = max - 4;
  if (lines[line].length >= room) return excerptAround(lines[line], start, end, max);
  let from = line;
  let to = line + 1;
  let size = lines[line].length;
  for (let grown = true; grown; ) {
    grown = false;
    // A rule states itself and then gives its examples, so the lines below are taken first.
    if (to < lines.length && size + lines[to].length + 1 <= room) {
      size += lines[to++].length + 1;
      grown = true;
    }
    if (from > 0 && size + lines[from - 1].length + 1 <= room) {
      size += lines[--from].length + 1;
      grown = true;
    }
  }
  return `${from > 0 ? "…\n" : ""}${lines.slice(from, to).join("\n")}${to < lines.length ? "\n…" : ""}`;
}

/** The project rules as a word index, searched in memory. */
export class RulesIndex {
  private readonly rules: IndexedRule[] = [];
  private readonly words = new Map<string, Word>();
  private readonly stems = new Map<string, Word[]>();

  constructor(rules: readonly WikiRule[]) {
    for (const { body, ...rule } of rules) {
      const title = normalizeText(rule.title).replace(/\s+/g, " ").trim();
      // A body that opens with its own title as a heading would repeat it as the excerpt.
      const lines = markdownLines(body).filter((line, index) => index > 0 || line.toLowerCase() !== title.toLowerCase());
      const ruleIndex = this.rules.push({ ...rule, title, lines }) - 1;
      [title, ...lines].forEach((line, index) => {
        for (const { key, ...place } of pieces(line)) {
          if (key.length < 2) continue;
          let word = this.words.get(key);
          if (!word) {
            word = { key, stem: russianStem(key), postings: [] };
            this.words.set(key, word);
            const sameStem = this.stems.get(word.stem);
            if (sameStem) sameStem.push(word);
            else this.stems.set(word.stem, [word]);
          }
          word.postings.push({ rule: ruleIndex, line: index - 1, ...place });
        }
      });
    }
  }

  get size(): number {
    return this.rules.length;
  }

  /** The rules with these slugs, for the model: each from its start, cut to 900 characters. A slug the wiki does not have is skipped. */
  pinned(slugs: readonly string[]): PinnedRule[] {
    return slugs.flatMap((slug) => {
      const wanted = slug.normalize("NFC").toLowerCase();
      const rule = this.rules.find((known) => known.slug.normalize("NFC").toLowerCase() === wanted);
      return rule?.lines.length
        ? [{ title: rule.title, section: rule.section, passage: rulePassage(rule.lines, 0, 0, 0, PINNED_PASSAGE_MAX_CHARS) }]
        : [];
    });
  }

  /** True when the rules contain every word of the text as written (е/ё and hyphens aside): nothing in it can be a misspelling of a rule word. */
  knows(text: string): boolean {
    return pieces(normalizeText(text)).every((piece) => piece.part || piece.key.length < 2 || STOP_WORDS[piece.key] || this.words.has(piece.key));
  }

  /**
   * The rule words a term matches: itself, then words of its stem; from six letters also a word it starts or
   * that starts it, and, only for a term the rules do not contain in any of those forms, a misspelling.
   */
  private matches(term: Term): Array<{ word: Word; factor: number }> {
    const found: Array<{ word: Word; factor: number }> = [];
    const exact = this.words.get(term.key);
    if (exact) found.push({ word: exact, factor: EXACT });
    if (term.exactOnly || term.key.length < MIN_STEM_CHARS) return found;
    const sameStem = this.stems.get(term.stem) ?? [];
    for (const word of sameStem) {
      if (word !== exact) found.push({ word, factor: STEM });
    }
    if (term.key.length < MIN_LOOSE_CHARS) return found;
    for (const word of this.words.values()) {
      if (word === exact || sameStem.includes(word)) continue;
      const [shorter, longer] = word.key.length < term.key.length ? [word.key, term.key] : [term.key, word.key];
      if (shorter.length >= MIN_LOOSE_RULE_WORD_CHARS && shorter.length * 2 >= longer.length && longer.startsWith(shorter)) {
        found.push({ word, factor: PREFIX });
      }
    }
    if (found.length) return found;

    const maxEdits = term.key.length >= MIN_TWO_EDIT_CHARS ? 2 : 1;
    let closest = maxEdits + 1;
    let misspelled: Word[] = [];
    for (const word of this.words.values()) {
      if (word.key.length < MIN_LOOSE_RULE_WORD_CHARS || /\p{N}/u.test(word.key)) continue;
      let edits = editDistance(term.key, word.key, maxEdits);
      // An inflected misspelling is compared by stem: `прецендентами` is one edit from `прецедент`.
      if (edits > 1 && Math.min(term.stem.length, word.stem.length) >= MIN_LOOSE_RULE_WORD_CHARS) {
        edits = Math.min(edits, editDistance(term.stem, word.stem, maxEdits));
      }
      if (edits > maxEdits || edits > closest || (edits === 2 && term.key[0] !== word.key[0])) continue;
      if (edits < closest) misspelled = [];
      closest = edits;
      misspelled.push(word);
    }
    return misspelled.map((word) => ({ word, factor: closest === 1 ? ONE_EDIT : TWO_EDITS }));
  }

  /**
   * At most three rules for the selection and Speller's suggestions, best first. A term that few rules match
   * weighs more than one many rules match, and for one term the word itself always outranks a shared stem.
   */
  search(text: string, suggestions: readonly string[] = []): RuleMatch[] {
    type Found = { score: number; count: number; lines: Map<number, { score: number; start: number; end: number }> };
    const found = new Map<number, Found>();
    for (const term of queryTerms(text, suggestions)) {
      type Best = { factor: number; count: number; lines: Map<number, { factor: number; start: number; end: number }> };
      let perRule = new Map<number, Best>();
      for (const { word, factor } of this.matches(term)) {
        for (const posting of word.postings) {
          const value = (posting.part && factor === EXACT ? STEM : factor) * (posting.line === TITLE ? TITLE_BONUS : 1);
          const best = perRule.get(posting.rule) ?? { factor: 0, count: 0, lines: new Map() };
          perRule.set(posting.rule, best);
          best.factor = Math.max(best.factor, value);
          best.count++;
          if (value > (best.lines.get(posting.line)?.factor ?? 0)) {
            best.lines.set(posting.line, { factor: value, start: posting.start, end: posting.end });
          }
        }
      }
      const weight = Math.log(1 + this.rules.length / perRule.size);
      // A word that most rules use says nothing about any of them, unless a title names it.
      if (perRule.size >= 5 && perRule.size * 2 > this.rules.length) {
        perRule = new Map([...perRule].filter(([, best]) => best.lines.has(TITLE)));
      }
      for (const [rule, best] of perRule) {
        const entry = found.get(rule) ?? { score: 0, count: 0, lines: new Map() };
        found.set(rule, entry);
        entry.score += weight * best.factor;
        entry.count += best.count;
        for (const [line, place] of best.lines) {
          const known = entry.lines.get(line);
          entry.lines.set(line, { score: (known?.score ?? 0) + weight * place.factor, start: known?.start ?? place.start, end: known?.end ?? place.end });
        }
      }
    }
    return [...found]
      .sort(([leftRule, left], [rightRule, right]) =>
        right.score - left.score || right.count - left.count || this.rules[leftRule].order - this.rules[rightRule].order)
      .slice(0, MAX_MATCHES)
      .map(([ruleIndex, entry], rank): RuleMatch => {
        const { lines, ...rule } = this.rules[ruleIndex];
        // The best matching body line; a rule matched by its title alone shows how its body opens.
        const [line, place] = [...entry.lines]
          .filter(([index]) => index !== TITLE)
          .sort(([leftIndex, left], [rightIndex, right]) => right.score - left.score || leftIndex - rightIndex)[0] ?? [0, { start: 0, end: 0 }];
        const text = lines[line] ?? "";
        return {
          slug: rule.slug,
          title: rule.title,
          section: rule.section,
          url: LOOKUP_RULE_PUBLIC_URL + encodeURIComponent(rule.slug),
          excerpt: excerptAround(text, place.start, place.end),
          passage: lines.length ? rulePassage(lines, line, place.start, place.end, rank ? PASSAGE_MAX_CHARS : TOP_PASSAGE_MAX_CHARS) : ""
        };
      });
  }
}

export type LookupRulesSource = { index(): Promise<RulesIndex> };

type RuleDoc = { id: string | number; slug: string; title: string; section: string; order: number };

/**
 * The wiki's rules, loaded once over loopback and kept in this process's memory. A request arriving five minutes
 * or more after the last check starts a refresh in the background and is itself answered from what is in memory;
 * the refresh re-reads the rule bodies only when the index ETag changed. Nothing is written: a restart loads again.
 */
export class LookupRulesCache implements LookupRulesSource {
  private current: RulesIndex | null = null;
  private etag = "";
  private loading: Promise<RulesIndex> | null = null;
  private checkedAt = Number.NEGATIVE_INFINITY;
  private failure = "unavailable";
  private readonly baseUrl: string;

  constructor(baseUrl: string, private readonly fetchImpl: LookupFetch, private readonly clock: LookupClock) {
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  /** The rules in memory at once, or, before the first load has succeeded, that load (rejecting with its failure code). */
  index(): Promise<RulesIndex> {
    const now = this.clock.now();
    if (!this.loading && now - this.checkedAt >= (this.current ? LOOKUP_RULES_REFRESH_MS : LOOKUP_RULES_RETRY_MS)) {
      this.checkedAt = now;
      const loading = this.load().finally(() => {
        this.loading = null;
      });
      this.loading = loading;
      loading.catch((error) => {
        this.failure = failureReason(error);
        // stderr; a status or a short code, never rule or request text.
        console.error(`[helper-lookup] rules load failed: ${this.failure}`);
      });
    }
    if (this.current) return Promise.resolve(this.current);
    return this.loading ?? Promise.reject(new LookupSourceError(this.failure));
  }

  /** Resolves when no load is in flight, whether the last one succeeded or not. */
  async idle(): Promise<void> {
    await this.loading?.catch(() => {});
  }

  private get(path: string, headers?: Record<string, string>): Promise<Response> {
    return withDeadline(this.clock, WIKI_CALL_TIMEOUT_MS, null, (signal) => lookupGet(this.fetchImpl, this.baseUrl + path, signal, headers));
  }

  private async load(): Promise<RulesIndex> {
    const response = await this.get("/search-index.json", this.current && this.etag ? { "If-None-Match": this.etag } : undefined);
    if (response.status === 304 && this.current) return this.current;
    const listing = await lookupJson(response);
    if (!isObject(listing) || !Array.isArray(listing.docs)) throw new LookupSourceError("bad_response");
    const docs = listing.docs.filter((doc: unknown): doc is RuleDoc =>
      isObject(doc) && (typeof doc.id === "string" || typeof doc.id === "number") && typeof doc.slug === "string" && !!doc.slug && typeof doc.title === "string");
    const rules: Array<WikiRule | null> = new Array(docs.length).fill(null);
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(WIKI_PARALLEL_CALLS, docs.length) }, async () => {
      while (next < docs.length) {
        const position = next++;
        const doc = docs[position];
        const answer = await this.get(`/api/rules/${encodeURIComponent(doc.id)}`);
        // A rule deleted since the index was written is left out; any other failure keeps what is in memory.
        if (answer.status === 404) {
          void answer.body?.cancel().catch(() => {});
          continue;
        }
        const rule = await lookupJson(answer);
        if (!isObject(rule) || typeof rule.body !== "string") throw new LookupSourceError("bad_response");
        rules[position] = {
          slug: doc.slug,
          title: doc.title,
          section: typeof doc.section === "string" ? doc.section : "",
          order: typeof doc.order === "number" ? doc.order : position,
          body: rule.body
        };
      }
    }));
    this.current = new RulesIndex(rules.filter((rule) => rule !== null));
    this.etag = response.headers.get("etag") ?? "";
    return this.current;
  }
}
