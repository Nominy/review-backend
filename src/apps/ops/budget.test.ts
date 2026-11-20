import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createApp, type AppOptions } from "../../app";

const TOKEN = "test-ops-token-0123456789";

async function budget(options: AppOptions, authorized = true) {
  const directory = mkdtempSync(join(tmpdir(), "ops-budget-"));
  const app = createApp({ opsDataDir: directory, opsWatchToken: TOKEN, ...options }).listen({ port: 0, hostname: "127.0.0.1" });
  try {
    const response = await fetch(`http://127.0.0.1:${app.server!.port}/api/ops/budget`,
      { headers: authorized ? { Authorization: `Bearer ${TOKEN}` } : {} });
    return { status: response.status, body: await response.json() };
  } finally {
    app.stop();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("the server-paid key's budget for operators", () => {
  it("answers what OpenRouter reports for the Helper key, to the ops token only", async () => {
    const asked: string[] = [];
    const options: AppOptions = {
      helperAppealApiKey: "sk-server-key",
      helperKeyBudget: async (key) => {
        asked.push(key);
        return { limit: 10, limit_remaining: 0.27, usage_daily: 5.3, limit_reset: "monthly" };
      }
    };
    expect((await budget(options, false)).status).toBe(401);
    expect(asked).toEqual([]);
    expect(await budget(options)).toEqual({
      status: 200,
      body: { helperKey: { limit: 10, limit_remaining: 0.27, usage_daily: 5.3, limit_reset: "monthly" } }
    });
    expect(asked).toEqual(["sk-server-key"]);
  });

  it("says so when the server has no key, and fails loudly when OpenRouter cannot be read", async () => {
    const neverAsked = async () => {
      throw new Error("must not be asked without a key");
    };
    expect(await budget({ helperAppealApiKey: "", helperKeyBudget: neverAsked })).toEqual({ status: 200, body: { helperKey: null } });
    const unreadable = await budget({
      helperAppealApiKey: "sk-server-key",
      helperKeyBudget: async () => {
        throw new Error("OpenRouter rejected this key.");
      }
    });
    expect(unreadable).toEqual({ status: 502, body: { error: "OpenRouter rejected this key." } });
  });
});
