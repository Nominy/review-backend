import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

function unquote(value: string): string {
  if (value.length < 2) return value;
  const first = value[0];
  const last = value[value.length - 1];
  if ((first === "\"" && last === "\"") || (first === "'" && last === "'")) {
    return value.slice(1, -1);
  }
  return value;
}

/** Loads KEY=value lines from a file in the working directory; variables already set win. */
export function loadEnvFile(fileName: string): void {
  const fullPath = resolve(process.cwd(), fileName);
  if (!existsSync(fullPath)) return;

  for (const rawLine of readFileSync(fullPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const normalized = line.startsWith("export ") ? line.slice(7).trim() : line;
    const sep = normalized.indexOf("=");
    if (sep <= 0) continue;

    // Lines are trimmed and sep > 0, so the key is never empty.
    const key = normalized.slice(0, sep).trim();
    if (process.env[key] === undefined) {
      process.env[key] = unquote(normalized.slice(sep + 1).trim());
    }
  }
}

export function loadDefaultEnvFiles(): void {
  loadEnvFile(".env.runtime");

  const mode = (process.env.NODE_ENV || "").trim();
  if (mode) {
    loadEnvFile(`.env.runtime.${mode}`);
  }
}

export function optionalEnv(name: string, fallback: string): string {
  const value = (process.env[name] || "").trim();
  return value || fallback;
}

export function booleanEnv(name: string, fallback = false): boolean {
  const value = (process.env[name] || "").trim().toLowerCase();
  if (!value) return fallback;
  return value === "1" || value === "true" || value === "yes" || value === "on";
}

export function positiveIntegerEnv(name: string, fallback: number): number {
  const parsed = Number((process.env[name] || "").trim());
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : fallback;
}

export function parseCorsOriginEnv(name: string): true | string[] {
  const raw = (process.env[name] || "").trim();
  if (!raw || raw === "*") return true;

  const list = raw
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return list.length ? list : true;
}
