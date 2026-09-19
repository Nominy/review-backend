import { afterEach, describe, expect, test } from "bun:test";
import { requestOpenRouterChat } from "./openrouter-client";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("OpenRouter audio support", () => {
  test("sends audio directly to the selected model without a catalog preflight", async () => {
    let postedBody: any = null;
    const urls: string[] = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      urls.push(String(url));
      postedBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return new Response(JSON.stringify({ choices: [{ message: { content: "{\"rewrittenText\":\"[смех] Привет\"}" } }] }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const content = await requestOpenRouterChat({
      apiKey: "sk-or-test",
      model: "google/gemini-3-flash-preview",
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "Add audio cues." },
            { type: "input_audio", input_audio: { data: "AAAA", format: "wav" } }
          ]
        }
      ],
      title: "Babel Audio Cues"
    });

    expect(content).toBe("{\"rewrittenText\":\"[смех] Привет\"}");
    expect(urls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
    expect(postedBody.model).toBe("google/gemini-3-flash-preview");
    const messages = postedBody?.messages as Array<{ content: Array<Record<string, unknown>> }>;
    const audioPart = messages[0].content[1] as Record<string, unknown>;
    expect(audioPart.type).toBe("input_audio");
    expect(audioPart).toHaveProperty("input_audio");
    expect(audioPart).not.toHaveProperty("inputAudio");
  });
});
