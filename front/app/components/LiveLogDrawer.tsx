import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Icon } from "@iconify/react";
import type { BackendState } from "@/utils/backend";
import { fetchLogs, clearLogs } from "@/utils/backend";
import type { LogEntry } from "@/types";

interface LiveLogDrawerProps {
  isOpen: boolean;
  onClose: () => void;
  backend: BackendState;
  height: number;
  onResizeHeight: (h: number) => void;
  onOpenStandalone: () => void;
}

export const LiveLogDrawer: React.FC<LiveLogDrawerProps> = ({
  isOpen,
  onClose,
  backend,
  height,
  onResizeHeight,
  onOpenStandalone,
}) => {
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const [filterLevel, setFilterLevel] = useState<string>("ALL");
  const [search, setSearch] = useState<string>("");
  const [autoScroll, setAutoScroll] = useState<boolean>(true);
  const [copied, setCopied] = useState<boolean>(false);
  const [theme, setTheme] = useState<"light" | "dark">(() => {
    return typeof window !== "undefined" && localStorage.getItem("manga_terminal_theme") === "dark" ? "dark" : "light";
  });

  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const lastTimestampRef = useRef<number>(0);
  const isDraggingRef = useRef(false);

  useEffect(() => {
    if (!isOpen || backend.status !== "ready") return;
    let isMounted = true;
    const loadIncremental = async () => {
      const incoming = await fetchLogs(backend, lastTimestampRef.current);
      if (!isMounted || incoming.length === 0) return;
      setLogs((prev) => {
        const ids = new Set(prev.map((l) => l.id));
        const filtered = incoming.filter((l) => !ids.has(l.id));
        if (filtered.length === 0) return prev;
        const next = [...prev, ...filtered];
        lastTimestampRef.current = next[next.length - 1].timestamp;
        return next.slice(-800);
      });
    };
    void loadIncremental();
    const interval = window.setInterval(loadIncremental, 1000);
    return () => { isMounted = false; window.clearInterval(interval); };
  }, [isOpen, backend]);

  useEffect(() => {
    if (autoScroll && scrollContainerRef.current) {
      scrollContainerRef.current.scrollTop = scrollContainerRef.current.scrollHeight;
    }
  }, [logs, autoScroll]);

  const toggleTheme = () => {
    const next = theme === "light" ? "dark" : "light";
    setTheme(next);
    localStorage.setItem("manga_terminal_theme", next);
  };

  const handleDetach = () => {
    onOpenStandalone();
    onClose();
  };

  const handleClear = async () => {
    if (backend.status === "ready") await clearLogs(backend);
    setLogs([]);
    lastTimestampRef.current = 0;
  };

  const handleCopyAll = async () => {
    const text = logs.map((l) => `[${l.time}] [${l.level}] [${l.logger}] ${l.message}`).join("\n");
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  const handleMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    isDraggingRef.current = true;
    const startY = e.clientY;
    const startH = height;
    const onMove = (m: MouseEvent) => isDraggingRef.current && onResizeHeight(Math.min(Math.max(startH + (startY - m.clientY), 160), 520));
    const onUp = () => { isDraggingRef.current = false; window.removeEventListener("mousemove", onMove); window.removeEventListener("mouseup", onUp); };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }, [height, onResizeHeight]);

  const filteredLogs = useMemo(() => {
    return logs.filter((l) => {
      if (filterLevel !== "ALL" && l.level.toUpperCase() !== filterLevel) return false;
      if (!search.trim()) return true;
      const q = search.toLowerCase();
      return l.message.toLowerCase().includes(q) || l.logger.toLowerCase().includes(q);
    });
  }, [logs, filterLevel, search]);

  if (!isOpen) return null;
  const isLight = theme === "light";

  return (
    <div
      style={{ height: `${height}px` }}
      className={`w-full flex flex-col border-t shrink-0 relative select-none z-20 transition-colors duration-150 ${
        isLight ? "bg-white text-slate-800 border-slate-200" : "bg-slate-950 text-slate-200 border-slate-800"
      }`}
    >
      {/* Drag Resize Handle */}
      <div
        onMouseDown={handleMouseDown}
        className="absolute -top-1.5 left-0 right-0 h-3 cursor-row-resize z-30 flex items-center justify-center hover:bg-indigo-500/20 group"
        title="上下拖拽调整终端高度"
      >
        <div className={`w-10 h-1 rounded-full ${isLight ? "bg-slate-300" : "bg-slate-700/70"} group-hover:bg-indigo-500`} />
      </div>

      {/* Header Bar */}
      <div className={`h-9 px-3 border-b flex items-center justify-between gap-2 shrink-0 text-xs ${
        isLight ? "bg-slate-50 border-slate-200" : "bg-slate-900 border-slate-800"
      }`}>
        <div className="flex items-center gap-2">
          <Icon icon="carbon:terminal" className="w-4 h-4 text-emerald-500" />
          <span className={`font-bold tracking-wide ${isLight ? "text-slate-800" : "text-white"}`}>内嵌终端</span>
          <span className="text-[10px] font-mono text-slate-400">({filteredLogs.length}/{logs.length} 行)</span>
        </div>
        <div className="flex items-center gap-1.5">
          <div className={`flex items-center p-0.5 rounded border text-[10px] ${isLight ? "bg-white border-slate-200" : "bg-slate-950 border-slate-800"}`}>
            {["ALL", "ERROR", "WARNING", "INFO"].map((lvl) => (
              <button key={lvl} type="button" onClick={() => setFilterLevel(lvl)}
                className={`px-1.5 py-0.5 rounded font-mono font-semibold transition ${filterLevel === lvl ? (isLight ? "bg-slate-200 text-slate-900" : "bg-slate-800 text-white") : "text-slate-400 hover:text-slate-600"}`}>
                {lvl}
              </button>
            ))}
          </div>

          <div className="relative w-32 sm:w-40">
            <input type="text" value={search} onChange={(e) => setSearch(e.target.value)} placeholder="筛选日志..."
              className={`w-full border rounded px-2 py-0.5 text-[11px] focus:outline-hidden ${isLight ? "bg-white border-slate-200 text-slate-800" : "bg-slate-950 border-slate-800 text-slate-200"}`} />
          </div>

          <button type="button" onClick={toggleTheme} className={`p-1 rounded transition ${isLight ? "hover:bg-slate-200 text-slate-600" : "hover:bg-slate-800 text-slate-300"}`} title={isLight ? "切换为深色" : "切换为浅色"}>
            <Icon icon={isLight ? "carbon:moon" : "carbon:sun"} className="w-3.5 h-3.5" />
          </button>

          <button type="button" onClick={handleCopyAll} className={`px-2 py-0.5 rounded border text-[10px] flex items-center gap-1 ${isLight ? "bg-white border-slate-200 hover:bg-slate-100 text-slate-700" : "bg-slate-800 border-slate-700 hover:bg-slate-700 text-slate-300"}`}>
            <Icon icon={copied ? "carbon:checkmark" : "carbon:copy"} className="w-3 h-3" />
            <span>{copied ? "已复制" : "复制"}</span>
          </button>

          <button type="button" onClick={handleClear} className={`px-2 py-0.5 rounded border text-[10px] flex items-center gap-1 ${isLight ? "bg-white border-slate-200 hover:bg-rose-50 hover:text-rose-600 text-slate-500" : "bg-slate-800 border-slate-700 hover:bg-rose-950 text-slate-400"}`}>
            <Icon icon="carbon:trash-can" className="w-3 h-3" />
            <span>清空</span>
          </button>

          {/* Detach button: opens standalone window and automatically closes embedded dock */}
          <button type="button" onClick={handleDetach} className="px-2 py-0.5 rounded bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 text-[10px] flex items-center gap-1 font-semibold transition" title="分离至独立原生窗口并收起内嵌">
            <Icon icon="carbon:launch" className="w-3 h-3 text-indigo-600" />
            <span>分离窗口</span>
          </button>

          <button type="button" onClick={onClose} className={`p-1 rounded transition ${isLight ? "text-slate-400 hover:text-slate-700 hover:bg-slate-200" : "text-slate-400 hover:text-white hover:bg-slate-800"}`} title="收起终端">
            <Icon icon="carbon:chevron-down" className="w-4 h-4" />
          </button>
        </div>
      </div>

      {/* Terminal Content */}
      <div ref={scrollContainerRef} className={`flex-1 overflow-y-auto p-3 font-mono text-[11px] leading-relaxed space-y-1 select-text ${isLight ? "bg-slate-50/50" : "bg-slate-950"}`}>
        {filteredLogs.length === 0 ? (
          <div className="h-full flex flex-col items-center justify-center text-slate-400 py-4">
            <Icon icon="carbon:terminal" className="w-6 h-6 mb-1 opacity-40 text-emerald-500" />
            <p className="text-xs">服务就绪，暂无匹配日志</p>
          </div>
        ) : (
          filteredLogs.map((log) => {
            const isErr = log.level === "ERROR";
            const isWarn = log.level === "WARNING";
            const badgeCls = isErr ? (isLight ? "bg-rose-50 text-rose-700 border-rose-200" : "bg-rose-950 text-rose-300 border-rose-800")
              : isWarn ? (isLight ? "bg-amber-50 text-amber-700 border-amber-200" : "bg-amber-950 text-amber-300 border-amber-800")
              : (isLight ? "bg-indigo-50 text-indigo-700 border-indigo-200" : "bg-indigo-950 text-indigo-300 border-indigo-800");
            return (
              <div key={log.id} className={`flex items-start gap-2 py-0.5 rounded px-1 ${isLight ? "hover:bg-slate-100" : "hover:bg-slate-900/50"}`}>
                <span className="text-slate-400 shrink-0 select-none">[{log.time}]</span>
                <span className={`px-1 py-0.2 rounded text-[10px] font-bold shrink-0 select-none border ${badgeCls}`}>{log.level}</span>
                <span className={`shrink-0 max-w-[120px] truncate ${isLight ? "text-indigo-600 font-medium" : "text-indigo-400/80"}`}>[{log.logger}]</span>
                <span className={`break-all whitespace-pre-wrap ${isErr ? (isLight ? "text-rose-700 font-medium" : "text-rose-200") : (isLight ? "text-slate-700" : "text-slate-300")}`}>{log.message}</span>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
};
export default LiveLogDrawer;
