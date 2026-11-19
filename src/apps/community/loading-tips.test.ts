import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../app";
import { config } from "../../config";
import { COMMUNITY_FEED_ORIGIN } from "./feed";
import { assertLoadingTips, BUILT_IN_LOADING_TIPS_PATH, loadBuiltInLoadingTips } from "./loading-tips";

const PUBLIC_URL = "http://localhost/community/loading-tips.json";
const LAB_URL = "http://localhost/api/templates-lab/loading-tips";
const LAB_AUTH = { Authorization: `Basic ${btoa("lab:test")}` };

const builtIn = () => JSON.parse(readFileSync(BUILT_IN_LOADING_TIPS_PATH, "utf8"));
const set = (tips: unknown) => ({ schema: "babel-loading-tips-v1", updatedAt: "2026-11-19T19:00:00.000Z", tips });
const tip = (text: unknown, category: unknown = "tip") => ({ category, text });

let directory: string;
let editedPath: string;
const previousConfig = { ...config };
const previousPath = process.env.LOADING_TIPS_PATH;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), "loading-tips-"));
  editedPath = join(directory, "edited", "loading-tips.json");
  process.env.LOADING_TIPS_PATH = editedPath;
  config.templatesLabEnabled = true;
  config.templatesLabUsername = "lab";
  config.templatesLabPassword = "test";
});

afterEach(() => {
  if (previousPath === undefined) delete process.env.LOADING_TIPS_PATH;
  else process.env.LOADING_TIPS_PATH = previousPath;
  Object.assign(config, previousConfig);
  rmSync(directory, { recursive: true, force: true });
});

const getPublic = () => createApp().handle(new Request(PUBLIC_URL, { headers: { Origin: COMMUNITY_FEED_ORIGIN } }));
const lab = (method: string, body?: unknown, headers: Record<string, string> = LAB_AUTH) =>
  createApp().handle(new Request(LAB_URL, {
    method,
    headers: body === undefined ? headers : { ...headers, "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body)
  }));

describe("loading tips", () => {
  it("built-in set passes validation", () => {
    expect(() => assertLoadingTips(builtIn())).not.toThrow();
    expect(loadBuiltInLoadingTips()).toEqual(builtIn());
  });

  it("serves the built-in set with dashboard CORS and a 5-minute cache", async () => {
    const response = await getPublic();
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(COMMUNITY_FEED_ORIGIN);
    expect(response.headers.get("vary")).toContain("Origin");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual(builtIn());
  });

  it("answers the preflight for the dashboard", async () => {
    const response = await createApp().handle(new Request(PUBLIC_URL, {
      method: "OPTIONS",
      headers: { Origin: COMMUNITY_FEED_ORIGIN, "Access-Control-Request-Method": "GET" }
    }));
    expect(response.status).toBe(204);
    expect(response.headers.get("access-control-allow-origin")).toBe(COMMUNITY_FEED_ORIGIN);
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("rejects each invalid set with a message naming the problem", () => {
    const rejects = (value: unknown, message: string) => expect(() => assertLoadingTips(value)).toThrow(message);
    rejects([], "must be an object");
    rejects({ ...set([tip("a")]), schema: "babel-loading-tips-v2" }, 'schema must be "babel-loading-tips-v1"');
    rejects({ ...set([tip("a")]), updatedAt: "yesterday" }, "updatedAt must be an ISO date");
    rejects({ ...set([tip("a")]), updatedAt: 5 }, "updatedAt");
    rejects(set({ tip: "a" }), "tips must be an array");
    rejects(set([]), "tips must have 1 to 300 items (it has 0)");
    rejects(set(Array.from({ length: 301 }, (_, index) => tip(`tip ${index}`))), "tips must have 1 to 300 items (it has 301)");
    rejects(set([tip("a"), "b"]), "tips[1] must be an object");
    rejects(set([tip("a", "joke")]), "tips[0].category must be one of tip, history, fact, humour");
    rejects(set([tip("a"), tip(7)]), "tips[1].text must be a non-blank string");
    rejects(set([tip("a"), tip("  \t ")]), "tips[1].text must be a non-blank string");
    rejects(set([tip("a".repeat(301))]), "tips[0].text must be at most 300 characters (it has 301)");
    rejects(set([tip("one\ntwo")]), "tips[0].text must be one line");
    rejects(set([tip("one\r\ntwo")]), "tips[0].text must be one line");
    rejects(set([tip("same"), tip("other"), tip("  same ", "fact")]), 'tips[2].text "same" is duplicated (same as tips[0])');
  });

  it("accepts the limits and action placeholders", () => {
    expect(() => assertLoadingTips(set(Array.from({ length: 300 }, (_, index) => tip(`tip ${index}`))))).not.toThrow();
    // Length and line breaks are judged on the trimmed text.
    expect(() => assertLoadingTips(set([tip(`  ${"a".repeat(300)}\n`), tip("{focus.toggle} — пауза", "humour")]))).not.toThrow();
  });

  it("fails loading a broken built-in file", () => {
    const path = join(directory, "built-in.json");
    writeFileSync(path, "{");
    expect(() => loadBuiltInLoadingTips(path)).toThrow("not valid JSON");
    writeFileSync(path, JSON.stringify(set([])));
    expect(() => loadBuiltInLoadingTips(path)).toThrow("is invalid: tips must have 1 to 300 items");
  });

  it("the Lab routes answer 401 without credentials and write nothing", async () => {
    const withoutAccess: Array<Record<string, string>> = [{}, { Authorization: `Basic ${btoa("lab:wrong")}` }];
    for (const headers of withoutAccess) {
      expect((await lab("GET", undefined, headers)).status).toBe(401);
      expect((await lab("PUT", { tips: [tip("Чужой совет")] }, headers)).status).toBe(401);
      expect(existsSync(editedPath)).toBe(false);
    }

    expect((await lab("PUT", { tips: [tip("Свой совет")] })).status).toBe(200);
    const saved = readFileSync(editedPath, "utf8");
    expect((await lab("DELETE", undefined, {})).status).toBe(401);
    expect((await lab("PUT", { tips: [tip("Чужой совет")] }, {})).status).toBe(401);
    expect(readFileSync(editedPath, "utf8")).toBe(saved);
  });

  it("the Lab shows the built-in set until something is saved", async () => {
    const response = await lab("GET");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...builtIn(), edited: false });
  });

  it("a save is served at once, with trimmed texts, and survives re-reading from disk", async () => {
    const before = Date.now();
    const response = await lab("PUT", { tips: [tip("  {focus.toggle} — пауза  "), tip("Шутка", "humour")] });
    expect(response.status).toBe(200);
    const saved = await response.json();
    const tips = [tip("{focus.toggle} — пауза"), tip("Шутка", "humour")];
    expect(saved).toEqual({ schema: "babel-loading-tips-v1", updatedAt: saved.updatedAt, tips, edited: true });
    expect(Date.parse(saved.updatedAt)).toBeGreaterThanOrEqual(before);
    expect(Date.parse(saved.updatedAt)).toBeLessThanOrEqual(Date.now());

    const document = { schema: saved.schema, updatedAt: saved.updatedAt, tips };
    const served = await getPublic();
    expect(served.status).toBe(200);
    expect(served.headers.get("cache-control")).toBe("public, max-age=300");
    expect(await served.json()).toEqual(document);
    expect(JSON.parse(readFileSync(editedPath, "utf8"))).toEqual(document);
    expect(await (await lab("GET")).json()).toEqual(saved);

    // A second save replaces the first one for the next request.
    expect((await lab("PUT", { tips: [tip("Факт", "fact")] })).status).toBe(200);
    expect((await (await getPublic()).json()).tips).toEqual([tip("Факт", "fact")]);
  });

  it("an invalid save is a 400 with the validator's message and changes nothing", async () => {
    const rejected = async (body: unknown, message: string) => {
      const response = await lab("PUT", body);
      expect(response.status).toBe(400);
      expect((await response.json()).error).toContain(message);
    };
    await rejected({}, "tips must be an array");
    await rejected([], "Body must be an object");
    await rejected({ tips: [] }, "tips must have 1 to 300 items");
    await rejected({ tips: [tip("a"), tip(" a ")] }, 'tips[1].text "a" is duplicated');
    await rejected({ tips: [tip("a", "joke")] }, "tips[0].category must be one of");
    await rejected({ tips: [tip("   ")] }, "tips[0].text must be a non-blank string");
    expect(existsSync(editedPath)).toBe(false);
    expect(await (await getPublic()).json()).toEqual(builtIn());

    expect((await lab("PUT", { tips: [tip("Свой совет")] })).status).toBe(200);
    await rejected({ tips: [tip("one\ntwo")] }, "tips[0].text must be one line");
    expect((await (await getPublic()).json()).tips).toEqual([tip("Свой совет")]);
  });

  it("restore brings the built-in set back", async () => {
    expect((await lab("PUT", { tips: [tip("Свой совет")] })).status).toBe(200);
    const response = await lab("DELETE");
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ...builtIn(), edited: false });
    expect(existsSync(editedPath)).toBe(false);
    expect(await (await getPublic()).json()).toEqual(builtIn());
    // Restoring again, with nothing to delete, is not an error.
    expect((await lab("DELETE")).status).toBe(200);
  });

  it("a corrupt edited file is a 500, not the built-in set, until it is restored", async () => {
    expect((await lab("PUT", { tips: [tip("Свой совет")] })).status).toBe(200);
    for (const [content, message] of [["{", "not valid JSON"], [JSON.stringify(set([tip("a"), tip("a")])), "is duplicated"]]) {
      writeFileSync(editedPath, content);
      const served = await getPublic();
      expect(served.status).toBe(500);
      expect(served.headers.get("cache-control")).toBe("no-store");
      expect((await served.json()).error).toContain(message);
      const shown = await lab("GET");
      expect(shown.status).toBe(500);
      expect((await shown.json()).error).toContain(message);
    }
    expect((await lab("DELETE")).status).toBe(200);
    expect(await (await getPublic()).json()).toEqual(builtIn());
  });
});
