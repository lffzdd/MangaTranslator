import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { SinglePageLab } from "./SinglePageLab";
import { BatchBenchmarkLab } from "./BatchBenchmarkLab";
import type { BackendState } from "@/utils/backend";
import type { ComicProject } from "@/types";

interface PlaygroundViewProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
}

export const PlaygroundView: React.FC<PlaygroundViewProps> = ({
  backend,
  projects,
  activeProjectId,
}) => {
  const [subTab, setSubTab] = useState<"single" | "batch">("single");
  const [systemInfo, setSystemInfo] = useState<{
    cudaAvailable?: boolean;
    mpsAvailable?: boolean;
    cudaDeviceName?: string | null;
    vramTotalFormatted?: string | null;
  } | null>(null);

  useEffect(() => {
    if (backend.status !== "ready") return;
    fetch(`${backend.baseUrl}/v1/system/info`, {
      headers: backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {},
    })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (data) setSystemInfo(data);
      })
      .catch(() => {});
  }, [backend]);

  return (
    <div className="flex-1 flex flex-col overflow-hidden bg-sunk select-none">
      {/* Sub Header for Playground */}
      <div className="h-12 bg-panel border-b border-line px-5 flex items-center justify-between shrink-0">
        {/* Sub Tab Switcher */}
        <div className="flex items-center bg-sunk p-0.5 rounded-lg border border-line/60 text-[13px]">
          <button
            type="button"
            onClick={() => setSubTab("single")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              subTab === "single"
                ? "bg-panel text-main shadow-xs"
                : "text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:color-palette" className="w-3.5 h-3.5" />
            单页对比
          </button>

          <button
            type="button"
            onClick={() => setSubTab("batch")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              subTab === "batch"
                ? "bg-panel text-main shadow-xs"
                : "text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:meter-alt" className="w-3.5 h-3.5" />
            多页跑分
          </button>
        </div>

        {/* System Hardware Status Tag */}
        <div className="flex items-center gap-2 text-[13px]">
          {systemInfo ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-sunk border border-line rounded-full text-ink font-mono text-xs">
              <span
                className={`w-2 h-2 rounded-full ${
                  systemInfo.cudaAvailable || systemInfo.mpsAvailable ? "bg-ok" : "bg-warn"
                }`}
              />
              <span>
                {systemInfo.cudaDeviceName || (systemInfo.mpsAvailable ? "Apple 芯片（Metal）" : "CPU 模式")}
                {systemInfo.vramTotalFormatted ? ` (${systemInfo.vramTotalFormatted})` : ""}
              </span>
            </div>
          ) : (
            <div className="text-xs text-ink2">正在检查硬件环境…</div>
          )}
        </div>
      </div>

      {/* Main SubTab Content View */}
      {subTab === "single" ? (
        <SinglePageLab
          backend={backend}
          projects={projects}
          activeProjectId={activeProjectId}
        />
      ) : (
        <BatchBenchmarkLab
          backend={backend}
          projects={projects}
          activeProjectId={activeProjectId}
        />
      )}
    </div>
  );
};
