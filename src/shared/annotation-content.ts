import { isObject } from "./http";

/**
 * Babel delivers digit-only segment text as a JSON number (`content: 11`) and may omit the text of an empty
 * segment. Both are segment text: a finite number becomes its decimal string, a missing/null content "".
 * Any other non-string content is left for the route's validation to reject.
 */
export function normalizeAnnotationContents(annotations: unknown): void {
  if (!Array.isArray(annotations)) return;
  for (const annotation of annotations) {
    if (!isObject(annotation)) continue;
    if (typeof annotation.content === "number" && Number.isFinite(annotation.content)) {
      annotation.content = String(annotation.content);
    } else if (annotation.content === undefined || annotation.content === null) {
      annotation.content = "";
    }
  }
}
