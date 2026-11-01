import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DraftingProjectPresetId, ExamplePair, LoadedProjectPreset, RulePackFile } from "./types";

function readDataJson(...parts: string[]): unknown {
  return JSON.parse(readFileSync(resolve(import.meta.dirname, "data", ...parts), "utf8"));
}

/** Loads the preset's rule pack and examples; routes only admit known preset ids. */
export function loadProjectPreset(id: DraftingProjectPresetId): LoadedProjectPreset {
  return {
    ...(readDataJson("rule-packs", `${id}.json`) as RulePackFile),
    examples: readDataJson("examples", `${id}.examples.json`) as ExamplePair[]
  };
}
