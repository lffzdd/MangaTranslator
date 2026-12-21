import React, { useEffect, useMemo, useRef, useState } from "react";
import type { LogEntry } from "@/types";
import { useI18n, type LocalizedText } from "@/i18n";

type Level = "ALL" | "ERROR" | "WARNING" | "INFO";

const LEVELS: { key: Level; label: LocalizedText }[] = [
  { key: "ALL", label: { "zh-CN": "全部", en: "All" } },
  { key: "ERROR", label: { "zh-CN": "错误", en: "Error" } },
  { key: "WARNING", label: { "zh-CN": "警告", en: "Warn" } },
  { key: "INFO", label: { "zh-CN": "信息", en: "Info" } },
];

const LEVEL_TAG: Record<string, { label: LocalizedText; tone: string }> = {
  ERROR: { label: { "zh-CN": "错误", en: "Error" }, tone: "bg-accent-soft text-accent-ink" },
  CRITICAL: { label: { "zh-CN": "严重", en: "Crit" }, tone: "bg-accent-soft text-accent-ink" },
  WARNING: { label: { "zh-CN": "警告", en: "Warn" }, tone: "bg-warn-soft text-warn" },
  INFO: { label: { "zh-CN": "信息", en: "Info" }, tone: "bg-sunk text-ink2" },
  DEBUG: { label: { "zh-CN": "调试", en: "Debug" }, tone: "text-ink2/70" },
};

export interface LogConsoleProps {
  logs: LogEntry[];
  /** Shown at the left of the toolbar. */
  title: React.ReactNode;
  onClear: () => void;
  /** Extra buttons at the right of the toolbar (detach, close). */
  actions?: React.ReactNode;
  /** Bigger type and padding for the stand-alone log window. */
  roomy?: boolean;
}

/** Log list with level filter, search, copy and clear, in the app's theme. */
export const LogConsole: React.FC<LogConsoleProps> = ({ logs, title, onClear, actions, roomy = false }) => {
  const { l, pick } = useI18n();
  const [level, setLevel] = useState<Level>("ALL");
  const [search, setSearch] = useState("");
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);

  const shown = useMemo(() => {
    const query = search.trim().toLowerCase();
    return logs.filter((log) => {
      if (level !== "ALL" && log.level.toUpperCase() !== level) return false;
      return !query || log.message.toLowerCase().includes(query) || log.logger.toLowerCase().includes(query);
    });
  }, [logs, level, search]);
  const errors = useMemo(() => logs.filter((log) => log.level.toUpperCase() === "ERROR").length, [logs]);

  useEffect(() => {
    const list = listRef.current;
    if (follow && list) list.scrollTop = list.scrollHeight;
  }, [shown, follow]);

  const copy = async () => {
    const text = shown.map((log) => `[${log.time}] [${log.level}] [${log.logger}] ${log.message}`).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  const control = "h-7 shrink-0 whitespace-nowrap rounded-md border border-line bg-panel px-2.5 text-xs text-ink hover:border-ink2";

  return (
    <div className="flex min-h-0 flex-1 flex-col bg-panel text-ink">
      <div className={`flex flex-none items-center gap-2 border-b border-line ${roomy ? "h-12 px-4" : "h-10 px-3"}`}>
        <div className="flex min-w-0 items-center gap-2 text-sm font-bold">{title}</div>
        <span className="flex-none whitespace-nowrap text-xs text-ink2">
          {shown.length === logs.length
            ? l("{n} 行", logs.length === 1 ? "1 line" : "{n} lines", { n: logs.length })
            : l("{shown} / {total} 行", "{shown} / {total} lines", { shown: shown.length, total: logs.length })}
          {errors > 0 && (
            <span className="text-accent-ink"> · {l("{n} 个错误", errors === 1 ? "1 error" : "{n} errors", { n: errors })}</span>
          )}
        </span>
        <div className="flex-1" />
        <div className="flex flex-none rounded-md bg-sunk p-0.5" role="group" aria-label={l("按级别筛选", "Filter by level")}>
          {LEVELS.map((item) => (
            <button
              key={item.key}
              type="button"
              aria-pressed={level === item.key}
              onClick={() => setLevel(item.key)}
              className={`h-6 whitespace-nowrap rounded px-2 text-xs ${level === item.key ? "bg-panel font-bold text-ink shadow-sm" : "text-ink2 hover:text-ink"}`}
            >
              {pick(item.label)}
            </button>
          ))}
        </div>
        <input
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder={l("搜索日志", "Search logs")}
          aria-label={l("搜索日志", "Search logs")}
          className="h-7 w-40 rounded-md border border-line bg-bg px-2.5 text-xs text-ink outline-none focus:border-main"
        />
        <button
          type="button"
          aria-pressed={follow}
          onClick={() => setFollow((value) => !value)}
          title={l("有新日志时自动滚到最底下", "Auto-scroll to newest log entries")}
          className={`${control} ${follow ? "border-main text-main" : ""}`}
        >
          {l("跟随最新", "Follow")}
        </button>
        <button type="button" onClick={() => void copy()} className={control}>
          {copied ? l("已复制", "Copied") : l("复制", "Copy")}
        </button>
        <button type="button" onClick={onClear} className={`${control} hover:text-accent-ink`}>
          {l("清空", "Clear")}
        </button>
        {actions}
      </div>

      <div
        ref={listRef}
        onScroll={(event) => {
          // Scrolling up to read stops following; back at the bottom resumes it.
          const list = event.currentTarget;
          const atBottom = list.scrollHeight - list.scrollTop - list.clientHeight < 24;
          if (atBottom !== follow) setFollow(atBottom);
        }}
        className={`min-h-0 flex-1 overflow-y-auto bg-bg font-mono leading-relaxed ${roomy ? "px-4 py-3 text-[13px]" : "px-3 py-2 text-xs"}`}
      >
        {shown.length === 0 ? (
          <div className="flex h-full items-center justify-center font-sans text-sm text-ink2">
            {logs.length === 0
              ? l("还没有日志。开始翻译后，引擎的每一步都会记在这里。", "No logs yet. Engine activity will appear here once translation starts.")
              : l("没有符合条件的日志", "No matching log entries")}
          </div>
        ) : (
          shown.map((log) => {
            const tag = LEVEL_TAG[log.level.toUpperCase()] ?? LEVEL_TAG.INFO;
            const isError = log.level.toUpperCase() === "ERROR" || log.level.toUpperCase() === "CRITICAL";
            return (
              <div key={log.id} className="flex items-start gap-2 rounded px-1 py-0.5 hover:bg-sunk">
                <span className="flex-none text-ink2/70">{log.time}</span>
                <span className={`flex-none rounded px-1.5 font-sans text-[11px] font-bold leading-[18px] ${tag.tone}`}>{pick(tag.label)}</span>
                <span className="max-w-[160px] flex-none truncate text-main" title={log.logger}>
                  {log.logger}
                </span>
                <span className={`min-w-0 whitespace-pre-wrap break-all ${isError ? "text-accent-ink" : "text-ink"}`}>{log.message}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
