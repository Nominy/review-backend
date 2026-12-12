import { afterEach, describe, expect, it } from "bun:test";
import { OpenRouterError, requestOpenRouterChat } from "./openrouter-client";

const originalFetch = globalThis.fetch;
const originalChatTimeout = process.env.OPENROUTER_CHAT_TIMEOUT_MS;

afterEach(() => {
  globalThis.fetch = originalFetch;
  if (originalChatTimeout === undefined) {
    delete process.env.OPENROUTER_CHAT_TIMEOUT_MS;
  } else {
    process.env.OPENROUTER_CHAT_TIMEOUT_MS = originalChatTimeout;
  }
});

const chat = { apiKey: "budget-test-key", model: "test/model", messages: [{ role: "user" as const, content: "hello" }], title: "test" };
const answer = () => Response.json({ choices: [{ message: { content: "ok" } }] });
const refused = (source: string, retryAfter?: string) => Response.json({
  error: { code: 402, message: "private provider details", metadata: { limit_source: source } }
}, { status: 402, headers: retryAfter === undefined ? undefined : { "Retry-After": retryAfter } });

it("waits for the in-flight reservation window, then retries once without changing the request", async () => {
  const calls: Array<{ time: number; body: unknown }> = [];
  globalThis.fetch = (async (_url, init) => {
    calls.push({ time: Date.now(), body: init?.body });
    return calls.length === 1 ? refused("openrouter_in_flight_budget", "1") : answer();
  }) as typeof fetch;
  await expect(requestOpenRouterChat(chat)).resolves.toBe("ok");
  expect(calls).toHaveLength(2);
  expect(calls[1]!.time - calls[0]!.time).toBeGreaterThanOrEqual(1000);
  expect(calls[1]!.body).toBe(calls[0]!.body);
});

it("never resubmits a hard credit rejection, an unqualified refusal, or a one-shot request", async () => {
  for (const [source, header, maxAttempts] of [
    ["openrouter_credits", "0", 3], ["openrouter_key_limit", "0", 3],
    ["openrouter_in_flight_budget", undefined, 3], ["openrouter_in_flight_budget", "0", 1]
  ] as const) {
    let calls = 0;
    globalThis.fetch = Object.assign(async () => { calls++; return refused(source, header); }, { preconnect: originalFetch.preconnect });
    await expect(requestOpenRouterChat({ ...chat, maxAttempts })).rejects.toMatchObject({ status: 402, retryable: false });
    expect(calls).toBe(1);
  }
});

it("keeps queued calls on their own key and drops them at their deadline without sending another request", async () => {
  let firstKeyCalls = 0;
  globalThis.fetch = (async (_url, init) => {
    if (new Headers(init?.headers).get("Authorization") === "Bearer isolated-key") return answer();
    firstKeyCalls++;
    return refused("openrouter_in_flight_budget", "5");
  }) as typeof fetch;
  const busy = { ...chat, apiKey: "busy-queue-test", maxAttempts: 1 };
  await expect(requestOpenRouterChat(busy)).rejects.toThrow("temporarily busy");
  process.env.OPENROUTER_CHAT_TIMEOUT_MS = "25";
  const queued = requestOpenRouterChat(busy);
  await expect(requestOpenRouterChat({ ...chat, apiKey: "isolated-key" })).resolves.toBe("ok");
  await expect(queued).rejects.toThrow("timed out");
  expect(firstKeyCalls).toBe(1);
});

describe("requestOpenRouterChat", () => {
  it("sends a requested flex service tier", async () => {
    let postedBody: any = null;

    globalThis.fetch = ((_: string | URL | globalThis.Request, init?: RequestInit) => {
      postedBody = JSON.parse(String(init?.body || "{}"));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "content"
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    }) as unknown as typeof fetch;

    await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      serviceTier: "flex",
      title: "test"
    });

    expect(postedBody.service_tier).toBe("flex");
  });

  it("assembles assistant content from an SSE streaming response", async () => {
    const sseBody = [
      ": OPENROUTER PROCESSING",
      "",
      'data: {"choices":[{"delta":{"content":"Hello, "}}]}',
      'data: {"choices":[{"delta":{"content":"world."},"finish_reason":"stop"}]}',
      "data: [DONE]",
      ""
    ].join("\n");

    globalThis.fetch = (() =>
      Promise.resolve(
        new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      )) as unknown as typeof fetch;

    const content = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    });

    expect(content).toBe("Hello, world.");
  });

  it("preserves a permanent mid-stream error instead of returning partial content or retrying", async () => {
    const urls: string[] = [];
    const sseBody = [
      'data: {"choices":[{"delta":{"content":"partial"}}]}',
      'data: {"error":{"code":403,"message":"Provider refused these parameters"}}',
      ""
    ].join("\n");

    globalThis.fetch = (async (url: RequestInfo | URL) => {
      urls.push(String(url));
      return new Response(sseBody, { status: 200, headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      reasoningEffort: "low",
      title: "test"
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect(error).toMatchObject({ status: 403, retryable: false });
    expect((error as Error).message).toContain("Provider refused these parameters");
    expect(urls).toEqual(["https://openrouter.ai/api/v1/chat/completions"]);
  });

  it("retries empty 200 bodies before failing", async () => {
    let calls = 0;
    globalThis.fetch = (() => {
      calls += 1;
      return Promise.resolve(new Response("", { status: 200 }));
    }) as unknown as typeof fetch;

    await expect(
      requestOpenRouterChat({
        apiKey: "test-key",
        model: "openai/test-model",
        messages: [{ role: "user", content: "hello" }],
        title: "test"
      })
    ).rejects.toThrow(/non-JSON payload/);
    expect(calls).toBe(3);
  });

  it("retries empty assistant SSE content before failing", async () => {
    let calls = 0;
    const emptySse = [
      'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}',
      "data: [DONE]",
      ""
    ].join("\n");

    globalThis.fetch = (() => {
      calls += 1;
      return Promise.resolve(
        new Response(emptySse, { status: 200, headers: { "Content-Type": "text/event-stream" } })
      );
    }) as unknown as typeof fetch;

    await expect(
      requestOpenRouterChat({
        apiKey: "test-key",
        model: "openai/test-model",
        messages: [{ role: "user", content: "hello" }],
        title: "test"
      })
    ).rejects.toThrow(/empty assistant content/);
    expect(calls).toBe(3);
  });

  it("omits service_tier when client selects default capacity", async () => {
    let postedBody: any = null;

    globalThis.fetch = ((_: string | URL | globalThis.Request, init?: RequestInit) => {
      postedBody = JSON.parse(String(init?.body || "{}"));
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: "content"
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    }) as unknown as typeof fetch;

    await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      serviceTier: "default",
      title: "test"
    });

    expect("service_tier" in postedBody).toBe(false);
  });

  it("terminates a request stalled before response headers without retrying", async () => {
    process.env.OPENROUTER_CHAT_TIMEOUT_MS = "5";
    let calls = 0;
    let signal: AbortSignal | undefined;
    globalThis.fetch = ((_: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      signal = init?.signal ?? undefined;
      return Promise.withResolvers<Response>().promise;
    }) as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect(error).toMatchObject({ status: 0, retryable: false });
    expect((error as Error).message).toContain("timed out");
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it("terminates a response body that stalls after headers without retrying", async () => {
    process.env.OPENROUTER_CHAT_TIMEOUT_MS = "5";
    let calls = 0;
    let signal: AbortSignal | undefined;
    let bodyController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        bodyController = controller;
        controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n'));
      }
    });
    globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      calls += 1;
      signal = init?.signal ?? undefined;
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    }).catch((error: unknown) => error);
    bodyController?.close();

    expect(error).toBeInstanceOf(OpenRouterError);
    expect(error).toMatchObject({ status: 0, retryable: false });
    expect((error as Error).message).toContain("timed out");
    expect(signal?.aborted).toBe(true);
    expect(calls).toBe(1);
  });

  it("reads the complete body when chunks arrive after the response headers", async () => {
    process.env.OPENROUTER_CHAT_TIMEOUT_MS = "1000";
    const body = new TransformStream<Uint8Array, Uint8Array>();
    const writer = body.writable.getWriter();
    globalThis.fetch = (async () =>
      new Response(body.readable, { headers: { "Content-Type": "text/event-stream" } })) as unknown as typeof fetch;

    const request = requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    });
    const encoder = new TextEncoder();
    await writer.write(encoder.encode('data: {"choices":[{"delta":{"content":"Hello, "}}]}\n'));
    await writer.write(encoder.encode('data: {"choices":[{"delta":{"content":"world."}}]}\n'));
    await writer.close();

    expect(await request).toBe("Hello, world.");
  });

  it("applies the same terminal deadline during retry backoff", async () => {
    process.env.OPENROUTER_CHAT_TIMEOUT_MS = "5";
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response("temporarily unavailable", { status: 503 });
    }) as unknown as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    }).catch((error: unknown) => error);

    expect(error).toMatchObject({ status: 0, retryable: false });
    expect((error as Error).message).toContain("timed out");
    expect(calls).toBe(1);
  });

  it("treats an empty assistant message as an upstream model error", async () => {
    globalThis.fetch = ((_: string | URL | globalThis.Request, init?: RequestInit) => {
      return Promise.resolve(
        new Response(
          JSON.stringify({
            choices: [
              {
                finish_reason: "stop",
                native_finish_reason: "MAX_TOKENS",
                message: {
                  content: ""
                }
              }
            ]
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        )
      );
    }) as unknown as typeof fetch;

    await expect(
      requestOpenRouterChat({
        apiKey: "test-key",
        model: "openai/test-model",
        messages: [{ role: "user", content: "hello" }],
        title: "test"
      })
    ).rejects.toThrow("OpenRouter returned empty assistant content");
  });

  it("preserves a permanent error code supplied inside a successful HTTP response", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return new Response(JSON.stringify({ error: { message: "Insufficient credits", code: "402" } }), {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    }) as unknown as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "google/gemini-3.5-flash",
      messages: [{ role: "user", content: "hello" }],
      title: "test"
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect(error).toMatchObject({ status: 402, retryable: false });
    expect((error as Error).message).toContain("Insufficient credits");
    expect(calls).toBe(1);
  });

  it("surfaces routing rejection on the first attempt without dropping caller-selected parameters", async () => {
    const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
    globalThis.fetch = (async (url: RequestInfo | URL, init?: RequestInit) => {
      requests.push({ url: String(url), body: JSON.parse(String(init?.body)) });
      return new Response(JSON.stringify({
        error: { message: "No endpoints found that can handle the requested parameters", code: 404 }
      }), { status: 404 });
    }) as typeof fetch;

    const error = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/gpt-5.4-nano",
      messages: [{ role: "user", content: "hello" }],
      reasoningEffort: "low",
      providerSort: "throughput",
      serviceTier: "flex",
      title: "test"
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(OpenRouterError);
    expect(error).toMatchObject({ status: 404, retryable: false });
    expect((error as Error).message).toContain("No endpoints found");
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: "https://openrouter.ai/api/v1/chat/completions",
      body: {
        model: "openai/gpt-5.4-nano",
        reasoning: { effort: "low", exclude: true },
        provider: { sort: "throughput", allow_fallbacks: true, require_parameters: true },
        service_tier: "flex"
      }
    });
  });

  it("retries a transient provider error with the exact same request", async () => {
    const requests: string[] = [];
    globalThis.fetch = (async (_: RequestInfo | URL, init?: RequestInit) => {
      requests.push(String(init?.body));
      return requests.length === 1
        ? new Response('data: {"error":{"code":502,"message":"Provider temporarily unavailable"}}\n', {
            headers: { "Content-Type": "text/event-stream" }
          })
        : new Response(JSON.stringify({ choices: [{ message: { content: "recovered" } }] }));
    }) as typeof fetch;

    const content = await requestOpenRouterChat({
      apiKey: "test-key",
      model: "openai/test-model",
      messages: [{ role: "user", content: "hello" }],
      reasoningEffort: "low",
      serviceTier: "flex",
      title: "test"
    });

    expect(content).toBe("recovered");
    expect(requests).toHaveLength(2);
    expect(requests[1]).toBe(requests[0]);
  });
});
