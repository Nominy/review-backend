import { isObject } from "../../shared/http";
import { LookupSourceError, failureReason, lookupGet, lookupJson, withDeadline, type LookupClock, type LookupFetch } from "./lookup-sources";

export const LOOKUP_RULES_REFRESH_MS = 5 * 60_000;
/** How soon a failed first load may be tried again. */
export const LOOKUP_RULES_RETRY_MS = 15_000;
export const LOOKUP_RULE_PUBLIC_URL = "https://wiki.reviewgen.ovh/r/";
export const LOOKUP_EXCERPT_MAX_CHARS = 300;
const PASSAGE_MAX_CHARS = 700;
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
const MIN_STEM_CHARS = 4;
const MIN_PREFIX_CHARS = 5;
const MIN_FUZZY_CHARS = 5;
const MIN_TWO_EDIT_CHARS = 8;

export type WikiRule = { slug: string; title: string; section: string; order: number; body: string };
export type RuleMatch = {
  slug: string;
  title: string;
  section: string;
  url: string;
  /** The sentence or line around the match, at most 300 characters. */
  excerpt: string;
  /** The matched line with its neighbours, for the model only. */
  passage: string;
};

/** Written variants that must tokenise alike: composed letters, plain hyphens, no stress marks or soft hyphens. */
function normalizeText(text: string): string {
  return text.normalize("NFC").replace(/[\u2010\u2011]/g, "-").replace(/[\u0301\u00AD]/g, "");
}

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

const VOWEL = /[аеиоуыэюя]/;
const PERFECTIVE_GERUND = /(?:ившись|ывшись|ивши|ывши|ив|ыв|(?<=[ая])(?:вшись|вши|в))$/;
const REFLEXIVE = /(?:ся|сь)$/;
const ADJECTIVE = /(?:ими|ыми|его|ого|ему|ому|ее|ие|ые|ое|ей|ий|ый|ой|ем|им|ым|ом|их|ых|ую|юю|ая|яя|ою|ею)$/;
const PARTICIPLE = /(?:ивш|ывш|ующ|(?<=[ая])(?:ем|нн|вш|ющ|щ))$/;
const VERB = /(?:ейте|уйте|ила|ыла|ена|ите|или|ыли|ило|ыло|ено|ует|уют|ены|ить|ыть|ишь|ей|уй|ил|ыл|им|ым|ен|ят|ит|ыт|ую|ю|(?<=[ая])(?:ете|йте|ешь|нно|ла|на|ли|ем|ло|но|ет|ют|ны|ть|й|л|н))$/;
const NOUN = /(?:иями|ями|ами|ией|иям|ием|иях|ев|ов|ие|ье|еи|ии|ей|ой|ий|ям|ем|ам|ом|ах|ях|ию|ью|ия|ья|а|е|и|й|о|у|ы|ь|ю|я)$/;

/**
 * The Snowball stem of a lower-case Russian word with ё already written е; any other token is its own stem.
 * Endings are only removed after the word's first vowel, so short words keep their form.
 */
export function russianStem(word: string): string {
  if (word.length < MIN_STEM_CHARS || !/^[а-я]+$/.test(word)) return word;
  const firstVowel = word.search(VOWEL);
  if (firstVowel < 0) return word;
  const head = word.slice(0, firstVowel + 1);
  let rest = word.slice(firstVowel + 1);
  const cut = (ending: RegExp): boolean => {
    const shorter = rest.replace(ending, "");
    const removed = shorter !== rest;
    rest = shorter;
    return removed;
  };
  if (!cut(PERFECTIVE_GERUND)) {
    cut(REFLEXIVE);
    if (cut(ADJECTIVE)) cut(PARTICIPLE);
    else if (!cut(VERB)) cut(NOUN);
  }
  cut(/и$/);
  // -ост/-ость goes only when it lies in R2: after the second vowel-then-consonant step of the word.
  const derivational = /ость?$/.exec(rest);
  if (derivational) {
    const r1 = /[аеиоуыэюя][^аеиоуыэюя]/.exec(word);
    const r2 = r1 ? /[аеиоуыэюя][^аеиоуыэюя]/.exec(word.slice(r1.index + 2)) : null;
    if (r1 && r2 && head.length + derivational.index >= r1.index + 2 + r2.index + 2) rest = rest.slice(0, derivational.index);
  }
  if (cut(/ейше?$/) || !cut(/ь$/)) rest = rest.replace(/нн$/, "н");
  return head + rest;
}

/** Edits (insert, delete, replace, swap of neighbours) between two words, or `max + 1` when there are more than `max`. */
export function editDistance(left: string, right: string, max: number): number {
  if (Math.abs(left.length - right.length) > max) return max + 1;
  let beforePrevious: number[] = [];
  let previous = Array.from({ length: right.length + 1 }, (_, column) => column);
  for (let row = 1; row <= left.length; row++) {
    const current = [row];
    let smallest = row;
    for (let column = 1; column <= right.length; column++) {
      const same = left[row - 1] === right[column - 1];
      let cost = Math.min(previous[column] + 1, current[column - 1] + 1, previous[column - 1] + (same ? 0 : 1));
      if (row > 1 && column > 1 && left[row - 1] === right[column - 2] && left[row - 2] === right[column - 1]) {
        cost = Math.min(cost, beforePrevious[column - 2] + 1);
      }
      current.push(cost);
      smallest = Math.min(smallest, cost);
    }
    if (smallest > max) return max + 1;
    beforePrevious = previous;
    previous = current;
  }
  return Math.min(previous[right.length], max + 1);
}

type Piece = { key: string; start: number; end: number; part: boolean };

/**
 * The words of a text as search keys: lower case, ё as е, hyphens dropped (so `всё-таки`, `все-таки` and
 * `всетаки` share one key). Each part of a hyphenated word follows it as a `part`.
 */
function pieces(text: string): Piece[] {
  const found: Piece[] = [];
  const key = (word: string) => word.toLowerCase().replaceAll("ё", "е").replaceAll("-", "");
  for (const match of text.matchAll(/[\p{L}\p{N}]+(?:-[\p{L}\p{N}]+)*/gu)) {
    found.push({ key: key(match[0]), start: match.index, end: match.index + match[0].length, part: false });
    if (!match[0].includes("-")) continue;
    let offset = match.index;
    for (const part of match[0].split("-")) {
      found.push({ key: key(part), start: offset, end: offset + part.length, part: true });
      offset += part.length + 1;
    }
  }
  return found;
}

type Term = { key: string; stem: string; exactOnly: boolean };

/**
 * What to look for: every word of the texts, and every two neighbours written together, which finds the rule
 * for `всё-таки` from `все таки` and the rule for `поэтому` from `по этому`. Numbers and joined pairs match only as written.
 */
function queryTerms(texts: readonly string[]): Term[] {
  const terms = new Map<string, Term>();
  for (const text of texts) {
    const words = pieces(normalizeText(text)).filter((piece) => !piece.part);
    words.forEach(({ key }, index) => {
      if (key.length >= 2 && !terms.has(key)) terms.set(key, { key, stem: russianStem(key), exactOnly: /\p{N}/u.test(key) });
      const pair = key + (words[index + 1]?.key ?? "");
      if (index + 1 < words.length && pair.length >= 4 && !terms.has(pair)) terms.set(pair, { key: pair, stem: pair, exactOnly: true });
    });
  }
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

  /** True when the rules contain every word of the text as written (е/ё and hyphens aside): nothing in it can be a misspelling of a rule word. */
  knows(text: string): boolean {
    return pieces(normalizeText(text)).every((piece) => piece.part || piece.key.length < 2 || this.words.has(piece.key));
  }

  /** The rule words a term matches. A misspelling is tried only for a term the rules do not contain in any form. */
  private matches(term: Term): Array<{ word: Word; factor: number }> {
    const found: Array<{ word: Word; factor: number }> = [];
    const exact = this.words.get(term.key);
    if (exact) found.push({ word: exact, factor: EXACT });
    if (term.exactOnly || term.key.length < MIN_STEM_CHARS) return found;
    const sameStem = this.stems.get(term.stem) ?? [];
    for (const word of sameStem) {
      if (word !== exact) found.push({ word, factor: STEM });
    }
    for (const word of this.words.values()) {
      if (word === exact || sameStem.includes(word)) continue;
      const [shorter, longer] = word.key.length < term.key.length ? [word.key, term.key] : [term.key, word.key];
      if (shorter.length >= MIN_PREFIX_CHARS && shorter.length * 2 >= longer.length && longer.startsWith(shorter)) {
        found.push({ word, factor: PREFIX });
      }
    }
    if (found.length || term.key.length < MIN_FUZZY_CHARS) return found;

    const maxEdits = term.key.length >= MIN_TWO_EDIT_CHARS ? 2 : 1;
    let closest = maxEdits + 1;
    let misspelled: Word[] = [];
    for (const word of this.words.values()) {
      if (word.key.length < MIN_FUZZY_CHARS || /\p{N}/u.test(word.key)) continue;
      let edits = editDistance(term.key, word.key, maxEdits);
      // An inflected misspelling is compared by stem: `прецендентами` is one edit from `прецедент`.
      if (edits > 1 && Math.min(term.stem.length, word.stem.length) >= MIN_FUZZY_CHARS) {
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
    for (const term of queryTerms([text, ...suggestions])) {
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
      .map(([ruleIndex, entry]): RuleMatch => {
        const { lines, ...rule } = this.rules[ruleIndex];
        // The best matching body line; a rule matched by its title alone shows how its body opens.
        const [line, place] = [...entry.lines]
          .filter(([index]) => index !== TITLE)
          .sort(([leftIndex, left], [rightIndex, right]) => right.score - left.score || leftIndex - rightIndex)[0] ?? [0, { start: 0, end: 0 }];
        const text = lines[line] ?? "";
        let passage = excerptAround(text, place.start, place.end, PASSAGE_MAX_CHARS);
        if (passage === text) {
          const lead = line > 0 && lines[line - 1].length + text.length < PASSAGE_MAX_CHARS ? [lines[line - 1]] : [];
          const shown = [...lead, text];
          for (let next = line + 1; next < lines.length && shown.join("\n").length + lines[next].length < PASSAGE_MAX_CHARS; next++) {
            shown.push(lines[next]);
          }
          passage = shown.join("\n");
        }
        return {
          slug: rule.slug,
          title: rule.title,
          section: rule.section,
          url: LOOKUP_RULE_PUBLIC_URL + encodeURIComponent(rule.slug),
          excerpt: excerptAround(text, place.start, place.end),
          passage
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
