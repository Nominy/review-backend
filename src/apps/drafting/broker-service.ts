import { getErrorMessage, isObject } from "../../shared/http";
import { requestOpenRouterChat } from "../../shared/openrouter-client";
import { selectAudioTracksForRow, sliceAudioTrackForRow, type SliceAudioArgs } from "./audio-cues";
import { buildAudioAttachments, buildSystemContent, stripCodeFences } from "./openrouter";
import { resolveModel, resolveReasoningEffort, resolveServiceTier } from "./request-parsing";
import type {
  AudioCueAudioTrackInput,
  AudioCueClipInput,
  BrokerRedistributeTextRequest,
  BrokerRedistributeTextResponse,
  BrokerRedistributeTextResult,
  BrokerRedistributionGroup,
  BrokerRedistributionReview,
  BrokerTranscribeSegmentRequest,
  BrokerTranscribeSegmentResponse,
  DraftingTranscriptRowInput
} from "./types";

type BrokerTranscribeDeps = {
  audioTracks: AudioCueAudioTrackInput[];
  sliceAudio?: (args: SliceAudioArgs) => Promise<AudioCueClipInput>;
};

const BROKER_TITLE = "Babel Helper AI Broker";

const TRANSCRIPTION_SYSTEM_PROMPT = [
  "You transcribe one short Russian speech segment from audio.",
  "Return JSON only with this shape: {\"text\":\"...\"}.",
  "Return only the words that are actually spoken.",
  "Do not translate, explain, add punctuation you are unsure about, or add speaker labels."
].join("\n");

const REDISTRIBUTION_SYSTEM_PROMPT = [
  "You review a deterministic Russian transcript text redistribution draft.",
  "The fullText is the exact text that must remain preserved.",
  "The draftAllocations assign that text to adjacent time segments.",
  "Either accept the draft or return minimal adjacent whole-sentence moves.",
  "Return JSON only with this shape: {\"acceptDraft\":true,\"moves\":[],\"notes\":\"...\"}.",
  "Each move must be {\"fromIndex\":1,\"toIndex\":2,\"sentenceCount\":1}.",
  "Indexes are one-based row indexes in the segment list, and fromIndex/toIndex must be adjacent.",
  "Do not rewrite, correct, translate, deduplicate, invent, or remove words."
].join("\n");

function parseJsonObject(content: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(stripCodeFences(content));
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTranscriptionText(content: string): string {
  const parsed = parseJsonObject(content);
  const text = parsed && typeof parsed.text === "string" ? parsed.text : content;
  return text.trim().replace(/\s+/g, " ");
}

function parseRedistributionReview(content: string): BrokerRedistributionReview {
  const parsed = parseJsonObject(content);
  if (!parsed) {
    throw new Error("Broker redistribution response is not valid JSON.");
  }

  const rawMoves = Array.isArray(parsed.moves) ? parsed.moves : [];
  const moves = rawMoves.map((move) => {
    if (!move || typeof move !== "object") {
      throw new Error("Broker redistribution move is not an object.");
    }
    const record = move as Record<string, unknown>;
    const fromIndex = Math.round(Number(record.fromIndex));
    const toIndex = Math.round(Number(record.toIndex));
    const sentenceCount = Math.round(Number(record.sentenceCount));
    if (
      !Number.isInteger(fromIndex) ||
      !Number.isInteger(toIndex) ||
      Math.abs(fromIndex - toIndex) !== 1 ||
      !Number.isInteger(sentenceCount) ||
      sentenceCount < 1
    ) {
      throw new Error("Broker redistribution move is missing adjacent fromIndex, toIndex, or sentenceCount.");
    }
    return { fromIndex, toIndex, sentenceCount };
  });

  return {
    acceptDraft: parsed.acceptDraft === true,
    moves,
    ...(typeof parsed.notes === "string" ? { notes: parsed.notes } : {})
  };
}

function buildRedistributionUserPrompt(group: BrokerRedistributionGroup): string {
  return [
    `Group id: ${group.groupId}`,
    `Speaker key: ${group.speakerKey}`,
    `Full text: ${group.fullText}`,
    "",
    "Segments:",
    ...group.segments.map(
      (segment) =>
        `- ${segment.id}: index=${segment.index}, time=${segment.startSeconds ?? "unknown"}-${segment.endSeconds ?? "unknown"}s, current=${JSON.stringify(segment.text)}`
    ),
    "",
    "Draft allocations:",
    ...group.draftAllocations.map((allocation) => `- ${allocation.segmentId}: ${JSON.stringify(allocation.text)}`)
  ].join("\n");
}

export async function transcribeSegmentWithModel(
  request: BrokerTranscribeSegmentRequest,
  deps: BrokerTranscribeDeps
): Promise<BrokerTranscribeSegmentResponse> {
  const model = resolveModel(request.model);
  const row: DraftingTranscriptRowInput = { ...request.segment, text: "", index: 0 };
  const selectedTracks = selectAudioTracksForRow(deps.audioTracks, row);
  if (!selectedTracks.length) {
    throw new Error(`missing_speaker_audio:${row.speakerKey}`);
  }

  const sliceAudio = deps.sliceAudio ?? sliceAudioTrackForRow;
  const clips = await Promise.all(selectedTracks.map((track) => sliceAudio({ track, row })));
  const response = await requestOpenRouterChat({
    apiKey: request.openRouterApiKey.trim(),
    model,
    messages: [
      { role: "system", content: buildSystemContent(TRANSCRIPTION_SYSTEM_PROMPT, model) },
      {
        role: "user",
        content: [
          {
            type: "text",
            text: [
              `Speaker key: ${row.speakerKey}`,
              `Time range: ${row.startSeconds}-${row.endSeconds}s`,
              `Audio clips: ${clips.map((clip) => clip.trackId).join(", ")}`
            ].join("\n")
          },
          ...buildAudioAttachments(clips)
        ]
      }
    ],
    reasoningEffort: resolveReasoningEffort(request.reasoningEffort),
    serviceTier: resolveServiceTier(request.serviceTier),
    temperature: 0.05,
    title: BROKER_TITLE
  });

  const text = parseTranscriptionText(response);
  if (!text) {
    throw new Error("empty_transcription");
  }

  return { text, model };
}

/** Reviews every group in parallel; a failing group becomes an `ok: false` result instead of failing the request. */
export async function reviewRedistributionsWithModel(
  request: BrokerRedistributeTextRequest
): Promise<BrokerRedistributeTextResponse> {
  const model = resolveModel(request.model);
  const chatOptions = {
    apiKey: request.openRouterApiKey.trim(),
    model,
    reasoningEffort: resolveReasoningEffort(request.reasoningEffort),
    serviceTier: resolveServiceTier(request.serviceTier),
    temperature: 0.1,
    title: BROKER_TITLE
  };

  const results = await Promise.all(
    request.groups.map(async (group): Promise<BrokerRedistributeTextResult> => {
      try {
        const response = await requestOpenRouterChat({
          ...chatOptions,
          messages: [
            { role: "system", content: REDISTRIBUTION_SYSTEM_PROMPT },
            { role: "user", content: buildRedistributionUserPrompt(group) }
          ]
        });
        return { groupId: group.groupId, ok: true, review: parseRedistributionReview(response), model };
      } catch (error) {
        return { groupId: group.groupId, ok: false, error: getErrorMessage(error) };
      }
    })
  );

  return { model, results };
}
