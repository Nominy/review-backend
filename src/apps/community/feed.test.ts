import { describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp } from "../../app";
import { assertCommunityFeed, COMMUNITY_FEED_ORIGIN, COMMUNITY_FEED_PATH, loadCommunityFeed } from "./feed";

const feed = () => JSON.parse(readFileSync(COMMUNITY_FEED_PATH, "utf8"));

describe("community feed", () => {
  it("contract C-FEED-1: checked-in content passes validation", () => {
    expect(() => assertCommunityFeed(feed())).not.toThrow();
  });

  it("rejects invalid content with the failing path", () => {
    const wrongSchema = { ...feed(), schema: "other" };
    expect(() => assertCommunityFeed(wrongSchema)).toThrow("schema must be");

    const badRole = feed();
    badRole.extensions[0].forRoles = ["L3"];
    expect(() => assertCommunityFeed(badRole)).toThrow("extensions[0].forRoles[0]");

    const duplicate = feed();
    duplicate.posts.push(duplicate.posts[0]);
    expect(() => assertCommunityFeed(duplicate)).toThrow("is duplicated");

    const badVideo = feed();
    badVideo.videos[0].youtubeId = "not a video";
    expect(() => assertCommunityFeed(badVideo)).toThrow("videos[0].youtubeId");

    const httpLink = feed();
    httpLink.links = [{ id: "x", title: "X", description: "X", url: "http://example.com" }];
    expect(() => assertCommunityFeed(httpLink)).toThrow("links[0].url must be an https URL");

    const emptySteps = feed();
    emptySteps.demos[0].steps = [];
    expect(() => assertCommunityFeed(emptySteps)).toThrow("demos[0].steps");
  });

  it("fails loading a broken file", () => {
    const dir = mkdtempSync(join(tmpdir(), "community-feed-"));
    try {
      const path = join(dir, "feed.json");
      writeFileSync(path, "{");
      expect(() => loadCommunityFeed(path)).toThrow("not valid JSON");
      writeFileSync(path, JSON.stringify({ ...feed(), updates: {} }));
      expect(() => loadCommunityFeed(path)).toThrow("updates must be an array");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("contract C-FEED-1: serves the feed with dashboard CORS and a 5-minute cache", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/community/feed.json", { headers: { Origin: COMMUNITY_FEED_ORIGIN } })
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("access-control-allow-origin")).toBe(COMMUNITY_FEED_ORIGIN);
    expect(response.headers.get("vary")).toContain("Origin");
    expect(response.headers.get("cache-control")).toBe("public, max-age=300");
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual(feed());
  });

  it("contract C-FEED-1: answers the preflight for the dashboard", async () => {
    const response = await createApp().handle(
      new Request("http://localhost/community/feed.json", {
        method: "OPTIONS",
        headers: { Origin: COMMUNITY_FEED_ORIGIN, "Access-Control-Request-Method": "GET" }
      })
    );
    expect(response.status).toBeLessThan(300);
    expect(response.headers.get("access-control-allow-origin")).toBe(COMMUNITY_FEED_ORIGIN);
    expect(response.headers.get("access-control-allow-methods")).toContain("GET");
  });

  it("contract C-FEED-2: every mention of background Draft text warns about GPU load and stutter and says it is off by default", () => {
    // Gold 0.4.2 turned background Draft text on by default and Babel stuttered on weak GPUs; Gold 0.4.4 made it
    // opt-in. The feed must never advertise the setting without that warning.
    const content = feed();
    const entries: string[] = ["updates", "posts", "demos", "videos"].flatMap((section) =>
      content[section].map((entry: unknown) => JSON.stringify(entry)));
    const mentions = entries.filter((text) => text.includes("Prepare Draft text in the background"));
    expect(mentions.length).toBeGreaterThan(0);
    for (const text of mentions) {
      expect(text).toContain("видеокарт");
      expect(text).toContain("подтормажива");
    }
    expect(mentions.some((text) => text.includes("выключена по умолчанию"))).toBe(true);
  });
});
