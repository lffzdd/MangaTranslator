import React, { useState, useEffect, useRef, useMemo } from "react";
import { Icon } from "@iconify/react";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type { ComicProject, ProjectVolume, QueuedFile, CredentialBinding, TranslatorKey } from "@/types";
import { createTranslationJob, streamJobEvents, fetchPageBlob, uploadPage, removePage, type ReadyBackend } from "@/api/client";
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
}

interface SinglePageLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
}

export const SinglePageLab: React.FC<SinglePageLabProps> = ({
  backend,
  projects,
  activeProjectId,
}) => {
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
  const [compareMode, setCompareMode] = useState<"split" | "slider">("slider");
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
  const handleDrop = (e: React.DragEvent<HTMLDivElement>) => {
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

      // 5. Create new snapshot
      const snapshotNumber = snapshots.length + 1;
      const newSnapshot: Snapshot = {
        id: `snap-${Date.now()}`,
        createdAt: Date.now(),
        label: `快照 #${snapshotNumber} (${trialTranslator})`,
        configSummary: `${trialTranslator}${trialModel ? ` · ${trialModel}` : ""} | ${inpainter} | 掩码: ${maskDilationOffset > 0 ? `+${maskDilationOffset}` : maskDilationOffset}`,
        totalDurationMs: durationMs,
        phaseBreakdown: phaseBreakdown,
        resultBlob,
        resultUrl,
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
    <div className="flex-1 flex overflow-hidden bg-slate-50 select-none">
      {/* Left Control & Tuning Panel */}
      <div className="w-80 border-r border-slate-200 bg-white flex flex-col shrink-0 overflow-hidden">
        <div className="p-4 border-b border-slate-200/80 bg-slate-50/60 shrink-0">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
            <Icon icon="carbon:color-palette" className="w-4 h-4 text-indigo-600" />
            单页质感精调试验
          </h2>
          <p className="text-xs text-slate-600 mt-0.5">微调参数并试跑，即时比对前后画面与耗时</p>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
        {/* Source Image Selector */}
        <div className="p-3.5 border-b border-slate-200/80 space-y-2.5">
          <div className="text-xs font-semibold text-slate-700">1. 测试图片源</div>

          {projects.length > 0 && (
            <div className="space-y-1.5">
              <label className="text-[11px] text-slate-600 font-medium">从已有项目中选取：</label>
              <select
                value={selectedProjectId}
                onChange={(e) => setSelectedProjectId(e.target.value)}
                aria-label="选择项目"
                className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
              >
                {projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.title} ({p.pageCount || 0} 页)
                  </option>
                ))}
              </select>

              {projectVolumes.length > 1 && (
                <select
                  value={selectedVolumeId}
                  onChange={(e) => setSelectedVolumeId(e.target.value)}
                  aria-label="选择分卷"
                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
                >
                  {projectVolumes.map((vol, idx) => (
                    <option key={vol.id} value={vol.id}>
                      {volumeLabel(vol.name, idx)}: {vol.name} ({vol.pageCount} 页)
                    </option>
                  ))}
                </select>
              )}

              {isLoadingPages ? (
                <div className="text-[11px] text-slate-500 px-1 py-1">正在加载页面列表…</div>
              ) : projectPages.length > 0 ? (
                <select
                  value={selectedPageId}
                  onChange={(e) => handlePickProjectPage(e.target.value)}
                  aria-label="选择测试画页"
                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
                >
                  {projectPages.map((p, idx) => (
                    <option key={p.id} value={p.id}>
                      第 {idx + 1} 页: {p.file.name}
                    </option>
                  ))}
                </select>
              ) : (
                <div className="text-[11px] text-slate-400 px-1 py-0.5">当前项目/分卷暂无图片页</div>
              )}
            </div>
          )}

          {/* Drag and Drop Zone */}
          <div
            onDragOver={(e) => e.preventDefault()}
            onDrop={handleDrop}
            className="border-2 border-dashed border-slate-300 hover:border-indigo-400 rounded-xl p-3 text-center transition cursor-pointer bg-slate-50/50 hover:bg-indigo-50/20 relative"
          >
            <input
              type="file"
              accept="image/*"
              onChange={handleFileInput}
              className="absolute inset-0 opacity-0 cursor-pointer"
            />
            <Icon icon="carbon:cloud-upload" className="w-5 h-5 mx-auto text-slate-400 mb-1" />
            <div className="text-xs text-slate-600">
              {sourceFile ? (
                <span className="font-semibold text-indigo-700 truncate block">{sourceFileName}</span>
              ) : (
                <span>拖拽或点击上传本地单张测试图</span>
              )}
            </div>
          </div>
        </div>

        {/* Rapid Tuning Knobs */}
        <div className="p-3.5 space-y-2.5">
          <div className="text-xs font-semibold text-slate-700 flex items-center justify-between">
            <span>2. 本次试跑参数微调</span>
            <span className="text-[11px] text-slate-600 font-normal">即时生效</span>
          </div>

          {/* Translator Selector (trial-scoped) */}
          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1">翻译引擎（仅本次试跑）：</label>
            <select
              value={trialTranslator}
              disabled={pipelineMode !== "translate"}
              onChange={(e) => {
                const next = e.target.value as TranslatorKey;
                setTrialTranslator(next);
                // A key and a model name both belong to one provider.
                setTrialCredential(null);
                setTrialModel((current) =>
                  getAvailableModels(next).models.includes(current) ? current : ""
                );
              }}
              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 disabled:opacity-60"
            >
              {cloudTranslators.map((key) => (
                <option
                  key={key}
                  value={key}
                  disabled={unsupportedCredentialTranslators.includes(key)}
                >
                  {getTranslatorLabel(key)}
                  {unsupportedCredentialTranslators.includes(key) ? "（桌面版无凭据托管）" : ""}
                </option>
              ))}
              <option value="offline">{getTranslatorLabel("offline")}</option>
              <option value="none">{getTranslatorLabel("none")}</option>
            </select>
            {pipelineMode !== "translate" ? (
              <p className="text-[10px] text-amber-700 mt-1">
                当前全局流水线模式为 {pipelineMode}，试跑不会调用翻译引擎，引擎与 Key 选择仅在 translate 模式下生效。
              </p>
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
            <div>
              <label className="text-[11px] text-slate-600 font-medium block mb-1">模型（仅本次试跑）：</label>
              <select
                value={trialModel}
                onChange={(e) => setTrialModel(e.target.value)}
                className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
              >
                <option value="">使用引擎默认模型</option>
                {trialModels.map((model) => (
                  <option key={model} value={model}>
                    {model}
                  </option>
                ))}
              </select>
            </div>
          ) : null}

          {/* Inpainter & Mask */}
          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1">修图模型 (Inpainter)：</label>
            <select
              value={inpainter}
              onChange={(e) => setInpainter(e.target.value)}
              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
            >
              <option value="lama_mpe">LaMa MPE (推荐二次元)</option>
              <option value="lama_large">LaMa Large (高精细)</option>
              <option value="none">不消除 (保留原字)</option>
            </select>
          </div>

          {/* Mask Dilation Slider */}
          <div>
            <div className="flex justify-between text-[11px] text-slate-600 font-medium mb-1">
              <span>掩码边缘扩张 (Dilation)：</span>
              <span className="font-mono text-indigo-600">{maskDilationOffset > 0 ? `+${maskDilationOffset}` : maskDilationOffset} px</span>
            </div>
            <input
              type="range"
              min="0"
              max="60"
              step="1"
              value={maskDilationOffset}
              onChange={(e) => setMaskDilationOffset(parseInt(e.target.value, 10))}
              className="w-full accent-indigo-600 h-1.5 bg-slate-200 rounded-lg cursor-pointer"
            />
            <div className="flex justify-between text-[10px] text-slate-600 mt-0.5">
              <span>收缩 (保留线稿)</span>
              <span>扩张 (防黑边残留)</span>
            </div>
          </div>

          {/* Direction */}
          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1">排版方向：</label>
            <select
              value={renderTextDirection}
              onChange={(e) => setRenderTextDirection(e.target.value)}
              className="w-full text-xs px-2 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
            >
              <option value="auto">自动判定 (跟随气泡形态)</option>
              <option value="horizontal">强制横排 (现代漫画习惯)</option>
              <option value="vertical">强制竖排 (日漫复古传统)</option>
            </select>
          </div>
        </div>
        </div>

        {/* Bottom Run Action Button (pinned outside scroll container so it never covers controls) */}
        <div className="shrink-0 p-3.5 bg-slate-50 border-t border-slate-200/80 space-y-2">
          <button
            type="button"
            onClick={handleRunTrial}
            disabled={!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart}
            className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl shadow-xs transition flex items-center justify-center gap-1.5"
          >
            {isRunning ? (
              <>
                <Icon icon="carbon:progress-bar-round" className="w-4 h-4 animate-spin" />
                正在运行：{currentPhase || "流水线处理中"}…
              </>
            ) : (
              <>
                <Icon icon="carbon:flash-filled" className="w-4 h-4 text-amber-300" />
                立即试跑本页 (Run Trial)
              </>
            )}
          </button>

          {!trialReadiness.canStart && trialReadiness.blockedReason && (
            <div className="text-[11px] text-amber-700 bg-amber-50 p-2 rounded-lg border border-amber-200/80">
              {trialReadiness.blockedReason}
            </div>
          )}

          {runError && (
            <div className="text-[11px] text-rose-600 bg-rose-50 p-2 rounded-lg border border-rose-200/80">
              试跑失败: {runError}
            </div>
          )}
        </div>
      </div>

      {/* Center Stage & Comparison Canvas */}
      <div className="flex-1 min-w-0 min-h-0 flex flex-col overflow-hidden">
        {/* Top Control Bar for Comparison */}
        <div className="min-h-12 border-b border-slate-200 bg-white px-4 py-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 shrink-0">
          <div className="flex items-center gap-2 text-xs shrink-0 whitespace-nowrap">
            <span className="font-semibold text-slate-800 whitespace-nowrap">比对模式：</span>
            <div className="flex bg-slate-100 p-0.5 rounded-lg border border-slate-200/80 shrink-0">
              <button
                type="button"
                onClick={() => setCompareMode("slider")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "slider" ? "bg-white shadow-xs text-indigo-700" : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon icon="carbon:split-screen" className="w-3.5 h-3.5 shrink-0" />
                拉链对比
              </button>
              <button
                type="button"
                onClick={() => setCompareMode("split")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "split" ? "bg-white shadow-xs text-indigo-700" : "text-slate-600 hover:text-slate-900"
                }`}
              >
                <Icon icon="carbon:column" className="w-3.5 h-3.5 shrink-0" />
                左右并排
              </button>
            </div>
          </div>

          {/* Compare Targets Dropdown */}
          {snapshots.length > 0 && (
            <div className="flex items-center gap-2 text-xs min-w-0 flex-wrap">
              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="text-slate-600">视图：</span>
                <select
                  value={activeSnapshotId || ""}
                  onChange={(e) => setActiveSnapshotId(e.target.value)}
                  className="max-w-[155px] truncate text-xs px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-800 font-medium"
                >
                  {snapshots.map((s) => (
                    <option key={s.id} value={s.id}>
                      {s.label} ({s.totalDurationMs}ms)
                    </option>
                  ))}
                </select>
              </div>

              <div className="flex items-center gap-1.5 whitespace-nowrap">
                <span className="text-slate-600">基准：</span>
                <select
                  value={compareSnapshotId || "original"}
                  onChange={(e) => setCompareSnapshotId(e.target.value === "original" ? null : e.target.value)}
                  className="max-w-[155px] truncate text-xs px-2 py-1 rounded-lg border border-slate-200 bg-white text-slate-800 font-medium"
                >
                  <option value="original">原始原图 (Original)</option>
                  {snapshots
                    .filter((s) => s.id !== activeSnapshotId)
                    .map((s) => (
                      <option key={s.id} value={s.id}>
                        {s.label} ({s.totalDurationMs}ms)
                      </option>
                    ))}
                </select>
              </div>
            </div>
          )}
        </div>

        {/* Main Canvas Viewport */}
        <div className="flex-1 min-h-0 overflow-hidden p-4 flex items-center justify-center bg-slate-100/70 relative">
          {!sourcePreviewUrl ? (
            <div className="text-center text-slate-400 space-y-2">
              <Icon icon="carbon:image" className="w-12 h-12 mx-auto text-slate-300" />
              <p className="text-xs">请在左侧选择或拖入一张漫画测试图</p>
            </div>
          ) : !activeSnapshot ? (
            /* Only original loaded, waiting for first trial */
            <div className="max-h-full max-w-full flex flex-col items-center justify-center gap-2.5">
              <div className="relative shadow-lg rounded-lg overflow-hidden border border-slate-300 bg-white">
                <img
                  src={sourcePreviewUrl}
                  alt="Original"
                  className="max-h-[calc(100vh-245px)] max-w-full object-contain block select-none"
                />
              </div>
              <p className="text-xs text-slate-600 shrink-0">原图已加载，点击左侧「立即试跑本页」开始评测</p>
            </div>
          ) : compareMode === "slider" ? (
            /* Slider / Curtain Mode */
            <div
              className="relative shadow-2xl rounded-lg overflow-hidden border border-slate-300 bg-white select-none"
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
                className="absolute top-0 bottom-0 w-0.5 bg-white shadow-[0_0_8px_rgba(0,0,0,0.6)] cursor-ew-resize pointer-events-none"
                style={{ left: `${sliderPosition}%` }}
              >
                <div className="w-7 h-7 -ml-3.5 top-1/2 -translate-y-1/2 absolute bg-white text-slate-700 rounded-full shadow-lg border border-slate-300 flex items-center justify-center text-xs font-bold">
                  <Icon icon="carbon:arrows-horizontal" className="w-4 h-4" />
                </div>
              </div>

              {/* Badges */}
              <div className="absolute top-2.5 left-2.5 px-2 py-1 bg-slate-900/75 backdrop-blur-xs text-white text-[11px] font-medium rounded-md">
                {compareSnapshot ? compareSnapshot.label : "原始原图"}
              </div>
              <div className="absolute top-2.5 right-2.5 px-2 py-1 bg-indigo-700/80 backdrop-blur-xs text-white text-[11px] font-medium rounded-md">
                {activeSnapshot.label} ({activeSnapshot.totalDurationMs}ms)
              </div>
            </div>
          ) : (
            /* Side-by-Side Dual View */
            <div className="flex gap-4 max-h-full max-w-full items-center justify-center">
              <div className="flex flex-col items-center gap-1.5 min-w-0">
                <span className="text-xs font-semibold text-slate-600 shrink-0">
                  {compareSnapshot ? compareSnapshot.label : "原始原图"}
                </span>
                <div className="relative shadow-md rounded-lg overflow-hidden border border-slate-300 bg-white">
                  <img
                    src={compareSnapshot ? compareSnapshot.resultUrl : sourcePreviewUrl}
                    alt="Compare Base"
                    className="max-h-[calc(100vh-320px)] max-w-full object-contain block"
                  />
                </div>
              </div>

              <div className="flex flex-col items-center gap-1.5 min-w-0">
                <span className="text-xs font-semibold text-indigo-700 shrink-0">
                  {activeSnapshot.label} ({activeSnapshot.totalDurationMs}ms)
                </span>
                <div className="relative shadow-md rounded-lg overflow-hidden border border-indigo-300 bg-white">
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
          <div className="min-h-[84px] border-t border-slate-200 bg-white px-5 py-2.5 flex flex-col justify-center shrink-0">
            <div className="flex items-center justify-between gap-3 text-xs font-medium text-slate-700 mb-1.5">
              <span className="flex items-center gap-1.5 shrink-0 whitespace-nowrap">
                <span className="w-2 h-2 rounded-full bg-indigo-600" />
                <strong>{activeSnapshot.label}</strong> 耗时拆解:
                <span className="font-mono text-indigo-700 font-bold ml-1">
                  {activeSnapshot.totalDurationMs} ms ({(activeSnapshot.totalDurationMs / 1000).toFixed(2)}s)
                </span>
              </span>
              <span className="text-[11px] text-slate-600 truncate" title={activeSnapshot.configSummary}>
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
      <div className="w-72 border-l border-slate-200 bg-white flex flex-col shrink-0">
        <div className="p-3.5 border-b border-slate-200/80 bg-slate-50 flex items-center justify-between">
          <div className="flex items-center gap-1.5 text-xs font-bold text-slate-800">
            <Icon icon="carbon:time" className="w-4 h-4 text-slate-500" />
            本次试跑快照 ({snapshots.length})
          </div>
          {snapshots.length > 0 && (
            <button
              type="button"
              onClick={() => setSnapshots([])}
              className="text-[11px] text-slate-600 hover:text-rose-600 transition"
            >
              清空
            </button>
          )}
        </div>

        <div className="p-3 overflow-y-auto space-y-2.5 flex-1">
          {snapshots.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-400">暂无试跑历史快照</div>
          ) : (
            snapshots.map((snap) => {
              const isSelected = snap.id === activeSnapshotId;
              return (
                <div
                  key={snap.id}
                  onClick={() => setActiveSnapshotId(snap.id)}
                  className={`p-3 rounded-xl border transition cursor-pointer flex flex-col gap-1.5 ${
                    isSelected
                      ? "border-indigo-500 bg-indigo-50/40 shadow-xs ring-1 ring-indigo-500"
                      : "border-slate-200 hover:border-slate-300 bg-white"
                  }`}
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-slate-800 truncate">{snap.label}</span>
                    <span className="font-mono text-[11px] font-semibold text-indigo-600">
                      {snap.totalDurationMs}ms
                    </span>
                  </div>

                  <div className="text-[11px] text-slate-600 truncate">{snap.configSummary}</div>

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
            className="p-3 bg-slate-50 border-t border-slate-200 space-y-1.5"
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
              setPresetNotice(`已保存预设「${name}」，可在项目的参数面板中选用。`);
            }}
          >
            <div className="flex items-center gap-1.5">
              <input
                type="text"
                value={presetName}
                onChange={(e) => setPresetName(e.target.value)}
                placeholder="预设名称，如：热血漫 · LaMa +20"
                className="flex-1 min-w-0 rounded-lg border border-slate-300 bg-white px-2 py-1.5 text-xs text-slate-800 focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
              />
              <button
                type="submit"
                disabled={!presetName.trim()}
                className="shrink-0 px-3 py-1.5 bg-slate-800 hover:bg-slate-900 disabled:opacity-50 text-white rounded-lg text-xs font-semibold shadow-xs transition flex items-center gap-1"
              >
                <Icon icon="carbon:bookmark-add" className="w-3.5 h-3.5" />
                存为预设
              </button>
            </div>
            <p className="text-[10px] text-slate-500 leading-relaxed">
              {presetNotice ?? "试跑参数只在实验室内生效。存为预设后，在项目参数面板顶部的预设列表里选用。"}
            </p>
          </form>
        )}
      </div>
    </div>
  );
};
