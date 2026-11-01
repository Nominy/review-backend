import { spawnSync } from "node:child_process";

export type BuildInfo = {
  commit: string;
  shortCommit: string;
  branch: string;
  source: "env" | "git" | "unknown";
};

function readGitValue(args: string[]): string {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"]
  });
  return result.status === 0 ? result.stdout.trim() : "";
}

function normalizeCommit(value: string): string {
  return /^[0-9a-f]{7,40}$/i.test(value) ? value : "";
}

let cached: BuildInfo | undefined;

/** Describes the code this process started with; resolved once instead of spawning git per /health request. */
export function getBuildInfo(): BuildInfo {
  if (cached) return cached;
  const envCommit = normalizeCommit(process.env.GIT_COMMIT || process.env.GITHUB_SHA || "");
  const gitCommit = envCommit || normalizeCommit(readGitValue(["rev-parse", "HEAD"]));
  const branch =
    process.env.GIT_BRANCH ||
    process.env.GITHUB_REF_NAME ||
    readGitValue(["branch", "--show-current"]) ||
    "unknown";

  cached = {
    commit: gitCommit || "unknown",
    shortCommit: gitCommit ? gitCommit.slice(0, 12) : "unknown",
    branch,
    source: envCommit ? "env" : gitCommit ? "git" : "unknown"
  };
  return cached;
}

export function resetBuildInfoCacheForTest(): void {
  cached = undefined;
}
