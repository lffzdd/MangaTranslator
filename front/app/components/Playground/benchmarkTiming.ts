import { stageOfPhase } from "./trialStages";
import { STAGE_BY_ID, type StageId } from "@/pipeline/stages";
import { type BenchPage } from "@/utils/benchRuns";

/** 12.3 秒, or 2 分 10 秒. */
export function duration(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const seconds = Math.round(s);
  const m = Math.floor(seconds / 60);
  return `${m} 分 ${seconds % 60} 秒`;
}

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

/** A step this long is called out: the page may be stuck rather than slow. */
export const SLOW_STEP_MS = 30_000;

/** A step's name for a page while it runs. */
export function stepName(stage: StageId): string {
  if (stage === "prepare") return "读图、准备模型";
  return STAGE_BY_ID[stage].name;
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
