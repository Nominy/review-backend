export type RouteSet = {
  status?: number | string;
  headers?: Record<string, string> | unknown;
};

export function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/** The trimmed, non-blank strings of an array; any other value yields none. */
export function trimmedStrings(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
}

/** A request-validation failure that routes report as HTTP 400 via getErrorStatus. */
export function badRequest(message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode: 400 });
}

export function getErrorStatus(error: unknown, fallback = 500): number {
  if (error && typeof error === "object" && "statusCode" in error) {
    const parsed = Number((error as { statusCode?: unknown }).statusCode);
    if (Number.isInteger(parsed) && parsed >= 100) {
      return parsed;
    }
  }
  return fallback;
}

export function getErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs a route handler, answering a thrown error as `{ error }` with the status `statusFor` picks. */
export async function respond<T>(
  set: RouteSet,
  statusFor: (error: unknown) => number,
  run: () => T | Promise<T>
): Promise<T | { error: string }> {
  try {
    return await run();
  } catch (error) {
    set.status = statusFor(error);
    return { error: getErrorMessage(error) };
  }
}
