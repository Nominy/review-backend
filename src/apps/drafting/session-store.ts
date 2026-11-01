import type { GenerateDraftRequest, GenerateDraftResponse } from "./types";

type DraftSession = {
  fingerprint: string;
  promise: Promise<GenerateDraftResponse>;
  /** Settlement or last join after it; null while drafting, which is never evicted. */
  updatedAt: number | null;
};

const DRAFT_SESSION_TTL_MS = 30 * 60 * 1000;
const draftSessions = new Map<string, DraftSession>();

/** Identifies the draft request by its known fields only, so extra client row fields don't split a session. */
function getDraftSessionFingerprint(request: GenerateDraftRequest): string {
  return JSON.stringify({
    projectPreset: request.projectPreset,
    jobId: request.jobId,
    model: request.model?.trim() ?? "",
    serviceTier: request.serviceTier ?? "",
    reasoningEffort: request.reasoningEffort ?? "",
    rows: request.rows.map(({ rowId, speakerKey, startSeconds, endSeconds, text, index }) => ({
      rowId,
      speakerKey,
      startSeconds,
      endSeconds,
      text,
      index
    }))
  });
}

export function clearDraftSessionsForTest(): void {
  draftSessions.clear();
}

/** Joins an in-flight or recently finished session with the same draftSessionId instead of drafting twice. */
export function getOrStartDraftSession(
  request: GenerateDraftRequest,
  start: () => Promise<GenerateDraftResponse>
): Promise<GenerateDraftResponse> {
  const now = Date.now();
  for (const [sessionId, session] of draftSessions) {
    if (session.updatedAt !== null && now - session.updatedAt > DRAFT_SESSION_TTL_MS) {
      draftSessions.delete(sessionId);
    }
  }

  const sessionId = request.draftSessionId?.trim();
  if (!sessionId) {
    return start();
  }

  const fingerprint = getDraftSessionFingerprint(request);
  const existing = draftSessions.get(sessionId);
  if (existing) {
    if (existing.fingerprint !== fingerprint) {
      throw new Error("draftSessionId must not be reused for a different draft request.");
    }
    if (existing.updatedAt !== null) existing.updatedAt = now;
    return existing.promise;
  }

  // `start` runs on a later microtask, after `session` exists; the TTL counts from completion, so a long draft is
  // never evicted while running (a retry would otherwise start a second paid draft).
  // A failed draft is forgotten once settled, so joiners still share the in-flight error but a retry drafts again.
  const promise = Promise.resolve()
    .then(start)
    .then(
      (response) => {
        session.updatedAt = Date.now();
        return response;
      },
      (error: unknown) => {
        if (draftSessions.get(sessionId) === session) draftSessions.delete(sessionId);
        throw error;
      }
    );
  const session: DraftSession = { fingerprint, promise, updatedAt: null };
  draftSessions.set(sessionId, session);
  return promise;
}
