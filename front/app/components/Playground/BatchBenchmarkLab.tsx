import React, { useState, useEffect, useRef, useMemo } from "react";
import { Icon } from "@iconify/react";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { AIDiagnosisModal, type AIDiagnosisResult } from "./AIDiagnosisModal";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type { ComicProject, ProjectVolume, QueuedFile, CredentialBinding, TranslatorKey } from "@/types";
import { createTranslationJob, streamJobEvents, commandJob, cloneLabPages, removePage, type ReadyBackend } from "@/api/client";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels } from "@/utils/modelService";
import { cloudTranslators, getTranslatorLabel, needsManagedKey, unsupportedCredentialTranslators } from "@/config";
import { loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";
import { DEFAULT_BATCH_SIZE, DEFAULT_CONCURRENCY, MAX_CONCURRENCY, MIN_PIPELINE_VALUE, RECOMMENDED_CONCURRENCY, derivePipelineLimits } from "@/utils/pipelineLimits";

const PIPELINE_PHASE_LABELS: Record<string, string> = {
  running: "等待调度",
  decode: "加载模型 / 解码首批页面",
  preprocessing: "预处理",
  detection: "文本检测",
  ocr: "文字识别",
  text_merge: "文本合并",
  translation: "云端翻译",
  mask: "掩码生成",
  inpainting: "图像修复",
  rendering: "排版嵌字",
};

interface BatchBenchmarkLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  onApplySettingsToProject?: (projectId: string) => void;
}

export const BatchBenchmarkLab: React.FC<BatchBenchmarkLabProps> = ({
  backend,
  projects,
  activeProjectId,
  onApplySettingsToProject,
}) => {
  const {
    maxConcurrency,
    setMaxConcurrency,
    vramProfile,
    setVramProfile,
    batchSize,
    translator,
    llmModel,
    pipelineMode,
    buildTranslationConfig,
    activeKeyProfileId,
  } = useSettings();

  // Benchmark-scoped engine, model and credential: a benchmark must not rewrite
  // the workspace's key binding, and its numbers must be attributable to the
  // engine that was actually selected here.
  const [trialTranslator, setTrialTranslator] = useState<TranslatorKey>(translator);
  const [trialModel, setTrialModel] = useState<string>(llmModel);
  const [trialCredential, setTrialCredential] = useState<CredentialBinding | null>(null);

  const trialModels = useMemo(() => getAvailableModels(trialTranslator).models, [trialTranslator]);
  const trialCredentialHandle = credentialFor(trialCredential, trialTranslator);
  const trialReadiness = getTranslationReadiness(
    pipelineMode,
    trialTranslator,
    trialCredentialHandle,
    trialModel,
    { requireModel: false, locationLabel: "左侧参数" }
  );

  // Test Sample Selection (prefer first project with pages)
  const defaultProjectId =
    activeProjectId ||
    projects.find((p) => (p.pageCount || 0) > 0)?.id ||
    projects[0]?.id ||
    "";
  const [selectedProjectId, setSelectedProjectId] = useState<string>(defaultProjectId);
  const [projectVolumes, setProjectVolumes] = useState<ProjectVolume[]>([]);
  const [selectedVolumeId, setSelectedVolumeId] = useState<string>("");
  const [allPages, setAllPages] = useState<QueuedFile[]>([]);
  const [samplePreset, setSamplePreset] = useState<"5" | "20" | "50" | "100" | "all" | "custom">("20");
  const [customRange, setCustomRange] = useState<string>("1-20");

  // Auto-sync selected project when projects load or activeProjectId changes
  useEffect(() => {
    if (!selectedProjectId && defaultProjectId) {
      setSelectedProjectId(defaultProjectId);
    }
  }, [defaultProjectId, selectedProjectId]);

  // Running Benchmark State
  const [isRunning, setIsRunning] = useState(false);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [completedCount, setCompletedCount] = useState(0);
  const [failedCount, setFailedCount] = useState(0);
  const [startedCount, setStartedCount] = useState(0);
  const [activePhase, setActivePhase] = useState<string | null>(null);
  const [totalTargetCount, setTotalTargetCount] = useState(0);
  const [benchmarkStartTime, setBenchmarkStartTime] = useState<number | null>(null);
  const [benchmarkElapsedSec, setBenchmarkElapsedSec] = useState(0);

  // Live and final performance metrics
  const [phaseTotals, setPhaseTotals] = useState<Record<string, { totalMs: number; count: number }>>({});
  const [queueTotals, setQueueTotals] = useState<Record<string, { totalMs: number; count: number }>>({});
  const [pageDurations, setPageDurations] = useState<number[]>([]);
  const [benchmarkCompleted, setBenchmarkCompleted] = useState(false);

  // AI Diagnosis Modal State
  const [isDiagnosisOpen, setIsDiagnosisOpen] = useState(false);
  const [isDiagnosisLoading, setIsDiagnosisLoading] = useState(false);
  const [diagnosisResult, setDiagnosisResult] = useState<AIDiagnosisResult | null>(null);

  // System Hardware Info
  const [systemInfo, setSystemInfo] = useState<Record<string, unknown> | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const startedPageIdsRef = useRef<Set<string>>(new Set());
  const timerRef = useRef<number | null>(null);

  // Fetch System Info once backend is ready
  useEffect(() => {
    if (backend.status !== "ready") return;
    fetch(`${backend.baseUrl}/v1/system/info`, {
      headers: backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {},
    })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (data) setSystemInfo(data);
      })
      .catch((err) => console.warn("Failed to fetch system info:", err));
  }, [backend]);

  // Load volumes for selected project
  useEffect(() => {
    if (!selectedProjectId) {
      setProjectVolumes([]);
      setSelectedVolumeId("");
      setAllPages([]);
      return;
    }
    let cancelled = false;
    setSelectedVolumeId("");
    void loadVolumesByProjectDB(selectedProjectId).then((vols) => {
      if (cancelled) return;
      setProjectVolumes([...vols].sort((a, b) => a.order - b.order));
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  // Load metadata-only project pages (instant even on 1,700+ page multi-volume books)
  useEffect(() => {
    if (!selectedProjectId) return;
    let cancelled = false;
    void loadProjectPagesDB(selectedProjectId, selectedVolumeId || undefined, {
      includeThumbnails: false,
    }).then((pages) => {
      if (cancelled) return;
      const qFiles: QueuedFile[] = pages.map((p) => ({
        id: p.id,
        file: p.originalBlob instanceof File ? p.originalBlob : new File([p.originalBlob || ""], p.name),
        sourcePath: p.sourcePath,
        groupId: p.volumeId,
        pageIndex: p.pageIndex,
      }));
      setAllPages(qFiles);
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, selectedVolumeId]);

  // Timer ticker during running
  useEffect(() => {
    if (isRunning && benchmarkStartTime) {
      timerRef.current = window.setInterval(() => {
        setBenchmarkElapsedSec(Math.max(1, Math.floor((Date.now() - benchmarkStartTime) / 1000)));
      }, 500);
    } else if (timerRef.current) {
      clearInterval(timerRef.current);
      timerRef.current = null;
    }
    return () => {
      if (timerRef.current) clearInterval(timerRef.current);
    };
  }, [isRunning, benchmarkStartTime]);

  // Determine which pages to run based on preset
  const targetPages = useMemo(() => {
    if (allPages.length === 0) return [];
    if (samplePreset === "all") return allPages;
    if (samplePreset === "custom") {
      const parts = customRange.split("-").map((s) => parseInt(s.trim(), 10));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1])) {
        const start = Math.max(0, parts[0] - 1);
        const end = Math.min(allPages.length, parts[1]);
        return allPages.slice(start, end);
      }
      return allPages.slice(0, 20);
    }
    const count = parseInt(samplePreset, 10);
    return allPages.slice(0, count);
  }, [allPages, samplePreset, customRange]);

  // Compute average phase breakdown
  const avgPhaseBreakdown = useMemo(() => {
    const res: Record<string, number> = {};
    for (const [phase, data] of Object.entries(phaseTotals)) {
      if (data.count > 0) {
        res[phase] = Math.round(data.totalMs / data.count);
      }
    }
    return res;
  }, [phaseTotals]);

  const avgQueueMs = useMemo(() => {
    const entries = Object.values(queueTotals);
    const totalMs = entries.reduce((sum, entry) => sum + entry.totalMs, 0);
    const count = entries.reduce((sum, entry) => sum + entry.count, 0);
    return count > 0 ? totalMs / count : 0;
  }, [queueTotals]);

  // Compute overall PPM and avg latency
  const avgPageMs = useMemo(() => {
    if (pageDurations.length === 0) return 0;
    const sum = pageDurations.reduce((a, b) => a + b, 0);
    return Math.round(sum / pageDurations.length);
  }, [pageDurations]);

  const currentPpm = useMemo(() => {
    if (benchmarkElapsedSec <= 0 || completedCount <= 0) return 0;
    return Number(((completedCount / benchmarkElapsedSec) * 60).toFixed(1));
  }, [completedCount, benchmarkElapsedSec]);

  // Actual output pace (seconds per page): 60 / PPM
  const equivalentPaceSec = useMemo(() => {
    if (currentPpm <= 0) return 0;
    return Number((60 / currentPpm).toFixed(2));
  }, [currentPpm]);

  // Identify top bottleneck
  const topBottleneck = useMemo(() => {
    const entries = Object.entries(avgPhaseBreakdown);
    if (entries.length === 0) return null;
    entries.sort((a, b) => b[1] - a[1]);
    const total = entries.reduce((acc, curr) => acc + curr[1], 0) || 1;
    const [phase, ms] = entries[0];
    const pct = Math.round((ms / total) * 100);
    const names: Record<string, string> = {
      preprocessing: "预处理",
      detection: "文本检测",
      ocr: "文字识别",
      text_merge: "文本合并",
      translation: "云端/本地翻译",
      mask: "掩码生成",
      inpainting: "图像消除 (Inpainting)",
      rendering: "排版嵌字",
    };
    return {
      phase: names[phase] || phase,
      pct,
      ms,
    };
  }, [avgPhaseBreakdown]);

  const pipelineLimits = derivePipelineLimits({
    vramProfile,
    concurrency: maxConcurrency,
    batchSize: batchSize === DEFAULT_BATCH_SIZE ? undefined : batchSize,
  });

  // Start Benchmark
  const handleStartBenchmark = async () => {
    if (targetPages.length === 0 || isRunning || backend.status !== "ready" || !trialReadiness.canStart) return;
    setIsRunning(true);
    setBenchmarkCompleted(false);
    setCompletedCount(0);
    setFailedCount(0);
    setStartedCount(0);
    setActivePhase(null);
    startedPageIdsRef.current.clear();
    setTotalTargetCount(targetPages.length);
    setPhaseTotals({});
    setQueueTotals({});
    setPageDurations([]);
    setBenchmarkStartTime(Date.now());
    setBenchmarkElapsedSec(0);

    const readyBackend = backend as ReadyBackend;
    const controller = new AbortController();
    abortControllerRef.current = controller;
    let clonedPageIds: string[] = [];
    let jobId: string | null = null;

    try {
      const config = JSON.parse(
        buildTranslationConfig({ translator: trialTranslator, llmModel: trialModel })
      ) as Record<string, unknown>;
      clonedPageIds = await cloneLabPages(readyBackend, targetPages.map((p) => p.id));
      const job = await createTranslationJob(readyBackend, {
        projectId: null,
        pageIds: clonedPageIds,
        config,
        credentialHandle: trialCredentialHandle ?? undefined,
      });

      jobId = job.id;
      setActiveJobId(job.id);

      await streamJobEvents(
        readyBackend,
        job.id,
        (event) => {
          if (event.pageId && !["completed", "failed"].includes(event.phase)) {
            if (!startedPageIdsRef.current.has(event.pageId)) {
              startedPageIdsRef.current.add(event.pageId);
              setStartedCount(startedPageIdsRef.current.size);
            }
            if (PIPELINE_PHASE_LABELS[event.phase]) {
              setActivePhase(event.phase);
            }
          }
          if (event.phase === "completed" && event.pageId) {
            setCompletedCount((prev) => prev + 1);
            if (event.durationMs) {
              setPageDurations((prev) => [...prev, event.durationMs!]);
            }
            if (event.phaseBreakdown) {
              setPhaseTotals((prev) => {
                const next = { ...prev };
                for (const [ph, ms] of Object.entries(event.phaseBreakdown!)) {
                  const curr = next[ph] || { totalMs: 0, count: 0 };
                  next[ph] = { totalMs: curr.totalMs + ms, count: curr.count + 1 };
                }
                return next;
              });
            }
            if (event.queueBreakdown) {
              setQueueTotals((prev) => {
                const next = { ...prev };
                for (const [ph, ms] of Object.entries(event.queueBreakdown!)) {
                  const curr = next[ph] || { totalMs: 0, count: 0 };
                  next[ph] = { totalMs: curr.totalMs + ms, count: curr.count + 1 };
                }
                return next;
              });
            }
          } else if (event.phase === "failed" && event.pageId) {
            setFailedCount((prev) => prev + 1);
          }
        },
        controller.signal
      );

      setBenchmarkCompleted(true);
    } catch (err: unknown) {
      console.error("Benchmark stopped or failed:", err);
    } finally {
      if (jobId) {
        try {
          await commandJob(readyBackend, jobId, "cancel");
        } catch {
          // Already terminal or the engine went away during teardown.
        }
      }
      if (clonedPageIds.length > 0) {
        await Promise.all(clonedPageIds.map((id) => removePage(readyBackend, id).catch(() => {})));
      }
      setIsRunning(false);
      setActiveJobId(null);
    }
  };

  const handleStopBenchmark = () => {
    abortControllerRef.current?.abort();
  };

  // Request AI Diagnosis
  const handleRequestDiagnosis = async () => {
    if (backend.status !== "ready") return;
    setIsDiagnosisOpen(true);
    setIsDiagnosisLoading(true);

    const metrics = {
      totalPages: completedCount || targetPages.length,
      successPages: completedCount,
      failedPages: failedCount,
      avgPageDurationMs: avgPageMs,
      ppm: currentPpm,
      concurrency: pipelineLimits.concurrency,
      vramProfile,
      translator: trialTranslator,
      model: trialModel,
      phaseBreakdowns: avgPhaseBreakdown,
      systemInfo,
    };

    try {
      const res = await fetch(`${backend.baseUrl}/v1/benchmark/diagnose`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}),
        },
        body: JSON.stringify({
          metrics,
          credentialHandle: trialCredentialHandle ?? undefined,
          translator: trialTranslator,
        }),
      });

      if (res.ok) {
        const data = await res.json();
        setDiagnosisResult(data);
      } else {
        throw new Error(`HTTP ${res.status}`);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setDiagnosisResult({
        status: "error",
        provider: "heuristic",
        report: `获取诊断失败: ${msg}`,
        recommendedPatch: {},
      });
    } finally {
      setIsDiagnosisLoading(false);
    }
  };

  // Apply patch from AI suggestions
  const handleApplyDiagnosisPatch = (patch: Record<string, unknown>) => {
    if (typeof patch.maxConcurrency === "number") {
      setMaxConcurrency(patch.maxConcurrency);
    }
    if (typeof patch.vramProfile === "string" && (patch.vramProfile === "auto" || patch.vramProfile === "high" || patch.vramProfile === "low")) {
      setVramProfile(patch.vramProfile);
    }
    setIsDiagnosisOpen(false);
  };

  return (
    <div className="flex-1 flex overflow-hidden bg-slate-50 select-none">
      {/* Left Tuning & Setup Sidebar */}
      <div className="w-80 border-r border-slate-200 bg-white flex flex-col shrink-0 overflow-hidden">
        <div className="p-4 border-b border-slate-200/80 bg-slate-50/60 shrink-0">
          <h2 className="text-sm font-bold text-slate-900 flex items-center gap-1.5">
            <Icon icon="carbon:meter-alt" className="w-4 h-4 text-indigo-600" />
            批量并发与吞吐基准跑分
          </h2>
          <p className="text-xs text-slate-600 mt-0.5">测试多页（10~100+页）压力吞吐，摸清硬件极限</p>
        </div>

        <div className="flex-1 min-h-0 overflow-y-auto">
        {/* 1. Project & Scale Preset */}
        <div className="p-4 border-b border-slate-200/80 space-y-3">
          <div className="text-xs font-semibold text-slate-700">1. 评测样本集规模</div>

          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1">测试目标项目：</label>
            <select
              value={selectedProjectId}
              onChange={(e) => setSelectedProjectId(e.target.value)}
              disabled={isRunning}
              className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 focus:outline-hidden"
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
                disabled={isRunning}
                aria-label="限定分卷样本"
                className="w-full mt-1.5 text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 focus:outline-hidden"
              >
                <option value="">全书合并 ({projects.find((p) => p.id === selectedProjectId)?.pageCount || 0} 页)</option>
                {projectVolumes.map((vol, idx) => (
                  <option key={vol.id} value={vol.id}>
                    卷 {idx + 1}: {vol.name} ({vol.pageCount} 页)
                  </option>
                ))}
              </select>
            )}
          </div>

          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1.5">
              测试页数跨度（共 {allPages.length} 页）：
            </label>
            <div className="grid grid-cols-3 gap-1.5 text-xs">
              {(["5", "20", "50", "100", "all"] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setSamplePreset(preset)}
                  className={`py-1.5 px-2 rounded-lg font-medium border text-center transition ${
                    samplePreset === preset
                      ? "bg-indigo-50 border-indigo-500 text-indigo-700 font-bold"
                      : "border-slate-200 hover:bg-slate-50 text-slate-700"
                  }`}
                >
                  {preset === "all" ? "全卷" : `前 ${preset} 页`}
                </button>
              ))}
              <button
                type="button"
                disabled={isRunning}
                onClick={() => setSamplePreset("custom")}
                className={`py-1.5 px-2 rounded-lg font-medium border text-center transition ${
                  samplePreset === "custom"
                    ? "bg-indigo-50 border-indigo-500 text-indigo-700 font-bold"
                    : "border-slate-200 hover:bg-slate-50 text-slate-700"
                }`}
              >
                自定义
              </button>
            </div>

            {samplePreset === "custom" && (
              <div className="mt-2">
                <input
                  type="text"
                  placeholder="例如: 1-50"
                  value={customRange}
                  onChange={(e) => setCustomRange(e.target.value)}
                  disabled={isRunning}
                  className="w-full text-xs px-2.5 py-1 rounded-lg border border-slate-200 bg-white"
                />
              </div>
            )}
          </div>
        </div>

        {/* 2. Hardware & Concurrency Settings */}
        <div className="p-4 space-y-4">
          <div className="text-xs font-semibold text-slate-700">2. 并发与显存配置</div>

          {/* Concurrency Selector */}
          <div>
            <div className="flex justify-between text-[11px] text-slate-600 font-medium mb-1.5">
              <span>流水线并发度 (Concurrency)：</span>
              <span className="font-mono font-bold text-indigo-600">
                {vramProfile === "low" ? (
                  <>
                    1 个并发
                    <span className="ml-1 text-[10px] text-amber-700 font-sans font-medium">(低显存锁定)</span>
                  </>
                ) : (
                  <>
                    {maxConcurrency} 个并发
                    {maxConcurrency === RECOMMENDED_CONCURRENCY && <span className="ml-1 text-[10px] text-amber-600 font-sans font-medium">(推荐)</span>}
                    {maxConcurrency === MAX_CONCURRENCY && <span className="ml-1 text-[10px] text-purple-600 font-sans font-medium">(极速)</span>}
                  </>
                )}
              </span>
            </div>
            <input
              type="range"
              min={MIN_PIPELINE_VALUE}
              max={MAX_CONCURRENCY}
              step={1}
              disabled={isRunning || vramProfile === "low"}
              value={vramProfile === "low" ? 1 : maxConcurrency}
              onChange={(e) => setMaxConcurrency(parseInt(e.target.value, 10))}
              className="w-full accent-indigo-600 h-1.5 bg-slate-200 rounded-lg cursor-pointer disabled:opacity-50 disabled:cursor-not-allowed"
            />
            <div className="flex justify-between text-[10px] text-slate-400 mt-0.5 font-mono">
              <span>{MIN_PIPELINE_VALUE} (串行)</span>
              <span>{DEFAULT_CONCURRENCY} (默认)</span>
              <span className="text-indigo-600 font-semibold">{RECOMMENDED_CONCURRENCY} (推荐)</span>
              <span>{MAX_CONCURRENCY} (极速)</span>
            </div>
            <p className="text-[10px] text-slate-600 mt-1.5">
              翻译并发 {pipelineLimits.concurrency}，在途窗口 {pipelineLimits.inFlight} 页，GPU 批 {pipelineLimits.batchSize}。提高并发主要用于重叠云端翻译等待；在途页会同时持有全分辨率图像拷贝。
            </p>
          </div>

          {/* VRAM Profile */}
          <div>
            <label className="text-[11px] text-slate-600 font-medium block mb-1">显存模式 (VRAM Profile)：</label>
            <select
              value={vramProfile}
              onChange={(e) => setVramProfile(e.target.value as typeof vramProfile)}
              disabled={isRunning}
              className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
            >
              <option value="auto">Auto (正常模式 / 充分利用缓存)</option>
              <option value="high">High (极速并发 / 不限制 GPU 批处理)</option>
              <option value="low">Low (低显存模式 / 每页主动清空显存)</option>
            </select>
          </div>

          {/* Trial-scoped engine, model and credential */}
          <div className="space-y-3 pt-1 border-t border-slate-200/80">
            <div className="text-xs font-semibold text-slate-700 pt-2">3. 跑分所用翻译引擎</div>

            <div>
              <label className="text-[11px] text-slate-600 font-medium block mb-1">翻译引擎（仅本次跑分）：</label>
              <select
                value={trialTranslator}
                disabled={isRunning || pipelineMode !== "translate"}
                onChange={(e) => {
                  const next = e.target.value as TranslatorKey;
                  setTrialTranslator(next);
                  setTrialCredential(null);
                  setTrialModel((current) =>
                    getAvailableModels(next).models.includes(current) ? current : ""
                  );
                }}
                className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800 disabled:opacity-60"
              >
                {cloudTranslators.map((key) => (
                  <option key={key} value={key} disabled={unsupportedCredentialTranslators.includes(key)}>
                    {getTranslatorLabel(key)}
                    {unsupportedCredentialTranslators.includes(key) ? "（桌面版无凭据托管）" : ""}
                  </option>
                ))}
                <option value="offline">{getTranslatorLabel("offline")}</option>
                <option value="none">{getTranslatorLabel("none")}</option>
              </select>
              {pipelineMode !== "translate" ? (
                <p className="text-[10px] text-amber-700 mt-1">
                  当前全局流水线模式为 {pipelineMode}，跑分不会调用翻译引擎，引擎与 Key 选择仅在 translate 模式下生效。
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
                <label className="text-[11px] text-slate-600 font-medium block mb-1">模型（仅本次跑分）：</label>
                <select
                  value={trialModel}
                  disabled={isRunning}
                  onChange={(e) => setTrialModel(e.target.value)}
                  className="w-full text-xs px-2.5 py-1.5 rounded-lg border border-slate-200 bg-white text-slate-800"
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
          </div>

          {/* System Hardware Detection Info Card */}
          {systemInfo && (
            <div className="p-3 bg-slate-50 rounded-xl border border-slate-200 text-xs space-y-1 text-slate-600 font-mono">
              <div className="font-sans font-bold text-slate-800 flex items-center gap-1">
                <Icon icon="carbon:chip" className="w-3.5 h-3.5 text-indigo-600" />
                检测到的本地硬件：
              </div>
              <div className="text-[11px]">
                • GPU: {String(systemInfo.cudaDeviceName || "纯 CPU 模式")}
              </div>
              {systemInfo.vramTotalFormatted ? (
                <div className="text-[11px]">• 显存: {String(systemInfo.vramTotalFormatted)}</div>
              ) : null}
              <div className="text-[11px]">
                • CUDA: {systemInfo.cudaAvailable ? "已启用 (加速)" : "不可用"}
              </div>
            </div>
          )}
        </div>
        </div>

        {/* Start / Stop Benchmark Action (pinned outside scroll container) */}
        <div className="shrink-0 p-3.5 bg-slate-50 border-t border-slate-200/80 space-y-2">
          {isRunning ? (
            <button
              type="button"
              onClick={handleStopBenchmark}
              className="w-full py-2.5 bg-rose-600 hover:bg-rose-700 active:scale-98 text-white font-semibold text-xs rounded-xl shadow-xs transition flex items-center justify-center gap-2"
            >
              <Icon icon="carbon:stop-filled" className="w-4 h-4" />
              终止基准评测
            </button>
          ) : (
            <button
              type="button"
              onClick={handleStartBenchmark}
              disabled={targetPages.length === 0 || backend.status !== "ready" || !trialReadiness.canStart}
              className="w-full py-2.5 bg-indigo-600 hover:bg-indigo-700 active:scale-98 disabled:opacity-50 disabled:cursor-not-allowed text-white font-semibold text-xs rounded-xl shadow-xs transition flex items-center justify-center gap-2"
            >
              <Icon icon="carbon:rocket" className="w-4 h-4 text-amber-300" />
              开始跑分 ({targetPages.length} 页样本)
            </button>
          )}
          {!trialReadiness.canStart && trialReadiness.blockedReason && (
            <div className="text-[11px] text-amber-700 bg-amber-50 p-2 rounded-lg border border-amber-200/80">
              {trialReadiness.blockedReason}
            </div>
          )}
        </div>
      </div>

      {/* Right Dashboard & Metrics Area */}
      <div className="flex-1 flex flex-col overflow-y-auto p-6 space-y-6">
        {/* Top Header & AI Trigger Bar */}
        <div className="flex items-center justify-between">
          <div>
            <h1 className="text-lg font-bold text-slate-900 flex items-center gap-2">
              基准性能与吞吐看板
              {isRunning && (
                <span className="px-2 py-0.5 rounded-full text-[11px] bg-amber-100 text-amber-800 font-mono font-medium animate-pulse">
                  正在持续压测中…
                </span>
              )}
              {benchmarkCompleted && !isRunning && (
                <span className="px-2 py-0.5 rounded-full text-[11px] bg-emerald-100 text-emerald-800 font-mono font-medium">
                  基准测试已完成
                </span>
              )}
            </h1>
            <p className="text-xs text-slate-600 mt-0.5">
              测试集共 {totalTargetCount || targetPages.length} 页 | 处理并发: {pipelineLimits.concurrency} | 在途窗口: {pipelineLimits.inFlight} | GPU 批处理: {pipelineLimits.batchSize} | 模式: {vramProfile}
            </p>
          </div>

          {/* AI Advisor Call Button */}
          <button
            type="button"
            onClick={handleRequestDiagnosis}
            disabled={pageDurations.length === 0 || isRunning}
            className="px-4 py-2 bg-gradient-to-r from-indigo-600 to-purple-600 hover:from-indigo-700 hover:to-purple-700 active:scale-95 disabled:opacity-40 disabled:cursor-not-allowed text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-1.5"
          >
            <Icon icon="carbon:ai-status-complete" className="w-4 h-4" />
            🤖 呼叫 AI 调优专家生成诊断报告
          </button>
        </div>

        {/* Progress Bar while running */}
        {isRunning && (
          <div className="p-4 bg-white rounded-2xl border border-indigo-200 shadow-xs space-y-2">
            <div className="flex justify-between text-xs font-semibold text-slate-700">
              <span className="flex items-center gap-1.5">
                <Icon icon="carbon:progress-bar-round" className="w-4 h-4 animate-spin text-indigo-600" />
                已完成: {completedCount} / {totalTargetCount}
              </span>
              <span className="font-mono text-indigo-600">
                已进入流水线: {startedCount} / {totalTargetCount}（窗口 {pipelineLimits.inFlight}）· {benchmarkElapsedSec} 秒
              </span>
            </div>
            {completedCount === 0 && startedCount > 0 && (
              <p className="text-[11px] text-amber-700">
                首批 {startedCount} 页已在运行；首个页面完成全流程前，完成数会保持 0。当前阶段：{PIPELINE_PHASE_LABELS[activePhase || ""] || "准备中"}
              </p>
            )}
            <div className="relative w-full h-2.5 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
              <div
                className="absolute inset-y-0 left-0 bg-indigo-200 transition-all duration-300"
                style={{ width: `${totalTargetCount > 0 ? (startedCount / totalTargetCount) * 100 : 0}%` }}
              />
              <div
                className="relative h-full bg-indigo-600 transition-all duration-300"
                style={{
                  width: `${totalTargetCount > 0 ? (completedCount / totalTargetCount) * 100 : 0}%`,
                }}
              />
            </div>
          </div>
        )}

        {/* Core KPI Stat Cards */}
        <div className="grid grid-cols-4 gap-4">
          {/* Card 1: PPM */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between">
            <div className="text-slate-600 text-xs font-medium flex items-center justify-between">
              <span>吞吐处理速度</span>
              <Icon icon="carbon:speedometer" className="w-4 h-4 text-indigo-600" />
            </div>
            <div className="my-2">
              <div className="text-2xl font-black text-slate-900 font-mono tracking-tight">
                {currentPpm > 0 ? currentPpm : "--"}
                <span className="text-xs font-normal text-slate-600 ml-1">PPM (页/分)</span>
              </div>
            </div>
            <div className="text-[11px] text-slate-600">
              {currentPpm > 30 ? "⚡ 极速级吞吐体验" : currentPpm > 15 ? "🟢 良好稳定速度" : "常规处理速度"}
            </div>
          </div>

          {/* Card 2: Output Pace & Latency */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between">
            <div className="text-slate-600 text-xs font-medium flex items-center justify-between">
              <span>等效产出节拍</span>
              <Icon icon="carbon:time" className="w-4 h-4 text-amber-600" />
            </div>
            <div className="my-2">
              <div className="text-2xl font-black text-slate-900 font-mono tracking-tight">
                {equivalentPaceSec > 0 ? equivalentPaceSec : "--"}
                <span className="text-xs font-normal text-slate-600 ml-1">秒 / 页</span>
              </div>
            </div>
            <div className="text-[11px] text-slate-500 flex items-center justify-between">
              <span>单页周转留存:</span>
              <span className="font-mono font-medium text-slate-700">
                {avgPageMs > 0 ? `${(avgPageMs / 1000).toFixed(1)}s (含排队)` : "--"}
              </span>
            </div>
          </div>

          {/* Card 3: Bottleneck Attribution */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between">
            <div className="text-slate-600 text-xs font-medium flex items-center justify-between">
              <span>最大耗时瓶颈</span>
              <Icon icon="carbon:warning" className="w-4 h-4 text-rose-500" />
            </div>
            <div className="my-2">
              <div className="text-base font-bold text-slate-900 truncate">
                {topBottleneck ? topBottleneck.phase : "等待数据…"}
              </div>
              <div className="text-xs text-rose-600 font-mono font-semibold mt-0.5">
                {topBottleneck ? `占总耗时 ${topBottleneck.pct}% (${topBottleneck.ms}ms)` : ""}
              </div>
            </div>
            <div className="text-[11px] text-slate-600">
              调优此环节可获得最大边际收益
            </div>
          </div>

          {/* Card 4: Stability & Error rate */}
          <div className="bg-white p-4 rounded-2xl border border-slate-200 shadow-xs flex flex-col justify-between">
            <div className="text-slate-600 text-xs font-medium flex items-center justify-between">
              <span>运行稳定性</span>
              <Icon icon="carbon:security" className="w-4 h-4 text-emerald-600" />
            </div>
            <div className="my-2">
              <div className="text-2xl font-black text-emerald-600 font-mono tracking-tight">
                {totalTargetCount > 0
                  ? `${Math.round(((completedCount) / Math.max(completedCount + failedCount, 1)) * 100)}%`
                  : "100%"}
              </div>
            </div>
            <div className="text-[11px] text-slate-600">
              {failedCount === 0 ? "🟢 零异常，未发生 OOM 崩溃" : `⚠️ ${failedCount} 页异常`}
            </div>
          </div>
        </div>

        {/* Phase Breakdown Stacked Chart Card */}
        <div className="bg-white p-6 rounded-2xl border border-slate-200 shadow-xs space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-slate-900">
                各阶段耗时分布堆叠图（Phase Breakdown）
              </h3>
              <p className="text-xs text-slate-600 mt-0.5">
                展示各阶段实际执行耗时；排队等待会单独统计，不再混入模型耗时。
              </p>
            </div>
            {avgPageMs > 0 && (
              <span className="text-xs font-mono font-semibold text-slate-700">
                流水线单页周转: {avgPageMs} ms
              </span>
            )}
          </div>

          <PhaseTimingBar
            phaseBreakdown={avgPhaseBreakdown}
            totalDurationMs={undefined}
            showLegend={true}
          />
          {avgQueueMs > 0 && (
            <p className="text-xs text-amber-700 font-medium">
              平均阶段排队等待: {Math.round(avgQueueMs)} ms（已从上方执行耗时中剥离）
            </p>
          )}
        </div>

        {/* Action Callout if Completed */}
        {benchmarkCompleted && selectedProjectId && onApplySettingsToProject && (
          <div className="p-4 bg-gradient-to-r from-indigo-50 to-slate-50 border border-indigo-200 rounded-2xl flex items-center justify-between">
            <div>
              <div className="text-xs font-bold text-indigo-900">
                当前并发与显存配置已验证完毕
              </div>
              <div className="text-xs text-indigo-700 mt-0.5">
                可以将此次验证的并发数 ({pipelineLimits.concurrency}) 与显存模式 ({vramProfile}) 直接同步至项目配置
              </div>
            </div>
            <button
              type="button"
              onClick={() => onApplySettingsToProject(selectedProjectId)}
              className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-semibold rounded-xl shadow-xs transition"
            >
              应用为此项目配置
            </button>
          </div>
        )}
      </div>

      {/* AI Diagnosis Modal */}
      <AIDiagnosisModal
        isOpen={isDiagnosisOpen}
        onClose={() => setIsDiagnosisOpen(false)}
        result={diagnosisResult}
        isLoading={isDiagnosisLoading}
        onApplyPatch={handleApplyDiagnosisPatch}
      />
    </div>
  );
};
