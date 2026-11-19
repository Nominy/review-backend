import { readFileSync } from "node:fs";
import type { AnyElysia } from "elysia";
import { fileURLToPath } from "node:url";
import { isObject } from "../../shared/http";

/** The Community Center feed the Babel Helper hub shows (contract `babel-community-feed-v1`). */
export const COMMUNITY_FEED_SCHEMA = "babel-community-feed-v1";
export const COMMUNITY_FEED_PATH = fileURLToPath(new URL("./data/feed.json", import.meta.url));
/** Only Babel's dashboard reads the feed (from Helper's content script). */
export const COMMUNITY_FEED_ORIGIN = "https://dashboard.babel.audio";
const CACHE_CONTROL = "public, max-age=300";

const EXTENSION_IDS = ["helper", "gold", "review-helper", "review-grader"] as const;
const UPDATE_EXTENSIONS = [...EXTENSION_IDS, "all"] as const;
const ROLES = ["L1", "L2"] as const;
const YOUTUBE_ID = /^[A-Za-z0-9_-]{11}$/;

type ExtensionId = (typeof EXTENSION_IDS)[number];

export interface CommunityFeed {
  schema: typeof COMMUNITY_FEED_SCHEMA;
  updatedAt: string;
  extensions: Array<{ id: ExtensionId; name: string; summary: string; storeUrl?: string; forRoles: Array<"L1" | "L2"> }>;
  updates: Array<{ id: string; extension: ExtensionId | "all"; version?: string; date: string; title: string; summary: string; items: string[] }>;
  posts: Array<{ id: string; date: string; title: string; summary: string; body: string[] }>;
  videos: Array<{ id: string; title: string; description: string; youtubeId: string; language: string }>;
  demos: Array<{ id: string; extension: ExtensionId; feature?: string; title: string; steps: string[]; youtubeId?: string }>;
  links: Array<{ id: string; title: string; description: string; url: string }>;
}

function assertText(value: unknown, path: string): void {
  if (typeof value !== "string" || !value.trim()) {
    throw new Error(`${path} must be a non-blank string.`);
  }
}

function assertOptionalText(item: Record<string, unknown>, key: string, path: string): void {
  if (item[key] !== undefined) assertText(item[key], `${path}.${key}`);
}

export function assertDate(value: unknown, path: string): void {
  assertText(value, path);
  if (Number.isNaN(Date.parse(value as string))) {
    throw new Error(`${path} must be an ISO date.`);
  }
}

function assertHttpsUrl(value: unknown, path: string): void {
  assertText(value, path);
  let url: URL;
  try {
    url = new URL(value as string);
  } catch {
    throw new Error(`${path} must be an absolute URL.`);
  }
  if (url.protocol !== "https:") {
    throw new Error(`${path} must be an https URL.`);
  }
}

export function assertOneOf(value: unknown, allowed: readonly string[], path: string): void {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new Error(`${path} must be one of ${allowed.join(", ")}.`);
  }
}

function assertTextList(value: unknown, path: string): void {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${path} must be a non-empty array.`);
  }
  value.forEach((entry, index) => assertText(entry, `${path}[${index}]`));
}

/** Checks every item of a section and that its ids are unique. */
function assertSection(feed: Record<string, unknown>, key: string, check: (item: Record<string, unknown>, path: string) => void): void {
  const items = feed[key];
  if (!Array.isArray(items)) {
    throw new Error(`${key} must be an array.`);
  }
  const ids = new Set<string>();
  items.forEach((item, index) => {
    const path = `${key}[${index}]`;
    if (!isObject(item)) throw new Error(`${path} must be an object.`);
    assertText(item.id, `${path}.id`);
    if (ids.has(item.id as string)) throw new Error(`${path}.id "${item.id}" is duplicated.`);
    ids.add(item.id as string);
    check(item, path);
  });
}

/** Validates the whole feed; the checked-in file must pass completely (Helper drops invalid items one by one). */
export function assertCommunityFeed(value: unknown): asserts value is CommunityFeed {
  if (!isObject(value)) throw new Error("Community feed must be an object.");
  if (value.schema !== COMMUNITY_FEED_SCHEMA) throw new Error(`schema must be "${COMMUNITY_FEED_SCHEMA}".`);
  assertDate(value.updatedAt, "updatedAt");

  assertSection(value, "extensions", (item, path) => {
    assertOneOf(item.id, EXTENSION_IDS, `${path}.id`);
    assertText(item.name, `${path}.name`);
    assertText(item.summary, `${path}.summary`);
    if (item.storeUrl !== undefined) assertHttpsUrl(item.storeUrl, `${path}.storeUrl`);
    if (!Array.isArray(item.forRoles) || item.forRoles.length === 0) {
      throw new Error(`${path}.forRoles must be a non-empty array.`);
    }
    item.forRoles.forEach((role, index) => assertOneOf(role, ROLES, `${path}.forRoles[${index}]`));
  });
  assertSection(value, "updates", (item, path) => {
    assertOneOf(item.extension, UPDATE_EXTENSIONS, `${path}.extension`);
    assertOptionalText(item, "version", path);
    assertDate(item.date, `${path}.date`);
    assertText(item.title, `${path}.title`);
    assertText(item.summary, `${path}.summary`);
    assertTextList(item.items, `${path}.items`);
  });
  assertSection(value, "posts", (item, path) => {
    assertDate(item.date, `${path}.date`);
    assertText(item.title, `${path}.title`);
    assertText(item.summary, `${path}.summary`);
    assertTextList(item.body, `${path}.body`);
  });
  assertSection(value, "videos", (item, path) => {
    assertText(item.title, `${path}.title`);
    assertText(item.description, `${path}.description`);
    if (typeof item.youtubeId !== "string" || !YOUTUBE_ID.test(item.youtubeId)) {
      throw new Error(`${path}.youtubeId must be a YouTube video id.`);
    }
    assertText(item.language, `${path}.language`);
  });
  assertSection(value, "demos", (item, path) => {
    assertOneOf(item.extension, EXTENSION_IDS, `${path}.extension`);
    assertOptionalText(item, "feature", path);
    assertText(item.title, `${path}.title`);
    assertTextList(item.steps, `${path}.steps`);
    if (item.youtubeId !== undefined && (typeof item.youtubeId !== "string" || !YOUTUBE_ID.test(item.youtubeId))) {
      throw new Error(`${path}.youtubeId must be a YouTube video id.`);
    }
  });
  assertSection(value, "links", (item, path) => {
    assertText(item.title, `${path}.title`);
    assertText(item.description, `${path}.description`);
    assertHttpsUrl(item.url, `${path}.url`);
  });
}

/** Reads and validates the checked-in feed; a broken file fails startup instead of serving bad content. */
export function loadCommunityFeed(path = COMMUNITY_FEED_PATH): string {
  const text = readFileSync(path, "utf8");
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new Error(`Community feed ${path} is not valid JSON: ${(error as Error).message}`);
  }
  try {
    assertCommunityFeed(parsed);
  } catch (error) {
    throw new Error(`Community feed ${path} is invalid: ${(error as Error).message}`);
  }
  return JSON.stringify(parsed);
}

/** Shared by every `/community/*` document the dashboard reads. */
export const FEED_HEADERS = {
  "Access-Control-Allow-Origin": COMMUNITY_FEED_ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  Vary: "Origin",
  "Cache-Control": CACHE_CONTROL
};

export function registerCommunityRoutes(app: AnyElysia): void {
  const body = loadCommunityFeed();
  app.get(
    "/community/feed.json",
    () => new Response(body, { headers: { ...FEED_HEADERS, "Content-Type": "application/json; charset=utf-8" } })
  );
  app.options("/community/feed.json", () => new Response(null, { status: 204, headers: { ...FEED_HEADERS, "Access-Control-Max-Age": "86400" } }));
}
