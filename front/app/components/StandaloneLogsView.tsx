import React, { useEffect, useState } from "react";
import type { LogEntry } from "@/types";
import type { BackendState } from "@/utils/backend";
import { clearLogs, fetchLogs } from "@/utils/backend";
import { LogConsole } from "./LogConsole";
import { useI18n } from "@/i18n";

interface StandaloneLogsViewProps {
  backend: BackendState;
}

/** The log window opened with 「单独窗口」. */
export const StandaloneLogsView: React.FC<StandaloneLogsViewProps> = ({ backend }) => {
  const { l } = useI18n();
  const [logs, setLogs] = useState<LogEntry[]>([]);

  useEffect(() => {
    if (backend.status !== "ready") return;
    let mounted = true;
    const poll = async () => {
      const data = await fetchLogs(backend);
      if (mounted) setLogs(data);
    };
    void poll();
    const timer = window.setInterval(() => void poll(), 1200);
    return () => {
      mounted = false;
      window.clearInterval(timer);
    };
  }, [backend]);

  const handleClear = async () => {
    if (backend.status !== "ready") return;
    await clearLogs(backend);
    setLogs([]);
  };

  const ready = backend.status === "ready";

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-bg text-ink">
      <LogConsole
        roomy
        logs={logs}
        onClear={() => void handleClear()}
        title={
          <>
            <span className="font-serif text-lg font-bold text-main">{l("漫译", "MangaStudio")}</span>
            <span>{l("运行日志", "Engine Logs")}</span>
            <span
              className={`h-2 w-2 flex-none rounded-full ${ready ? "bg-ok" : "animate-pulse bg-warn"}`}
              title={ready ? l("引擎已连上", "Engine connected") : l("正在连接引擎", "Connecting to engine")}
            />
          </>
        }
      />
    </div>
  );
};
export default StandaloneLogsView;
