import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname } from "node:path";

/** Serializes read-modify-write sections on one store; a failed section does not block later ones. */
export function createWriteLock(): <T>(fn: () => T | Promise<T>) => Promise<T> {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => T | Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  };
}

export function isMissingFileError(error: unknown): boolean {
  return !!error && typeof error === "object" && "code" in error && error.code === "ENOENT";
}

/** The parsed JSON in `path`, or `missing` when the file does not exist. */
export async function readJsonFile(path: string, missing: unknown): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (isMissingFileError(error)) {
      return missing;
    }
    throw error;
  }
}

/** Writes `value` as indented JSON with a trailing newline, creating parent directories. */
export async function writeJsonFile(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

/** Synchronous `readJsonFile`, for stores that read, modify and write without yielding. */
export function readJsonFileSync(path: string, missing: unknown): unknown {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : missing;
}

/** Replaces `path` with `text` through a temporary file, so readers never see a partial write. */
export function writeFileAtomicSync(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  writeFileSync(temporary, text);
  renameSync(temporary, path);
}
