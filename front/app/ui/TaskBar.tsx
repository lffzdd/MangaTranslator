import React from "react";
import type { BackendState } from "@/utils/backend";
import type { TaskState } from "@/types";
import { EngineMemory } from "./EngineMemory";
import { useI18n, type LocalizedText } from "@/i18n";

export interface TaskBarProps {
  backend: BackendState;
  /** The running or paused job, if any. */
  task: {
    title: string;
    done: number;
    /** Pages that failed in this volume; shown after the finished part. */
    failed?: number;
    /** Set for a one-page run: the bar shows that page's steps, e.g. step 3 of 6. */
    pageSteps?: { page: number; at: number; of: number; label: string } | null;
    total: number;
    state: TaskState;
    /** What the engine is doing now, e.g. 「第 12 页 背景修复」. */
    step?: string | null;
  } | null;
  errorCount: number;
  isLogOpen: boolean;
  onToggleLog: () => void;
  onDismissErrors: () => void;
  onOpenTask?: () => void;
}

const STATE_LABELS: Partial<Record<TaskState, LocalizedText>> = {
  queued: { "zh-CN": "排队中", en: "Queued" },
  running: { "zh-CN": "翻译中", en: "Translating" },
  paused: { "zh-CN": "已暂停", en: "Paused" },
  canceling: { "zh-CN": "正在停止", en: "Stopping" },
  interrupted: { "zh-CN": "上次中断", en: "Interrupted" },
  finished: { "zh-CN": "已完成", en: "Done" },
};

export const TaskBar: React.FC<TaskBarProps> = ({ backend, task, errorCount, isLogOpen, onToggleLog, onDismissErrors, onOpenTask }) => {
  const { l, pick } = useI18n();
  const ready = backend.status === "ready";
  const pct = task && task.total > 0 ? (task.done / task.total) * 100 : 0;
  const steps = task?.pageSteps ?? null;
  const failPct = task && task.total > 0 ? ((task.failed ?? 0) / task.total) * 100 : 0;
  const live = task && (task.state === "running" || task.state === "paused" || task.state === "canceling");
  const stateText = task && STATE_LABELS[task.state] ? pick(STATE_LABELS[task.state]!) : "";

  return (
    <footer className="flex h-9 flex-none items-center gap-4 border-t border-line bg-side px-4 text-[13px]">
      <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
        <span className={`h-2 w-2 rounded-full ${ready ? "bg-ok" : backend.status === "checking" ? "bg-warn" : "bg-accent"}`} />
        {ready ? l("引擎就绪", "Engine Ready") : backend.status === "checking" ? l("正在连接引擎", "Connecting Engine") : l("引擎未就绪", "Engine Offline")}
      </span>

      {task && live ? (
        <button
          type="button"
          onClick={onOpenTask}
          className="flex min-w-0 items-center gap-3 text-ink2 hover:text-ink"
          title={l("回到「{title}」", 'Return to "{title}"', { title: task.title })}
        >
          <span className="truncate">
            {steps
              ? l("{title} · 第 {page} 页 · {label}（{at}/{of}）", "{title} · Page {page} · {label} ({at}/{of})", {
                  title: task.title,
                  page: steps.page,
                  label: steps.label,
                  at: steps.at,
                  of: steps.of,
                })
              : `${task.title} · ${task.done} / ${task.total} · ${task.step ?? stateText}`}
          </span>
          <span
            className="flex h-[6px] w-40 shrink-0 overflow-hidden rounded-full bg-line"
            title={
              steps
                ? l("这一页走到第 {at} 步，共 {of} 步", "Step {at} of {of} for this page", { at: steps.at, of: steps.of })
                : task.failed
                  ? l("这次要翻 {total} 页：{done} 页完成，{failed} 页失败", "{total} pages in run: {done} done, {failed} failed", {
                      total: task.total,
                      done: task.done,
                      failed: task.failed,
                    })
                  : l("这次要翻 {total} 页：{done} 页完成", "{total} pages in run: {done} done", {
                      total: task.total,
                      done: task.done,
                    })
            }
          >
            {steps ? (
              <>
                <span className="h-full bg-ok transition-[width] duration-500" style={{ width: `${((steps.at - 1) / steps.of) * 100}%` }} />
                <span className="h-full animate-pulse bg-ok/50" style={{ width: `${100 / steps.of}%` }} />
              </>
            ) : (
              <>
                <span className={`h-full bg-ok ${task.state === "running" ? "animate-pulse" : ""}`} style={{ width: `${pct}%` }} />
                <span className="h-full bg-accent" style={{ width: `${failPct}%` }} />
              </>
            )}
          </span>
        </button>
      ) : (
        <span className="truncate text-ink2">{l("没有进行中的任务", "No active tasks")}</span>
      )}

      <div className="flex-1" />
      {live && (
        <span className="hidden truncate text-ink2 xl:inline">
          {l("关掉应用也没关系，下次打开会从停下的地方继续", "Safe to close — progress resumes automatically on reopen")}
        </span>
      )}

      {errorCount > 0 && (
        <span className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-accent-soft px-2 py-0.5 font-bold text-accent-ink">
          <button type="button" onClick={onToggleLog} className="hover:underline" title={l("打开日志查看报错", "Open logs to inspect errors")}>
            {l("{n} 条新报错", errorCount === 1 ? "1 new error" : "{n} new errors", { n: errorCount })}
          </button>
          <button type="button" onClick={onDismissErrors} aria-label={l("清除报错提醒", "Dismiss error alert")} title={l("知道了", "Dismiss")} className="px-1">
            ✕
          </button>
        </span>
      )}
      <EngineMemory backend={backend} />
      <button
        type="button"
        onClick={onToggleLog}
        aria-pressed={isLogOpen}
        className={`h-[26px] shrink-0 whitespace-nowrap rounded-md border px-2.5 text-[13px] ${
          isLogOpen ? "border-main bg-main-soft text-ink" : "border-line text-ink hover:border-ink2"
        }`}
      >
        {l("日志", "Logs")}
      </button>
    </footer>
  );
};
