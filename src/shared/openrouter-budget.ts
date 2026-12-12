import { createHash } from "node:crypto";
import { isObject } from "./http";

export const OPENROUTER_IN_FLIGHT_BUDGET = "openrouter_in_flight_budget";
export const OPENROUTER_BUSY_MESSAGE = "OpenRouter is temporarily busy settling recent requests. Try again shortly.";
const MAX_ACTIVE_PER_KEY = 4;

/** Only a refusal before OpenRouter sends the request to a model is safe to retry. */
export function readInFlightBudget(status: number, payload: unknown, headers: Headers): { retryAfterMs: number | null } | null {
  if (status !== 402 || !isObject(payload) || !isObject(payload.error) || !isObject(payload.error.metadata) ||
      payload.error.metadata.limit_source !== OPENROUTER_IN_FLIGHT_BUDGET) return null;
  const value = headers.get("retry-after")?.trim() ?? "";
  const delay = /^\d+$/.test(value) ? Number(value) * 1000 : /^[A-Za-z]{3}, /.test(value) ? Date.parse(value) - Date.now() : NaN;
  return { retryAfterMs: Number.isSafeInteger(delay) && delay >= 0 && delay <= Number.MAX_SAFE_INTEGER - Date.now() ? delay : null };
}

interface OpenRouterSlot {
  release(): void;
  defer(retryAfterMs: number): void;
}
interface Waiter { grant(): void }
interface KeyQueue {
  active: number;
  retryAt: number;
  timer?: ReturnType<typeof setTimeout>;
  waiters: Set<Waiter>;
}
const queues = new Map<string, KeyQueue>();

function pump(key: string, queue: KeyQueue) {
  clearTimeout(queue.timer);
  queue.timer = undefined;
  const delay = queue.retryAt - Date.now();
  if (delay > 0) {
    queue.timer = setTimeout(() => pump(key, queue), Math.min(delay, 2_147_483_647));
    queue.timer.unref();
    return;
  }
  // After a rejection, drain at one request at a time instead of restarting the burst.
  const limit = queue.retryAt ? 1 : MAX_ACTIVE_PER_KEY;
  for (const waiter of queue.waiters) {
    if (queue.active >= limit) break;
    queue.waiters.delete(waiter);
    waiter.grant();
  }
  if (!queue.active && !queue.waiters.size) queues.delete(key);
}

/** Bound our own bursts for one key; OpenRouter is still authoritative for account-wide usage. */
export function acquireOpenRouterSlot(apiKey: string, signal: AbortSignal): Promise<OpenRouterSlot> {
  signal.throwIfAborted();
  const key = createHash("sha256").update(apiKey.trim()).digest("hex");
  let queue = queues.get(key);
  if (!queue) {
    queue = { active: 0, retryAt: 0, waiters: new Set() };
    queues.set(key, queue);
  }
  const owner = queue;
  const { promise, resolve, reject } = Promise.withResolvers<OpenRouterSlot>();
  let active = false;
  const release = () => {
    if (!active) return;
    active = false;
    signal.removeEventListener("abort", onAbort);
    owner.active--;
    pump(key, owner);
  };
  const onAbort = () => {
    if (active) release();
    else { owner.waiters.delete(waiter); pump(key, owner); }
    reject(signal.reason);
  };
  const waiter: Waiter = { grant() {
    owner.active++;
    active = true;
    resolve({ release, defer(retryAfterMs) {
      if (active) owner.retryAt = Math.max(owner.retryAt, Date.now() + retryAfterMs);
    } });
  } };
  signal.addEventListener("abort", onAbort, { once: true });
  owner.waiters.add(waiter);
  pump(key, owner);
  return promise;
}
