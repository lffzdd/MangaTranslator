import { SLOW_STEP_MS, stageOfPhase, stepName } from "@/pipeline/runSteps";
import { STAGE_BY_ID, type StageId } from "@/pipeline/stages";

export { SLOW_STEP_MS, stepName };
import { type BenchPage } from "@/utils/benchRuns";

export { duration } from "@/ui/format";

/** A step's name from an engine phase. */
export function phaseName(phase: string): string {
  if (phase === "decode") return "读图、准备模型";
  const stage = stageOfPhase(phase);
  if (!stage) return phase;
  const s = STAGE_BY_ID[stage];
  return stage === "prepare" ? s.name : `${s.n} ${s.name}`;
}

/** A page while it runs: the step it is on and since when (ms). */
export interface PageStep {
  stage: StageId;
  since: number;
}


/** How long the rest of a run should take, from how fast pages have been finishing. */
export function remainingMs(elapsed: number, finished: number, total: number): number | null {
  if (finished === 0 || finished >= total) return null;
  return (elapsed / finished) * (total - finished);
}

export function slowestStep(page: BenchPage): { phase: string; ms: number } | null {
  const entries = Object.entries(page.phaseBreakdown ?? {});
  if (entries.length === 0) return null;
  const [phase, ms] = entries.sort((a, b) => b[1] - a[1])[0];
  return { phase, ms };
}
