import type { NormalizedState } from './types';

export interface EvalSegment {
  id: string;
  text: string;
  startTimeInSeconds: number;
  endTimeInSeconds: number;
}

/** These fixtures are successive reviews of one recording, not two different speakers. */
export function smokeState(caseId: string, level: 1 | 2, segments: EvalSegment[]): NormalizedState {
  const actionId = `${caseId}-${level === 1 ? 'original' : 'current'}`;
  return {
    actionId, actionLevel: level, actionDecision: 'pending',
    annotations: segments.map(s => ({ id: s.id, reviewActionId: actionId, type: 'transcription',
      content: s.text, processedRecordingId: `${caseId}-recording`, startTimeInSeconds: s.startTimeInSeconds,
      endTimeInSeconds: s.endTimeInSeconds, metadata: null })),
    recordings: [], lintErrors: [], capturedAt: '2026-03-04T00:00:00.000Z'
  };
}
