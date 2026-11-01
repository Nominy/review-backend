/** Anything placed on the recording timeline: annotations, diff segments, prompt samples. */
export type TimeSpan = { startTimeInSeconds: number; endTimeInSeconds: number };

/** Seconds the two spans share on the timeline; 0 when they are disjoint. */
export function overlapSeconds(left: TimeSpan, right: TimeSpan): number {
  return Math.max(
    0,
    Math.min(left.endTimeInSeconds, right.endTimeInSeconds) - Math.max(left.startTimeInSeconds, right.startTimeInSeconds)
  );
}
