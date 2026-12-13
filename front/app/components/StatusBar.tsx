import React from "react";
import { Icon } from "@iconify/react";
import type { LogEntry } from "@/types";
import type { BackendState } from "@/utils/backend";

interface StatusBarProps {
  backend: BackendState;
  latestLog: LogEntry | null;
  /** Most recent error the user has not dismissed or seen in the dock yet. */
  latestError?: LogEntry | null;
  totalLogsCount: number;
  errorCount: number;
  isDockOpen: boolean;
  onToggleDock: () => void;
  onDismissErrors?: () => void;
}

export const StatusBar: React.FC<StatusBarProps> = ({
  backend,
  latestLog,
  latestError = null,
  totalLogsCount,
  errorCount,
  isDockOpen,
  onToggleDock,
  onDismissErrors,
}) => {
  const shownLog = latestError || latestLog;
  const isError = Boolean(latestError);
  const hasErrors = errorCount > 0;

  const getBackendStatus = () => {
    switch (backend.status) {
      case "ready":
        return { label: "计算引擎就绪", dot: "bg-emerald-500" };
      case "checking":
        return { label: "正在探测引擎...", dot: "bg-amber-500 animate-pulse" };
      default:
        return { label: "引擎离线", dot: "bg-rose-500" };
    }
  };

  const status = getBackendStatus();

  return (
    <footer
      className="h-6.5 bg-slate-50/90 backdrop-blur-md border-t border-slate-200/80 text-slate-600 flex items-center justify-between px-3 text-[11px] select-none font-mono shrink-0 z-30 transition-colors cursor-pointer hover:bg-slate-100/90"
      onClick={onToggleDock}
      title="点击展开/收起内嵌终端"
    >
      {/* Left: Backend status & Log Ticker */}
      <div className="flex items-center gap-2.5 min-w-0 overflow-hidden mr-4">
        <div className="flex items-center gap-1.5 shrink-0">
          <span className={`w-2 h-2 rounded-full ${status.dot}`} />
          <span className="text-slate-600 text-[10.5px] font-sans font-medium">{status.label}</span>
        </div>

        <span className="text-slate-300 shrink-0">|</span>

        {/* Ticker message */}
        <div className="flex items-center gap-1.5 min-w-0 truncate">
          {shownLog ? (
            <>
              {isError ? (
                <Icon icon="carbon:warning-filled" className="w-3.5 h-3.5 text-rose-500 shrink-0" />
              ) : (
                <Icon icon="carbon:terminal" className="w-3.5 h-3.5 text-indigo-500 shrink-0 opacity-80" />
              )}
              <span className="text-slate-400 shrink-0 font-normal">[{shownLog.time}]</span>
              <span className={`font-semibold shrink-0 ${isError ? "text-rose-600" : "text-indigo-600"}`}>
                [{shownLog.logger}]
              </span>
              <span
                className={`truncate ${isError ? "text-rose-700 font-semibold" : "text-slate-600"}`}
                title={isError ? `${shownLog.message}\n\n点击打开控制台查看上下文` : shownLog.message}
              >
                {shownLog.message}
              </span>
            </>
          ) : (
            <span className="text-slate-400 italic text-[10.5px]">终端等待就绪，暂无新事件</span>
          )}
        </div>
      </div>

      {/* Right: Counters and Dock Toggle */}
      <div className="flex items-center gap-2.5 shrink-0" onClick={(e) => e.stopPropagation()}>
        {/* Error counter pill */}
        {hasErrors && (
          <span className="flex items-center gap-0.5 text-rose-600 font-bold bg-rose-50 pl-1.5 pr-0.5 py-0.2 rounded border border-rose-200 text-[10px]">
            <button
              type="button"
              onClick={onToggleDock}
              className="flex items-center gap-1 hover:underline"
              title="打开控制台查看报错"
            >
              <Icon icon="carbon:warning-filled" className="w-3 h-3" />
              {errorCount} 条新报错
            </button>
            {onDismissErrors && (
              <button
                type="button"
                onClick={onDismissErrors}
                className="p-0.5 rounded hover:bg-rose-100"
                title="知道了，清除提醒（日志仍保留在控制台）"
                aria-label="清除报错提醒"
              >
                <Icon icon="carbon:close" className="w-3 h-3" />
              </button>
            )}
          </span>
        )}

        <span className="text-slate-400 text-[10.5px]">
          {totalLogsCount} 条记录
        </span>

        <span className="text-slate-200">|</span>

        {/* Toggle embedded dock button */}
        <button
          type="button"
          onClick={onToggleDock}
          className={`flex items-center gap-1 px-2 py-0.5 rounded transition text-[10.5px] font-sans ${
            isDockOpen
              ? "text-indigo-600 bg-indigo-50 font-semibold border border-indigo-100"
              : "text-slate-500 hover:text-slate-900 hover:bg-slate-200/60"
          }`}
          title={isDockOpen ? "收起内嵌终端" : "展开内嵌终端"}
        >
          <Icon icon={isDockOpen ? "carbon:chevron-down" : "carbon:chevron-up"} className="w-3.5 h-3.5" />
          <span>{isDockOpen ? "收起" : "控制台"}</span>
        </button>
      </div>
    </footer>
  );
};
export default StatusBar;
