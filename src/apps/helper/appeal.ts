import { isObject } from "../../shared/http";
import { OpenRouterError, OpenRouterInFlightBudgetError, parseMaybeJson, requestOpenRouterChat } from "../../shared/openrouter-client";
import { APPEAL_NOTE_MAX_CHARS, APPEAL_RESPONSE_FORMAT, APPEAL_SYSTEM_PROMPT, buildAppealUserPrompt } from "./prompt";

export const HELPER_APPEAL_PATH = "/api/helper/appeal/suggest";
export const HELPER_APPEAL_MAX_BYTES = 64 * 1024;
export const APPEAL_INSTALL_DAILY_LIMIT = 60;
export const APPEAL_ADDRESS_DAILY_LIMIT = 300;
const INSTALL = /^[A-Za-z0-9_-]{8,64}$/;
const POINT_ID = /^\d+(\.\d+){0,4}$/;
const KINDS = ["text", "segmentation", "timestamp"] as const;
const MAX_POINTS = 400;
const MAX_ITEMS = 20;
const MAX_TITLE_CHARS = 160;
const MAX_KEY_CHARS = 64;
const MAX_TEXT_CHARS = 1200;
const MAX_DETAIL_CHARS = 300;
const MAX_EXCERPT_CHARS = 2500;
/** 20 notes of 140 characters are under 2k tokens; the rest is headroom for low-effort reasoning. */
const MAX_ANSWER_TOKENS = 8000;
const DAY_MS = 86_400_000;

export type AppealPoint = { id: string; title: string };
export type AppealItem = {
  key: string;
  kind: (typeof KINDS)[number];
  before: string;
  after: string;
  /** "" when absent. */
  detail: string;
  /** The point the user already chose, or null when the model chooses. */
  point: string | null;
  /** "" when absent. */
  excerpt: string;
};
export type AppealRequest = { install: string; points: AppealPoint[]; items: AppealItem[] };
export type AppealSuggestion = { key: string; point: string | null; note: string };

/** A request field that breaks the documented shape; `field` is reported as the 400 `detail`. */
export class AppealInputError extends Error {
  constructor(readonly field: string) {
    super(`Invalid ${field}.`);
  }
}

/** The model call failed or its answer was unusable. The message never carries request or answer text. */
export class AppealUpstreamError extends Error {}

/** A string of at most `max` characters; `optional` reads a missing or null value as "". */
function boundedString(value: unknown, max: number, field: string, optional = false): string {
  if (optional && (value === undefined || value === null)) return "";
  if (typeof value !== "string" || value.length > max) throw new AppealInputError(field);
  return value;
}

/** The documented fields, validated; unknown fields are dropped unread. A repeated point id keeps its first title. */
export function parseAppealRequest(body: unknown): AppealRequest {
  if (!isObject(body)) throw new AppealInputError("body");
  if (typeof body.install !== "string" || !INSTALL.test(body.install)) throw new AppealInputError("install");
  if (!Array.isArray(body.points) || !body.points.length || body.points.length > MAX_POINTS) {
    throw new AppealInputError("points");
  }
  const points = new Map<string, AppealPoint>();
  body.points.forEach((point: unknown, index) => {
    const field = `points[${index}]`;
    if (!isObject(point)) throw new AppealInputError(field);
    if (typeof point.id !== "string" || !POINT_ID.test(point.id)) throw new AppealInputError(`${field}.id`);
    const title = boundedString(point.title, MAX_TITLE_CHARS, `${field}.title`);
    if (!points.has(point.id)) points.set(point.id, { id: point.id, title });
  });
  if (!Array.isArray(body.items) || !body.items.length || body.items.length > MAX_ITEMS) {
    throw new AppealInputError("items");
  }
  const keys = new Set<string>();
  const items = body.items.map((item: unknown, index): AppealItem => {
    const field = `items[${index}]`;
    if (!isObject(item)) throw new AppealInputError(field);
    const key = boundedString(item.key, MAX_KEY_CHARS, `${field}.key`);
    // The answer lists every key exactly once, so two items cannot share one.
    if (!key || keys.has(key)) throw new AppealInputError(`${field}.key`);
    keys.add(key);
    const kind = KINDS.find((known) => known === item.kind);
    if (!kind) throw new AppealInputError(`${field}.kind`);
    const point = item.point ?? null;
    if (point !== null && (typeof point !== "string" || !points.has(point))) throw new AppealInputError(`${field}.point`);
    return {
      key,
      kind,
      before: boundedString(item.before, MAX_TEXT_CHARS, `${field}.before`),
      after: boundedString(item.after, MAX_TEXT_CHARS, `${field}.after`),
      detail: boundedString(item.detail, MAX_DETAIL_CHARS, `${field}.detail`, true),
      point,
      excerpt: boundedString(item.excerpt, MAX_EXCERPT_CHARS, `${field}.excerpt`, true)
    };
  });
  return { install: body.install, points: [...points.values()], items };
}

/**
 * Requests per UTC day, per install id and per client address. Both are kept only in this process's memory
 * for the current day and are never written: a restart starts every count again from zero.
 */
export class AppealDailyLimiter {
  private day = "";
  private readonly installs = new Map<string, number>();
  private readonly addresses = new Map<string, number>();

  constructor(
    private readonly installLimit = APPEAL_INSTALL_DAILY_LIMIT,
    private readonly addressLimit = APPEAL_ADDRESS_DAILY_LIMIT
  ) {}

  /**
   * Admits one request (`retryAfterSeconds` 0) and reports how many more this install may make today from
   * this address, or refuses it with the seconds left until the next UTC day.
   */
  admit(install: string, address: string, now: number): { remaining: number; retryAfterSeconds: number } {
    const day = new Date(now).toISOString().slice(0, 10);
    if (day !== this.day) {
      this.day = day;
      this.installs.clear();
      this.addresses.clear();
    }
    const installCount = this.installs.get(install) ?? 0;
    const addressCount = this.addresses.get(address) ?? 0;
    if (installCount >= this.installLimit || addressCount >= this.addressLimit) {
      return { remaining: 0, retryAfterSeconds: Math.max(1, Math.ceil((DAY_MS - (now % DAY_MS)) / 1000)) };
    }
    this.installs.set(install, installCount + 1);
    this.addresses.set(address, addressCount + 1);
    return {
      remaining: Math.min(this.installLimit - installCount, this.addressLimit - addressCount) - 1,
      retryAfterSeconds: 0
    };
  }
}

/**
 * One line of at most 140 characters: whitespace collapsed, a leading or trailing reference to one of
 * `pointIds` (the form field beside the note already carries the number) and the final period removed.
 */
function cleanNote(value: unknown, pointIds: string[]): string {
  if (typeof value !== "string") return "";
  let note = value.replace(/\s+/g, " ").trim();
  for (const pointId of pointIds) {
    const id = `${pointId.replaceAll(".", "\\.")}(?!\\.?\\d)`;
    const marker = "(?:по\\s+)?(?:п\\.|пункт[а-яё]*)\\s*";
    note = note
      .replace(new RegExp(`^[(\\[]?(?:${marker}${id}[)\\]]?\\s*[:;,.—–-]*|${id}\\s*[:)\\]—–-]+)\\s*`, "i"), "")
      .replace(new RegExp(`\\s*(?:[(\\[]?${marker}${id}[)\\]]?|[(\\[]${id}[)\\]])[.\\s]*$`, "i"), "");
  }
  note = note.replace(/(?<!\.)\.$/, "");
  if (note.length > APPEAL_NOTE_MAX_CHARS) {
    // Never end on half of a surrogate pair.
    note = note.slice(0, APPEAL_NOTE_MAX_CHARS).replace(/[\uD800-\uDBFF]$/, "").trimEnd();
  }
  return note;
}

function parseAnswer(content: string): unknown {
  const direct = parseMaybeJson(content);
  if (direct) return direct;
  // A model that wraps its JSON in a code fence or a sentence still answered; do not waste the paid call.
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  return end > start && start >= 0 ? parseMaybeJson(content.slice(start, end + 1)) : null;
}

/**
 * The answer for every request item, in request order: a preset point is kept, a point the model chose is
 * kept only when it was offered (otherwise null), and an item the model skipped gets an empty note.
 * Null when the content is not the expected JSON or holds no note at all.
 */
export function readAppealSuggestions(request: AppealRequest, content: string): AppealSuggestion[] | null {
  const parsed = parseAnswer(content);
  if (!isObject(parsed) || !Array.isArray(parsed.items)) return null;
  const answers = new Map<number, Record<string, unknown>>();
  for (const answer of parsed.items) {
    if (isObject(answer) && typeof answer.n === "number" && !answers.has(answer.n)) answers.set(answer.n, answer);
  }
  const offered = new Set(request.points.map((point) => point.id));
  let notes = 0;
  const suggestions = request.items.map((item, index): AppealSuggestion => {
    const answer = answers.get(index + 1);
    const chosen = typeof answer?.point === "string" ? answer.point.trim() : "";
    const point = item.point ?? (offered.has(chosen) ? chosen : null);
    const note = cleanNote(answer?.note, [item.point, chosen].filter((id): id is string => !!id && POINT_ID.test(id)));
    if (note) notes++;
    return { key: item.key, point, note };
  });
  return notes ? suggestions : null;
}

/** Exactly one paid chat request for all items; a failure or an unusable answer is never retried. */
export async function suggestAppeal(request: AppealRequest, apiKey: string, model: string): Promise<AppealSuggestion[]> {
  let content: string;
  try {
    content = await requestOpenRouterChat({
      apiKey,
      model,
      messages: [
        { role: "system", content: APPEAL_SYSTEM_PROMPT },
        { role: "user", content: buildAppealUserPrompt(request) }
      ],
      temperature: 0.1,
      reasoningEffort: "low",
      maxTokens: MAX_ANSWER_TOKENS,
      responseFormat: APPEAL_RESPONSE_FORMAT,
      maxAttempts: 1,
      title: "Babel Helper Appeal"
    });
  } catch (error) {
    if (error instanceof OpenRouterInFlightBudgetError) throw new AppealUpstreamError(error.message);
    // Upstream messages can quote response bodies; only the status (0 = our timeout) is safe to log.
    throw new AppealUpstreamError(
      error instanceof OpenRouterError ? `OpenRouter failed with status ${error.status}` : "OpenRouter request failed or returned no content"
    );
  }
  const suggestions = readAppealSuggestions(request, content);
  if (!suggestions) throw new AppealUpstreamError("model answer was not usable JSON");
  return suggestions;
}
