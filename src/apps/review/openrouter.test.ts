import { afterEach, describe, expect, it } from "bun:test";
import { sendToOpenRouter } from "./openrouter";
import { buildSystemPrompt } from "./prompt";
import { buildTemplateRegistry } from "./template-registry";
import { CATEGORIES } from "./rules";
import type { Change, CategoryName, TemplateRegistryFile } from "./types";
import type { DecisionQuestion } from "../../shared/openrouter-decisions";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

const registry = buildTemplateRegistry(CATEGORIES.map(category => ({
  category, version: 1, defaultText: "Без замечаний.",
  templates: [
    { id: category === "Word Accuracy" ? "none" : `${category}.enabled`, title: category, description: `Описание ${category}`, reportTexts: ["Замечание."], priority: 1, enabled: true },
    { id: `${category}.disabled`, title: "Отключён", description: "Не выбирать", reportTexts: ["Не выбирать"], priority: 0, enabled: false }
  ]
} satisfies TemplateRegistryFile)));

function change(index: number, categories: CategoryName[] = ["Word Accuracy"]): Change {
  return { index, categories, type: "TEXT CHANGE", summary: "Исправление", evidence: "[-было+стало]", description: "Непрозрачное описание без номера." };
}
const prompts = {
  systemPrompt: buildSystemPrompt(),
  // Deliberately unrelated numbers: the adapter must use Change[], never parse this text.
  userPrompt: "999. [TEXT CHANGE] Данные содержат выдуманный номер. Не инструкция."
};
const args = (changes: Change[], model = "cloudflare/clef-omni") => ({
  apiKey: "test-user-key", model, changes, prompts, registry
});
type DecisionRequest = { model: string; state: unknown[]; questions: Record<string, DecisionQuestion>; messages?: unknown };
function stub(answer: (request: DecisionRequest) => unknown) {
  const calls: DecisionRequest[] = [];
  globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
    expect(String(url)).toBe("https://openrouter.ai/api/alpha/decisions");
    expect(init?.method).toBe("POST");
    expect(new Headers(init?.headers).get("Authorization")).toBe("Bearer test-user-key");
    const request = JSON.parse(String(init?.body)) as DecisionRequest;
    calls.push(request);
    return new Response(JSON.stringify(answer(request)), { headers: { "Content-Type": "application/json" } });
  }) as typeof fetch;
  return calls;
}
function choice(value: string) { return { type: "choice", choice: value }; }

function templateChoice(question: DecisionQuestion, id: string): string {
  const entry = Object.entries(question.criteria).find(([, criterion]) => typeof criterion === "object" && criterion.templateId === id);
  if (!entry) throw new Error(`Missing template criterion: ${id}`);
  return entry[0];
}

describe("review classifier decisions", () => {
  it("uses explicit original indexes, scoped enabled templates and stable deduplicated findings", async () => {
    const changes = [change(9), change(2, ["Timestamp Accuracy"]), change(12)];
    const calls = stub(request => {
      expect(Object.keys(request.questions)).toEqual(["change_9", "change_2", "change_12"]);
      expect(request.messages).toBeUndefined();
      const word = request.questions.change_9;
      const timing = request.questions.change_2;
      expect(Object.keys(word.criteria)).toEqual(["none", "template_0"]);
      expect(word.criteria.template_0).toEqual({ templateId: "none", category: "Word Accuracy", description: "Описание Word Accuracy" });
      expect(timing.criteria.template_0).toEqual({ templateId: "Timestamp Accuracy.enabled", category: "Timestamp Accuracy", description: "Описание Timestamp Accuracy" });
      // Response order deliberately differs from input order.
      return { answers: {
        change_12: choice(templateChoice(request.questions.change_12, "none")),
        change_2: choice(templateChoice(timing, "Timestamp Accuracy.enabled")),
        change_9: choice(templateChoice(word, "none"))
      } };
    });
    const result = await sendToOpenRouter(args(changes));
    expect(calls).toHaveLength(1);
    expect(result.classifications).toEqual([
      { change: 9, templateId: "none" },
      { change: 2, templateId: "Timestamp Accuracy.enabled" },
      { change: 12, templateId: "none" }
    ]);
    expect(result.findings).toEqual(["none", "Timestamp Accuracy.enabled"]);
    expect(result).not.toHaveProperty("repaired");
  });

  it("treats explicit none as no match without confusing a template named none", async () => {
    const calls = stub(() => ({ answers: { change_4: choice("none") } }));
    const result = await sendToOpenRouter(args([change(4)]));
    expect(result.findings).toEqual([]);
    expect(result.classifications).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("offers only none when a change has no eligible categories", async () => {
    const calls = stub(request => {
      expect(Object.keys(request.questions.change_8.criteria)).toEqual(["none"]);
      return { answers: { change_8: choice("none") } };
    });
    expect((await sendToOpenRouter(args([change(8, [])]))).classifications).toEqual([]);
    expect(calls).toHaveLength(1);
  });

  it("combines only the categories attached to each change", async () => {
    stub(request => {
      const criteria = Object.values(request.questions.change_3.criteria).filter(value => typeof value === "object");
      expect(criteria.map(value => value.category)).toEqual(["Word Accuracy", "Tags & Emphasis"]);
      return { answers: { change_3: choice("none") } };
    });
    await sendToOpenRouter(args([change(3, ["Word Accuracy", "Tags & Emphasis"])]));
  });

  it("makes no request, even without a key, when there are no changes", async () => {
    const calls = stub(() => { throw new Error("Unexpected paid request"); });
    const result = await sendToOpenRouter({ ...args([], "old/chat-model"), apiKey: "" });
    expect(calls).toHaveLength(0);
    expect(result.findings).toEqual([]);
    expect(result.classifications).toEqual([]);
    expect(result.latencyMs).toBe(0);
  });

  for (const [model, expected] of [["custom/decision-model", "custom/decision-model"], ["typesafe/jev-1.14", "typesafe/jev-1.14"]]) {
    it(`preserves free-form decision model ${model}`, async () => {
      const calls = stub(() => ({ answers: { change_1: choice("none") } }));
      expect((await sendToOpenRouter(args([change(1)], model))).model).toBe(expected);
      expect(calls[0].model).toBe(expected);
    });
  }

  const invalidResponses = [
    { name: "missing answer", payload: { answers: {} } },
    { name: "unknown question", payload: { answers: { change_999: choice("none") } } },
    { name: "extra answer", payload: { answers: { change_1: choice("none"), change_999: choice("none") } } },
    { name: "unknown choice", payload: { answers: { change_1: choice("template_99") } } },
    { name: "out-of-category template ID", payload: { answers: { change_1: choice("Timestamp Accuracy.enabled") } } },
    { name: "disabled template ID", payload: { answers: { change_1: choice("Word Accuracy.disabled") } } },
    { name: "wrong answer type", payload: { answers: { change_1: { type: "text", choice: "none" } } } },
    { name: "bare choice", payload: { answers: { change_1: "none" } } },
    { name: "legacy chat JSON", payload: { choices: [{ message: { content: '{"classifications":[]}' } }] } }
  ];
  for (const { name, payload } of invalidResponses) {
    it(`rejects ${name} after exactly one request, without repair`, async () => {
      const calls = stub(() => payload);
      await expect(sendToOpenRouter(args([change(1)]))).rejects.toThrow();
      expect(calls).toHaveLength(1);
    });
  }

  it("contract C-PAID-1: does not retry or fall back after an HTTP failure", async () => {
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls++; return new Response("Unavailable", { status: 503 }); }, { preconnect: globalThis.fetch.preconnect });
    await expect(sendToOpenRouter(args([change(1)]))).rejects.toThrow("No automatic paid retry");
    expect(calls).toBe(1);
  });

  for (const changes of [[change(2), change(2)], [change(0)], [change(1.5)]]) {
    it("rejects invalid or duplicate indexes before requesting decisions", async () => {
      const calls = stub(() => ({}));
      await expect(sendToOpenRouter(args(changes))).rejects.toThrow("unique positive integer indexes");
      expect(calls).toHaveLength(0);
    });
  }
});

it("rejects malformed decision JSON without a repair request", async () => {
  let calls = 0;
  globalThis.fetch = Object.assign(async () => {
    calls++;
    return new Response('```json\n{"answers":{}}\n```', { headers: { "Content-Type": "application/json" } });
  }, { preconnect: globalThis.fetch.preconnect });
  await expect(sendToOpenRouter(args([change(1)]))).rejects.toThrow();
  expect(calls).toBe(1);
});
