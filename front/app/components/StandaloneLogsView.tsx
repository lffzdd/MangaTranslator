import React, { useState, useEffect, useRef, useMemo } from "react";
import { Icon } from "@iconify/react";
import type { LogEntry } from "@/types";
import type { BackendState } from "@/utils/backend";
import { fetchLogs, clearLogs } from "@/utils/backend";

interface StandaloneLogsViewProps {
  backend: BackendState;
}

export const StandaloneLogsView: React.FC<StandaloneLogsViewProps> = ({ backend }) => {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [search, setSearch] = useState("");
  const [levelFilter, setLevelFilter] = useState<string>("ALL");
  const [autoScroll, setAutoScroll] = useState(true);
  const [copied, setCopied] = useState(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    return typeof window !== "undefined" && localStorage.getItem("manga_terminal_theme") === "dark" ? "dark" : "light";
  });
  const scrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (backend.status !== "ready") return;
    let mounted = true;
    const poll = async () => {
      const data = await fetchLogs(backend);
      if (mounted) setLogs(data);
    };
    void poll();
    const timer = setInterval(() => void poll(), 1200);
    return () => { mounted = false; clearInterval(timer); };
  }, [backend]);

  useEffect(() => {
    if (autoScroll && scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    localStorage.setItem("manga_terminal_theme", next);
  };

  const filteredLogs = useMemo(() => {
    return logs.filter((log) => {
      if (levelFilter !== "ALL" && log.level !== levelFilter) return false;
      if (search.trim()) {
        const query = search.toLowerCase();
        return log.message.toLowerCase().includes(query) || log.logger.toLowerCase().includes(query);
      }
      return true;
    });
  }, [logs, levelFilter, search]);

  const handleCopy = async () => {
    const text = filteredLogs.map((l) => `[${l.time}] [${l.level}] [${l.logger}] ${l.message}`).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleClear = async () => {
    if (backend.status === "ready") {
      await clearLogs(backend);
      setLogs([]);
    }
  };

  const errorCount = useMemo(() => logs.filter((l) => l.level === "ERROR").length, [logs]);
  const isLight = theme === "light";

  return (
    <div className={`h-screen w-screen flex flex-col font-mono select-none overflow-hidden transition-colors duration-150 ${
      isLight ? "bg-white text-slate-800" : "bg-slate-950 text-slate-100"
    }`}>
      {/* Standalone Window Title Bar */}
      <header className={`h-11 px-4 border-b flex items-center justify-between text-xs shrink-0 select-none ${
        isLight ? "bg-slate-50 border-slate-200 text-slate-700" : "bg-slate-900 border-slate-800 text-slate-200"
      }`}>
        <div className="flex items-center gap-2.5">
          <div className="w-2.5 h-2.5 rounded-full bg-emerald-500 shadow-[0_0_8px_rgba(16,185,129,0.5)]" />
          <span className="font-bold tracking-wide">Manga Studio 独立运行诊断终端</span>
          <span className={`text-[11px] px-2 py-0.5 rounded border font-sans ${
            isLight ? "bg-white border-slate-200 text-slate-500" : "bg-slate-800/80 border-slate-700 text-slate-400"
          }`}>
            {filteredLogs.length}/{logs.length} 行 {errorCount > 0 && `(${errorCount} 报错)`}
          </span>
        </div>

        {/* Toolbar Controls */}
        <div className="flex items-center gap-1.5">
          <div className="relative w-40 sm:w-48">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="搜索终端日志..."
              className={`w-full border rounded px-2 py-1 text-[11px] focus:outline-hidden ${
                isLight ? "bg-white border-slate-200 text-slate-800" : "bg-slate-950 border-slate-700 text-slate-200"
              }`}
            />
          </div>

          {/* Level Filter */}
          <div className={`flex items-center p-0.5 rounded border text-[10px] font-bold ${
            isLight ? "bg-white border-slate-200" : "bg-slate-950 border-slate-700"
          }`}>
            {(["ALL", "ERROR", "WARNING", "INFO"] as const).map((lvl) => (
              <button
                key={lvl}
                type="button"
                onClick={() => setLevelFilter(lvl)}
                className={`px-1.5 py-0.5 rounded transition ${
                  levelFilter === lvl
                    ? isLight ? "bg-slate-200 text-slate-900" : "bg-slate-700 text-white"
                    : "text-slate-400 hover:text-slate-600"
                }`}
              >
                {lvl}
              </button>
            ))}
          </div>

          <button
            type="button"
            onClick={toggleTheme}
            className={`p-1.5 rounded transition ${isLight ? "hover:bg-slate-200 text-slate-600" : "hover:bg-slate-800 text-slate-300"}`}
            title={isLight ? "切换为深色终端" : "切换为浅色终端"}
          >
            <Icon icon={isLight ? "carbon:moon" : "carbon:sun"} className="w-4 h-4" />
          </button>

          <label className="flex items-center gap-1 text-[11px] text-slate-400 cursor-pointer ml-1">
            <input type="checkbox" checked={autoScroll} onChange={(e) => setAutoScroll(e.target.checked)} className="rounded text-indigo-600 w-3.5 h-3.5" />
            <span>滚屏</span>
          </label>

          <button
            type="button"
            onClick={handleCopy}
            className={`flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] transition ${
              isLight ? "bg-white border-slate-200 hover:bg-slate-100 text-slate-700" : "bg-slate-800 border-slate-700 hover:bg-slate-700 text-slate-300"
            }`}
          >
            <Icon icon={copied ? "carbon:checkmark" : "carbon:copy"} className="w-3.5 h-3.5" />
            <span>{copied ? "已复制" : "复制"}</span>
          </button>

          <button
            type="button"
            onClick={handleClear}
            className={`flex items-center gap-1 px-2.5 py-1 rounded border text-[11px] transition ${
              isLight ? "bg-white border-slate-200 hover:bg-rose-50 hover:text-rose-600 text-slate-500" : "bg-slate-800 border-slate-700 hover:bg-rose-950 text-slate-300"
            }`}
          >
            <Icon icon="carbon:trash-can" className="w-3.5 h-3.5" />
            <span>清空</span>
          </button>
        </div>
      </header>

      {/* Terminal Content Body */}
      <div
        ref={scrollRef}
        className={`flex-1 p-4 overflow-y-auto font-mono text-[11.5px] leading-relaxed select-text space-y-1 ${
          isLight ? "bg-slate-50/50" : "bg-slate-950"
        }`}
      >
        {filteredLogs.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-slate-400 select-none">
            <Icon icon="carbon:terminal" className="w-10 h-10 opacity-30 mb-2" />
            <p className="text-xs">{search ? "未找到包含指定关键字的日志" : "暂无符合条件的日志记录"}</p>
          </div>
        ) : (
          filteredLogs.map((log) => {
            const isErr = log.level === "ERROR";
            const isWarn = log.level === "WARNING";
            const badgeCls = isErr ? (isLight ? "bg-rose-50 text-rose-700 border-rose-200" : "bg-rose-950 text-rose-300 border-rose-800")
              : isWarn ? (isLight ? "bg-amber-50 text-amber-700 border-amber-200" : "bg-amber-950 text-amber-300 border-amber-800")
              : (isLight ? "bg-indigo-50 text-indigo-700 border-indigo-200" : "bg-indigo-950 text-indigo-300 border-indigo-800");
            return (
              <div key={log.id} className={`flex items-start gap-2 px-1 py-0.5 rounded transition ${isLight ? "hover:bg-slate-100" : "hover:bg-slate-900/60"}`}>
                <span className="text-slate-400 shrink-0 select-none">[{log.time}]</span>
                <span className={`px-1.5 py-0.2 rounded text-[10px] font-bold uppercase shrink-0 select-none border ${badgeCls}`}>{log.level}</span>
                <span className={`shrink-0 font-medium select-none ${isLight ? "text-indigo-600" : "text-sky-400"}`}>[{log.logger}]</span>
                <span className={`break-all ${isErr ? (isLight ? "text-rose-700 font-semibold" : "text-rose-300 font-semibold") : (isLight ? "text-slate-700" : "text-slate-200")}`}>
                  {log.message}
                </span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
export default StandaloneLogsView;
