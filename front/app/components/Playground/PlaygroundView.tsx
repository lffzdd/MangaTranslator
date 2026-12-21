import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { SinglePageLab } from "./SinglePageLab";
import { BatchBenchmarkLab, type OpenInSingle } from "./BatchBenchmarkLab";
import { PipelineGuide } from "./PipelineGuide";
import type { StageId } from "@/pipeline/stages";
import type { BackendState } from "@/utils/backend";
import type { ComicProject } from "@/types";
import { useI18n } from "@/i18n";

interface PlaygroundViewProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  /** Opens a tab from outside, e.g. 「这一步在做什么」 in the settings. */
  intent?: { tab: LabTab; stage?: StageId; nonce: number } | null;
  /** Opens 翻译参数 at a settings group. */
  onOpenSettings: (group: string) => void;
}

export type LabTab = "single" | "batch" | "guide";

/** What another tab asks 单页对比 to open: a step's settings (optionally with the sample page), or a page with settings. */
export type LabRequest =
  | { stage: StageId; withSample: boolean; nonce: number }
  | (OpenInSingle & { nonce: number });

export const PlaygroundView: React.FC<PlaygroundViewProps> = ({
  backend,
  projects,
  activeProjectId,
  intent,
  onOpenSettings,
}) => {
  const { l } = useI18n();
  const [subTab, setSubTab] = useState<LabTab>(intent?.tab ?? "single");
  const [guideStage, setGuideStage] = useState<StageId>(intent?.stage ?? "detect");
  useEffect(() => {
    if (!intent) return;
    setSubTab(intent.tab);
    if (intent.stage) setGuideStage(intent.stage);
  }, [intent]);
  const [labRequest, setLabRequest] = useState<LabRequest | null>(null);
  const [batchVisited, setBatchVisited] = useState(subTab === "batch");
  useEffect(() => {
    if (subTab === "batch") setBatchVisited(true);
  }, [subTab]);
  const explain = (stage: StageId) => {
    setGuideStage(stage);
    setSubTab("guide");
  };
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
            {l("单页对比", "Single-Page Lab")}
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
            {l("多页跑分", "Batch Benchmark")}
          </button>

          <button
            type="button"
            onClick={() => setSubTab("guide")}
            className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-semibold ${
              subTab === "guide" ? "bg-panel text-main shadow-xs" : "text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:flow" className="w-3.5 h-3.5" />
            {l("翻译是怎么做的", "How It Works")}
          </button>
        </div>

        {/* System Hardware Status Tag */}
        <div className="flex items-center gap-2 text-[13px]">
          {systemInfo ? (
            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-sunk border border-line rounded-full text-ink2 text-xs">
              <span
                className={`w-2 h-2 rounded-full ${
                  systemInfo.cudaAvailable || systemInfo.mpsAvailable ? "bg-ok" : "bg-warn"
                }`}
              />
              <span>
                {systemInfo.cudaDeviceName || (systemInfo.mpsAvailable ? l("Apple 芯片（Metal）", "Apple Silicon (Metal)") : l("CPU 模式", "CPU Mode"))}
                {systemInfo.vramTotalFormatted ? ` (${systemInfo.vramTotalFormatted})` : ""}
              </span>
            </div>
          ) : (
            <div className="text-xs text-ink2">{l("正在检查硬件环境…", "Checking hardware…")}</div>
          )}
        </div>
      </div>

      {/* Main SubTab Content View */}
      {/* The single-page lab stays mounted so its trials survive a look at the explainer. */}
      <div className={subTab === "single" ? "contents" : "hidden"}>
        <SinglePageLab
          backend={backend}
          projects={projects}
          activeProjectId={activeProjectId}
          onExplain={explain}
          request={labRequest}
        />
      </div>
      {/* Kept mounted once opened, so a run goes on while another tab is open. */}
      {batchVisited && (
        <div className={subTab === "batch" ? "contents" : "hidden"}>
          <BatchBenchmarkLab
            backend={backend}
            projects={projects}
            activeProjectId={activeProjectId}
            onOpenInSingle={(open: OpenInSingle) => {
              setLabRequest({ ...open, nonce: Date.now() });
              setSubTab("single");
            }}
          />
        </div>
      )}
      {subTab === "guide" && (
        <PipelineGuide
          stage={guideStage}
          onStageChange={setGuideStage}
          onOpenSettings={onOpenSettings}
          onTryInLab={(stage, withSample) => {
            setLabRequest({ stage, withSample, nonce: Date.now() });
            setSubTab("single");
          }}
        />
      )}
    </div>
  );
};
