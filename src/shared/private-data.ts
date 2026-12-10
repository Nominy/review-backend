import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = fileURLToPath(new URL("../../", import.meta.url));

export function privateDataPath(...parts: string[]): string {
  return resolve(repoRoot, process.env.REVIEW_PRIVATE_DATA_DIR?.trim() || ".review-private", ...parts);
}

/** Read on demand, after the runtime environment has been loaded. Missing data selects the public fallback. */
export function readPrivateText(path: string): string | undefined {
  try {
    return readFileSync(privateDataPath(path), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

type PrivatePrompts = {
  reviewInterpretation?: string;
  draftingAudioRules?: string[];
  draftingTextRules?: string[];
  punctuation?: string;
  lookup?: string;
  grading?: { ownership: string; evidence: string };
};

let promptPath: string | undefined;
let prompts: PrivatePrompts = {};

export function privatePrompts(): PrivatePrompts {
  const path = privateDataPath("prompt-overrides.json");
  if (path !== promptPath) {
    const raw = readPrivateText("prompt-overrides.json");
    prompts = raw === undefined ? {} : JSON.parse(raw);
    promptPath = path;
  }
  return prompts;
}
