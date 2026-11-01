import { config } from "../../config";
import { getErrorMessage, isObject } from "../../shared/http";
import type { AudioCueAudioTrackInput, ModelOptionsRequest, OpenRouterReasoningEffort } from "./types";

const SUPPORTED_REASONING_EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh"];

/** Drafting and broker errors: validation failures (and missing lane audio) are client errors, everything else a server failure. */
export function draftingErrorStatus(error: unknown): number {
  const message = getErrorMessage(error);
  return message.includes("required") || message.includes("must") || message.includes("missing_speaker_audio") ? 400 : 500;
}

/**
 * The OpenRouter call options a drafting or broker request asks for: the configured model when none (or a blank one)
 * is given, the flex tier unless one is picked, and `reasoningFallback` when no effort is requested ("default" defers
 * to the provider).
 */
export function resolveChatOptions(request: ModelOptionsRequest, reasoningFallback?: OpenRouterReasoningEffort) {
  return {
    apiKey: request.openRouterApiKey.trim(),
    model: request.model?.trim() || config.openRouterModel,
    reasoningEffort: request.reasoningEffort === "default" ? undefined : request.reasoningEffort ?? reasoningFallback,
    serviceTier: request.serviceTier ?? "flex"
  };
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
