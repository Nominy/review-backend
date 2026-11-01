import {
  buildCachedOpenRouterTextContent,
  requestOpenRouterChat,
  shouldUseGeminiPromptCaching,
  type OpenRouterContentPart
} from "../../shared/openrouter-client";
import type { AudioCueClipInput, RowRewriteContext, RewriteRowDeps } from "./types";
import { audioClipPromptLine, buildUserPrompt } from "./prompt";

export function stripCodeFences(content: string): string {
  const trimmed = content.trim();
  const fencedMatch = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
  return fencedMatch ? fencedMatch[1].trim() : trimmed;
}

const JSON_ESCAPES: Record<string, string> = { "\"": "\"", "\\": "\\", "/": "/", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };

function tryRecoverSingleFieldResponse(content: string): string | null {
  const match = content.match(/"rewrittenText"\s*:\s*"([\s\S]*)"\s*}\s*$/);
  if (!match) {
    return null;
  }

  // One pass, so an escaped backslash is never re-read as the start of another escape ("\\n" stays "\n" text).
  return match[1].replace(/\\(?:u([0-9a-fA-F]{4})|(["\\/bfnrt]))/g, (_, hex: string | undefined, char: string | undefined) =>
    hex ? String.fromCharCode(Number.parseInt(hex, 16)) : JSON_ESCAPES[char!]!
  );
}

export function parseResponseText(content: string): string {
  const normalized = stripCodeFences(content);

  try {
    const parsed = JSON.parse(normalized) as { rewrittenText?: unknown } | null;
    if (typeof parsed?.rewrittenText === "string") {
      return parsed.rewrittenText;
    }
  } catch {
    // Not JSON: fall through to single-field recovery, then to the raw text.
  }

  return tryRecoverSingleFieldResponse(normalized) ?? normalized;
}

function buildDynamicAudioPrompt(context: RowRewriteContext, fullPromptLines: string[]): string {
  const currentRowText = JSON.stringify(context.currentRow.text);
  const currentRowLine = fullPromptLines.find((line) => line.includes(currentRowText)) || `Current row: ${currentRowText}`;
  return [
    "Audio clips:",
    ...(context.audioClips || []).map(audioClipPromptLine),
    currentRowLine
  ].join("\n");
}

function buildCachedAudioPromptPrefix(context: RowRewriteContext, fullPromptLines: string[]): string {
  const currentRowText = JSON.stringify(context.currentRow.text);
  const dynamicClipLines = new Set((context.audioClips || []).map(audioClipPromptLine));
  return fullPromptLines
    .filter((line) => line !== "Audio clips:")
    .filter((line) => !dynamicClipLines.has(line))
    .filter((line) => !line.includes(currentRowText))
    .join("\n");
}

/** Labels each clip and attaches its audio; shared by row rewrites and broker transcription. */
export function buildAudioAttachments(clips: AudioCueClipInput[]): OpenRouterContentPart[] {
  return clips.flatMap((clip, index) => [
    {
      type: "text" as const,
      text: `Audio clip ${index + 1}: trackId=${clip.trackId}${
        clip.speakerKey ? `, speakerKey=${clip.speakerKey}` : ""
      }${clip.trackLabel ? `, trackLabel=${clip.trackLabel}` : ""}.`
    },
    {
      type: "input_audio" as const,
      input_audio: {
        data: clip.base64,
        format: clip.format
      }
    }
  ]);
}

function buildUserContent(context: RowRewriteContext, model: string): string | OpenRouterContentPart[] {
  const userPrompt = buildUserPrompt(context);
  if (!context.audioClips?.length) {
    return userPrompt;
  }
  if (!shouldUseGeminiPromptCaching(model)) {
    return [{ type: "text", text: userPrompt }, ...buildAudioAttachments(context.audioClips)];
  }
  const userPromptLines = userPrompt.split("\n");

  return [
    buildCachedOpenRouterTextContent(buildCachedAudioPromptPrefix(context, userPromptLines)),
    { type: "text", text: buildDynamicAudioPrompt(context, userPromptLines) },
    ...buildAudioAttachments(context.audioClips)
  ];
}

export function buildSystemContent(systemPrompt: string, model: string): string | OpenRouterContentPart[] {
  return shouldUseGeminiPromptCaching(model) ? [buildCachedOpenRouterTextContent(systemPrompt)] : systemPrompt;
}

function deterministicRewrite(text: string): string {
  let next = text.trim().replace(/\s{2,}/g, " ");
  next = next.replace(/\s+,/g, ",").replace(/,(?!\s|$)/g, ", ");
  if (next && !/[.!?"…-]$/.test(next)) {
    next += ".";
  }
  if (next) {
    next = next[0].toLocaleUpperCase() + next.slice(1);
  }
  return next;
}

export async function rewriteRowWithModel(context: RowRewriteContext, deps: RewriteRowDeps): Promise<string> {
  if (deps.testMode) {
    return deterministicRewrite(context.currentRow.text);
  }

  const content = await requestOpenRouterChat({
    apiKey: deps.apiKey,
    model: deps.model,
    messages: [
      { role: "system", content: buildSystemContent(deps.systemPrompt, deps.model) },
      { role: "user", content: buildUserContent(context, deps.model) }
    ],
    reasoningEffort: deps.reasoningEffort,
    serviceTier: deps.serviceTier,
    temperature: 0.15,
    title: "Babel Gold Drafting"
  });

  const rewrittenText = parseResponseText(content);
  if (!rewrittenText.trim()) {
    throw new Error("empty_model_output");
  }

  return rewrittenText;
}
