import React, { useCallback, useEffect, useRef, useState } from "react";
import type { BackendState } from "@/utils/backend";
import { clearLogs, fetchLogs } from "@/utils/backend";
import type { LogEntry } from "@/types";
import { LogConsole } from "./LogConsole";
import { useI18n } from "@/i18n";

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
  const { l } = useI18n();
  const [logs, setLogs] = useState<LogEntry[]>([]);
  const lastTimestampRef = useRef<number>(0);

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
    return () => {
      isMounted = false;
      window.clearInterval(interval);
    };
  }, [isOpen, backend]);

  const handleClear = async () => {
    if (backend.status === "ready") await clearLogs(backend);
    setLogs([]);
    lastTimestampRef.current = 0;
  };

  const startResize = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      event.preventDefault();
      const startY = event.clientY;
      const startH = height;
      const onMove = (move: PointerEvent) => onResizeHeight(Math.min(Math.max(startH + (startY - move.clientY), 160), 640));
      const onUp = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
      };
      document.body.style.cursor = "row-resize";
      document.body.style.userSelect = "none";
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
    },
    [height, onResizeHeight],
  );

  if (!isOpen) return null;

  const button = "h-7 shrink-0 whitespace-nowrap rounded-md border border-line bg-panel px-2.5 text-xs text-ink hover:border-ink2";

  return (
    <div style={{ height }} className="relative z-20 flex w-full flex-none flex-col border-t border-line">
      <div
        role="separator"
        aria-orientation="horizontal"
        aria-label={l("调整日志高度", "Resize log drawer")}
        title={l("拖动调整高度", "Drag to resize height")}
        onPointerDown={startResize}
        className="absolute -top-[3px] left-0 right-0 z-30 h-[6px] cursor-row-resize transition-colors hover:bg-main/30"
      />
      <LogConsole
        logs={logs}
        title={l("运行日志", "Engine Logs")}
        onClear={() => void handleClear()}
        actions={
          <>
            <button
              type="button"
              onClick={() => {
                onOpenStandalone();
                onClose();
              }}
              title={l("在单独的窗口里看日志", "Open logs in a separate window")}
              className={button}
            >
              {l("单独窗口", "Pop out")}
            </button>
            <button type="button" onClick={onClose} aria-label={l("收起日志", "Close logs")} title={l("收起日志", "Close logs")} className={`${button} px-2`}>
              ✕
            </button>
          </>
        }
      />
    </div>
  );
};
export default LiveLogDrawer;
