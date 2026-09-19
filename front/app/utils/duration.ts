/** Backend page/job timings are always stored as milliseconds. */
export function formatDurationMs(durationMs: number | null | undefined): string | null {
  if (!durationMs || durationMs <= 0) return null;
  const sec = durationMs / 1000;
  return sec < 0.1 ? "< 0.1s" : `${sec.toFixed(1)}s`;
}

export function durationMsToSeconds(durationMs: number): number {
  return durationMs / 1000;
}
