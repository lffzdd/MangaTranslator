import React, { useEffect, useState } from "react";
import { RUN_STEPS, SLOW_STEP_MS, stepIndex, stepName } from "@/pipeline/runSteps";
import type { StageId } from "@/pipeline/stages";
import { duration } from "./format";
import { useI18n } from "@/i18n";

/** The current time, updated every second while mounted. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/**
 * Where a running page is: step n of all, the step's name, a bar of every
 * step, and how long it has been on this one (amber past SLOW_STEP_MS, when
 * it may be stuck). Used by the workspace page cards and the batch benchmark.
 */
export const StepProgress: React.FC<{
  stage: StageId;
  /** When the page entered this step, ms since the epoch; unknown hides the time. */
  since: number | null;
  /** Caller's clock, for views that already tick; otherwise this ticks itself. */
  now?: number;
}> = ({ stage, since, now }) => {
  const { l } = useI18n();
  const ticking = useNow();
  const ms = since == null ? null : Math.max(0, (now ?? ticking) - since);
  const slow = ms != null && ms > SLOW_STEP_MS;
  const at = stepIndex(stage);
  return (
    <div className="flex w-full flex-col items-center gap-1.5 px-2.5 text-center">
      <span className={`text-[11px] tabular-nums ${slow ? "text-warn" : "text-ink2"}`}>
        {l("第 {at} 步 / 共 {total} 步", "Step {at} of {total}", { at: at + 1, total: RUN_STEPS.length })}
      </span>
      <span className={`text-[13px] font-semibold leading-tight ${slow ? "text-warn" : "text-main"}`}>{stepName(stage)}</span>
      <div className="flex w-full gap-0.5">
        {RUN_STEPS.map((s, i) => (
          <span
            key={s.stage}
            className={`h-1 flex-1 rounded-full ${i < at ? "bg-main" : i === at ? (slow ? "bg-warn" : "bg-main/50") : "bg-line"}`}
          />
        ))}
      </div>
      {ms != null && (
        <span className={`text-xs tabular-nums ${slow ? "font-semibold text-warn" : "text-ink2"}`}>
          {slow ? l("已等 {time}", "Waiting {time}", { time: duration(ms) }) : duration(ms)}
        </span>
      )}
    </div>
  );
};
