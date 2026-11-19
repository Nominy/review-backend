import { readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { AnyElysia } from "elysia";
import { isMissingFileError, writeFileAtomicSync } from "../../shared/file-store";
import { badRequest, isObject } from "../../shared/http";
import { FEED_HEADERS, assertDate, assertOneOf } from "./feed";

/** The lines Babel Helper shows under Babel's loading animation (contract `babel-loading-tips-v1`). */
export const LOADING_TIPS_SCHEMA = "babel-loading-tips-v1";
export const BUILT_IN_LOADING_TIPS_PATH = fileURLToPath(new URL("./data/loading-tips.json", import.meta.url));
export const LOADING_TIP_CATEGORIES = ["tip", "history", "fact", "humour"] as const;
const MAX_TIPS = 300;
const MAX_TEXT_LENGTH = 300;
const LINE_BREAK = /[\r\n\u2028\u2029]/;

export interface LoadingTips {
  schema: typeof LOADING_TIPS_SCHEMA;
  updatedAt: string;
  tips: Array<{ category: (typeof LOADING_TIP_CATEGORIES)[number]; text: string }>;
}

/** The set the Lab shows: the current document plus whether it is the edited file. */
export type LabLoadingTips = LoadingTips & { edited: boolean };

/** The set saved from Template Lab; `data/` is preserved across deployments. */
const editedPath = () => resolve(process.env.LOADING_TIPS_PATH || "data/community/loading-tips.json");

/** Validates a whole set. Texts are compared trimmed; `{action.id}` placeholders are left to Helper. */
export function assertLoadingTips(value: unknown): asserts value is LoadingTips {
  if (!isObject(value)) throw new Error("Loading tips must be an object.");
  if (value.schema !== LOADING_TIPS_SCHEMA) throw new Error(`schema must be "${LOADING_TIPS_SCHEMA}".`);
  assertDate(value.updatedAt, "updatedAt");
  if (!Array.isArray(value.tips)) throw new Error("tips must be an array.");
  if (value.tips.length < 1 || value.tips.length > MAX_TIPS) {
    throw new Error(`tips must have 1 to ${MAX_TIPS} items (it has ${value.tips.length}).`);
  }
  const seen = new Map<string, number>();
  value.tips.forEach((tip, index) => {
    const path = `tips[${index}]`;
    if (!isObject(tip)) throw new Error(`${path} must be an object.`);
    assertOneOf(tip.category, LOADING_TIP_CATEGORIES, `${path}.category`);
    const text = typeof tip.text === "string" ? tip.text.trim() : "";
    if (!text) throw new Error(`${path}.text must be a non-blank string.`);
    if (text.length > MAX_TEXT_LENGTH) {
      throw new Error(`${path}.text must be at most ${MAX_TEXT_LENGTH} characters (it has ${text.length}).`);
    }
    if (LINE_BREAK.test(text)) throw new Error(`${path}.text must be one line.`);
    const first = seen.get(text);
    if (first !== undefined) throw new Error(`${path}.text "${text}" is duplicated (same as tips[${first}]).`);
    seen.set(text, index);
  });
}

function parseLoadingTips(text: string, name: string): LoadingTips {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`${name} is not valid JSON: ${(error as Error).message}`);
  }
  try {
    assertLoadingTips(parsed);
  } catch (error) {
    throw new Error(`${name} is invalid: ${(error as Error).message}`);
  }
  return parsed;
}

/** Reads and validates the checked-in set; a broken file fails startup instead of serving bad content. */
export function loadBuiltInLoadingTips(path = BUILT_IN_LOADING_TIPS_PATH): LoadingTips {
  return parseLoadingTips(readFileSync(path, "utf8"), `Built-in loading tips ${path}`);
}

const builtIn = loadBuiltInLoadingTips();

/** The edited set when its file exists, otherwise the built-in one. A broken edited file throws; it is never skipped. */
export function currentLoadingTips(): LabLoadingTips {
  let text: string;
  try {
    text = readFileSync(editedPath(), "utf8");
  } catch (error) {
    if (isMissingFileError(error)) return { ...builtIn, edited: false };
    throw error;
  }
  return { ...parseLoadingTips(text, "Edited loading tips file"), edited: true };
}

/** Saves `{ tips }` as the edited set: texts trimmed, `updatedAt` stamped now. Invalid input is a 400. */
export function saveLoadingTips(body: unknown): LabLoadingTips {
  if (!isObject(body)) throw badRequest("Body must be an object with a tips array.");
  const tips: unknown = Array.isArray(body.tips)
    ? body.tips.map((tip: unknown) =>
        isObject(tip) && typeof tip.text === "string" ? { category: tip.category, text: tip.text.trim() } : tip)
    : body.tips;
  const document = { schema: LOADING_TIPS_SCHEMA, updatedAt: new Date().toISOString(), tips };
  try {
    assertLoadingTips(document);
  } catch (error) {
    throw badRequest((error as Error).message);
  }
  writeFileAtomicSync(editedPath(), `${JSON.stringify(document, null, 2)}\n`);
  return { ...document, edited: true };
}

/** Deletes the edited set, so the built-in one is current again. */
export function restoreBuiltInLoadingTips(): LabLoadingTips {
  rmSync(editedPath(), { force: true });
  return { ...builtIn, edited: false };
}

export function registerLoadingTipsRoutes(app: AnyElysia): void {
  // The set is read per request, so a save or restore in Template Lab is served at once.
  app.get("/community/loading-tips.json", () => {
    let tips: LoadingTips;
    try {
      const { edited: _edited, ...current } = currentLoadingTips();
      tips = current;
    } catch (error) {
      return Response.json(
        { error: (error as Error).message },
        { status: 500, headers: { ...FEED_HEADERS, "Cache-Control": "no-store" } }
      );
    }
    return new Response(JSON.stringify(tips), { headers: { ...FEED_HEADERS, "Content-Type": "application/json; charset=utf-8" } });
  });
  app.options("/community/loading-tips.json", () => new Response(null, { status: 204, headers: { ...FEED_HEADERS, "Access-Control-Max-Age": "86400" } }));
}
