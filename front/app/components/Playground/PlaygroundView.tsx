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
  onApplySettingsToProject?: (projectId: string) => void;
}

export const PlaygroundView: React.FC<PlaygroundViewProps> = ({
  backend,
  projects,
  activeProjectId,
  onApplySettingsToProject,
}) => {
  const [subTab, setSubTab] = useState<"single" | "batch">("single");
  const [systemInfo, setSystemInfo] = useState<{
    cudaAvailable?: boolean;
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
    <div className="flex-1 flex flex-col overflow-hidden bg-slate-100 select-none">
      {/* Sub Header for Playground */}
      <div className="h-11 bg-white border-b border-slate-200 px-4 flex items-center justify-between shrink-0">
        {/* Sub Tab Switcher */}
        <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200/60 text-xs">
          <button
            type="button"
            onClick={() => setSubTab("single")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              subTab === "single"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon icon="carbon:color-palette" className="w-3.5 h-3.5" />
            单页质感精调 (A/B 对比)
          </button>

          <button
            type="button"
            onClick={() => setSubTab("batch")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              subTab === "batch"
                ? "bg-white text-indigo-700 shadow-xs"
                : "text-slate-600 hover:text-slate-900"
            }`}
          >
            <Icon icon="carbon:meter-alt" className="w-3.5 h-3.5" />
            多页并发与吞吐跑分 (Benchmark)
          </button>
        </div>

        {/* System Hardware Status Tag */}
        <div className="flex items-center gap-2 text-xs">
          {systemInfo ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-slate-50 border border-slate-200 rounded-full text-slate-700 font-mono text-[11px]">
              <span
                className={`w-2 h-2 rounded-full ${
                  systemInfo.cudaAvailable ? "bg-emerald-500 shadow-xs" : "bg-amber-400"
                }`}
              />
              <span>
                {systemInfo.cudaDeviceName || "CPU 推理模式"}
                {systemInfo.vramTotalFormatted ? ` (${systemInfo.vramTotalFormatted})` : ""}
              </span>
            </div>
          ) : (
            <div className="text-[11px] text-slate-400">正在检查硬件环境…</div>
          )}
        </div>
      </div>

      {/* Main SubTab Content View */}
      {subTab === "single" ? (
        <SinglePageLab
          backend={backend}
          projects={projects}
          activeProjectId={activeProjectId}
          onApplySettingsToProject={onApplySettingsToProject}
        />
      ) : (
        <BatchBenchmarkLab
          backend={backend}
          projects={projects}
          activeProjectId={activeProjectId}
          onApplySettingsToProject={onApplySettingsToProject}
        />
      )}
    </div>
  );
};
