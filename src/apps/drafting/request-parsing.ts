import { isObject } from "../../shared/http";
import type { AudioCueAudioTrackInput, OpenRouterServiceTier } from "./types";

const SUPPORTED_REASONING_EFFORTS = ["default", "none", "minimal", "low", "medium", "high", "xhigh"];

/** Drafting and broker requests run on OpenRouter's flex tier unless the request picks one. */
export function resolveServiceTier(value: OpenRouterServiceTier | undefined): OpenRouterServiceTier {
  return value === "default" || value === "priority" || value === "flex" ? value : "flex";
}

/** Validates the user key and optional OpenRouter options shared by drafting and broker requests. */
export function assertModelOptions(body: Record<string, unknown>): void {
  if (typeof body.openRouterApiKey !== "string" || !body.openRouterApiKey.trim()) {
    throw new Error("openRouterApiKey is required.");
  }

  if ("model" in body && body.model !== undefined && body.model !== null && typeof body.model !== "string") {
    throw new Error("model must be a string when provided.");
  }

  if (
    "serviceTier" in body &&
    body.serviceTier !== undefined &&
    body.serviceTier !== null &&
    body.serviceTier !== "default" &&
    body.serviceTier !== "flex" &&
    body.serviceTier !== "priority"
  ) {
    throw new Error("serviceTier must be default, flex, or priority when provided.");
  }

  if (
    "reasoningEffort" in body &&
    body.reasoningEffort !== undefined &&
    body.reasoningEffort !== null &&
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
    if (!key.startsWith("audioTrackMeta:")) {
      continue;
    }
    const trackId = key.split(":").slice(1).join(":");
    if (trackId) {
      audioTrackMetaById.set(trackId, parseAudioTrackMeta(key, value));
    }
  }

  const audioTracks: AudioCueAudioTrackInput[] = [];
  for (const [key, value] of Object.entries(body)) {
    if (!key.startsWith("audioTrack:")) {
      continue;
    }
    const values = Array.isArray(value) ? value : [value];
    for (const item of values) {
      if (!(item instanceof File)) {
        continue;
      }
      const trackId = key.split(":").slice(1).join(":") || `audio-${audioTracks.length + 1}`;
      audioTracks.push({
        trackId,
        ...(audioTrackMetaById.get(trackId) || {}),
        fileName: item.name || `${key}.bin`,
        mimeType: item.type || "application/octet-stream",
        bytes: new Uint8Array(await item.arrayBuffer())
      });
    }
  }

  return { request: payload, audioTracks };
}
