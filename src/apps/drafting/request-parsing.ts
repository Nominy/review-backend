import { config } from "../../config";
import { getErrorMessage, isObject, type RouteSet } from "../../shared/http";
import type { AudioCueAudioTrackInput, DraftReasoningEffort, OpenRouterReasoningEffort, OpenRouterServiceTier } from "./types";

const SUPPORTED_REASONING_EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh"];

/**
 * Runs a route handler, answering a thrown error as `{ error }`: validation failures (and missing lane
 * audio) are client errors, everything else a server failure.
 */
export async function respond<T>(set: RouteSet, run: () => Promise<T>): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    const message = getErrorMessage(error);
    const isClientError = message.includes("required") || message.includes("must") || message.includes("missing_speaker_audio");
    set.status = isClientError ? 400 : 500;
    return { error: message };
  }
}

/** The request's model, or the configured default when it is absent or blank. */
export function resolveModel(model: string | undefined): string {
  return model?.trim() || config.openRouterModel;
}

/** Drafting and broker requests run on OpenRouter's flex tier unless the request picks one. */
export function resolveServiceTier(value: OpenRouterServiceTier | undefined): OpenRouterServiceTier {
  return value ?? "flex";
}

/** "default" defers to the provider; an absent effort uses `fallback`. */
export function resolveReasoningEffort(
  value: DraftReasoningEffort | undefined,
  fallback?: OpenRouterReasoningEffort
): OpenRouterReasoningEffort | undefined {
  return value === "default" ? undefined : value ?? fallback;
}

/** Optional JSON fields may be omitted or null. */
export function isProvided(value: unknown): boolean {
  return value !== undefined && value !== null;
}

/** Validates the user key and optional OpenRouter options shared by drafting and broker requests. */
export function assertModelOptions(body: Record<string, unknown>): void {
  if (typeof body.openRouterApiKey !== "string" || !body.openRouterApiKey.trim()) {
    throw new Error("openRouterApiKey is required.");
  }

  if (isProvided(body.model) && typeof body.model !== "string") {
    throw new Error("model must be a string when provided.");
  }

  if (
    isProvided(body.serviceTier) &&
    body.serviceTier !== "default" &&
    body.serviceTier !== "flex" &&
    body.serviceTier !== "priority"
  ) {
    throw new Error("serviceTier must be default, flex, or priority when provided.");
  }

  if (
    isProvided(body.reasoningEffort) &&
    (typeof body.reasoningEffort !== "string" || !SUPPORTED_REASONING_EFFORTS.includes(body.reasoningEffort))
  ) {
    throw new Error("reasoningEffort must be default, none, minimal, low, medium, high, or xhigh when provided.");
  }
}

/** Multipart fields carry JSON text; malformed text is a request error ("must" maps to 400), not a crash. */
function parseJsonField(value: string, field: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    throw new Error(`${field} must be valid JSON.`);
  }
}

function parseAudioTrackMeta(key: string, value: unknown): { speakerKey?: string; trackLabel?: string } {
  const parsed = typeof value === "string" ? parseJsonField(value, key) : value;
  if (!isObject(parsed)) {
    return {};
  }
  return {
    ...(typeof parsed.speakerKey === "string" && parsed.speakerKey.trim() ? { speakerKey: parsed.speakerKey.trim() } : {}),
    ...(typeof parsed.trackLabel === "string" && parsed.trackLabel.trim() ? { trackLabel: parsed.trackLabel.trim() } : {})
  };
}

const AUDIO_TRACK_PREFIX = "audioTrack:";
const AUDIO_TRACK_META_PREFIX = "audioTrackMeta:";

/**
 * Accepts either a JSON body or multipart form data carrying a JSON `payload`
 * field plus `audioTrack:<id>` files and optional `audioTrackMeta:<id>` JSON.
 */
export async function parseRequestWithAudioTracks<T>(
  body: unknown,
  assertBody: (payload: unknown) => asserts payload is T
): Promise<{ request: T; audioTracks: AudioCueAudioTrackInput[] }> {
  if (!isObject(body)) {
    throw new Error("Body must be an object.");
  }

  if (!("payload" in body)) {
    assertBody(body);
    return { request: body, audioTracks: [] };
  }

  const payload = typeof body.payload === "string" ? parseJsonField(body.payload, "payload") : body.payload;
  assertBody(payload);

  const audioTrackMetaById = new Map<string, { speakerKey?: string; trackLabel?: string }>();
  for (const [key, value] of Object.entries(body)) {
    const trackId = key.startsWith(AUDIO_TRACK_META_PREFIX) ? key.slice(AUDIO_TRACK_META_PREFIX.length) : "";
    if (trackId) {
      audioTrackMetaById.set(trackId, parseAudioTrackMeta(key, value));
    }
  }

  const audioTracks: AudioCueAudioTrackInput[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (!key.startsWith(AUDIO_TRACK_PREFIX)) {
      continue;
    }
    for (const item of Array.isArray(value) ? value : [value]) {
      if (!(item instanceof File)) {
        continue;
      }
      const trackId = key.slice(AUDIO_TRACK_PREFIX.length) || `audio-${audioTracks.length + 1}`;
      audioTracks.push({
        trackId,
        ...audioTrackMetaById.get(trackId),
        fileName: item.name || `${key}.bin`,
        mimeType: item.type || "application/octet-stream",
        bytes: new Uint8Array(await item.arrayBuffer())
      });
    }
  }

  return { request: payload, audioTracks };
}
