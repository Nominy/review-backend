import { privatePrompts } from "../../shared/private-data";
import type { AudioCueClipInput, LoadedProjectPreset, RowRewriteContext } from "./types";

/** One numbered "Audio clips:" line; openrouter.ts matches these lines to keep them out of the cached prefix. */
export function audioClipPromptLine(clip: AudioCueClipInput, index: number): string {
  return `${index + 1}. trackId=${clip.trackId}${clip.speakerKey ? ` speakerKey=${clip.speakerKey}` : ""}${
    clip.trackLabel ? ` trackLabel=${clip.trackLabel}` : ""
  }${clip.clipStartSeconds !== undefined ? ` clipStartSeconds=${clip.clipStartSeconds}` : ""}${
    clip.clipEndSeconds !== undefined ? ` clipEndSeconds=${clip.clipEndSeconds}` : ""
  }`;
}

export function buildSystemPrompt(preset: LoadedProjectPreset): string {
  const exampleLines = preset.examples
    .map((example, index) =>
      [
        `Пример ${index + 1}:`,
        `Silver: ${JSON.stringify(example.input)}`,
        `Gold: ${JSON.stringify(example.output)}`,
        `Пояснение: ${example.rationale}`
      ].join("\n")
    )
    .join("\n\n");

  return [
    `Ты приводишь одну строку транскрипта из Silver к Gold для проекта ${preset.title}.`,
    `Версия rule pack: ${preset.version}.`,
    "",
    "Ниже приведены правила, которым нужно следовать строго.",
    "",
    "Правила и ограничения:",
    ...preset.constraints.map((rule, index) => `${index + 1}. ${rule}`),
    ...preset.rules.map((rule, index) => `${preset.constraints.length + index + 1}. ${rule}`),
    "",
    "Примеры:",
    exampleLines,
    "",
    "Формат ответа:",
    "- Верни только готовую Gold-строку целиком, обычным текстом.",
    "- Не используй JSON, markdown, пояснения, префиксы или кавычки вокруг всей строки.",
    "- Не добавляй никакого лишнего текста."
  ].join("\n");
}

const GENERIC_AUDIO_RULES = [
  "Correct only clear errors within the current row. When a tag catalog is supplied, use only its tags.",
  "Keep any existing markup unless there is clear evidence it is wrong. If you are unsure, leave it unchanged."
];

const GENERIC_TEXT_RULES = [
  "Используй обычную русскую пунктуацию, учитывая роль междометий и пауз.",
  "Если правила проекта не определяют специальное оформление, не добавляй новую разметку."
];

export function buildUserPrompt(context: RowRewriteContext): string {
  const overrides = privatePrompts();
  const audioCueLines = context.audioClips?.length
    ? [
      "",
      "Audio clips include the exact row plus boundary context. The row timestamps below define which words and events belong to the current row.",
      "Use audio as primary evidence for audible-event tags, punctuation, clearly misheard words, and short boundary interjections.",
      "Scan the whole attached clip, but never copy speech from a neighboring row into the current row.",
      "Correct transcript words only when the audio evidence is clear and the change is small. Recover a missing short interjection such as 'мгм', 'угу', or 'да' only when it is clearly audible inside the current row timing.",
      "Never paraphrase, expand an uncertain phrase, or replace a plausible human word merely because another wording is possible.",
      ...(overrides.draftingAudioRules ?? GENERIC_AUDIO_RULES),
      "Audio clips:",
      ...context.audioClips.map(audioClipPromptLine),
      "",
      "Audio tag system:",
      context.tagSystem || "(not supplied)"
    ]
    : [];

  const neighborLine = (label: string, row: RowRewriteContext["previousRow"]): string =>
    row
      ? `${label}: time=${row.startSeconds ?? "?"}-${row.endSeconds ?? "?"} text=${JSON.stringify(row.text)}`
      : `${label}: (нет)`;

  return [
    "Преобразуй только текущую строку по правилам выше.",
    "Контекст соседних строк того же говорящего (только для понимания; не копируй из них слова в текущую строку):",
    neighborLine("Предыдущая", context.previousRow),
    neighborLine("Следующая", context.nextRow),
    "",
    "Сохраняй исходные слова и порядок слов максимально близко к оригиналу.",
    ...(context.audioClips?.length
      ? [
          "For this audio-backed row, make only evidence-backed word corrections and boundary-interjection recovery described below.",
          "Do not import words or events that fall outside the current row timestamps."
        ]
      : [
          "Do not replace transcript words. Trust the human-written words over any transcription guess.",
          "Allowed edits without audio are tags, punctuation, numeric normalization, and context-supported е-to-ё spelling corrections. The е-to-ё correction is an explicit exception to word preservation, not permission to rewrite vocabulary or substitute a different meaning.",
          "Не удаляй, не переформулируй и не переставляй никакие теги, которые уже были в исходной строке. Сохрани их буквально, включая скобки, регистр, пробелы и позицию относительно слов."
        ]),
    "В текущей строке восстанавливай ё вместо е по смыслу и грамматическому контексту, в том числе без аудио: 'все прошло' -> 'всё прошло', 'он еще придет' -> 'он ещё придёт', но 'все пришли' оставь без изменения. Не заменяй е механически и не меняй смысл. Если чтение е/ё неоднозначно и контекста недостаточно, сохрани исходное написание; уже правильную ё сохраняй. Существующие теги по-прежнему сохраняй согласно правилам выше.",
    ...(overrides.draftingTextRules ?? GENERIC_TEXT_RULES),
    ...audioCueLines,
    `Текущая строка: ${JSON.stringify(context.currentRow.text)}`
  ].join("\n");
}
