import React, { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { Select } from "@/ui/Select";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { describeChanges, type SettingChange } from "./TrialSettings";
import { RUN_STEPS, stageOfPhase } from "./TrialRunCard";
import { AIDiagnosisModal, type AIDiagnosisResult } from "./AIDiagnosisModal";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type { ComicProject, CredentialBinding, PresetProfile, ProjectVolume, QueuedFile, TranslationSettings } from "@/types";
import {
  cloneLabPages,
  commandJob,
  createTranslationJob,
  fetchPageBlob,
  removePage,
  streamJobEvents,
  type ReadyBackend,
} from "@/api/client";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels } from "@/utils/modelService";
import { needsManagedKey } from "@/config";
import { loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";
import { volumeLabel } from "@/utils/volumeLabel";
import { buildConfigPayload } from "@/utils/translationConfig";
import { loadProjectSettings, saveProjectSettings } from "@/utils/projectSettings";
import { loadUserPresets, USER_PRESETS_CHANGED_EVENT } from "@/utils/userPresets";
import { BUILTIN_PRESETS } from "@/screens/settings/presets";
import { ALL_ROWS, changedKeys, type SettingRow } from "@/screens/settings/schema";
import { SettingRowControl } from "@/screens/settings/SettingRowControl";
import { FALLBACK_FONTS } from "@/config";
import { loadLabTrials } from "@/utils/labTrials";
import { estimateMs, suggestFor, type Suggestion } from "@/utils/benchAdvice";
import {
  envDifferences,
  fetchSystemLoad,
  gb,
  memoryTight,
  releaseEngineMemory,
  NOISE_RATIO,
  runWasTight,
  type RunEnv,
  type SystemLoad,
} from "@/utils/machine";
import { STAGE_BY_ID, type StageId } from "@/pipeline/stages";
import {
  MAX_BENCH_RUNS,
  averageSteps,
  deleteBenchRuns,
  loadBenchPicture,
  loadBenchRuns,
  perPageMs,
  saveBenchPicture,
  saveBenchRun,
  shrinkPicture,
  type BenchPage,
  type BenchRun,
} from "@/utils/benchRuns";

/** A page the run should open in 单页对比, with the run's settings. */
export interface OpenInSingle {
  page: { projectId: string; volumeId?: string; pageId: string; name: string };
  settings: TranslationSettings;
  settingsName: string;
}

interface BatchBenchmarkLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  onOpenInSingle?: (request: OpenInSingle) => void;
}

/** The settings a run may change: the ones that decide how fast it goes. */
const KNOB_KEYS: Array<keyof TranslationSettings> = [
  "translator",
  "llmModel",
  "maxConcurrency",
  "vramProfile",
  "detectionResolution",
  "inpainter",
  "inpaintingSize",
  "enableUpscale",
  "upscaleRatio",
];
const KNOB_ROWS: SettingRow[] = KNOB_KEYS.map((key) => ALL_ROWS.find((row) => row.key === key)).filter((row): row is SettingRow => !!row);
/** Machine-wide settings: 用这组设置 changes them for every work. */
const MACHINE_KEYS: Array<keyof TranslationSettings> = ["maxConcurrency", "vramProfile"];
/** Never carried over: a run may skip translating just to time the machine. */
const NOT_APPLIED: Array<keyof TranslationSettings> = ["translator", "llmModel"];

/** 12.3 秒, or 2 分 10 秒. */
function duration(ms: number | null | undefined): string {
  if (ms == null || !isFinite(ms)) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 60) return `${s.toFixed(1)} 秒`;
  const m = Math.floor(s / 60);
  return `${m} 分 ${Math.round(s - m * 60)} 秒`;
}

/** A step's name from an engine phase. */
function phaseName(phase: string): string {
  if (phase === "decode") return "读图、准备模型";
  const stage = stageOfPhase(phase);
  if (!stage) return phase;
  const s = STAGE_BY_ID[stage];
  return stage === "prepare" ? s.name : `${s.n} ${s.name}`;
}

/** A page while it runs: the step it is on and since when (ms). */
interface PageStep {
  stage: StageId;
  since: number;
}

/** A step this long is called out: the page may be stuck rather than slow. */
const SLOW_STEP_MS = 30_000;

/** A step's name for a page while it runs. */
function stepName(stage: StageId): string {
  if (stage === "prepare") return "读图、准备模型";
  return STAGE_BY_ID[stage].name;
}

/** How long the rest of a run should take, from how fast pages have been finishing. */
function remainingMs(elapsed: number, finished: number, total: number): number | null {
  if (finished === 0 || finished >= total) return null;
  return (elapsed / finished) * (total - finished);
}

function slowestStep(page: BenchPage): { phase: string; ms: number } | null {
  const entries = Object.entries(page.phaseBreakdown ?? {});
  if (entries.length === 0) return null;
  const [phase, ms] = entries.sort((a, b) => b[1] - a[1])[0];
  return { phase, ms };
}

/** Where a run's settings may come from. */
interface Source {
  id: string;
  label: string;
  hint?: string;
  settings: TranslationSettings;
}

export const BatchBenchmarkLab: React.FC<BatchBenchmarkLabProps> = ({ backend, projects, activeProjectId, onOpenInSingle }) => {
  // Shared by both lab tabs, so switching tabs keeps the same layout.
  const column = useResizablePanel({ storageKey: "manga_studio_lab_column", defaultWidth: 340, min: 280, max: 560, edge: "right" });
  const { currentSettings, activeKeyProfileId, setMaxConcurrency, setVramProfile } = useSettings();

  // ---- Which pages -------------------------------------------------------
  const defaultProjectId = activeProjectId || projects.find((p) => (p.pageCount || 0) > 0)?.id || projects[0]?.id || "";
  const [selectedProjectId, setSelectedProjectId] = useState<string>(defaultProjectId);
  const [projectVolumes, setProjectVolumes] = useState<ProjectVolume[]>([]);
  const [selectedVolumeId, setSelectedVolumeId] = useState<string>("");
  const [allPages, setAllPages] = useState<QueuedFile[]>([]);
  const [samplePreset, setSamplePreset] = useState<"5" | "20" | "50" | "100" | "all" | "custom">("20");
  const [customRange, setCustomRange] = useState<string>("1-20");
  const project = projects.find((p) => p.id === selectedProjectId);

  useEffect(() => {
    if (!selectedProjectId && defaultProjectId) setSelectedProjectId(defaultProjectId);
  }, [defaultProjectId, selectedProjectId]);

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
      if (!cancelled) setProjectVolumes([...vols].sort((a, b) => a.order - b.order));
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId]);

  useEffect(() => {
    if (!selectedProjectId) return;
    let cancelled = false;
    void loadProjectPagesDB(selectedProjectId, selectedVolumeId || undefined, { includeThumbnails: false }).then((pages) => {
      if (cancelled) return;
      setAllPages(
        pages.map((p) => ({
          id: p.id,
          file: new File([], p.name),
          sourcePath: p.sourcePath,
          groupId: p.volumeId,
          pageIndex: p.pageIndex,
        })),
      );
    });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, selectedVolumeId]);

  const range = useMemo(() => {
    if (samplePreset === "all") return { start: 0, end: allPages.length, scope: selectedVolumeId ? "全卷" : "全部页" };
    if (samplePreset === "custom") {
      const parts = customRange.split(/[-–~]/).map((s) => parseInt(s.trim(), 10));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1]) && parts[1] >= parts[0]) {
        const start = Math.max(0, parts[0] - 1);
        const end = Math.min(allPages.length, parts[1]);
        return { start, end, scope: `第 ${start + 1}–${end} 页` };
      }
      return { start: 0, end: Math.min(20, allPages.length), scope: "前 20 页" };
    }
    const count = parseInt(samplePreset, 10);
    return { start: 0, end: Math.min(count, allPages.length), scope: `前 ${count} 页` };
  }, [allPages.length, samplePreset, customRange, selectedVolumeId]);
  const targetPages = useMemo(() => allPages.slice(range.start, range.end), [allPages, range]);

  // ---- Which settings ----------------------------------------------------
  const [userPresets, setUserPresets] = useState<PresetProfile[]>(() => loadUserPresets());
  useEffect(() => {
    const reload = () => setUserPresets(loadUserPresets());
    window.addEventListener(USER_PRESETS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(USER_PRESETS_CHANGED_EVENT, reload);
  }, []);
  const [labVersions, setLabVersions] = useState<Source[]>([]);
  useEffect(() => {
    void loadLabTrials()
      .then((trials) =>
        setLabVersions(
          trials.flatMap((trial) => {
            const meta = trial.meta as { settings?: TranslationSettings; version?: number; page?: { name?: string } };
            if (!meta.settings) return [];
            return [
              {
                id: `version:${trial.id}`,
                label: `${meta.page?.name ?? "一页"} · 第 ${meta.version ?? "?"} 版`,
                hint: "单页对比",
                settings: meta.settings,
              },
            ];
          }),
        ),
      )
      .catch(() => {});
  }, []);

  const workSettings = useMemo<TranslationSettings>(
    () => ({ ...currentSettings, ...(selectedProjectId ? (loadProjectSettings(selectedProjectId) ?? {}) : {}) }),
    // The work's own settings are read when the work changes, not on every edit elsewhere.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [selectedProjectId],
  );
  const sources = useMemo<Source[]>(
    () => [
      { id: "work", label: `作品「${project?.title ?? "未选"}」现在的参数`, settings: workSettings },
      ...[...BUILTIN_PRESETS, ...userPresets].map((preset) => ({
        id: `preset:${preset.id}`,
        label: preset.name,
        hint: "预设",
        settings: { ...workSettings, ...preset.settings, activeKeyProfileId: workSettings.activeKeyProfileId },
      })),
      ...labVersions.map((v) => ({
        ...v,
        settings: { ...workSettings, ...v.settings, activeKeyProfileId: workSettings.activeKeyProfileId },
      })),
    ],
    [project?.title, workSettings, userPresets, labVersions],
  );
  const [sourceId, setSourceId] = useState("work");
  const source = sources.find((s) => s.id === sourceId) ?? sources[0];
  const [trial, setTrial] = useState<TranslationSettings>(() => ({ ...source.settings }));
  // A new source (or work) starts the knobs over from it.
  useEffect(() => {
    setTrial({ ...source.settings });
    setTrialCredential(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceId, selectedProjectId, labVersions.length]);
  const changes = useMemo(() => describeChanges(trial, source.settings), [trial, source]);
  const changed = useMemo(() => changedKeys(trial, source.settings), [trial, source]);

  const [trialCredential, setTrialCredential] = useState<CredentialBinding | null>(null);
  const credentialHandle = credentialFor(trialCredential, trial.translator);
  const readiness = getTranslationReadiness(trial.pipelineMode ?? "translate", trial.translator, credentialHandle, trial.llmModel ?? "", {
    requireModel: false,
    locationLabel: "左侧参数",
  });

  // ---- Runs ----------------------------------------------------------------
  const [runs, setRuns] = useState<BenchRun[]>([]);
  const [selectedRunId, setSelectedRunId] = useState<string | null>(null);
  const [compareRunId, setCompareRunId] = useState<string | null>(null);
  useEffect(() => {
    void loadBenchRuns()
      .then((kept) => {
        setRuns(kept);
        setSelectedRunId((current) => current ?? kept[0]?.id ?? null);
      })
      .catch(() => {});
  }, []);

  interface Live {
    run: BenchRun;
    startedAt: number;
    started: Set<number>;
    /** The pages being worked on now, and their step. */
    steps: Map<number, PageStep>;
    /** While the warm-up page loads the models, before the timing starts. */
    warming: boolean;
  }
  const [live, setLive] = useState<Live | null>(null);
  const liveRef = useRef<Live | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 500);
    return () => window.clearInterval(timer);
  }, [live]);
  const isRunning = !!live;
  const nextNumber = Math.max(0, ...runs.map((r) => r.number)) + 1;

  // Pictures: live ones as they arrive, kept ones read when shown.
  const [pictures, setPictures] = useState<Map<string, string>>(new Map());
  const pictureUrlsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    const urls = pictureUrlsRef.current;
    return () => urls.forEach((url) => URL.revokeObjectURL(url));
  }, []);
  const putPicture = (key: string, blob: Blob) => {
    const url = URL.createObjectURL(blob);
    pictureUrlsRef.current.add(url);
    setPictures((current) => new Map(current).set(key, url));
  };
  const requestedRef = useRef<Set<string>>(new Set());
  const wantPicture = (runId: string, index: number) => {
    const key = `${runId}:${index}`;
    if (requestedRef.current.has(key)) return;
    requestedRef.current.add(key);
    void loadBenchPicture(runId, index)
      .then((blob) => blob && putPicture(key, blob))
      .catch(() => {});
  };

  const handleStart = async () => {
    if (targetPages.length === 0 || isRunning || backend.status !== "ready" || !readiness.canStart || !selectedProjectId) return;
    const readyBackend = backend as ReadyBackend;
    const startedAt = Date.now();
    const runId = `bench-${startedAt}`;
    const settings: TranslationSettings = { ...trial };
    const draft: BenchRun = {
      id: runId,
      number: nextNumber,
      createdAt: startedAt,
      projectId: selectedProjectId,
      projectTitle: project?.title ?? "",
      volumeId: selectedVolumeId || null,
      scope: range.scope,
      sourceName: source.label,
      settings,
      changes,
      state: "done",
      wallMs: 0,
      total: targetPages.length,
      pages: targetPages.map((page, i) => ({
        index: i,
        pageId: page.id,
        volumeId: page.groupId,
        pageNumber: range.start + i + 1,
        name: page.file.name,
        durationMs: null,
        phaseBreakdown: null,
        queueBreakdown: null,
        error: null,
      })),
    };
    const state: Live = { run: draft, startedAt, started: new Set(), steps: new Map(), warming: true };
    liveRef.current = state;
    setLive({ ...state });
    setSelectedRunId(runId);
    setCompareRunId(null);
    setApplyOpen(false);

    const controller = new AbortController();
    abortRef.current = controller;
    const clones: string[] = [];
    let jobId: string | null = null;
    const pictureTasks: Promise<unknown>[] = [];
    let ending: BenchRun["state"] = "done";
    let error: string | undefined;
    // Timing starts after the warm-up page, so a run right after a restart
    // does not carry the model loading in its numbers.
    let timedFrom = startedAt;
    let env: RunEnv | undefined;
    let loadTimer: number | undefined;
    const update = (change: (run: BenchRun) => BenchRun) => {
      const current = liveRef.current;
      if (!current) return;
      current.run = change(current.run);
      setLive({ ...current });
    };
    try {
      const config = buildConfigPayload(settings);
      // Every run starts from the same state: no GPU cache left over from earlier work.
      await releaseEngineMemory(readyBackend);
      const [warmClone] = await cloneLabPages(readyBackend, [targetPages[0].id]);
      if (warmClone) {
        clones.push(warmClone);
        const warmJob = await createTranslationJob(readyBackend, {
          projectId: null,
          pageIds: [warmClone],
          config,
          credentialHandle: credentialHandle ?? undefined,
        });
        jobId = warmJob.id;
        await streamJobEvents(readyBackend, warmJob.id, () => {}, controller.signal);
        jobId = null;
      }
      if (controller.signal.aborted) throw new DOMException("stopped", "AbortError");
      const startLoad = await fetchSystemLoad(readyBackend);
      if (startLoad) {
        env = {
          start: startLoad,
          minAvailable: startLoad.memoryAvailable,
          maxSwap: startLoad.swapUsed,
          warmup: !!warmClone,
          maxEngine: startLoad.engine?.total ?? null,
        };
        loadTimer = window.setInterval(() => {
          void fetchSystemLoad(readyBackend).then((load) => {
            if (!load || !env) return;
            if (load.memoryAvailable != null) env.minAvailable = Math.min(env.minAvailable ?? load.memoryAvailable, load.memoryAvailable);
            if (load.swapUsed != null) env.maxSwap = Math.max(env.maxSwap ?? load.swapUsed, load.swapUsed);
            if (load.engine?.total != null) env.maxEngine = Math.max(env.maxEngine ?? load.engine.total, load.engine.total);
          });
        }, 5000);
      }
      timedFrom = Date.now();
      if (liveRef.current) {
        liveRef.current.startedAt = timedFrom;
        liveRef.current.warming = false;
        setLive({ ...liveRef.current });
      }
      const pageClones = await cloneLabPages(
        readyBackend,
        targetPages.map((p) => p.id),
      );
      clones.push(...pageClones);
      const indexOf = new Map(pageClones.map((id, i) => [id, i]));
      const job = await createTranslationJob(readyBackend, {
        projectId: null,
        pageIds: pageClones,
        config,
        credentialHandle: credentialHandle ?? undefined,
      });
      jobId = job.id;
      await streamJobEvents(
        readyBackend,
        job.id,
        (event) => {
          const index = event.pageId ? indexOf.get(event.pageId) : undefined;
          if (index === undefined) return;
          const current = liveRef.current;
          if (!current) return;
          if (event.phase === "completed" || event.phase === "failed") {
            current.steps.delete(index);
          }
          if (event.phase === "completed") {
            update((run) => ({
              ...run,
              pages: run.pages.map((p) =>
                p.index === index
                  ? {
                      ...p,
                      durationMs: event.durationMs ?? null,
                      phaseBreakdown: event.phaseBreakdown ?? null,
                      queueBreakdown: event.queueBreakdown ?? null,
                    }
                  : p,
              ),
            }));
            const clone = event.pageId!;
            pictureTasks.push(
              fetchPageBlob(readyBackend, clone, "result")
                .then((blob) => shrinkPicture(blob))
                .then(async (blob) => {
                  putPicture(`${runId}:${index}`, blob);
                  requestedRef.current.add(`${runId}:${index}`);
                  await saveBenchPicture(runId, index, blob);
                })
                .catch(() => {}),
            );
          } else if (event.phase === "failed") {
            update((run) => ({
              ...run,
              pages: run.pages.map((p) => (p.index === index ? { ...p, error: event.error || "这一页失败了" } : p)),
            }));
          } else {
            current.started.add(index);
            const stage = stageOfPhase(event.phase);
            if (stage && current.steps.get(index)?.stage !== stage) current.steps.set(index, { stage, since: Date.now() });
            setLive({ ...current });
          }
        },
        controller.signal,
      );
    } catch (err: unknown) {
      if (controller.signal.aborted) ending = "stopped";
      else {
        ending = "failed";
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      window.clearInterval(loadTimer);
      const wallMs = Date.now() - timedFrom;
      await Promise.allSettled(pictureTasks);
      if (jobId) await commandJob(readyBackend, jobId, "cancel").catch(() => {});
      if (clones.length > 0) await Promise.all(clones.map((id) => removePage(readyBackend, id).catch(() => {})));
      const finished: BenchRun = { ...(liveRef.current?.run ?? draft), state: ending, error, wallMs, env };
      liveRef.current = null;
      setLive(null);
      setRuns((current) => [finished, ...current].slice(0, MAX_BENCH_RUNS));
      void saveBenchRun(finished).catch(() => {});
    }
  };

  const handleStop = () => abortRef.current?.abort();

  // 「改成 … 再跑」: the run's settings with one change, started at once.
  const startNextRef = useRef(false);
  const tryChange = (run: BenchRun, patch: Partial<TranslationSettings>) => {
    if (isRunning) return;
    startNextRef.current = true;
    setTrial({ ...run.settings, ...patch });
  };
  useEffect(() => {
    if (!startNextRef.current) return;
    startNextRef.current = false;
    void handleStart();
    // handleStart reads the trial just set.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [trial]);

  // Before a run: how loaded the machine is now, checked while idle.
  const [idleLoad, setIdleLoad] = useState<SystemLoad | null>(null);
  useEffect(() => {
    if (isRunning || backend.status !== "ready") return;
    const ready = backend as ReadyBackend;
    const check = () => void fetchSystemLoad(ready).then(setIdleLoad);
    check();
    const timer = window.setInterval(check, 10000);
    return () => window.clearInterval(timer);
  }, [isRunning, backend]);
  const estimate = useMemo(() => estimateMs(runs, trial, targetPages.length, KNOB_KEYS), [runs, trial, targetPages.length]);

  // ---- What the center shows ----------------------------------------------
  const shown: BenchRun | null =
    live?.run.id === selectedRunId ? live.run : (runs.find((r) => r.id === selectedRunId) ?? live?.run ?? null);
  const compared = runs.find((r) => r.id === compareRunId && r.id !== shown?.id) ?? null;

  // 用这组设置: what it would change, and where.
  const [applyOpen, setApplyOpen] = useState(false);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);
  const applyPlan = useMemo(() => {
    if (!shown) return null;
    const machineNow = { ...currentSettings };
    const workNow: TranslationSettings = { ...currentSettings, ...(loadProjectSettings(shown.projectId) ?? {}) };
    const pick = (keys: Array<keyof TranslationSettings>) =>
      Object.fromEntries(keys.map((key) => [key, shown.settings[key]])) as Partial<TranslationSettings>;
    const machineKeys = MACHINE_KEYS;
    const workKeys = KNOB_KEYS.filter((key) => !MACHINE_KEYS.includes(key) && !NOT_APPLIED.includes(key));
    const machine = describeChanges({ ...machineNow, ...pick(machineKeys) }, machineNow);
    const work = describeChanges({ ...workNow, ...pick(workKeys) }, workNow);
    return { machine, work, workNow, workPatch: pick(workKeys), machinePatch: pick(machineKeys) };
    // applyNotice re-reads after applying.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shown, currentSettings, applyNotice]);
  const applyShown = () => {
    if (!shown || !applyPlan) return;
    if (applyPlan.machine.length > 0) {
      if (applyPlan.machinePatch.maxConcurrency != null) setMaxConcurrency(applyPlan.machinePatch.maxConcurrency);
      if (applyPlan.machinePatch.vramProfile) setVramProfile(applyPlan.machinePatch.vramProfile);
    }
    if (applyPlan.work.length > 0) saveProjectSettings(shown.projectId, { ...applyPlan.workNow, ...applyPlan.workPatch });
    setApplyOpen(false);
    setApplyNotice(`已用第 ${shown.number} 次的设置。`);
  };
  useEffect(() => setApplyNotice(null), [selectedRunId]);

  // AI 诊断: kept, but as a minor action on a finished run.
  const [diagnosis, setDiagnosis] = useState<{ open: boolean; loading: boolean; result: AIDiagnosisResult | null }>({
    open: false,
    loading: false,
    result: null,
  });
  const requestDiagnosis = async (run: BenchRun) => {
    if (backend.status !== "ready") return;
    setDiagnosis({ open: true, loading: true, result: null });
    const done = run.pages.filter((p) => !p.error && p.durationMs != null);
    const metrics = {
      totalPages: run.total,
      successPages: done.length,
      failedPages: run.pages.filter((p) => p.error).length,
      avgPageDurationMs: done.length ? Math.round(done.reduce((n, p) => n + (p.durationMs ?? 0), 0) / done.length) : 0,
      ppm: run.wallMs > 0 ? Number(((done.length / run.wallMs) * 60000).toFixed(1)) : 0,
      concurrency: run.settings.maxConcurrency,
      vramProfile: run.settings.vramProfile,
      translator: run.settings.translator,
      model: run.settings.llmModel,
      phaseBreakdowns: averageSteps(done),
    };
    try {
      const res = await fetch(`${backend.baseUrl}/v1/benchmark/diagnose`, {
        method: "POST",
        headers: { "Content-Type": "application/json", ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}) },
        body: JSON.stringify({ metrics, credentialHandle: credentialHandle ?? undefined, translator: run.settings.translator }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setDiagnosis({ open: true, loading: false, result: await res.json() });
    } catch (err: unknown) {
      setDiagnosis({
        open: true,
        loading: false,
        result: {
          status: "error",
          provider: "heuristic",
          report: `没拿到建议：${err instanceof Error ? err.message : String(err)}`,
          recommendedPatch: {},
        },
      });
    }
  };

  // A page looked at closely.
  const [lightbox, setLightbox] = useState<{ index: number; view: "result" | "compare" | "original" } | null>(null);
  const [originals, setOriginals] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!lightbox || lightbox.view !== "original" || !shown || backend.status !== "ready") return;
    const page = shown.pages[lightbox.index];
    if (!page || originals.has(page.pageId)) return;
    void fetchPageBlob(backend as ReadyBackend, page.pageId, "original")
      .then((blob) => {
        const url = URL.createObjectURL(blob);
        pictureUrlsRef.current.add(url);
        setOriginals((current) => new Map(current).set(page.pageId, url));
      })
      .catch(() => {});
  }, [lightbox, shown, backend, originals]);
  useEffect(() => setLightbox(null), [selectedRunId]);

  const openInSingle = (run: BenchRun, page: BenchPage) =>
    onOpenInSingle?.({
      page: { projectId: run.projectId, volumeId: page.volumeId ?? undefined, pageId: page.pageId, name: page.name },
      settings: run.settings,
      settingsName: `跑分第 ${run.number} 次的参数`,
    });

  // ---- Layout ---------------------------------------------------------------
  return (
    <div
      className="grid flex-1 overflow-hidden bg-sunk select-none"
      style={{ gridTemplateColumns: `${column.width}px minmax(0, 1fr) 18rem`, gridTemplateRows: "auto minmax(0, 1fr) auto" }}
    >
      {/* Left: which pages, which settings */}
      <div className="relative row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-r border-line bg-panel">
        <ResizeEdge {...column.edgeProps} inside label="调整左栏宽度" />
        <div className="flex min-w-0 items-baseline gap-2 border-b border-line px-4 py-2">
          <h2 className="m-0 shrink-0 self-center text-[15px] font-bold text-ink">多页跑分</h2>
          <p className="m-0 min-w-0 self-center truncate text-[13px] text-ink2">连续跑一批页，看多快、哪一步慢、成品好不好</p>
        </div>

        <div className="min-h-0 overflow-y-auto">
          <div className="space-y-2.5 border-b border-line px-4 py-3.5">
            <div className="text-[13px] font-bold text-ink">1　跑哪些页</div>
            <div className="space-y-1.5">
              <Select
                size="sm"
                aria-label="作品"
                value={selectedProjectId}
                onChange={setSelectedProjectId}
                disabled={isRunning}
                options={projects.map((p) => ({ value: p.id, label: `${p.title}（${p.pageCount || 0} 页）` }))}
              />
              {projectVolumes.length > 1 && (
                <Select
                  size="sm"
                  aria-label="卷"
                  value={selectedVolumeId}
                  onChange={setSelectedVolumeId}
                  disabled={isRunning}
                  options={[
                    { value: "", label: `全部卷（${project?.pageCount || 0} 页）` },
                    ...projectVolumes.map((vol, idx) => ({ value: vol.id, label: `${volumeLabel(vol.name, idx)}（${vol.pageCount} 页）` })),
                  ]}
                />
              )}
            </div>
            <div className="grid grid-cols-3 gap-1 text-[13px]">
              {(["5", "20", "50", "100", "all", "custom"] as const).map((preset) => (
                <button
                  key={preset}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setSamplePreset(preset)}
                  className={`rounded-md px-2 py-1 ${
                    samplePreset === preset ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"
                  }`}
                >
                  {preset === "all" ? (selectedVolumeId ? "全卷" : "全部") : preset === "custom" ? "自己选" : `前 ${preset} 页`}
                </button>
              ))}
            </div>
            {samplePreset === "custom" && (
              <input
                type="text"
                placeholder="例如 1-50"
                value={customRange}
                onChange={(e) => setCustomRange(e.target.value)}
                disabled={isRunning}
                className="h-[30px] w-full rounded-lg border border-line bg-bg px-2.5 text-[13px] text-ink"
              />
            )}
            <p className="m-0 text-xs text-ink2">
              共 {allPages.length} 页，这次跑 {targetPages.length} 页（{range.scope}）
            </p>
          </div>

          <div className="space-y-2.5 border-b border-line px-4 py-3.5">
            <div className="text-[13px] font-bold text-ink">2　用哪套参数</div>
            <Select
              size="sm"
              aria-label="用哪套参数"
              value={source.id}
              onChange={setSourceId}
              disabled={isRunning}
              options={sources.map((s) => ({ value: s.id, label: s.label, hint: s.hint }))}
            />
            <p className="m-0 text-xs leading-relaxed text-ink2">在单页对比里调好的版本，也可以拿来这里跑一批页，看换了页还行不行。</p>
          </div>

          <div className="space-y-3 px-4 py-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-[13px] font-bold text-ink">3　影响速度的设置</div>
              {changes.length > 0 && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => setTrial({ ...source.settings })}
                  className="text-xs text-ink2 hover:text-ink"
                >
                  全部还原
                </button>
              )}
            </div>
            <p className="m-0 -mt-1.5 text-xs text-ink2">只对这次跑分有效，不会改作品和本机的设置。</p>
            {KNOB_ROWS.filter((row) => !row.visible || row.visible(trial)).map((row) => (
              <React.Fragment key={row.key}>
                <SettingRowControl
                  row={row}
                  stacked
                  idPrefix="bench"
                  value={trial[row.key]}
                  changed={changed.has(row.key)}
                  fonts={FALLBACK_FONTS}
                  models={
                    row.key === "llmModel" ? { models: getAvailableModels(trial.translator).models, busy: false, error: null } : undefined
                  }
                  onChange={(next) => {
                    if (isRunning) return;
                    setTrial((current) => ({ ...current, [row.key]: next }) as TranslationSettings);
                    if (row.key === "translator") setTrialCredential(null);
                  }}
                  onReset={() => setTrial((current) => ({ ...current, [row.key]: source.settings[row.key] }) as TranslationSettings)}
                />
                {row.key === "translator" && needsManagedKey(trial.translator) && (
                  <LabCredentialPicker
                    provider={trial.translator}
                    value={trialCredential}
                    onChange={setTrialCredential}
                    preferredProfileId={activeKeyProfileId}
                    disabled={isRunning}
                  />
                )}
              </React.Fragment>
            ))}
          </div>
        </div>

        {/* Run */}
        <div className="space-y-2 border-t border-line bg-sunk p-3">
          {isRunning ? (
            <button
              type="button"
              onClick={handleStop}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-accent py-2.5 text-[13px] font-semibold text-white shadow-xs hover:bg-accent/90"
            >
              <Icon icon="carbon:stop-filled" className="h-4 w-4" />
              停下第 {live?.run.number} 次
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={targetPages.length === 0 || backend.status !== "ready" || !readiness.canStart}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-main py-2.5 text-[13px] font-semibold text-on-main shadow-xs hover:bg-main/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon icon="carbon:play-filled-alt" className="h-4 w-4" />
              跑第 {nextNumber} 次 · {targetPages.length} 页{changes.length > 0 ? ` · 改了 ${changes.length} 项` : ""}
            </button>
          )}
          {!isRunning && targetPages.length > 0 && (
            <div className="space-y-1.5 text-xs leading-relaxed">
              <div className="text-ink2">
                {estimate ? (
                  <>
                    预计 <strong className="text-ink tabular-nums">{duration(estimate.ms)}</strong> 左右，{estimate.basis}。
                  </>
                ) : (
                  "第一次跑这组设置，跑完才知道要多久。"
                )}
                开跑前会先用 1 页预热、载入模型，这一页不算成绩。
              </div>
              {memoryTight(idleLoad) && (
                <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-warn">
                  现在内存紧张（可用 {gb(idleLoad?.memoryAvailable ?? null)}，交换空间 {gb(idleLoad?.swapUsed ?? null, 0)}
                  ），跑出来会偏慢，和别的次数比不准。建议先关掉用不着的程序。
                </div>
              )}
              {idleLoad?.lowPower && (
                <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-warn">开着低电量模式，会明显变慢。</div>
              )}
            </div>
          )}
          {!readiness.canStart && readiness.blockedReason && (
            <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-xs leading-relaxed text-warn">
              {readiness.blockedReason}
              <span className="block text-ink2">只想测本机有多快，可以把翻译服务换成「仅涂白（不翻译填字）」。</span>
            </div>
          )}
        </div>
      </div>

      {/* Center: the run on view, or two runs side by side */}
      <div className="row-span-3 grid min-h-0 min-w-0 grid-rows-subgrid overflow-hidden">
        <div className="relative flex min-w-0 items-center gap-2 border-b border-line bg-panel px-4 py-2 text-[13px]">
          {shown ? (
            <>
              <strong className="shrink-0 text-ink">第 {shown.number} 次</strong>
              <span className="min-w-0 truncate text-ink2">
                {shown.projectTitle} · {shown.scope}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <span className="text-ink2">和</span>
                <div className="w-[120px]">
                  <Select
                    size="sm"
                    aria-label="和哪一次比"
                    value={compared?.id ?? ""}
                    onChange={(id) => setCompareRunId(id || null)}
                    options={[
                      { value: "", label: "不比" },
                      ...runs.filter((r) => r.id !== shown.id).map((r) => ({ value: r.id, label: `第 ${r.number} 次` })),
                    ]}
                  />
                </div>
                {shown.id !== live?.run.id && (
                  <button
                    type="button"
                    onClick={() => setApplyOpen((v) => !v)}
                    className="rounded-md px-2 py-1 font-semibold text-main hover:bg-main-soft"
                  >
                    用这组设置
                  </button>
                )}
              </div>
              {applyOpen && applyPlan && (
                <div className="absolute right-3 top-full z-20 mt-1 w-[340px] space-y-2.5 rounded-xl border border-line bg-panel p-3.5 text-[13px] shadow-lg">
                  {applyPlan.machine.length === 0 && applyPlan.work.length === 0 ? (
                    <p className="m-0 text-ink2">第 {shown.number} 次的设置和现在的一样，不用改。</p>
                  ) : (
                    <>
                      {applyPlan.machine.length > 0 && <ChangeList title="本机（所有作品）" changes={applyPlan.machine} />}
                      {applyPlan.work.length > 0 && <ChangeList title={`作品「${shown.projectTitle}」`} changes={applyPlan.work} />}
                      <p className="m-0 text-xs text-ink2">翻译服务和模型不会改。</p>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setApplyOpen(false)}
                          className="rounded-md px-2.5 py-1 text-ink2 hover:bg-line/60"
                        >
                          先不改
                        </button>
                        <button
                          type="button"
                          onClick={applyShown}
                          className="rounded-md bg-main px-2.5 py-1 font-semibold text-on-main hover:bg-main/90"
                        >
                          改
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <span className="text-ink2">还没有跑过</span>
          )}
        </div>

        <div className="min-h-0 overflow-y-auto p-5">
          {applyNotice && (
            <div className="mb-4 flex items-center gap-2 rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 text-[13px] text-ok">
              <Icon icon="carbon:checkmark" className="h-4 w-4" />
              {applyNotice}
            </div>
          )}
          {!shown ? (
            <div className="mx-auto mt-16 max-w-md text-center text-[13px] leading-relaxed text-ink2">
              <Icon icon="carbon:meter-alt" className="mx-auto mb-3 h-8 w-8 text-line" />
              选好页和参数，点左下角开始。跑完这里会显示：一共用了多久、平均每页多久、每一步各占多少、最慢的几页，以及每一页的成品。
            </div>
          ) : compared ? (
            <RunCompare a={compared} b={shown} />
          ) : (
            <RunView
              run={shown}
              live={
                live?.run.id === shown.id
                  ? { startedAt: live.startedAt, started: live.started, steps: live.steps, warming: live.warming, now }
                  : null
              }
              pictures={pictures}
              wantPicture={wantPicture}
              onOpenPage={(index) => setLightbox({ index, view: "result" })}
              onOpenInSingle={onOpenInSingle ? (page) => openInSingle(shown, page) : undefined}
              onDiagnose={shown.id !== live?.run.id ? () => void requestDiagnosis(shown) : undefined}
              onTry={!isRunning ? (patch) => tryChange(shown, patch) : undefined}
            />
          )}
        </div>

        <div className="flex min-w-0 items-center gap-2 border-t border-line bg-panel px-4 py-2.5 text-[13px]">
          {shown && (
            <>
              <span className="h-2 w-2 flex-none rounded-full bg-main" />
              <span className="min-w-0 truncate text-ink2" title={shown.sourceName}>
                参数来自「{shown.sourceName}」
                {shown.changes.length > 0
                  ? ` · 改了 ${shown.changes.map((c) => `${c.label} ${c.from} → ${c.to}`).join("、")}`
                  : " · 没有改动"}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Right: every run */}
      <div className="row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-l border-line bg-panel">
        <div className="flex items-center justify-between border-b border-line px-4 py-2">
          <div className="text-[13px] font-bold text-ink">
            跑过的{runs.length > 0 && <span className="ml-1 font-normal text-ink2">{runs.length}</span>}
          </div>
        </div>
        <div className="min-h-0 space-y-2.5 overflow-y-auto p-3">
          {live && !runs.some((r) => r.id === live.run.id) && (
            <RunCard
              run={live.run}
              selected={selectedRunId === live.run.id}
              live={{ started: live.started.size, steps: live.steps, warming: live.warming, elapsed: now - live.startedAt, now }}
              onSelect={() => setSelectedRunId(live.run.id)}
              onStop={handleStop}
            />
          )}
          {runs.map((run) => (
            <RunCard
              key={run.id}
              run={run}
              selected={selectedRunId === run.id}
              comparing={compared?.id === run.id}
              onSelect={() => setSelectedRunId(run.id)}
              onDelete={() => {
                setRuns((current) => current.filter((r) => r.id !== run.id));
                if (selectedRunId === run.id) setSelectedRunId(null);
                if (compareRunId === run.id) setCompareRunId(null);
                void deleteBenchRuns([run.id]).catch(() => {});
              }}
            />
          ))}
          {runs.length === 0 && !live && <p className="px-1 text-[13px] text-ink2">每跑一次，这里多一条记录。</p>}
        </div>
        <div className="border-t border-line bg-sunk px-4 py-3 text-xs leading-relaxed text-ink2">
          保留最近 {MAX_BENCH_RUNS} 次。选一次，在上方「和」里挑另一次，就能并排比。
        </div>
      </div>

      {lightbox && shown && (
        <PageLightbox
          run={shown}
          compared={compared}
          index={lightbox.index}
          view={lightbox.view}
          pictures={pictures}
          originals={originals}
          wantPicture={wantPicture}
          onView={(view) => setLightbox({ ...lightbox, view })}
          onIndex={(index) => setLightbox({ ...lightbox, index })}
          onClose={() => setLightbox(null)}
          onOpenInSingle={onOpenInSingle ? (page) => openInSingle(shown, page) : undefined}
        />
      )}

      <AIDiagnosisModal
        isOpen={diagnosis.open}
        onClose={() => setDiagnosis((d) => ({ ...d, open: false }))}
        result={diagnosis.result}
        isLoading={diagnosis.loading}
        onApplyPatch={() => setDiagnosis((d) => ({ ...d, open: false }))}
      />
    </div>
  );
};

const ChangeList: React.FC<{ title: string; changes: SettingChange[] }> = ({ title, changes }) => (
  <div>
    <div className="mb-1 font-bold text-ink">{title}</div>
    <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
      {changes.map((c) => (
        <li key={c.label} className="flex gap-1">
          <span className="shrink-0 text-ink">{c.label}</span>
          <span className="text-ink2">
            {c.from} → <span className="font-bold text-accent-ink">{c.to}</span>
          </span>
        </li>
      ))}
    </ul>
  </div>
);

/** One run in the list on the right. */
const RunCard: React.FC<{
  run: BenchRun;
  selected: boolean;
  comparing?: boolean;
  live?: { started: number; steps: Map<number, PageStep>; warming: boolean; elapsed: number; now: number };
  onSelect: () => void;
  onStop?: () => void;
  onDelete?: () => void;
}> = ({ run, selected, comparing, live, onSelect, onStop, onDelete }) => {
  const done = run.pages.filter((p) => p.durationMs != null && !p.error).length;
  const failed = run.pages.filter((p) => p.error).length;
  const per = perPageMs(run);
  return (
    <div
      onClick={onSelect}
      className={`group flex cursor-pointer flex-col gap-1.5 rounded-xl border p-3 transition ${
        selected ? "border-main bg-main-soft/40 shadow-xs ring-1 ring-main" : "border-line bg-panel hover:border-ink2/40"
      }`}
    >
      <div className="flex items-center gap-2 text-[13px]">
        <span className="min-w-0 flex-1 truncate font-bold text-ink">
          第 {run.number} 次{comparing && <span className="ml-1.5 rounded bg-line px-1 py-px text-[11px] font-medium text-ink2">对比</span>}
        </span>
        {live ? (
          <span className="text-xs font-semibold text-main">跑分中</span>
        ) : (
          <span className="text-xs font-semibold tabular-nums text-main">{per ? `每页 ${duration(per)}` : "—"}</span>
        )}
        {onDelete && !live && (
          <button
            type="button"
            aria-label={`删掉第 ${run.number} 次`}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className="-mr-1 hidden rounded p-0.5 text-ink2 hover:bg-line/60 hover:text-accent-ink group-hover:block"
          >
            <Icon icon="carbon:trash-can" className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <div className="text-xs text-ink2">
        {run.projectTitle} · {run.scope}
        {!live && ` · 共 ${duration(run.wallMs)}`}
      </div>
      {run.changes.length > 0 && (
        <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
          {run.changes.map((change) => (
            <li key={change.label} className="flex gap-1">
              <span className="shrink-0 text-ink">{change.label}</span>
              <span className="min-w-0 truncate text-ink2">
                {change.from} → <span className="font-bold text-accent-ink">{change.to}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {live ? (
        <div className="space-y-1.5">
          <div className="relative h-1.5 overflow-hidden rounded-full bg-sunk">
            <div className="absolute inset-y-0 left-0 bg-main/30" style={{ width: `${(live.started / run.total) * 100}%` }} />
            <div className="relative h-full bg-main transition-all" style={{ width: `${((done + failed) / run.total) * 100}%` }} />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-ink2">
            <span className="tabular-nums">
              做完 {done + failed}/{run.total} 页 · {duration(live.elapsed)}
              {(() => {
                const left = remainingMs(live.elapsed, done + failed, run.total);
                return left != null ? ` · 约还要 ${duration(left)}` : "";
              })()}
            </span>
            {onStop && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onStop();
                }}
                className="rounded px-1.5 py-0.5 font-semibold text-accent-ink hover:bg-accent/10"
              >
                停下
              </button>
            )}
          </div>
          {live.warming ? (
            <div className="text-xs text-ink2">先跑 1 页预热，把模型载入，不算成绩…</div>
          ) : live.steps.size > 0 ? (
            <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
              {[...live.steps.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([index, step]) => {
                  const ms = live.now - step.since;
                  const slow = ms > SLOW_STEP_MS;
                  return (
                    <li key={index} className={`flex gap-1.5 tabular-nums ${slow ? "font-semibold text-warn" : "text-ink2"}`}>
                      <span className="shrink-0 text-ink">第 {run.pages[index]?.pageNumber} 页</span>
                      <span className="min-w-0 flex-1 truncate">{stepName(step.stage)}</span>
                      <span className="shrink-0">{slow ? `已等 ${duration(ms)}` : duration(ms)}</span>
                    </li>
                  );
                })}
            </ul>
          ) : (
            done + failed === 0 && <div className="text-xs text-ink2">正在开始…</div>
          )}
        </div>
      ) : (
        <>
          {run.state === "stopped" && (
            <div className="text-xs font-semibold text-warn">
              停在 {done + failed}/{run.total} 页
            </div>
          )}
          {run.state === "failed" && <div className="truncate text-xs font-semibold text-accent-ink">没跑完：{run.error}</div>}
          {failed > 0 && <div className="text-xs font-semibold text-accent-ink">{failed} 页失败</div>}
          <PhaseTimingBar phaseBreakdown={averageSteps(run.pages)} showLegend={false} />
        </>
      )}
    </div>
  );
};

/** One run: how fast, where the time went, which pages were slow, and every page's result. */
const RunView: React.FC<{
  run: BenchRun;
  live: { startedAt: number; started: Set<number>; steps: Map<number, PageStep>; warming: boolean; now: number } | null;
  pictures: Map<string, string>;
  wantPicture: (runId: string, index: number) => void;
  onOpenPage: (index: number) => void;
  onOpenInSingle?: (page: BenchPage) => void;
  onDiagnose?: () => void;
  onTry?: (patch: Partial<TranslationSettings>) => void;
}> = ({ run, live, pictures, wantPicture, onOpenPage, onOpenInSingle, onDiagnose, onTry }) => {
  const finished = run.pages.filter((p) => p.durationMs != null && !p.error);
  const failed = run.pages.filter((p) => p.error);
  const wall = live ? (live.warming ? 0 : live.now - live.startedAt) : run.wallMs;
  const advice = useMemo(() => (live ? [] : suggestFor(run)), [live, run]);
  const per = finished.length > 0 ? wall / finished.length : null;
  const avgPage = finished.length > 0 ? finished.reduce((n, p) => n + (p.durationMs ?? 0), 0) / finished.length : null;
  const avgWait =
    finished.length > 0
      ? finished.reduce((n, p) => n + Object.values(p.queueBreakdown ?? {}).reduce((a, b) => a + b, 0), 0) / finished.length
      : 0;
  const steps = averageSteps(finished);
  const slowest = [...finished].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, 5);

  useEffect(() => {
    if (live) return;
    run.pages.forEach((p) => p.durationMs != null && !p.error && wantPicture(run.id, p.index));
  }, [run, live, wantPicture]);

  return (
    <div className="mx-auto max-w-[1100px] space-y-6">
      {live?.warming && (
        <div className="flex items-center gap-2 rounded-xl border border-main/30 bg-main-soft/40 px-4 py-3 text-[13px] text-ink">
          <Icon icon="carbon:fire" className="h-4 w-4 shrink-0 text-main" />
          先用第 1 页预热，把模型载入内存。这一页不算成绩，预热完才开始计时。
        </div>
      )}
      {advice.length > 0 && <Conclusion advice={advice} onTry={onTry} />}
      {/* The numbers */}
      <div className="grid grid-cols-3 gap-3">
        <Stat
          label={live ? "已经跑了" : "一共用了"}
          value={duration(wall)}
          note={(() => {
            const left = live ? remainingMs(wall, finished.length + failed.length, run.total) : null;
            return left != null ? `约还要 ${duration(left)}` : `${run.total} 页`;
          })()}
        />
        <Stat
          label="平均每页"
          value={duration(per)}
          note={
            avgPage != null
              ? `单看一页，从开始到做完 ${duration(avgPage)}${avgWait > 0 ? `，其中排队 ${duration(avgWait)}` : ""}`
              : live
                ? "第一页做完后开始算"
                : "没有做完的页"
          }
          strong
        />
        <Stat
          label="做完"
          value={`${finished.length} / ${run.total} 页`}
          note={
            failed.length > 0
              ? `${failed.length} 页失败`
              : live
                ? `正在做 ${live.steps.size} 页 · 排队 ${Math.max(0, run.total - finished.length - live.started.size)} 页`
                : "没有失败"
          }
          warn={failed.length > 0}
        />
      </div>

      {/* Where the time went */}
      <section className="space-y-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">每一步平均用时</h3>
        {Object.keys(steps).length > 0 ? (
          <PhaseTimingBar phaseBreakdown={steps} showLegend />
        ) : (
          <p className="m-0 text-[13px] text-ink2">{live ? "第一页做完后开始算，之后每做完一页更新一次。" : "没有做完的页。"}</p>
        )}
      </section>

      {!live && run.env && <EnvLine env={run.env} />}

      {/* Slow pages */}
      {slowest.length > 1 && (
        <section className="space-y-2">
          <h3 className="m-0 text-[13px] font-bold text-ink">最慢的几页</h3>
          <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel p-0 text-[13px]">
            {slowest.map((page) => {
              const step = slowestStep(page);
              return (
                <li key={page.index} className="flex items-center gap-3 px-3 py-2">
                  <button type="button" onClick={() => onOpenPage(page.index)} className="font-semibold text-ink hover:text-main">
                    第 {page.pageNumber} 页
                  </button>
                  <span className="tabular-nums text-ink">{duration(page.durationMs)}</span>
                  {step && (
                    <span className="min-w-0 flex-1 truncate text-ink2">
                      最慢的一步：{phaseName(step.phase)} {duration(step.ms)}
                    </span>
                  )}
                  {onOpenInSingle && (
                    <button
                      type="button"
                      onClick={() => onOpenInSingle(page)}
                      className="ml-auto shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold text-main hover:bg-main-soft"
                    >
                      在单页对比里看
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Every page */}
      <section className="space-y-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">{live ? "每一页" : "每一页的成品"}</h3>
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))" }}>
          {run.pages.map((page) => {
            const url = pictures.get(`${run.id}:${page.index}`);
            const pending = page.durationMs == null && !page.error;
            const step = pending ? live?.steps.get(page.index) : undefined;
            const stepMs = step && live ? live.now - step.since : 0;
            const slow = stepMs > SLOW_STEP_MS;
            return (
              <button
                key={page.index}
                type="button"
                disabled={pending}
                onClick={() => onOpenPage(page.index)}
                className="group flex flex-col gap-1 text-left disabled:cursor-default"
              >
                <div
                  className={`flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded-lg border ${
                    page.error
                      ? "border-accent/50 bg-panel"
                      : step
                        ? slow
                          ? "border-warn bg-warn-soft ring-1 ring-warn"
                          : "border-main bg-main-soft/30 ring-1 ring-main"
                        : pending && live
                          ? "border-dashed border-line bg-sunk"
                          : "border-line bg-panel group-hover:border-main"
                  }`}
                >
                  {url ? (
                    <img src={url} alt="" className="h-full w-full object-contain" />
                  ) : page.error ? (
                    <Icon icon="carbon:warning-alt" className="h-6 w-6 text-accent-ink" />
                  ) : step ? (
                    <PageStepTile stage={step.stage} ms={stepMs} slow={slow} />
                  ) : pending ? (
                    <span className="text-xs text-ink2">{live ? (live.started.has(page.index) ? "开始了" : "排队中") : "没跑到"}</span>
                  ) : (
                    <span className="text-xs text-ink2">…</span>
                  )}
                </div>
                <span className={`flex justify-between text-xs ${page.error ? "text-accent-ink" : "text-ink2"}`}>
                  <span>第 {page.pageNumber} 页</span>
                  <span className="tabular-nums">{page.error ? "失败" : page.durationMs != null ? duration(page.durationMs) : ""}</span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {onDiagnose && finished.length > 0 && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onDiagnose}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-ink2 hover:bg-line/60 hover:text-ink"
          >
            <Icon icon="carbon:ai-status" className="h-3.5 w-3.5" />让 AI 看看还能怎么提速
          </button>
        </div>
      )}
    </div>
  );
};

/** What a run says, on top of its numbers: a sentence or two and what to try next. */
const Conclusion: React.FC<{ advice: Suggestion[]; onTry?: (patch: Partial<TranslationSettings>) => void }> = ({ advice, onTry }) => (
  <section className="space-y-2">
    <h3 className="m-0 text-[13px] font-bold text-ink">结论</h3>
    <ul className="m-0 list-none space-y-2 p-0">
      {advice.map((item) => (
        <li
          key={item.text}
          className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border px-4 py-2.5 text-[13px] leading-relaxed ${
            item.tone === "warn"
              ? "border-warn/30 bg-warn-soft text-warn"
              : item.tone === "ok"
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-line bg-panel text-ink"
          }`}
        >
          <span className="min-w-0 flex-1">{item.text}</span>
          {item.action && onTry && (
            <button
              type="button"
              onClick={() => onTry(item.action!.patch)}
              className="shrink-0 rounded-lg border border-main/40 bg-panel px-2.5 py-1 text-xs font-semibold text-main hover:bg-main-soft"
            >
              {item.action.label}
            </button>
          )}
        </li>
      ))}
    </ul>
  </section>
);

/** The machine a run ran on, in one line. */
const EnvLine: React.FC<{ env: RunEnv }> = ({ env }) => {
  const tight = runWasTight(env);
  return (
    <p className={`m-0 text-xs leading-relaxed ${tight ? "text-warn" : "text-ink2"}`}>
      跑的时候：可用内存 {gb(env.start.memoryAvailable)}（最少 {gb(env.minAvailable)}）/ 共 {gb(env.start.memoryTotal, 0)} · 交换空间最多{" "}
      {gb(env.maxSwap ?? env.start.swapUsed, 0)}
      {env.start.onPower === false ? " · 用电池" : ""}
      {env.start.lowPower ? " · 低电量模式" : ""}
      {env.maxEngine != null ? ` · 引擎最多占 ${gb(env.maxEngine)}` : ""}
      {env.warmup ? " · 先预热了模型" : " · 没有预热"} · 引擎 {env.start.engineVersion}
    </p>
  );
};

/** A page tile while the page runs: its step, how far along, and for how long. */
const PageStepTile: React.FC<{ stage: StageId; ms: number; slow: boolean }> = ({ stage, ms, slow }) => {
  const at = RUN_STEPS.findIndex((s) => s.stage === stage);
  return (
    <div className="flex w-full flex-col items-center gap-2 px-3 text-center">
      <span className={`text-[11px] tabular-nums ${slow ? "text-warn" : "text-ink2"}`}>
        第 {at + 1} 步 / 共 {RUN_STEPS.length} 步
      </span>
      <span className={`text-[13px] font-semibold ${slow ? "text-warn" : "text-main"}`}>{stepName(stage)}</span>
      <div className="flex w-full gap-0.5">
        {RUN_STEPS.map((s, i) => (
          <span
            key={s.stage}
            className={`h-1 flex-1 rounded-full ${i < at ? "bg-main" : i === at ? (slow ? "bg-warn" : "bg-main/50") : "bg-line"}`}
          />
        ))}
      </div>
      <span className={`text-xs tabular-nums ${slow ? "font-semibold text-warn" : "text-ink2"}`}>
        {slow ? `已等 ${duration(ms)}` : duration(ms)}
      </span>
    </div>
  );
};

const Stat: React.FC<{ label: string; value: string; note?: string; strong?: boolean; warn?: boolean }> = ({
  label,
  value,
  note,
  strong,
  warn,
}) => (
  <div className={`rounded-xl border bg-panel px-4 py-3 ${strong ? "border-main/50" : "border-line"}`}>
    <div className="text-xs text-ink2">{label}</div>
    <div className={`mt-0.5 text-xl font-bold tabular-nums ${warn ? "text-accent-ink" : strong ? "text-main" : "text-ink"}`}>{value}</div>
    {note && <div className={`mt-0.5 text-xs ${warn ? "text-accent-ink" : "text-ink2"}`}>{note}</div>}
  </div>
);

/** Two runs, number by number: the one compared with on the left, the one on view on the right. */
const RunCompare: React.FC<{ a: BenchRun; b: BenchRun }> = ({ a, b }) => {
  const stepsA = averageSteps(a.pages.filter((p) => !p.error));
  const stepsB = averageSteps(b.pages.filter((p) => !p.error));
  const phases = [...new Set([...Object.keys(stepsA), ...Object.keys(stepsB)])].sort(
    (x, y) => (stepsB[y] ?? stepsA[y] ?? 0) - (stepsB[x] ?? stepsA[x] ?? 0),
  );
  const failed = (r: BenchRun) => r.pages.filter((p) => p.error).length;
  const samePages = a.pages.length === b.pages.length && a.pages.every((p, i) => p.pageId === b.pages[i]?.pageId);
  const settingsDiff = describeChanges(b.settings, a.settings);
  const envNotes = envDifferences(a.env, b.env);
  const perA = perPageMs(a);
  const perB = perPageMs(b);
  const change = perA && perB ? (perB - perA) / perA : null;
  const verdict: { tone: "ok" | "warn" | "info"; text: string } | null =
    change == null
      ? null
      : envNotes.length > 0
        ? {
            tone: "warn",
            text: `两次跑的条件不一样：${envNotes.join("；")}。差别不一定来自设置。想比得准，把两组设置连着各跑一次。`,
          }
        : Math.abs(change) < NOISE_RATIO
          ? {
              tone: "info",
              text:
                settingsDiff.length > 0
                  ? `差别在 ${Math.round(NOISE_RATIO * 100)}% 以内，属于正常波动：这几项改动对速度影响不大。`
                  : `设置一样，差别在 ${Math.round(NOISE_RATIO * 100)}% 以内，属于正常波动。`,
            }
          : settingsDiff.length > 0
            ? {
                tone: "ok",
                text: `第 ${b.number} 次比第 ${a.number} 次${change < 0 ? "快" : "慢"} ${Math.round(Math.abs(change) * 100)}%，两次条件一致，这个差别来自设置。`,
              }
            : {
                tone: "warn",
                text: `设置一样，却差了 ${Math.round(Math.abs(change) * 100)}%。记下的电脑状态看不出原因，可能是别的程序在抢资源。`,
              };
  const anyWarmup = !!(a.env?.warmup || b.env?.warmup);
  const rows: Array<{ label: string; a: number | null; b: number | null; main?: boolean }> = [
    { label: "平均每页", a: perPageMs(a), b: perPageMs(b), main: true },
    { label: "一共用了", a: a.wallMs, b: b.wallMs },
    ...phases.map((phase) => ({ label: phaseName(phase), a: stepsA[phase] ?? null, b: stepsB[phase] ?? null })),
  ];
  return (
    <div className="mx-auto max-w-[820px] space-y-5">
      {verdict && (
        <p
          className={`m-0 rounded-xl border px-4 py-2.5 text-[13px] leading-relaxed ${
            verdict.tone === "warn"
              ? "border-warn/30 bg-warn-soft text-warn"
              : verdict.tone === "ok"
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-line bg-panel text-ink"
          }`}
        >
          {verdict.text}
        </p>
      )}
      {!anyWarmup && Math.abs((stepsA.decode ?? 0) - (stepsB.decode ?? 0)) > 1000 && (
        <p className="m-0 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
          第 {(stepsA.decode ?? 0) > (stepsB.decode ?? 0) ? a.number : b.number} 次包含了加载模型的时间（读图、准备模型{" "}
          {duration(Math.max(stepsA.decode ?? 0, stepsB.decode ?? 0))}），所以显得慢。想比得准，可以把它再跑一次，或者看下面各步的用时。
        </p>
      )}
      {!samePages && (
        <p className="m-0 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
          两次跑的页不一样（{a.scope} 和 {b.scope}），看「平均每页」比看总时间更准。
        </p>
      )}
      <table className="w-full border-collapse overflow-hidden rounded-xl border border-line bg-panel text-[13px]">
        <thead>
          <tr className="border-b border-line text-left text-xs text-ink2">
            <th className="px-3 py-2 font-medium"></th>
            <th className="px-3 py-2 text-right font-medium">第 {a.number} 次</th>
            <th className="px-3 py-2 text-right font-bold text-main">第 {b.number} 次</th>
            <th className="px-3 py-2 text-right font-medium">差别</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className={`border-b border-line/60 last:border-0 ${row.main ? "bg-main-soft/30 font-bold" : ""}`}>
              <td className="px-3 py-1.5 text-ink">{row.label}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{duration(row.a)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-ink">{duration(row.b)}</td>
              <td className="px-3 py-1.5 text-right">
                <Difference a={row.a} b={row.b} />
              </td>
            </tr>
          ))}
          <tr>
            <td className="px-3 py-1.5 text-ink">失败</td>
            <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{failed(a)} 页</td>
            <td className="px-3 py-1.5 text-right tabular-nums text-ink">{failed(b)} 页</td>
            <td />
          </tr>
        </tbody>
      </table>
      <section className="space-y-1.5">
        <h3 className="m-0 text-[13px] font-bold text-ink">
          第 {b.number} 次和第 {a.number} 次的设置差别
        </h3>
        {settingsDiff.length > 0 ? <ChangeList title="" changes={settingsDiff} /> : <p className="m-0 text-[13px] text-ink2">设置一样。</p>}
      </section>
      <section className="space-y-1.5">
        <h3 className="m-0 text-[13px] font-bold text-ink">跑的时候的电脑</h3>
        {a.env || b.env ? (
          <table className="w-full border-collapse overflow-hidden rounded-xl border border-line bg-panel text-[13px]">
            <tbody>
              {(
                [
                  ["可用内存（开始 / 最少）", (e: RunEnv) => `${gb(e.start.memoryAvailable)} / ${gb(e.minAvailable)}`],
                  ["交换空间（最多）", (e: RunEnv) => gb(e.maxSwap ?? e.start.swapUsed)],
                  ["引擎占用（开始 / 最多）", (e: RunEnv) => `${gb(e.start.engine?.total ?? null)} / ${gb(e.maxEngine ?? null)}`],
                  ["电源", (e: RunEnv) => (e.start.onPower === false ? "电池" : "插着电") + (e.start.lowPower ? " · 低电量模式" : "")],
                  ["先预热模型", (e: RunEnv) => (e.warmup ? "是" : "否")],
                  ["引擎版本", (e: RunEnv) => e.start.engineVersion],
                ] as Array<[string, (e: RunEnv) => string]>
              ).map(([label, show]) => (
                <tr key={label} className="border-b border-line/60 last:border-0">
                  <td className="px-3 py-1.5 text-ink">{label}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{a.env ? show(a.env) : "没记录"}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-ink">{b.env ? show(b.env) : "没记录"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="m-0 text-[13px] text-ink2">这两次都是旧版本跑的，没记下当时的电脑状态。</p>
        )}
      </section>
    </div>
  );
};

const Difference: React.FC<{ a: number | null; b: number | null }> = ({ a, b }) => {
  if (a == null || b == null || a <= 0) return <span className="text-ink2">—</span>;
  const change = (b - a) / a;
  if (Math.abs(change) < NOISE_RATIO) return <span className="text-ink2">差不多</span>;
  const pct = Math.round(Math.abs(change) * 100);
  return change < 0 ? <span className="font-semibold text-ok">快 {pct}%</span> : <span className="font-semibold text-warn">慢 {pct}%</span>;
};

/** One page large: the result, the same page from the compared run, or the original. */
const PageLightbox: React.FC<{
  run: BenchRun;
  compared: BenchRun | null;
  index: number;
  view: "result" | "compare" | "original";
  pictures: Map<string, string>;
  originals: Map<string, string>;
  wantPicture: (runId: string, index: number) => void;
  onView: (view: "result" | "compare" | "original") => void;
  onIndex: (index: number) => void;
  onClose: () => void;
  onOpenInSingle?: (page: BenchPage) => void;
}> = ({ run, compared, index, view, pictures, originals, wantPicture, onView, onIndex, onClose, onOpenInSingle }) => {
  const page = run.pages[index];
  const twin = compared?.pages.find((p) => p.pageId === page?.pageId && p.durationMs != null && !p.error) ?? null;
  const viewable = run.pages.filter((p) => p.durationMs != null || p.error).map((p) => p.index);
  const at = viewable.indexOf(index);
  useEffect(() => {
    if (twin && compared) wantPicture(compared.id, twin.index);
  }, [twin, compared, wantPicture]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight" && at < viewable.length - 1) onIndex(viewable[at + 1]);
      if (e.key === "ArrowLeft" && at > 0) onIndex(viewable[at - 1]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [at, viewable, onClose, onIndex]);
  if (!page) return null;
  const url =
    view === "original"
      ? originals.get(page.pageId)
      : view === "compare" && compared && twin
        ? pictures.get(`${compared.id}:${twin.index}`)
        : pictures.get(`${run.id}:${page.index}`);
  const views: Array<{ value: "result" | "compare" | "original"; label: string }> = [
    { value: "result", label: `第 ${run.number} 次` },
    ...(compared && twin ? [{ value: "compare" as const, label: `第 ${compared.number} 次` }] : []),
    { value: "original", label: "原图" },
  ];
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/70 backdrop-blur-xs" onClick={onClose}>
      <div className="flex items-center gap-3 bg-panel px-4 py-2 text-[13px]" onClick={(e) => e.stopPropagation()}>
        <strong className="text-ink">第 {page.pageNumber} 页</strong>
        <span className="tabular-nums text-ink2">{page.error ? `失败：${page.error}` : duration(page.durationMs)}</span>
        <div className="flex gap-0.5">
          {views.map((v) => (
            <button
              key={v.value}
              type="button"
              onClick={() => onView(v.value)}
              className={`rounded-md px-2 py-0.5 ${view === v.value ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"}`}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {onOpenInSingle && (
            <button
              type="button"
              onClick={() => onOpenInSingle(page)}
              className="rounded-md px-2 py-0.5 font-semibold text-main hover:bg-main-soft"
            >
              在单页对比里看
            </button>
          )}
          <button
            type="button"
            aria-label="上一页"
            disabled={at <= 0}
            onClick={() => onIndex(viewable[at - 1])}
            className="rounded p-1 text-ink2 hover:bg-line/60 disabled:opacity-40"
          >
            <Icon icon="carbon:chevron-left" className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label="下一页"
            disabled={at >= viewable.length - 1}
            onClick={() => onIndex(viewable[at + 1])}
            className="rounded p-1 text-ink2 hover:bg-line/60 disabled:opacity-40"
          >
            <Icon icon="carbon:chevron-right" className="h-4 w-4" />
          </button>
          <button type="button" aria-label="关闭" onClick={onClose} className="rounded p-1 text-ink2 hover:bg-line/60">
            <Icon icon="carbon:close" className="h-4 w-4" />
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-4">
        {url ? (
          <img src={url} alt="" className="max-h-full max-w-full object-contain shadow-2xl" onClick={(e) => e.stopPropagation()} />
        ) : (
          <span className="text-[13px] text-white/80">{page.error ? "这一页没有成品" : "正在读取…"}</span>
        )}
      </div>
    </div>
  );
};
