import React from "react";
import type { BackendState } from "@/utils/backend";
import type { TaskState } from "@/types";

export interface TaskBarProps {
  backend: BackendState;
  /** The running or paused job, if any. */
  task: {
    title: string;
    done: number;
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

const STATE_LABEL: Partial<Record<TaskState, string>> = {
  running: "翻译中",
  paused: "已暂停",
  canceling: "正在停止",
  interrupted: "上次中断",
  finished: "已完成",
};

export const TaskBar: React.FC<TaskBarProps> = ({
  backend,
  task,
  errorCount,
  isLogOpen,
  onToggleLog,
  onDismissErrors,
  onOpenTask,
}) => {
  const ready = backend.status === "ready";
  const pct = task && task.total > 0 ? Math.round((task.done / task.total) * 100) : 0;
  const live = task && (task.state === "running" || task.state === "paused" || task.state === "canceling");

  return (
    <footer className="flex h-9 flex-none items-center gap-4 border-t border-line bg-side px-4 text-[13px]">
      <span className="flex shrink-0 items-center gap-1.5">
        <span className={`h-2 w-2 rounded-full ${ready ? "bg-ok" : backend.status === "checking" ? "bg-warn" : "bg-accent"}`} />
        {ready ? "引擎就绪" : backend.status === "checking" ? "正在连接引擎" : "引擎未就绪"}
      </span>

      {task && live ? (
        <button
          type="button"
          onClick={onOpenTask}
          className="flex min-w-0 items-center gap-3 text-ink2 hover:text-ink"
          title={`回到「${task.title}」`}
        >
          <span className="truncate">
            {task.title} · {task.done} / {task.total} · {task.step ?? STATE_LABEL[task.state]}
          </span>
          <span className="h-[5px] w-40 shrink-0 overflow-hidden rounded-full bg-sunk">
            <span
              className={`block h-full rounded-full ${task.state === "paused" ? "bg-ok" : "bg-ok animate-pulse"}`}
              style={{ width: `${pct}%` }}
            />
          </span>
        </button>
      ) : (
        <span className="truncate text-ink2">没有进行中的任务</span>
      )}

      <div className="flex-1" />
      {live && <span className="hidden truncate text-ink2 xl:inline">关掉应用也没关系，下次打开会从停下的地方继续</span>}

      {errorCount > 0 && (
        <span className="flex shrink-0 items-center gap-1 rounded-md bg-accent-soft px-2 py-0.5 font-bold text-accent-ink">
          <button type="button" onClick={onToggleLog} className="hover:underline" title="打开日志查看报错">
            {errorCount} 条新报错
          </button>
          <button type="button" onClick={onDismissErrors} aria-label="清除报错提醒" title="知道了" className="px-1">
            ✕
          </button>
        </span>
      )}
      <button
        type="button"
        onClick={onToggleLog}
        aria-pressed={isLogOpen}
        className={`h-[26px] shrink-0 rounded-md border px-2.5 text-[13px] ${
          isLogOpen ? "border-main bg-main-soft text-ink" : "border-line text-ink hover:border-ink2"
        }`}
      >
        日志
      </button>
    </footer>
  );
};
