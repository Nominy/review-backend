import { isObject } from "./http";
import { positiveIntegerEnv } from "./env";
import { acquireOpenRouterSlot, OPENROUTER_BUSY_MESSAGE, readInFlightBudget } from "./openrouter-budget";

export type OpenRouterCacheControl = {
  type: "ephemeral";
  ttl?: "1h";
};

export type OpenRouterTextContentPart = {
  type: "text";
  text: string;
  cache_control?: OpenRouterCacheControl;
};

export type OpenRouterAudioContentPart = {
  type: "input_audio";
  input_audio: {
    data: string;
    format: string;
  };
};

export type OpenRouterContentPart = OpenRouterTextContentPart | OpenRouterAudioContentPart;

export type OpenRouterMessage = {
  role: string;
  content: string | OpenRouterContentPart[];
};

export type OpenRouterReasoningEffort = "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
export type OpenRouterProviderSort = "price" | "throughput" | "latency";
export type OpenRouterServiceTier = "default" | "flex" | "priority";

export class OpenRouterError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "OpenRouterError";
  }

  get retryable(): boolean {
    return this.status === 408 || this.status === 429 || (this.status >= 500 && this.status < 600);
  }
}

export class OpenRouterInFlightBudgetError extends OpenRouterError {
  constructor(readonly retryAfterMs: number | null) {
    super(402, OPENROUTER_BUSY_MESSAGE);
  }
}

export function buildCachedOpenRouterTextContent(text: string): OpenRouterTextContentPart {
  return {
    type: "text",
    text,
    cache_control: { type: "ephemeral" }
  };
}

export function shouldUseGeminiPromptCaching(model: string): boolean {
  return model.trim().toLowerCase().startsWith("google/gemini");
}

const OPENROUTER_URL = "https://openrouter.ai/api/v1/chat/completions";
const DEFAULT_OPENROUTER_CHAT_TIMEOUT_MS = 180_000;

function isTransientTransportError(error: unknown): boolean {
  if (error instanceof OpenRouterError) return error.retryable;
  if (!(error instanceof Error)) return false;
  return (
    error.message.includes("returned non-JSON payload") ||
    error.message.includes("returned empty assistant content")
  );
}

function parseSseChatResponse(
  text: string,
  status: number
): { content: string; finishReason: string; error: OpenRouterError | null; chunkCount: number } | null {
  if (!/^\s*(?::|data:)/.test(text)) {
    return null;
  }

  let content = "";
  let finishReason = "";
  let error: OpenRouterError | null = null;
  let chunkCount = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === "[DONE]") continue;
    const chunk = parseMaybeJson(payload) as Record<string, unknown> | null;
    if (!chunk) continue;
    chunkCount += 1;

    const upstreamError = parseOpenRouterErrorPayload(chunk, status);
    if (upstreamError && !error) {
      error = upstreamError;
    }

    const choice = (chunk.choices as Array<Record<string, unknown>> | undefined)?.[0];
    if (!choice) continue;

    const delta = choice.delta as Record<string, unknown> | undefined;
    if (delta) {
      content += normalizeContent(delta.content);
      if ("text" in delta) content += normalizeContent(delta.text);
    }

    const message = choice.message as Record<string, unknown> | undefined;
    if (message) content += normalizeContent(message.content);

    if (typeof choice.finish_reason === "string" && choice.finish_reason) {
      finishReason = choice.finish_reason;
    } else if (typeof choice.native_finish_reason === "string" && choice.native_finish_reason) {
      finishReason = choice.native_finish_reason;
    }
  }

  return { content, finishReason, error, chunkCount };
}

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timeout = setTimeout(() => {
    signal.removeEventListener("abort", onAbort);
    resolve();
  }, ms);
  const onAbort = () => {
    clearTimeout(timeout);
    reject(signal.reason);
  };
  signal.addEventListener("abort", onAbort, { once: true });
  return promise;
}

const TRANSIENT_TRANSPORT_ATTEMPTS = 3;

function parseOpenRouterErrorPayload(json: Record<string, unknown>, httpStatus: number): OpenRouterError | null {
  if (!isObject(json.error)) {
    return null;
  }

  const message = typeof json.error.message === "string" ? json.error.message.trim() : "";
  const code = json.error.code ?? json.error.status;
  const codeText = typeof code === "string" || typeof code === "number" ? String(code).trim() : "";
  const numericCode = codeText ? Number(codeText) : NaN;
  const status = Number.isInteger(numericCode) && numericCode >= 400 && numericCode < 600
    ? numericCode
    : httpStatus;
  const description = !message && !codeText
    ? "OpenRouter returned an error payload."
    : `OpenRouter error${codeText ? ` ${codeText}` : ""}${message ? `: ${message}` : ""}`;
  return new OpenRouterError(status, description);
}

async function requestOpenRouterChatCore(
  args: Parameters<typeof requestOpenRouterChat>[0],
  signal: AbortSignal
): Promise<string> {
  let retriedBudgetRefusal = false;
  for (let attempt = 1; ; attempt += 1) {
    signal.throwIfAborted();
    try {
      return await performOpenRouterChatAttempt(args, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof OpenRouterInFlightBudgetError) {
        if (retriedBudgetRefusal || error.retryAfterMs === null || attempt >= (args.maxAttempts ?? TRANSIENT_TRANSPORT_ATTEMPTS)) throw error;
        retriedBudgetRefusal = true;
        // Admission observes Retry-After and takes the next slot without retrying a paid generation.
        continue;
      }
      if (attempt >= (args.maxAttempts ?? TRANSIENT_TRANSPORT_ATTEMPTS) || !isTransientTransportError(error)) {
        throw error;
      }
      await sleep(500 * attempt, signal);
    }
  }
}

async function performOpenRouterChatAttempt(
  args: Parameters<typeof requestOpenRouterChat>[0],
  signal: AbortSignal
): Promise<string> {
  const slot = await acquireOpenRouterSlot(args.apiKey, signal);
  try {
    signal.throwIfAborted();
    return await sendOpenRouterChat(args, signal, slot.defer);
  } finally {
    slot.release();
  }
}

async function sendOpenRouterChat(
  args: Parameters<typeof requestOpenRouterChat>[0],
  signal: AbortSignal,
  defer: (retryAfterMs: number) => void
): Promise<string> {
  const response = await fetch(OPENROUTER_URL, {
    signal,
    method: "POST",
    headers: {
      Authorization: `Bearer ${args.apiKey}`,
      "Content-Type": "application/json",
      "X-Title": args.title
    },
    body: JSON.stringify({
      model: args.model,
      ...(args.temperature === null ? {} : { temperature: args.temperature ?? 0.2 }),
      stream: true,
      ...(args.reasoningEffort ? { reasoning: {
          effort: args.reasoningEffort,
          exclude: true
        } } : {}),
      ...(args.serviceTier && args.serviceTier !== "default" ? { service_tier: args.serviceTier } : {}),
      ...(args.maxTokens ? { max_tokens: args.maxTokens } : {}),
      ...(args.responseFormat ? { response_format: args.responseFormat } : {}),
      provider: {
        sort: args.providerSort ?? "latency",
        allow_fallbacks: true,
        require_parameters: true
      },
      messages: args.messages
    })
  });
  signal.throwIfAborted();

  const text = await response.text();
  signal.throwIfAborted();
  if (!response.ok) {
    const budget = readInFlightBudget(response.status, parseMaybeJson(text), response.headers);
    if (budget) {
      if (budget.retryAfterMs !== null) defer(budget.retryAfterMs);
      throw new OpenRouterInFlightBudgetError(budget.retryAfterMs);
    }
    throw new OpenRouterError(response.status, `OpenRouter HTTP ${response.status}: ${text.slice(0, 300)}`);
  }

  const sse = parseSseChatResponse(text, response.status);
  if (sse) {
    if (sse.error) {
      throw sse.error;
    }
    if (!sse.content.trim()) {
      const details = [
        sse.finishReason ? `finish=${sse.finishReason}` : "",
        `chunks=${sse.chunkCount}`,
        text.trim() ? `body=${text.trim().slice(0, 160)}` : "body=<empty>"
      ]
        .filter(Boolean)
        .join(" ");
      throw new Error(`OpenRouter returned empty assistant content (${details}).`);
    }
    return sse.content;
  }

  const json = parseMaybeJson(text) as Record<string, unknown> | null;
  if (!json) {
    throw new Error(
      `OpenRouter returned non-JSON payload (HTTP ${response.status}): ${text.trim().slice(0, 200) || "<empty body>"}`
    );
  }
  const upstreamError = parseOpenRouterErrorPayload(json, response.status);
  if (upstreamError) {
    throw upstreamError;
  }

  const choice = (json.choices as Array<Record<string, unknown>> | undefined)?.[0];
  const content = normalizeContent((choice?.message as Record<string, unknown> | undefined)?.content);
  if (!content.trim()) {
    const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : "";
    const nativeFinishReason = typeof choice?.native_finish_reason === "string" ? choice.native_finish_reason : "";
    const reasonText = [finishReason, nativeFinishReason].filter(Boolean).join("/");
    throw new Error(
      `OpenRouter returned empty assistant content${reasonText ? ` (${reasonText})` : ""}.`
    );
  }

  return content;
}

export function parseMaybeJson(text: string): unknown | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function normalizeContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === "string") return part;
        if (part && typeof part === "object" && "text" in part && typeof part.text === "string") {
          return part.text;
        }
        return "";
      })
      .join("");
  }
  return typeof content === "undefined" ? "" : JSON.stringify(content);
}

export async function requestOpenRouterChat(args: {
  apiKey: string;
  model: string;
  messages: OpenRouterMessage[];
  /** Default 0.2; null leaves the field out, for models whose endpoints refuse it (`require_parameters` is on). */
  temperature?: number | null;
  reasoningEffort?: OpenRouterReasoningEffort;
  providerSort?: OpenRouterProviderSort;
  serviceTier?: OpenRouterServiceTier;
  /** Upper bound on generated tokens (reasoning included); omitted leaves the provider default. */
  maxTokens?: number;
  /** OpenRouter `response_format`, e.g. a strict `json_schema`; only providers supporting it are used. */
  responseFormat?: Record<string, unknown>;
  /** Attempts on transient transport failures (default 3); 1 for calls that must never repeat a request. */
  maxAttempts?: number;
  title: string;
}): Promise<string> {
  const timeoutMs = positiveIntegerEnv("OPENROUTER_CHAT_TIMEOUT_MS", DEFAULT_OPENROUTER_CHAT_TIMEOUT_MS);
  const controller = new AbortController();
  const timeoutError = new OpenRouterError(0, `OpenRouter request timed out after ${timeoutMs}ms`);
  const { promise: deadline, reject } = Promise.withResolvers<never>();
  const timeout = setTimeout(() => {
    controller.abort(timeoutError);
    reject(timeoutError);
  }, timeoutMs);

  try {
    // Race the entire operation, including body reads and retry delays. Aborting
    // fetch alone is insufficient when a response body does not honor its signal.
    return await Promise.race([requestOpenRouterChatCore(args, controller.signal), deadline]);
  } finally {
    clearTimeout(timeout);
  }
}
