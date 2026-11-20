import { isObject } from "../../shared/http";
import { buildLookupMessages, readReplacement, type LookupFindings, type LookupModelStream } from "./lookup-model";
import type { LookupRulesSource, RuleMatch } from "./lookup-rules";
import type { LookupModelUsage } from "./lookup-usage";
import {
  LOOKUP_SOURCE_TIMEOUT_MS,
  LookupSourceError,
  failureReason,
  fetchNames,
  fetchSpelling,
  withDeadline,
  type LookupClock,
  type LookupFetch,
  type LookupNames
} from "./lookup-sources";

export const HELPER_LOOKUP_PATH = "/api/helper/lookup";
export const HELPER_LOOKUP_MAX_BYTES = 8 * 1024;
export const LOOKUP_INSTALL_DAILY_LIMIT = 300;
export const LOOKUP_ADDRESS_DAILY_LIMIT = 1500;
/** The model is asked once Speller and the rules search have settled, or this long after the request, whichever is first. */
export const LOOKUP_MODEL_START_CAP_MS = 400;
/** The whole answer normally takes about a second; past this the sentence is given up. */
export const LOOKUP_MODEL_TIMEOUT_MS = 8000;
const INSTALL = /^[A-Za-z0-9_-]{8,64}$/;
const MAX_TEXT_CHARS = 80;
const MAX_CONTEXT_CHARS = 500;

export type LookupRequest = {
  install: string;
  /** The selection, trimmed, whitespace runs as single spaces. */
  text: string;
  /** "" when absent. */
  context: string;
};

export type LookupEvent =
  | { type: "spelling"; suggestions: string[] }
  | ({ type: "names" } & LookupNames)
  | { type: "rules"; rules: RuleMatch[] }
  | { type: "replacement"; text: string }
  | { type: "answer"; delta: string }
  | { type: "error"; source: "speller" | "wikipedia" | "rules" | "model"; reason: string }
  | { type: "done"; remaining: number };

/** A request field that breaks the documented shape; `field` is reported as the 400 `detail`. */
export class LookupInputError extends Error {
  constructor(readonly field: string) {
    super(`Invalid ${field}.`);
  }
}

/** The documented fields, validated; unknown fields are dropped unread. */
export function parseLookupRequest(body: unknown): LookupRequest {
  if (!isObject(body)) throw new LookupInputError("body");
  if (typeof body.install !== "string" || !INSTALL.test(body.install)) throw new LookupInputError("install");
  const text = typeof body.text === "string" ? body.text.trim() : "";
  if (!text || text.length > MAX_TEXT_CHARS) throw new LookupInputError("text");
  const context = body.context ?? "";
  if (typeof context !== "string" || context.length > MAX_CONTEXT_CHARS) throw new LookupInputError("context");
  return { install: body.install, text: text.replace(/\s+/g, " "), context: context.replace(/\s+/g, " ").trim() };
}

export type LookupDeps = {
  /** The server-paid OpenRouter key. */
  apiKey: string;
  model: string;
  /** Speller and Wikipedia. */
  fetch: LookupFetch;
  /** Null when no rules address is configured. */
  rules: LookupRulesSource | null;
  streamAnswer: LookupModelStream;
  /** Counts one model call; null when the provider reported no usage for it. */
  recordUsage: (usage: LookupModelUsage | null) => void;
  clock: LookupClock;
};

/**
 * One lookup: Speller, Wikipedia and the rules search start together and each emits its event (or its `error`)
 * when it answers. The model's answer follows: its first line once, as the `replacement` for the selection, the
 * rest as `answer` deltas. `done` is emitted last, whatever failed.
 * Aborting `signal` (the client left) stops every outside call and emits nothing more.
 */
export async function runLookup(
  request: LookupRequest,
  remaining: number,
  deps: LookupDeps,
  emit: (event: LookupEvent) => void,
  signal: AbortSignal
): Promise<void> {
  const { clock, rules } = deps;
  const found: LookupFindings = {};
  const send = (event: LookupEvent) => {
    if (!signal.aborted) emit(event);
  };
  /** Emits the source's event when it answers, or its error; resolves either way. */
  const source = <T>(
    name: "speller" | "wikipedia" | "rules",
    work: Promise<T>,
    answered: (value: T) => LookupEvent
  ): Promise<T | undefined> =>
    work.then(
      (value) => {
        send(answered(value));
        return value;
      },
      (error) => {
        send({ type: "error", source: name, reason: failureReason(error) });
        return undefined;
      }
    );

  try {
    const spelling = source(
      "speller",
      withDeadline(clock, LOOKUP_SOURCE_TIMEOUT_MS, signal, (stop) => fetchSpelling(deps.fetch, request.text, stop)),
      (suggestions) => {
        found.spelling = suggestions;
        return { type: "spelling", suggestions };
      }
    );
    const names = source(
      "wikipedia",
      fetchNames(deps.fetch, clock, request.text, signal),
      (answer) => {
        found.names = answer;
        return { type: "names", ...answer };
      }
    );
    const matches = source(
      "rules",
      (async () => {
        if (!rules) throw new LookupSourceError("unconfigured");
        const index = await withDeadline(clock, LOOKUP_SOURCE_TIMEOUT_MS, signal, () => rules.index());
        found.corpus = index.corpus;
        // What the selection finds as written (misspellings tolerated) is used at once, by the model too.
        const alone = index.search(request.text);
        found.rules = alone;
        if (alone.length || index.knows(request.text)) return alone;
        // Nothing found, and a word the rules do not contain: it may be misspelled beyond that tolerance, so the
        // search waits for Speller (at most its timeout) and looks for its suggestions too.
        return index.search(request.text, (await spelling) ?? []);
      })(),
      (matched) => {
        found.rules = matched;
        return { type: "rules", rules: matched };
      }
    );

    const { promise: cap, resolve: capReached } = Promise.withResolvers<void>();
    const cancelCap = clock.setTimeout(capReached, LOOKUP_MODEL_START_CAP_MS);
    await Promise.race([Promise.all([spelling, matches]), cap]);
    cancelCap();

    const modelFailed = (reason: string) => {
      // stderr, away from the analytics log on stdout; a short code, never request or answer text.
      console.error(`[helper-lookup] model failed: ${reason}`);
      send({ type: "error", source: "model", reason });
    };
    let usage: LookupModelUsage | null = null;
    const answer = signal.aborted
      ? Promise.resolve()
      : withDeadline(clock, LOOKUP_MODEL_TIMEOUT_MS, signal, async (stop) => {
          let answered = false;
          /** The first line while it is still arriving; null once it has been sent. */
          let firstLine: string | null = "";
          let explaining = false;
          const replace = (line: string) => {
            const text = readReplacement(line, request.text);
            if (text === null) modelFailed("bad_replacement");
            else send({ type: "replacement", text });
          };
          const messages = buildLookupMessages(request.text, request.context, found);
          const call = { apiKey: deps.apiKey, model: deps.model, messages, signal: stop, onUsage: (reported: LookupModelUsage) => void (usage = reported) };
          for await (const delta of deps.streamAnswer(call)) {
            if (stop.aborted) return;
            answered ||= !!delta;
            let rest = delta;
            if (firstLine !== null) {
              firstLine += delta;
              const end = firstLine.indexOf("\n");
              if (end < 0) continue;
              replace(firstLine.slice(0, end));
              rest = firstLine.slice(end + 1);
              firstLine = null;
            }
            // The explanation starts at its first visible character.
            if (!explaining) rest = rest.trimStart();
            if (!rest) continue;
            explaining = true;
            send({ type: "answer", delta: rest });
          }
          if (!answered) throw new LookupSourceError("empty");
          // No line break at all: the whole answer is the replacement.
          if (firstLine !== null) replace(firstLine);
        })
          .catch((error) => {
            if (!signal.aborted) modelFailed(failureReason(error));
          })
          // Whatever became of the call, it was made: it counts, with the usage the provider reported, if any.
          .finally(() => deps.recordUsage(usage));
    await Promise.all([spelling, names, matches, answer]);
  } finally {
    send({ type: "done", remaining });
  }
}

const encoder = new TextEncoder();

/**
 * The lookup as server-sent events: each event is one `data: <json>` line followed by a blank line. The stream
 * closes when `run` finishes; a client that disconnects (stream cancelled or `gone` aborted) aborts `run`'s signal.
 */
export function lookupEventStream(
  run: (emit: (event: LookupEvent) => void, signal: AbortSignal) => Promise<void>,
  gone?: AbortSignal
): Response {
  const stopped = new AbortController();
  if (gone?.aborted) stopped.abort();
  else gone?.addEventListener("abort", () => stopped.abort(), { once: true });
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const emit = (event: LookupEvent): void => {
        try {
          controller.enqueue(encoder.encode(`data: ${JSON.stringify(event)}\n\n`));
        } catch {
          stopped.abort();
        }
      };
      void run(emit, stopped.signal)
        .catch(() => {})
        .finally(() => {
          try {
            controller.close();
          } catch {
            // Already cancelled by the client.
          }
        });
    },
    cancel() {
      stopped.abort();
    }
  });
  return new Response(stream, {
    headers: {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no"
    }
  });
}
