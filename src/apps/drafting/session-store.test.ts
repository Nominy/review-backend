import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { clearDraftSessionsForTest, getOrStartDraftSession } from "./session-store";
import type { GenerateDraftRequest, GenerateDraftResponse } from "./types";

const MINUTE = 60 * 1000;

function draftRequest(draftSessionId: string): GenerateDraftRequest {
  return {
    projectPreset: "ru-gold-2sp-v1",
    jobId: "job-1",
    draftSessionId,
    openRouterApiKey: "sk-or-test",
    rows: [{ rowId: "r1", speakerKey: "speaker-1", startSeconds: 0, endSeconds: 1, text: "privet", index: 0 }]
  };
}

const response = { draftRows: [] } as unknown as GenerateDraftResponse;

afterEach(() => {
  clearDraftSessionsForTest();
});

describe("draft session store", () => {
  test("contract C-DRAFT-1: never evicts a draft that is still running and expires it 30 minutes after it settles", async () => {
    let now = 1_000_000;
    const clock = spyOn(Date, "now").mockImplementation(() => now);
    try {
      let starts = 0;
      const running = Promise.withResolvers<GenerateDraftResponse>();
      const start = () => {
        starts += 1;
        return running.promise;
      };
      const first = getOrStartDraftSession(draftRequest("long"), start);
      await Promise.resolve();

      now += 45 * MINUTE;
      // Any request sweeps expired sessions; the running draft must survive and be joined by the retry.
      await getOrStartDraftSession(draftRequest("other"), async () => response);
      expect(getOrStartDraftSession(draftRequest("long"), start)).toBe(first);
      expect(starts).toBe(1);

      running.resolve(response);
      await first;
      now += 29 * MINUTE;
      expect(getOrStartDraftSession(draftRequest("long"), start)).toBe(first);

      now += 31 * MINUTE;
      const restarted = getOrStartDraftSession(draftRequest("long"), async () => response);
      expect(restarted).not.toBe(first);
      await restarted;
    } finally {
      clock.mockRestore();
    }
  });
});
