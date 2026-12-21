import React, { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { getStage, type StageId } from "@/pipeline/stages";
import { RUN_STEPS } from "./trialStages";
import { useI18n } from "@/i18n";

/** A trial while it runs, as the job's events report it. */
export interface LiveRun {
  label: string;
  /** For a rerun: the first step that runs; the ones before are reused. */
  from?: StageId;
  parentLabel?: string;
  /** The last step that runs, when the trial stops early. */
  stopAfter?: StageId;
  /** When each step started and, once the next one began, ended (ms). */
  started: Partial<Record<StageId, number>>;
  ended: Partial<Record<StageId, number>>;
  current: StageId | null;
  /** Set when the run failed or was stopped; the step it was on, if known. */
  failed?: { stage: StageId | null; message: string; canceled?: boolean };
}

const formatSeconds = (ms: number, l: (zh: string, en: string, vars?: Record<string, string | number>) => string) =>
  ms < 1000 ? `${Math.max(0, Math.round(ms))} ms` : l("{s} 秒", "{s}s", { s: (ms / 1000).toFixed(1) });

interface TrialRunCardProps {
  run: LiveRun;
  onStop?: () => void;
  stopping?: boolean;
  onDismiss?: () => void;
}

/** The running trial in the trial list: every step, which ones are done, how long each took. */
export const TrialRunCard: React.FC<TrialRunCardProps> = ({ run, onStop, stopping, onDismiss }) => {
  const { l, locale } = useI18n();
  const running = !run.failed;
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 200);
    return () => window.clearInterval(timer);
  }, [running]);

  const fromIndex = run.from ? RUN_STEPS.findIndex((s) => s.stage === run.from) : 0;
  const stopIndex = run.stopAfter ? RUN_STEPS.findIndex((s) => s.stage === run.stopAfter) : RUN_STEPS.length - 1;

  return (
    <div
      className={`flex flex-col gap-2 rounded-xl border p-3 ${
        run.failed ? "border-accent/40 bg-accent-soft/40" : "border-main bg-main-soft/30 ring-1 ring-main"
      }`}
      aria-live="polite"
    >
      <div className="flex items-center justify-between gap-2 text-[13px]">
        <span className="min-w-0 truncate font-bold text-ink">{run.label}</span>
        <span className={`shrink-0 text-xs font-semibold ${run.failed ? "text-accent-ink" : "text-main"}`}>
          {run.failed ? (run.failed.canceled ? l("已停止", "Stopped") : l("失败", "Failed")) : l("运行中", "Running")}
        </span>
      </div>
      <ol className="m-0 flex list-none flex-col gap-0.5 p-0 text-[12.5px]">
        {RUN_STEPS.map((step, index) => {
          const stage = getStage(step.stage, locale);
          const reused = index < fromIndex && index > 0;
          const skipped = index > stopIndex;
          const start = run.started[step.stage];
          const end = run.ended[step.stage];
          const isFailed = run.failed && run.failed.stage === step.stage;
          const active = !run.failed && run.current === step.stage;
          const done = end !== undefined;
          const state = isFailed ? "failed" : reused ? "reused" : skipped ? "skipped" : done ? "done" : active ? "active" : "waiting";
          return (
            <li key={step.stage}>
              <div
                className={`flex items-center gap-2 rounded-md px-1.5 py-1 ${active ? "bg-panel font-bold text-ink shadow-xs" : ""} ${
                  state === "waiting" || state === "skipped" ? "text-ink2/70" : "text-ink"
                }`}
              >
                <span className="flex h-4 w-4 flex-none items-center justify-center">
                  {state === "done" ? (
                    <Icon icon="carbon:checkmark" className="h-3.5 w-3.5 text-ok" />
                  ) : state === "active" ? (
                    <Icon icon="carbon:circle-dash" className="h-3.5 w-3.5 animate-spin text-main" />
                  ) : state === "failed" ? (
                    <Icon icon="carbon:close" className="h-3.5 w-3.5 text-accent-ink" />
                  ) : state === "reused" ? (
                    <Icon icon="carbon:redo" className="h-3 w-3 text-ink2" />
                  ) : (
                    <span className="h-1.5 w-1.5 rounded-full bg-line" />
                  )}
                </span>
                <span className="min-w-0 flex-1 truncate">
                  {stage.n > 0 ? `${stage.n} ` : ""}
                  {stage.n > 0 ? stage.name : l("读图、准备模型", "Load image & models")}
                </span>
                <span className="shrink-0 tabular-nums text-[11.5px] font-normal text-ink2">
                  {state === "reused"
                    ? run.parentLabel
                      ? l("沿用{label}", "Reused {label}", { label: run.parentLabel })
                      : l("沿用", "Reused")
                    : state === "skipped"
                      ? l("不跑", "Skipped")
                      : start !== undefined && (done || active || isFailed)
                        ? formatSeconds((end ?? now) - start, l)
                        : ""}
                </span>
              </div>
              {isFailed && !run.failed?.canceled && (
                <p className="m-0 mb-1 ml-7 mt-0.5 select-text break-words text-[12px] leading-snug text-accent-ink">
                  {run.failed?.message}
                </p>
              )}
            </li>
          );
        })}
      </ol>
      {run.failed && run.failed.stage === null && !run.failed.canceled && (
        <p className="m-0 select-text break-words text-[12px] leading-snug text-accent-ink">{run.failed.message}</p>
      )}
      {running && onStop && (
        <button
          type="button"
          onClick={onStop}
          disabled={stopping}
          className="self-start rounded-md px-2 py-1 text-xs font-semibold text-accent-ink hover:bg-accent-soft disabled:opacity-50"
        >
          {stopping ? l("正在停止…", "Stopping…") : l("停止", "Stop")}
        </button>
      )}
      {!running && onDismiss && (
        <button
          type="button"
          onClick={onDismiss}
          className="self-start rounded-md px-2 py-1 text-xs font-semibold text-ink2 hover:bg-line/60"
        >
          {l("收起", "Dismiss")}
        </button>
      )}
    </div>
  );
};

/**
 * A finished version's steps, as the run card showed them: which ones ran and
 * how long each took, which were reused, which it stopped before.
 */
export const StepTimes: React.FC<{
  phaseBreakdown: Record<string, number>;
  /** The first step it ran; earlier ones were reused from ``parentLabel``. */
  from?: StageId;
  parentLabel?: string;
  stoppedAfter?: StageId;
}> = ({ phaseBreakdown, from, parentLabel, stoppedAfter }) => {
  const { l, locale } = useI18n();
  const fromIndex = from ? RUN_STEPS.findIndex((s) => s.stage === from) : 0;
  const stopIndex = stoppedAfter ? RUN_STEPS.findIndex((s) => s.stage === stoppedAfter) : RUN_STEPS.length - 1;
  return (
    <ol className="m-0 flex list-none flex-col gap-0.5 p-0 text-[12.5px]">
      {RUN_STEPS.map((step, index) => {
        const stage = getStage(step.stage, locale);
        const ms = step.phases.reduce((sum, phase) => sum + (phaseBreakdown[phase] ?? 0), 0);
        const reused = index > 0 && index < fromIndex;
        const skipped = index > stopIndex;
        return (
          <li key={step.stage} className={`flex items-center gap-2 px-1.5 py-0.5 ${skipped ? "text-ink2/70" : "text-ink"}`}>
            <span className="flex h-4 w-4 flex-none items-center justify-center">
              {skipped ? (
                <span className="h-1.5 w-1.5 rounded-full bg-line" />
              ) : reused ? (
                <Icon icon="carbon:redo" className="h-3 w-3 text-ink2" />
              ) : (
                <Icon icon="carbon:checkmark" className="h-3.5 w-3.5 text-ok" />
              )}
            </span>
            <span className="min-w-0 flex-1 truncate">
              {stage.n > 0 ? `${stage.n} ${stage.name}` : l("读图、准备模型", "Load image & models")}
            </span>
            <span className="shrink-0 tabular-nums text-[11.5px] text-ink2">
              {skipped
                ? l("没跑到", "Not run")
                : reused
                  ? parentLabel
                    ? l("沿用{label}", "Reused {label}", { label: parentLabel })
                    : l("沿用", "Reused")
                  : formatSeconds(ms, l)}
            </span>
          </li>
        );
      })}
    </ol>
  );
};
