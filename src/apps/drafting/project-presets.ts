import { readPrivateText } from "../../shared/private-data";
import type { DraftingProjectPresetId, ExamplePair, LoadedProjectPreset, RulePackFile } from "./types";

const GENERIC_RULES: Pick<RulePackFile, "title" | "version" | "constraints" | "rules"> = {
  title: "Russian two-speaker transcription",
  version: "public",
  constraints: ["Верни только текст текущей строки. Не переноси слова из соседних строк."],
  rules: ["Сохраняй смысл и порядок слов. Исправляй только очевидные ошибки оформления и пунктуации."]
};

/** Loads the preset's rule pack and examples; routes only admit known preset ids. */
export function loadProjectPreset(id: DraftingProjectPresetId): LoadedProjectPreset {
  const rules = readPrivateText(`src/apps/drafting/data/rule-packs/${id}.json`);
  const examples = readPrivateText(`src/apps/drafting/data/examples/${id}.examples.json`);
  return {
    ...(rules === undefined ? { id, ...GENERIC_RULES } : JSON.parse(rules) as RulePackFile),
    examples: examples === undefined ? [] : JSON.parse(examples) as ExamplePair[]
  };
}
