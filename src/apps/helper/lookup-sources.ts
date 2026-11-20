import { isObject } from "../../shared/http";
import { BACKEND_VERSION } from "../../version";
import { resembles } from "./lookup-words";

export const LOOKUP_SOURCE_TIMEOUT_MS = 1500;
const SPELLER_URL = "https://speller.yandex.net/services/spellservice.json/checkText";
const WIKIPEDIA_API_URL = "https://ru.wikipedia.org/w/api.php";
const WIKIPEDIA_PAGE_URL = "https://ru.wikipedia.org/wiki/";
/** Wikipedia throttles clients that do not say who they are. */
const WIKIPEDIA_USER_AGENT = `BabelReviewBackend/${BACKEND_VERSION.release} (https://reviewgen.ovh; Babel Helper lookup)`;
const MAX_SPELLING_SUGGESTIONS = 5;
const MAX_NAME_TITLES = 3;

export type LookupFetch = (url: string, init?: RequestInit) => Promise<Response>;

/** The time and the timers of a lookup; tests drive both by hand. `setTimeout` returns its cancel function. */
export type LookupClock = { now(): number; setTimeout(run: () => void, ms: number): () => void };

export function systemClock(now: () => number = Date.now): LookupClock {
  return {
    now,
    setTimeout(run, ms) {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    }
  };
}

/** A source that failed. `reason` is a short machine code sent to the client; it never carries request or upstream text. */
export class LookupSourceError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

export function failureReason(error: unknown): string {
  return error instanceof LookupSourceError ? error.reason : "failed";
}

/**
 * Runs `run` for at most `ms`: at the deadline, or when `signal` aborts, the signal given to `run` is aborted
 * and the result rejects with `timeout` or `aborted` at once, also when `run` ignores its signal.
 */
export function withDeadline<T>(
  clock: LookupClock,
  ms: number,
  signal: AbortSignal | null,
  run: (signal: AbortSignal) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const { promise: stopped, reject } = Promise.withResolvers<never>();
  const stop = (reason: string) => {
    controller.abort();
    reject(new LookupSourceError(reason));
  };
  const onAbort = () => stop("aborted");
  if (signal?.aborted) onAbort();
  else signal?.addEventListener("abort", onAbort, { once: true });
  const cancelTimer = clock.setTimeout(() => stop("timeout"), ms);
  return Promise.race([run(controller.signal), stopped]).finally(() => {
    cancelTimer();
    signal?.removeEventListener("abort", onAbort);
  });
}

/** The response of a GET, or `network` when the request itself failed. */
export async function lookupGet(
  fetchImpl: LookupFetch,
  url: string,
  signal: AbortSignal,
  headers: Record<string, string> = {}
): Promise<Response> {
  try {
    return await fetchImpl(url, { signal, headers });
  } catch {
    throw new LookupSourceError("network");
  }
}

export async function lookupJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    void response.body?.cancel().catch(() => {});
    throw new LookupSourceError(`http_${response.status}`);
  }
  try {
    return await response.json();
  } catch {
    throw new LookupSourceError("bad_response");
  }
}

/**
 * The selection with Speller's corrections applied: one text per rank of suggestion (every corrected word
 * takes its first suggestion, then its second, …), without the selection itself. Empty when nothing is corrected.
 */
export function spellingSuggestions(text: string, answer: readonly unknown[]): string[] {
  const corrections: Array<{ at: number; length: number; options: string[] }> = [];
  for (const entry of answer) {
    if (!isObject(entry) || typeof entry.word !== "string" || !entry.word || !Array.isArray(entry.s)) continue;
    const options = entry.s.filter((option): option is string => typeof option === "string" && !!option.trim());
    // Speller's `pos` is trusted only when the word really is there.
    const at = typeof entry.pos === "number" && text.startsWith(entry.word, entry.pos) ? entry.pos : text.indexOf(entry.word);
    if (options.length && at >= 0) corrections.push({ at, length: entry.word.length, options });
  }
  corrections.sort((left, right) => right.at - left.at);
  const suggestions = new Set<string>();
  const ranks = Math.min(MAX_SPELLING_SUGGESTIONS, Math.max(0, ...corrections.map((correction) => correction.options.length)));
  for (let rank = 0; rank < ranks; rank++) {
    let corrected = text;
    for (const { at, length, options } of corrections) {
      corrected = corrected.slice(0, at) + options[Math.min(rank, options.length - 1)] + corrected.slice(at + length);
    }
    if (corrected !== text) suggestions.add(corrected);
  }
  return [...suggestions];
}

/** Yandex Speller's corrections of the selection; an empty list when it has none. */
export async function fetchSpelling(fetchImpl: LookupFetch, text: string, signal: AbortSignal): Promise<string[]> {
  const answer = await lookupJson(await lookupGet(fetchImpl, `${SPELLER_URL}?lang=ru&text=${encodeURIComponent(text)}`, signal));
  if (!Array.isArray(answer)) throw new LookupSourceError("bad_response");
  return spellingSuggestions(text, answer);
}

export type LookupNames = { suggestion: string | null; titles: Array<{ title: string; url: string }> };

const page = (title: string) => ({ title, url: WIKIPEDIA_PAGE_URL + encodeURIComponent(title.replaceAll(" ", "_")) });

/** One Russian Wikipedia search: its "did you mean" ("" when it has none) and the titles it found, best first. */
async function searchWikipedia(fetchImpl: LookupFetch, query: string, signal: AbortSignal): Promise<{ suggestion: string; titles: string[] }> {
  const url = `${WIKIPEDIA_API_URL}?action=query&list=search&srlimit=${MAX_NAME_TITLES}&srinfo=suggestion&format=json&srsearch=${encodeURIComponent(query)}`;
  const answer = await lookupJson(await lookupGet(fetchImpl, url, signal, { "User-Agent": WIKIPEDIA_USER_AGENT }));
  // The API reports its own failures (rate limit, bad query) with HTTP 200.
  if (isObject(answer) && isObject(answer.error)) throw new LookupSourceError("upstream_error");
  const found = isObject(answer) ? answer.query : null;
  if (!isObject(found) || !Array.isArray(found.search)) throw new LookupSourceError("bad_response");
  return {
    suggestion: isObject(found.searchinfo) && typeof found.searchinfo.suggestion === "string" ? found.searchinfo.suggestion : "",
    titles: found.search.flatMap((article: unknown) => (isObject(article) && typeof article.title === "string" && article.title ? [article.title] : []))
  };
}

/**
 * Russian Wikipedia's "did you mean" for the selection and its three best article titles, without the noise:
 * a suggestion is kept only when it resembles the selection, a title only when it resembles the selection or
 * that suggestion. Its full-text search otherwise returns any article that merely contains the misspelling.
 * When a suggestion is kept but no title is, the suggestion itself is searched once more for its article, which
 * has the name properly capitalised. Both requests share one deadline; if the second misses it or fails, the
 * answer is the suggestion without a title.
 */
export async function fetchNames(fetchImpl: LookupFetch, clock: LookupClock, text: string, signal: AbortSignal): Promise<LookupNames> {
  const deadline = clock.now() + LOOKUP_SOURCE_TIMEOUT_MS;
  const found = await withDeadline(clock, LOOKUP_SOURCE_TIMEOUT_MS, signal, (stop) => searchWikipedia(fetchImpl, text, stop));
  const suggestion = found.suggestion && resembles(text, found.suggestion) ? found.suggestion : null;
  const about = (title: string) => resembles(text, title) || (suggestion !== null && resembles(suggestion, title));
  const titles = found.titles.filter(about).slice(0, MAX_NAME_TITLES).map(page);
  const left = deadline - clock.now();
  if (suggestion === null || titles.length || left <= 0) return { suggestion, titles };
  const article = await withDeadline(clock, left, signal, (stop) => searchWikipedia(fetchImpl, suggestion, stop)).then(
    (again) => again.titles.find(about),
    () => undefined
  );
  return { suggestion, titles: article ? [page(article)] : [] };
}
