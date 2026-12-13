import React, { useState, useEffect, useRef, useMemo } from "react";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { Select } from "@/ui/Select";
import { Icon } from "@iconify/react";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type { ComicProject, ProjectVolume, QueuedFile, CredentialBinding, TranslatorKey } from "@/types";
import { createTranslationJob, streamJobEvents, fetchPageBlob, fetchPageStep, getPageRegions, uploadPage, removePage, type ReadyBackend } from "@/api/client";
import { StepViewer, maskToOverlay, type TrialSteps } from "./StepViewer";
import type { StageId } from "@/pipeline/stages";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels } from "@/utils/modelService";
import { cloudTranslators, getTranslatorLabel, needsManagedKey, unsupportedCredentialTranslators } from "@/config";
import { loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { volumeLabel } from "@/utils/volumeLabel";
import { addUserPreset } from "@/utils/userPresets";

interface Snapshot {
  id: string;
  createdAt: number;
  label: string;
  configSummary: string;
  totalDurationMs: number;
  phaseBreakdown: Record<string, number>;
  resultBlob: Blob;
  resultUrl: string;
  /** The picture this trial ran on (the source can change afterwards). */
  sourceUrl: string;
  steps: TrialSteps | null;
}

interface SinglePageLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  /** Opens the explainer at a step. */
  onExplain?: (stage: StageId) => void;
}

export const SinglePageLab: React.FC<SinglePageLabProps> = ({
  onExplain,
  backend,
  projects,
  activeProjectId,
}) => {
  // Shared by both lab tabs, so switching tabs keeps the same layout.
  const column = useResizablePanel({ storageKey: "manga_studio_lab_column", defaultWidth: 340, min: 280, max: 560, edge: "right" });
  const {
    translator,
    llmModel,
    pipelineMode,
    inpainter: workspaceInpainter,
    maskDilationOffset: workspaceMaskDilation,
    renderTextDirection: workspaceDirection,
    currentSettings,
    buildTranslationConfig,
    activeKeyProfileId,
  } = useSettings();

  // Trial-scoped engine, model and credential. Keeping them local is what makes
  // a trial reproducible: switching engines here no longer unbinds the
  // workspace's key or clears its model selection.
  const [trialTranslator, setTrialTranslator] = useState<TranslatorKey>(translator);
  const [trialModel, setTrialModel] = useState<string>(llmModel);
  const [trialCredential, setTrialCredential] = useState<CredentialBinding | null>(null);
  // Inpaint and layout knobs are trial-scoped too: experimenting here must not
  // silently change a project's settings. Keep a result with 存为预设.
  const [inpainter, setInpainter] = useState<string>(workspaceInpainter);
  const [maskDilationOffset, setMaskDilationOffset] = useState<number>(workspaceMaskDilation);
  const [renderTextDirection, setRenderTextDirection] = useState<string>(workspaceDirection);
  const [presetName, setPresetName] = useState("");
  const [presetNotice, setPresetNotice] = useState<string | null>(null);

  const trialModels = useMemo(() => getAvailableModels(trialTranslator).models, [trialTranslator]);
  const trialCredentialHandle = credentialFor(trialCredential, trialTranslator);
  const trialReadiness = getTranslationReadiness(
    pipelineMode,
    trialTranslator,
    trialCredentialHandle,
    trialModel,
    { requireModel: false, locationLabel: "左侧参数" }
  );

  // Source image selection
  const [sourceFile, setSourceFile] = useState<File | Blob | null>(null);
  const [sourceFileName, setSourceFileName] = useState<string>("sample.png");
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);

  // Project & volume page picker (prefer first project that actually has pages)
  const defaultProjectId =
    activeProjectId ||
    projects.find((p) => (p.pageCount || 0) > 0)?.id ||
    projects[0]?.id ||
    "";
  const [selectedProjectId, setSelectedProjectId] = useState<string>(defaultProjectId);
  const [projectVolumes, setProjectVolumes] = useState<ProjectVolume[]>([]);
  const [selectedVolumeId, setSelectedVolumeId] = useState<string>("");
  const [projectPages, setProjectPages] = useState<QueuedFile[]>([]);
  const [isLoadingPages, setIsLoadingPages] = useState<boolean>(false);
  const [selectedPageId, setSelectedPageId] = useState<string>("");

  // Auto-sync selected project when projects load or activeProjectId changes
  useEffect(() => {
    if (!selectedProjectId && defaultProjectId) {
      setSelectedProjectId(defaultProjectId);
    }
  }, [defaultProjectId, selectedProjectId]);

  // Running state
  const [isRunning, setIsRunning] = useState(false);
  const [currentPhase, setCurrentPhase] = useState<string | null>(null);
  const [progressRatio, setProgressRatio] = useState<number | null>(null);
  const [runError, setRunError] = useState<string | null>(null);

  // Snapshot history
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [activeSnapshotId, setActiveSnapshotId] = useState<string | null>(null);
  const [compareSnapshotId, setCompareSnapshotId] = useState<string | null>(null);

  // View mode: "split" (side-by-side) or "slider" (before/after curtain)
  const [compareMode, setCompareMode] = useState<"steps" | "split" | "slider">("steps");
  const [sliderPosition, setSliderPosition] = useState<number>(50); // 0 - 100%

  // Track created blob URLs for cleanup
  const blobUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    return () => {
      blobUrlsRef.current.forEach((url) => URL.revokeObjectURL(url));
      blobUrlsRef.current.clear();
    };
  }, []);

  // Update preview URL when source changes
  useEffect(() => {
    if (!sourceFile) {
      setSourcePreviewUrl(null);
      return;
    }
    const url = URL.createObjectURL(sourceFile);
    blobUrlsRef.current.add(url);
    setSourcePreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
      blobUrlsRef.current.delete(url);
    };
  }, [sourceFile]);

  // Load volumes whenever selectedProjectId changes
  useEffect(() => {
    if (!selectedProjectId) {
      setProjectVolumes([]);
      setSelectedVolumeId("");
      setProjectPages([]);
      return;
    }
    let cancelled = false;
    setProjectPages([]);
    setSelectedPageId("");
    void loadVolumesByProjectDB(selectedProjectId).then((vols) => {
      if (cancelled) return;
      const ordered = [...vols].sort((a, b) => a.order - b.order);
      setProjectVolumes(ordered);
      setSelectedVolumeId(ordered[0]?.id || "");
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  // Load metadata-only pages for selected volume (instant even on 1,700+ page projects)
  useEffect(() => {
    if (!selectedProjectId) return;
    if (projectVolumes.length > 0 && !selectedVolumeId) return;
    let cancelled = false;
    setIsLoadingPages(true);
    void loadProjectPagesDB(selectedProjectId, selectedVolumeId || undefined, {
      includeThumbnails: false,
    })
      .then((pages) => {
        if (cancelled) return;
        const qFiles: QueuedFile[] = pages.map((p) => ({
          id: p.id,
          file: new File([], p.name, { type: "image/png" }),
          sourcePath: p.sourcePath,
          groupId: p.volumeId,
          pageIndex: p.pageIndex,
        }));
        setProjectPages(qFiles);
        if (qFiles.length > 0) {
          void hydrateSourceFromPage(qFiles[0].id, qFiles[0].file.name);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, selectedVolumeId, projectVolumes.length]);

  const hydrateSourceFromPage = async (pageId: string, fallbackName: string) => {
    setSelectedPageId(pageId);
    setSourceFileName(fallbackName);
    if (backend.status !== "ready") return;
    try {
      const blob = await fetchPageBlob(backend, pageId, "original");
      setSourceFile(new File([blob], fallbackName, { type: blob.type || "image/png" }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRunError(`无法加载原图: ${msg}`);
    }
  };

  // Handle local file drop
  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
    if (files.length > 0) {
      setSourceFile(files[0]);
      setSourceFileName(files[0].name);
      setSelectedPageId("");
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      setSourceFile(files[0]);
      setSourceFileName(files[0].name);
      setSelectedPageId("");
    }
  };

  const handlePickProjectPage = (pageId: string) => {
    const target = projectPages.find((p) => p.id === pageId);
    if (target) {
      void hydrateSourceFromPage(pageId, target.file.name);
    }
  };

  // Run single-page trial
  const handleRunTrial = async () => {
    if (!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart) return;
    setIsRunning(true);
    setCurrentPhase("preprocessing");
    setProgressRatio(0);
    setRunError(null);

    const readyBackend = backend as ReadyBackend;
    const trialPageId = `lab-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    const startTime = Date.now();
    let uploaded = false;

    try {
      // 1. Upload page to temporary engine storage
      await uploadPage(
        readyBackend,
        {
          id: trialPageId,
          projectId: null,
          volumeId: null,
          pageIndex: 0,
          name: sourceFileName,
        },
        sourceFile
      );
      uploaded = true;

      // 2. Build configuration snapshot (trial-scoped engine/model overrides)
      const fullConfig = JSON.parse(
        buildTranslationConfig({
          translator: trialTranslator,
          llmModel: trialModel,
          inpainter,
          maskDilationOffset,
          renderTextDirection,
        })
      ) as Record<string, unknown>;
      // Ask the engine to keep each step's output so the trial can be viewed step by step.
      fullConfig.keepSteps = true;
      const job = await createTranslationJob(readyBackend, {
        projectId: null,
        pageIds: [trialPageId],
        config: fullConfig,
        credentialHandle: trialCredentialHandle ?? undefined,
      });

      // 3. Stream events to capture duration, phase breakdowns, and failures
      let durationMs = 0;
      let phaseBreakdown: Record<string, number> = {};
      let jobFailed = false;
      let failureMessage: string | null = null;

      const controller = new AbortController();
      await streamJobEvents(
        readyBackend,
        job.id,
        (event) => {
          if (event.phase) {
            setCurrentPhase(event.phase);
          }
          if (typeof event.progress === "number") {
            setProgressRatio(event.progress);
          }
          if (event.phase === "completed" || event.phase === "failed") {
            if (event.durationMs) durationMs = event.durationMs;
            if (event.phaseBreakdown) phaseBreakdown = event.phaseBreakdown;
          }
          if (event.phase === "failed" || event.phase === "canceled" || event.phase === "interrupted") {
            jobFailed = true;
            if (event.error) {
              failureMessage = event.error;
            }
          } else if (event.error) {
            failureMessage = event.error;
          }
        },
        controller.signal
      );

      if (jobFailed || failureMessage) {
        throw new Error(friendlyTranslationError(failureMessage || "试跑任务未成功完成"));
      }

      if (!durationMs) durationMs = Date.now() - startTime;

      // 4. Fetch translated result image
      const resultBlob = await fetchPageBlob(readyBackend, trialPageId, "result");
      const resultUrl = URL.createObjectURL(resultBlob);
      blobUrlsRef.current.add(resultUrl);
      const sourceUrl = URL.createObjectURL(sourceFile);
      blobUrlsRef.current.add(sourceUrl);

      // 4b. What each step produced; the trial page is removed right after this.
      let steps: TrialSteps | null = null;
      try {
        const [regions, mask, base] = await Promise.all([
          getPageRegions(readyBackend, trialPageId),
          fetchPageStep(readyBackend, trialPageId, "mask").catch(() => null),
          fetchPageStep(readyBackend, trialPageId, "base").catch(() => null),
        ]);
        const maskOverlayUrl = mask ? await maskToOverlay(mask) : null;
        const baseUrl = base ? URL.createObjectURL(base) : null;
        for (const url of [maskOverlayUrl, baseUrl]) if (url) blobUrlsRef.current.add(url);
        steps = {
          canvas: regions?.canvas ?? null,
          regions: (regions?.regions ?? []).map((r) => ({
            id: r.id,
            lines: r.lines,
            bbox: r.bbox,
            sourceText: r.sourceText,
            translation: r.translation,
            direction: r.direction,
          })),
          maskOverlayUrl,
          baseUrl,
        };
      } catch (error) {
        console.warn("Could not read the trial's intermediate steps:", error);
      }

      // 5. Create new snapshot
      const snapshotNumber = snapshots.length + 1;
      const newSnapshot: Snapshot = {
        id: `snap-${Date.now()}`,
        createdAt: Date.now(),
        label: `第 ${snapshotNumber} 次 · ${getTranslatorLabel(trialTranslator)}`,
        configSummary: `${trialTranslator}${trialModel ? ` · ${trialModel}` : ""} | ${inpainter} | 掩码: ${maskDilationOffset > 0 ? `+${maskDilationOffset}` : maskDilationOffset}`,
        totalDurationMs: durationMs,
        phaseBreakdown: phaseBreakdown,
        resultBlob,
        resultUrl,
        sourceUrl,
        steps,
      };

      setSnapshots((prev) => [newSnapshot, ...prev]);
      if (!activeSnapshotId) {
        setActiveSnapshotId(newSnapshot.id);
      } else {
        // If an active snapshot existed, make the new one the active and the old one compare target!
        setCompareSnapshotId(activeSnapshotId);
        setActiveSnapshotId(newSnapshot.id);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setRunError(msg);
    } finally {
      if (uploaded) {
        void removePage(readyBackend, trialPageId).catch(() => {});
      }
      setIsRunning(false);
      setCurrentPhase(null);
      setProgressRatio(null);
    }
  };

  const activeSnapshot = snapshots.find((s) => s.id === activeSnapshotId) || snapshots[0] || null;
  const compareSnapshot = snapshots.find((s) => s.id === compareSnapshotId) || null;

  return (
    <div className="flex-1 flex overflow-hidden bg-sunk select-none">
      {/* Left Control & Tuning Panel */}
      <div
        style={{ width: column.width }}
        className="relative border-r border-line bg-panel flex flex-col shrink-0 overflow-hidden"
      >
        <ResizeEdge {...column.edgeProps} inside label="调整左栏宽度" />
        <div className="shrink-0 border-b border-line px-4 py-3.5">
          <h2 className="m-0 text-[15px] font-bold text-ink">单页试跑</h2>
          <p className="mt-0.5 text-[13px] text-ink2">换一组参数跑一页，和原图或上一次结果对比画面与耗时。</p>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
        {/* Source page */}
        <div className="space-y-2.5 border-b border-line px-4 py-3.5">
          <div className="text-[13px] font-bold text-ink">1　选一页</div>

          {projects.length > 0 && (
            <div className="space-y-1.5">
              <Select
                size="sm"
                aria-label="作品"
                value={selectedProjectId}
                onChange={setSelectedProjectId}
                options={projects.map((p) => ({ value: p.id, label: `${p.title}（${p.pageCount || 0} 页）` }))}
              />
              {projectVolumes.length > 1 && (
                <Select
                  size="sm"
                  aria-label="卷"
                  value={selectedVolumeId}
                  onChange={setSelectedVolumeId}
                  options={projectVolumes.map((vol, idx) => ({
                    value: vol.id,
                    label: `${volumeLabel(vol.name, idx)}（${vol.pageCount} 页）`,
                    hint: volumeLabel(vol.name, idx) !== vol.name ? vol.name : undefined,
                  }))}
                />
              )}
              {isLoadingPages ? (
                <div className="px-1 py-1 text-xs text-ink2">正在读取页面…</div>
              ) : projectPages.length > 0 ? (
                <Select
                  size="sm"
                  aria-label="页"
                  value={selectedPageId}
                  placeholder="选一页"
                  onChange={handlePickProjectPage}
                  options={projectPages.map((p, idx) => ({ value: p.id, label: `第 ${idx + 1} 页`, hint: p.file.name }))}
                />
              ) : (
                <div className="px-1 py-0.5 text-xs text-ink2">这一卷还没有页面</div>
              )}
            </div>
          )}

          {/* Or a picture from disk */}
          <label
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDrop}
            className="flex cursor-pointer items-center gap-2.5 rounded-[10px] border border-dashed border-line px-3 py-2.5 text-[13px] text-ink2 transition hover:border-main hover:text-ink"
          >
            <input type="file" accept="image/*" onChange={handleFileInput} className="sr-only" />
            <Icon icon="carbon:cloud-upload" className="h-4 w-4 flex-none" />
            {sourceFile && !selectedPageId ? (
              <span className="min-w-0 truncate">
                正在用：<span className="font-bold text-ink">{sourceFileName}</span>
              </span>
            ) : (
              <span>{projects.length > 0 ? "或者从电脑选一张图（也可以拖进来）" : "从电脑选一张图，或拖进来"}</span>
            )}
          </label>
        </div>

        {/* Trial settings */}
        <div className="space-y-3 px-4 py-3.5">
          <div>
            <div className="text-[13px] font-bold text-ink">2　这次用的参数</div>
            <div className="mt-0.5 text-xs text-ink2">只影响试跑，不改作品的设置。</div>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-ink2">翻译服务</span>
            <Select
              size="sm"
              aria-label="翻译服务"
              value={trialTranslator}
              disabled={pipelineMode !== "translate"}
              onChange={(nextValue) => {
                const next = nextValue as TranslatorKey;
                setTrialTranslator(next);
                // A key and a model name both belong to one provider.
                setTrialCredential(null);
                setTrialModel((current) => (getAvailableModels(next).models.includes(current) ? current : ""));
              }}
              options={[
                ...cloudTranslators.map((key) => ({
                  value: key,
                  label: getTranslatorLabel(key),
                  hint: unsupportedCredentialTranslators.includes(key) ? "桌面版暂不能保存它的 Key" : undefined,
                  disabled: unsupportedCredentialTranslators.includes(key),
                })),
                { value: "offline", label: getTranslatorLabel("offline") },
                { value: "none", label: getTranslatorLabel("none") },
              ]}
            />
            {pipelineMode !== "translate" ? (
              <p className="text-xs text-warn">当前设置只去字、不翻译，试跑不会用到翻译服务。</p>
            ) : null}
          </div>

          {pipelineMode === "translate" && needsManagedKey(trialTranslator) ? (
            <LabCredentialPicker
              provider={trialTranslator}
              value={trialCredential}
              onChange={setTrialCredential}
              preferredProfileId={activeKeyProfileId}
              disabled={isRunning}
            />
          ) : null}

          {pipelineMode === "translate" && trialModels.length > 0 ? (
            <div className="space-y-1.5">
              <span className="text-xs font-medium text-ink2">模型</span>
              <Select
                size="sm"
                aria-label="模型"
                value={trialModel}
                onChange={setTrialModel}
                options={[{ value: "", label: "用引擎默认的模型" }, ...trialModels.map((model) => ({ value: model, label: model }))]}
              />
            </div>
          ) : null}

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-ink2">去字模型</span>
            <Select
              size="sm"
              aria-label="去字模型"
              value={inpainter}
              onChange={setInpainter}
              options={[
                { value: "lama_mpe", label: "LaMa MPE", hint: "适合大多数日漫，速度快" },
                { value: "lama_large", label: "LaMa Large", hint: "细节更好，慢一些" },
                { value: "none", label: "不修", hint: "只把要擦的地方涂白" },
              ]}
            />
          </div>

          <div className="space-y-1.5">
            <div className="flex justify-between text-xs font-medium text-ink2">
              <span>遮罩外扩</span>
              <span className="tabular-nums text-ink">{maskDilationOffset > 0 ? `+${maskDilationOffset}` : maskDilationOffset} px</span>
            </div>
            <input
              type="range"
              min="0"
              max="60"
              step="1"
              value={maskDilationOffset}
              aria-label="遮罩外扩"
              onChange={(e) => setMaskDilationOffset(parseInt(e.target.value, 10))}
              className="h-1.5 w-full cursor-pointer accent-main"
            />
            <div className="flex justify-between text-xs text-ink2">
              <span>小：保留线稿</span>
              <span>大：不留文字残边</span>
            </div>
          </div>

          <div className="space-y-1.5">
            <span className="text-xs font-medium text-ink2">排版方向</span>
            <Select
              size="sm"
              aria-label="排版方向"
              value={renderTextDirection}
              onChange={setRenderTextDirection}
              options={[
                { value: "auto", label: "自动", hint: "跟随气泡形状" },
                { value: "horizontal", label: "横排" },
                { value: "vertical", label: "竖排" },
              ]}
            />
          </div>
        </div>
        </div>

        {/* Bottom Run Action Button (pinned outside scroll container so it never covers controls) */}
        <div className="shrink-0 p-3.5 bg-sunk border-t border-line/80 space-y-2">
          <button
            type="button"
            onClick={handleRunTrial}
            disabled={!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart}
            className="w-full py-2.5 bg-main hover:bg-main/90 active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed text-on-main font-semibold text-[13px] rounded-xl shadow-xs transition flex items-center justify-center gap-1.5"
          >
            {isRunning ? (
              <>
                <Icon icon="carbon:progress-bar-round" className="w-4 h-4 animate-spin" />
                正在运行：{currentPhase || "流水线处理中"}…
              </>
            ) : (
              <>
                <Icon icon="carbon:flash-filled" className="w-4 h-4 text-warn/70" />
                试跑这一页
              </>
            )}
          </button>

          {!trialReadiness.canStart && trialReadiness.blockedReason && (
            <div className="text-xs text-warn bg-warn-soft p-2 rounded-lg border border-warn/30">
              {trialReadiness.blockedReason}
            </div>
          )}

          {runError && (
            <div className="text-xs text-accent-ink bg-accent-soft p-2 rounded-lg border border-accent/30">
              试跑失败: {runError}
            </div>
          )}
        </div>
      </div>

      {/* Center Stage & Comparison Canvas */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
        {/* Top Control Bar for Comparison */}
        <div className="min-h-12 border-b border-line bg-panel px-4 py-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 shrink-0">
          <div className="flex items-center gap-2 text-[13px] shrink-0 whitespace-nowrap">
            <span className="text-ink2 whitespace-nowrap">查看方式</span>
            <div className="flex bg-sunk p-0.5 rounded-lg border border-line/80 shrink-0">
              <button
                type="button"
                onClick={() => setCompareMode("steps")}
                title="一步步看这一页：找到了哪些字、认成什么、擦了哪里"
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "steps" ? "bg-panel shadow-xs text-main" : "text-ink2 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:flow" className="w-3.5 h-3.5 shrink-0" />
                逐步查看
              </button>
              <button
                type="button"
                onClick={() => setCompareMode("slider")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "slider" ? "bg-panel shadow-xs text-main" : "text-ink2 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:split-screen" className="w-3.5 h-3.5 shrink-0" />
                拉链对比
              </button>
              <button
                type="button"
                onClick={() => setCompareMode("split")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "split" ? "bg-panel shadow-xs text-main" : "text-ink2 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:column" className="w-3.5 h-3.5 shrink-0" />
                左右并排
              </button>
            </div>
          </div>

          {/* Compare Targets Dropdown */}
          {snapshots.length > 0 && (
            <div className="flex items-center gap-2 text-[13px] min-w-0 flex-wrap">
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="text-ink2">显示</span>
                <div className="w-[190px]">
                  <Select
                    size="sm"
                    aria-label="显示哪次结果"
                    value={activeSnapshotId || ""}
                    onChange={setActiveSnapshotId}
                    options={snapshots.map((s) => ({ value: s.id, label: s.label, hint: `${(s.totalDurationMs / 1000).toFixed(1)} 秒` }))}
                  />
                </div>
              </div>

              <div className={`flex items-center gap-1.5 whitespace-nowrap ${compareMode === "steps" ? "hidden" : ""}`}>
                <span className="text-ink2">对比</span>
                <div className="w-[190px]">
                  <Select
                    size="sm"
                    aria-label="和谁对比"
                    value={compareSnapshotId || "original"}
                    onChange={(next) => setCompareSnapshotId(next === "original" ? null : next)}
                    options={[
                      { value: "original", label: "原图" },
                      ...snapshots
                        .filter((s) => s.id !== activeSnapshotId)
                        .map((s) => ({ value: s.id, label: s.label, hint: `${(s.totalDurationMs / 1000).toFixed(1)} 秒` })),
                    ]}
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Main Canvas Viewport */}
        <div className="flex-1 min-h-0 overflow-hidden p-4 flex items-center justify-center bg-sunk/70 relative">
          {!sourcePreviewUrl ? (
            <div className="text-center text-ink2 space-y-2">
              <Icon icon="carbon:image" className="w-12 h-12 mx-auto text-ink2" />
              <p className="text-[13px]">请在左侧选择或拖入一张漫画测试图</p>
            </div>
          ) : !activeSnapshot ? (
            /* Only original loaded, waiting for first trial */
            <div className="max-h-full max-w-full flex flex-col items-center justify-center gap-2.5">
              <div className="relative shadow-lg rounded-lg overflow-hidden border border-line bg-panel">
                <img
                  src={sourcePreviewUrl}
                  alt="Original"
                  className="max-h-[calc(100vh-245px)] max-w-full object-contain block select-none"
                />
              </div>
              <p className="text-[13px] text-ink shrink-0">原图已加载，点击左侧「试跑这一页」开始评测</p>
            </div>
          ) : compareMode === "steps" ? (
            <StepViewer
              key={activeSnapshot.id}
              sourceUrl={activeSnapshot.sourceUrl}
              resultUrl={activeSnapshot.resultUrl}
              steps={activeSnapshot.steps}
              phaseBreakdown={activeSnapshot.phaseBreakdown}
              onExplain={onExplain}
            />
          ) : compareMode === "slider" ? (
            /* Slider / Curtain Mode */
            <div
              className="relative shadow-2xl rounded-lg overflow-hidden border border-line bg-panel select-none"
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
                setSliderPosition((x / rect.width) * 100);
              }}
            >
              {/* Background Layer: Active Snapshot Result */}
              <img
                src={activeSnapshot.resultUrl}
                alt="Tuned Result"
                className="max-h-[calc(100vh-295px)] max-w-full object-contain block pointer-events-none"
              />

              {/* Foreground Layer: Compare Target (Original or Other Snapshot) */}
              <div
                className="absolute inset-0 overflow-hidden"
                style={{ width: `${sliderPosition}%` }}
              >
                <img
                  src={compareSnapshot ? compareSnapshot.resultUrl : sourcePreviewUrl}
                  alt="Compare Target"
                  className="h-full w-auto max-w-none block pointer-events-none"
                />
              </div>

              {/* Slider Divider Line */}
              <div
                className="absolute top-0 bottom-0 w-0.5 bg-panel shadow-[0_0_8px_rgba(0,0,0,0.6)] cursor-ew-resize pointer-events-none"
                style={{ left: `${sliderPosition}%` }}
              >
                <div className="w-7 h-7 -ml-3.5 top-1/2 -translate-y-1/2 absolute bg-panel text-ink rounded-full shadow-lg border border-line flex items-center justify-center text-[13px] font-bold">
                  <Icon icon="carbon:arrows-horizontal" className="w-4 h-4" />
                </div>
              </div>

              {/* Badges */}
              <div className="absolute top-2.5 left-2.5 px-2 py-1 bg-black/70 backdrop-blur-xs text-white text-xs font-medium rounded-md">
                {compareSnapshot ? compareSnapshot.label : "原始原图"}
              </div>
              <div className="absolute top-2.5 right-2.5 px-2 py-1 bg-main/90 backdrop-blur-xs text-on-main text-xs font-medium rounded-md">
                {activeSnapshot.label} ({activeSnapshot.totalDurationMs}ms)
              </div>
            </div>
          ) : (
            /* Side-by-Side Dual View */
            <div className="flex gap-4 max-h-full max-w-full items-center justify-center">
              <div className="flex flex-col items-center gap-1.5 min-w-0">
                <span className="text-[13px] font-semibold text-ink shrink-0">
                  {compareSnapshot ? compareSnapshot.label : "原始原图"}
                </span>
                <div className="relative shadow-md rounded-lg overflow-hidden border border-line bg-panel">
                  <img
                    src={compareSnapshot ? compareSnapshot.resultUrl : sourcePreviewUrl}
                    alt="Compare Base"
                    className="max-h-[calc(100vh-320px)] max-w-full object-contain block"
                  />
                </div>
              </div>

              <div className="flex flex-col items-center gap-1.5 min-w-0">
                <span className="text-[13px] font-semibold text-main shrink-0">
                  {activeSnapshot.label} ({activeSnapshot.totalDurationMs}ms)
                </span>
                <div className="relative shadow-md rounded-lg overflow-hidden border border-main bg-panel">
                  <img
                    src={activeSnapshot.resultUrl}
                    alt="Active Snapshot"
                    className="max-h-[calc(100vh-320px)] max-w-full object-contain block"
                  />
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Bottom Phase Breakdown Strip */}
        {activeSnapshot && (
          <div className="min-h-[84px] border-t border-line bg-panel px-5 py-2.5 flex flex-col justify-center shrink-0">
            <div className="flex items-center justify-between gap-3 text-[13px] font-medium text-ink mb-1.5">
              <span className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
                <span className="w-2 h-2 rounded-full bg-main" />
                <strong>{activeSnapshot.label}</strong> 耗时拆解:
                <span className="font-mono text-main font-bold ml-1">
                  {activeSnapshot.totalDurationMs} ms ({(activeSnapshot.totalDurationMs / 1000).toFixed(2)}s)
                </span>
              </span>
              <span className="text-xs text-ink truncate" title={activeSnapshot.configSummary}>
                {activeSnapshot.configSummary}
              </span>
            </div>
            <PhaseTimingBar
              phaseBreakdown={activeSnapshot.phaseBreakdown}
              totalDurationMs={activeSnapshot.totalDurationMs}
              showLegend={true}
            />
          </div>
        )}
      </div>

      {/* Right Session Snapshots History */}
      <div className="w-72 border-l border-line bg-panel flex flex-col shrink-0">
        <div className="flex items-center justify-between border-b border-line px-4 py-3.5">
          <div className="text-[13px] font-bold text-ink">
            试跑记录{snapshots.length > 0 && <span className="ml-1 font-normal text-ink2">{snapshots.length}</span>}
          </div>
          {snapshots.length > 0 && (
            <button
              type="button"
              onClick={() => setSnapshots([])}
              className="text-xs text-ink hover:text-accent-ink transition"
            >
              清空
            </button>
          )}
        </div>

        <div className="p-3 overflow-y-auto space-y-2.5 flex-1">
          {snapshots.length === 0 ? (
            <div className="px-2 py-6 text-[13px] leading-relaxed text-ink2">
              每跑一次，这里会多一条记录：用了什么参数、花了多久、每一步各占多少时间。点一条就能在中间查看，也可以拿两次结果互相对比。记录只保留到关闭应用。
            </div>
          ) : (
            snapshots.map((snap) => {
              const isSelected = snap.id === activeSnapshotId;
              return (
                <div
                  key={snap.id}
                  onClick={() => setActiveSnapshotId(snap.id)}
                  className={`p-3 rounded-xl border transition cursor-pointer flex flex-col gap-1.5 ${
                    isSelected
                      ? "border-main bg-main-soft/40 shadow-xs ring-1 ring-main"
                      : "border-line hover:border-line bg-panel"
                  }`}
                >
                  <div className="flex items-center justify-between text-[13px]">
                    <span className="font-bold text-ink truncate">{snap.label}</span>
                    <span className="font-mono text-xs font-semibold text-main">
                      {snap.totalDurationMs}ms
                    </span>
                  </div>

                  <div className="text-xs text-ink truncate">{snap.configSummary}</div>

                  <PhaseTimingBar
                    phaseBreakdown={snap.phaseBreakdown}
                    totalDurationMs={snap.totalDurationMs}
                    showLegend={false}
                  />
                </div>
              );
            })
          )}
        </div>

        {/* Keep a trial's parameters as a preset for any project */}
        {activeSnapshot && (
          <form
            className="p-3 bg-sunk border-t border-line space-y-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              const name = presetName.trim();
              if (!name) return;
              addUserPreset(
                name,
                {
                  ...currentSettings,
                  translator: trialTranslator,
                  llmModel: trialModel,
                  inpainter,
                  maskDilationOffset,
                  renderTextDirection,
                  activeKeyProfileId: undefined,
                },
                "来自调参实验室"
              );
              setPresetName("");
              setPresetNotice(`已保存预设「${name}」，在「翻译参数」顶部的预设里选用。`);
            }}
          >
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="预设名称，如：热血漫 · LaMa +20"
                className="flex-1 min-w-0 rounded-lg border border-line bg-panel px-2 py-1.5 text-[13px] text-ink focus:outline-hidden focus:ring-1 focus:ring-main"
              />
              <button
                type="submit"
                disabled={!presetName.trim()}
                className="shrink-0 px-3 py-1.5 bg-main hover:bg-main/90 disabled:opacity-50 text-on-main rounded-lg text-[13px] font-semibold shadow-xs transition flex items-center gap-1"
              >
                <Icon icon="carbon:bookmark-add" className="w-3.5 h-3.5" />
                存为预设
              </button>
            </div>
            <p className="text-[11px] text-ink2 leading-relaxed">
              {presetNotice ?? "试跑参数只在实验室内生效。存为预设后，在「翻译参数」顶部的预设里选用。"}
            </p>
          </form>
        )}
      </div>
    </div>
  );
};
