import { SLOW_STEP_MS, stageOfPhase } from "@/pipeline/runSteps";
import { getStage, type StageId } from "@/pipeline/stages";
import { L } from "@/i18n";

export { SLOW_STEP_MS };
import { type BenchPage } from "@/utils/benchRuns";

/** 12.3 秒, or 2 分 10 秒 / 12.3s, or 2m 10s. */
export function duration(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return L("{s} 秒", "{s}s", { s: s.toFixed(1) });
  const seconds = Math.round(s);
  const m = Math.floor(seconds / 60);
  return L("{m} 分 {s} 秒", "{m}m {s}s", { m, s: seconds % 60 });
}

/** A step's name for a page while it runs. */
export function stepName(stage: StageId): string {
  if (stage === "prepare") return L("读图、准备模型", "Load image & models");
  return getStage(stage).name;
}

/** A step's name from an engine phase. */
export function phaseName(phase: string): string {
  if (phase === "decode") return L("读图、准备模型", "Load image & models");
  const stage = stageOfPhase(phase);
  if (!stage) return phase;
  const s = getStage(stage);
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
