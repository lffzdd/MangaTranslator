import React, { useEffect, useMemo, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { Select } from "@/ui/Select";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { describeChanges } from "./TrialSettings";
import { stageOfPhase } from "./trialStages";
import { AIDiagnosisModal, type AIDiagnosisResult } from "./AIDiagnosisModal";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type { ComicProject, CredentialBinding, PresetProfile, ProjectVolume, QueuedFile, TranslationSettings } from "@/types";
import { cloneLabPages, commandJob, createTranslationJob, fetchPageBlob, removePage, streamJobEvents, type ReadyBackend } from "@/api/client";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels, resolveModelForProvider } from "@/utils/modelService";
import { isExternalCliProvider, needsManagedKey } from "@/config";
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
import { estimateMs } from "@/utils/benchAdvice";
import { fetchSystemLoad, gb, memoryTight, releaseEngineMemory, type RunEnv, type SystemLoad } from "@/utils/machine";
import { MAX_BENCH_RUNS, averageSteps, deleteBenchRuns, loadBenchPicture, loadBenchRuns, saveBenchPicture, saveBenchRun, shrinkPicture, type BenchPage, type BenchRun } from "@/utils/benchRuns";
import { duration, type PageStep } from "./benchmarkTiming";
import { ChangeList, RunCard, RunView, RunCompare, PageLightbox } from "./BenchmarkResults";
import { L, useI18n } from "@/i18n";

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

/** Where a run's settings may come from. */
interface Source {
  id: string;
  label: string;
  hint?: string;
  settings: TranslationSettings;
}

export const BatchBenchmarkLab: React.FC<BatchBenchmarkLabProps> = ({ backend, projects, activeProjectId, onOpenInSingle }) => {
  const { l, locale } = useI18n();
  // Shared by both lab tabs, so switching tabs keeps the same layout.
  const column = useResizablePanel({ storageKey: "manga_studio_lab_column", defaultWidth: 340, min: 280, max: 560, edge: "right" });
  const { currentSettings, activeKeyProfileId, setMaxConcurrency, setVramProfile, cliRuntimeStatus, refreshCliRuntimeStatus } = useSettings();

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
    if (samplePreset === "all") return { start: 0, end: allPages.length, scope: selectedVolumeId ? l("全卷", "Full volume") : l("全部页", "All pages") };
    if (samplePreset === "custom") {
      const parts = customRange.split(/[-–~]/).map((s) => parseInt(s.trim(), 10));
      if (parts.length === 2 && !isNaN(parts[0]) && !isNaN(parts[1]) && parts[1] >= parts[0]) {
        const start = Math.max(0, parts[0] - 1);
        const end = Math.min(allPages.length, parts[1]);
        return { start, end, scope: l("第 {a}–{b} 页", "Pages {a}–{b}", { a: start + 1, b: end }) };
      }
      return { start: 0, end: Math.min(20, allPages.length), scope: l("前 20 页", "First 20 pages") };
    }
    const count = parseInt(samplePreset, 10);
    return { start: 0, end: Math.min(count, allPages.length), scope: l("前 {n} 页", "First {n} pages", { n: count }) };
  }, [allPages.length, samplePreset, customRange, selectedVolumeId, l]);
  const targetPages = useMemo(() => allPages.slice(range.start, range.end), [allPages, range]);

  // ---- Which settings ----------------------------------------------------
  const [userPresets, setUserPresets] = useState<PresetProfile[]>(() => loadUserPresets());
  useEffect(() => {
    const reload = () => setUserPresets(loadUserPresets());
    window.addEventListener(USER_PRESETS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(USER_PRESETS_CHANGED_EVENT, reload);
  }, []);
  const [labVersions, setLabVersions] = useState<Array<{ id: string; pageName?: string; version?: number; settings: TranslationSettings }>>([]);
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
                pageName: meta.page?.name,
                version: meta.version,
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
      {
        id: "work",
        label: l("作品「{title}」现在的参数", "Current settings for \"{title}\"", { title: project?.title ?? l("未选", "None") }),
        settings: workSettings,
      },
      ...[...BUILTIN_PRESETS, ...userPresets].map((preset) => {
        const merged: TranslationSettings = {
          ...workSettings,
          ...preset.settings,
          activeKeyProfileId: workSettings.activeKeyProfileId,
        };
        if (preset.settings.translator && preset.settings.translator !== workSettings.translator) {
          merged.llmModel = resolveModelForProvider(preset.settings.translator, preset.settings.llmModel);
        }
        return {
          id: `preset:${preset.id}`,
          label: preset.name,
          hint: l("预设", "Preset"),
          settings: merged,
        };
      }),
      ...labVersions.map((v) => ({
        id: v.id,
        label: l("{page} · 第 {v} 版", "{page} · v{v}", { page: v.pageName ?? l("一页", "Page"), v: v.version ?? "?" }),
        hint: l("单页对比", "Single-Page Lab"),
        settings: { ...workSettings, ...v.settings, activeKeyProfileId: workSettings.activeKeyProfileId },
      })),
    ],
    [project?.title, workSettings, userPresets, labVersions, l],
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const changes = useMemo(() => describeChanges(trial, source.settings), [trial, source, locale]);
  const changed = useMemo(() => changedKeys(trial, source.settings), [trial, source]);

  useEffect(() => {
    if (!isExternalCliProvider(trial.translator)) return;
    const status = cliRuntimeStatus[trial.translator];
    if (status?.models.length) {
      const nextModel = resolveModelForProvider(trial.translator, trial.llmModel, status.models, status.defaultModel);
      if (nextModel && nextModel !== (trial.llmModel ?? "")) {
        setTrial((current) => (current.translator === trial.translator ? { ...current, llmModel: nextModel } : current));
      }
      return;
    }
    if (backend.status === "ready" && !status) {
      void refreshCliRuntimeStatus(trial.translator, false).catch(() => undefined);
    }
  }, [backend.status, trial.translator, trial.llmModel, cliRuntimeStatus, refreshCliRuntimeStatus]);

  const [trialCredential, setTrialCredential] = useState<CredentialBinding | null>(null);
  const credentialHandle = credentialFor(trialCredential, trial.translator);
  const readiness = getTranslationReadiness(trial.pipelineMode ?? "translate", trial.translator, credentialHandle, trial.llmModel ?? "", {
    requireModel: false,
    locationLabel: l("左侧参数", "Left settings panel"),
    cliStatus: isExternalCliProvider(trial.translator) ? cliRuntimeStatus[trial.translator] ?? null : null,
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
              pages: run.pages.map((p) => (p.index === index ? { ...p, error: event.error || L("这一页失败了", "This page failed") } : p)),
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
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const estimate = useMemo(() => estimateMs(runs, trial, targetPages.length, KNOB_KEYS), [runs, trial, targetPages.length, locale]);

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
  }, [shown, currentSettings, applyNotice, locale]);
  const applyShown = () => {
    if (!shown || !applyPlan) return;
    if (applyPlan.machine.length > 0) {
      if (applyPlan.machinePatch.maxConcurrency != null) setMaxConcurrency(applyPlan.machinePatch.maxConcurrency);
      if (applyPlan.machinePatch.vramProfile) setVramProfile(applyPlan.machinePatch.vramProfile);
    }
    if (applyPlan.work.length > 0) saveProjectSettings(shown.projectId, { ...applyPlan.workNow, ...applyPlan.workPatch });
    setApplyOpen(false);
    setApplyNotice(l("已用第 {n} 次的设置。", "Applied settings from Run #{n}.", { n: shown.number }));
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
        body: JSON.stringify({ metrics, credentialHandle: credentialHandle ?? undefined, translator: run.settings.translator, locale }),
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
          report: L("没拿到建议：{err}", "Could not get diagnosis: {err}", { err: err instanceof Error ? err.message : String(err) }),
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
      settingsName: l("跑分第 {n} 次的参数", "Benchmark Run #{n} Settings", { n: run.number }),
    });

  // ---- Layout ---------------------------------------------------------------
  return (
    <div
      className="grid flex-1 overflow-hidden bg-sunk select-none"
      style={{ gridTemplateColumns: `${column.width}px minmax(0, 1fr) 18rem`, gridTemplateRows: "auto minmax(0, 1fr) auto" }}
    >
      {/* Left: which pages, which settings */}
      <div className="relative row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-r border-line bg-panel">
        <ResizeEdge {...column.edgeProps} inside label={l("调整左栏宽度", "Resize left panel")} />
        <div className="flex min-w-0 items-baseline gap-2 border-b border-line px-4 py-2">
          <h2 className="m-0 shrink-0 self-center text-[15px] font-bold text-ink">{l("多页跑分", "Batch Benchmark")}</h2>
          <p className="m-0 min-w-0 self-center truncate text-[13px] text-ink2">
            {l("连续跑一批页，看多快、哪一步慢、成品好不好", "Run a batch of pages to measure speed, bottlenecks, and quality")}
          </p>
        </div>

        <div className="min-h-0 overflow-y-auto">
          <div className="space-y-2.5 border-b border-line px-4 py-3.5">
            <div className="text-[13px] font-bold text-ink">{l("1　跑哪些页", "1 Pages to Test")}</div>
            <div className="space-y-1.5">
              <Select
                size="sm"
                aria-label={l("作品", "Project")}
                value={selectedProjectId}
                onChange={setSelectedProjectId}
                disabled={isRunning}
                options={projects.map((p) => ({
                  value: p.id,
                  label: l("{title}（{n} 页）", "{title} ({n} pages)", { title: p.title, n: p.pageCount || 0 }),
                }))}
              />
              {projectVolumes.length > 1 && (
                <Select
                  size="sm"
                  aria-label={l("卷", "Volume")}
                  value={selectedVolumeId}
                  onChange={setSelectedVolumeId}
                  disabled={isRunning}
                  options={[
                    { value: "", label: l("全部卷（{n} 页）", "All Volumes ({n} pages)", { n: project?.pageCount || 0 }) },
                    ...projectVolumes.map((vol, idx) => ({
                      value: vol.id,
                      label: l("{name}（{n} 页）", "{name} ({n} pages)", { name: volumeLabel(vol.name, idx), n: vol.pageCount }),
                    })),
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
                  {preset === "all"
                    ? selectedVolumeId
                      ? l("全卷", "Volume")
                      : l("全部", "All")
                    : preset === "custom"
                      ? l("自己选", "Custom")
                      : l("前 {n} 页", "First {n}", { n: preset })}
                </button>
              ))}
            </div>
            {samplePreset === "custom" && (
              <input
                type="text"
                placeholder={l("例如 1-50", "e.g. 1-50")}
                value={customRange}
                onChange={(e) => setCustomRange(e.target.value)}
                disabled={isRunning}
                className="h-[30px] w-full rounded-lg border border-line bg-bg px-2.5 text-[13px] text-ink"
              />
            )}
            <p className="m-0 text-xs text-ink2">
              {l("共 {total} 页，这次跑 {count} 页（{scope}）", "{total} pages total · running {count} ({scope})", {
                total: allPages.length,
                count: targetPages.length,
                scope: range.scope,
              })}
            </p>
          </div>

          <div className="space-y-2.5 border-b border-line px-4 py-3.5">
            <div className="text-[13px] font-bold text-ink">{l("2　用哪套参数", "2 Base Settings")}</div>
            <Select
              size="sm"
              aria-label={l("用哪套参数", "Base settings")}
              value={source.id}
              onChange={setSourceId}
              disabled={isRunning}
              options={sources.map((s) => ({ value: s.id, label: s.label, hint: s.hint }))}
            />
            <p className="m-0 text-xs leading-relaxed text-ink2">
              {l(
                "在单页对比里调好的版本，也可以拿来这里跑一批页，看换了页还行不行。",
                "Versions tuned in Single-Page Lab can also be tested here across a batch of pages.",
              )}
            </p>
          </div>

          <div className="space-y-3 px-4 py-3.5">
            <div className="flex items-baseline justify-between gap-2">
              <div className="text-[13px] font-bold text-ink">{l("3　影响速度的设置", "3 Speed Settings")}</div>
              {changes.length > 0 && (
                <button
                  type="button"
                  disabled={isRunning}
                  onClick={() => setTrial({ ...source.settings })}
                  className="text-xs text-ink2 hover:text-ink"
                >
                  {l("全部还原", "Reset all")}
                </button>
              )}
            </div>
            <p className="m-0 -mt-1.5 text-xs text-ink2">
              {l("只对这次跑分有效，不会改作品和本机的设置。", "Applies to this benchmark only; project and machine settings stay unchanged.")}
            </p>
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
                    row.key === "llmModel"
                      ? {
                          models:
                            isExternalCliProvider(trial.translator) && cliRuntimeStatus[trial.translator]?.models.length
                              ? cliRuntimeStatus[trial.translator]!.models
                              : getAvailableModels(trial.translator).models,
                          busy: false,
                          error: null,
                        }
                      : undefined
                  }
                  onRefreshModels={
                    row.key === "llmModel" && isExternalCliProvider(trial.translator) && backend.status === "ready"
                      ? () => void refreshCliRuntimeStatus(trial.translator, true).catch(() => undefined)
                      : undefined
                  }
                  onChange={(next) => {
                    if (isRunning) return;
                    setTrial((current) => {
                      const updated = { ...current, [row.key]: next } as TranslationSettings;
                      if (row.key === "translator") {
                        const target = next as TranslationSettings["translator"];
                        const status = isExternalCliProvider(target) ? cliRuntimeStatus[target] : null;
                        updated.llmModel = resolveModelForProvider(target, undefined, status?.models, status?.defaultModel);
                      }
                      return updated;
                    });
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
              {l("停下第 {n} 次", "Stop Run #{n}", { n: live?.run.number ?? "" })}
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleStart()}
              disabled={targetPages.length === 0 || backend.status !== "ready" || !readiness.canStart}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-main py-2.5 text-[13px] font-semibold text-on-main shadow-xs hover:bg-main/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <Icon icon="carbon:play-filled-alt" className="h-4 w-4" />
              {changes.length > 0
                ? l("跑第 {n} 次 · {pages} 页 · 改了 {c} 项", "Run #{n} · {pages} pages · {c} changed", {
                    n: nextNumber,
                    pages: targetPages.length,
                    c: changes.length,
                  })
                : l("跑第 {n} 次 · {pages} 页", "Run #{n} · {pages} pages", { n: nextNumber, pages: targetPages.length })}
            </button>
          )}
          {!isRunning && targetPages.length > 0 && (
            <div className="space-y-1.5 text-xs leading-relaxed">
              <div className="text-ink2">
                {estimate ? (
                  locale === "en" ? (
                    <>
                      Est. ~<strong className="text-ink tabular-nums">{duration(estimate.ms)}</strong> ({estimate.basis}).{" "}
                    </>
                  ) : (
                    <>
                      预计 <strong className="text-ink tabular-nums">{duration(estimate.ms)}</strong> 左右，{estimate.basis}。
                    </>
                  )
                ) : (
                  l("第一次跑这组设置，跑完才知道要多久。", "First run with these settings—timing will be known after completion. ")
                )}
                {l("开跑前会先用 1 页预热、载入模型，这一页不算成绩。", "Runs 1 warm-up page first to load models (excluded from timing).")}
              </div>
              {memoryTight(idleLoad) && (
                <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-warn">
                  {l(
                    "现在内存紧张（可用 {avail}，交换空间 {swap}），跑出来会偏慢，和别的次数比不准。建议先关掉用不着的程序。",
                    "Memory is tight ({avail} free, {swap} swap). Results may be slower and less comparable—consider closing unused apps.",
                    { avail: gb(idleLoad?.memoryAvailable ?? null), swap: gb(idleLoad?.swapUsed ?? null, 0) },
                  )}
                </div>
              )}
              {idleLoad?.lowPower && (
                <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-warn">
                  {l("开着低电量模式，会明显变慢。", "Low Power Mode is enabled, which significantly slows down runs.")}
                </div>
              )}
            </div>
          )}
          {!readiness.canStart && readiness.blockedReason && (
            <div className="rounded-lg border border-warn/30 bg-warn-soft p-2 text-xs leading-relaxed text-warn">
              {readiness.blockedReason}
              <span className="block text-ink2">
                {l(
                  "只想测本机有多快，可以把翻译服务换成「仅涂白（不翻译填字）」。",
                  "To benchmark local hardware only, switch the translator to \"Clean Only (No Translation)\".",
                )}
              </span>
            </div>
          )}
        </div>
      </div>

      {/* Center: the run on view, or two runs side by side */}
      <div className="row-span-3 grid min-h-0 min-w-0 grid-rows-subgrid overflow-hidden">
        <div className="relative flex min-w-0 items-center gap-2 border-b border-line bg-panel px-4 py-2 text-[13px]">
          {shown ? (
            <>
              <strong className="shrink-0 text-ink">{l("第 {n} 次", "Run #{n}", { n: shown.number })}</strong>
              <span className="min-w-0 truncate text-ink2">
                {shown.projectTitle} · {shown.scope}
              </span>
              <div className="ml-auto flex shrink-0 items-center gap-1.5">
                <span className="text-ink2">{l("和", "vs.")}</span>
                <div className="w-[120px]">
                  <Select
                    size="sm"
                    aria-label={l("和哪一次比", "Compare with run")}
                    value={compared?.id ?? ""}
                    onChange={(id) => setCompareRunId(id || null)}
                    options={[
                      { value: "", label: l("不比", "None") },
                      ...runs.filter((r) => r.id !== shown.id).map((r) => ({ value: r.id, label: l("第 {n} 次", "Run #{n}", { n: r.number }) })),
                    ]}
                  />
                </div>
                {shown.id !== live?.run.id && (
                  <button
                    type="button"
                    onClick={() => setApplyOpen((v) => !v)}
                    className="rounded-md px-2 py-1 font-semibold text-main hover:bg-main-soft"
                  >
                    {l("用这组设置", "Apply Settings")}
                  </button>
                )}
              </div>
              {applyOpen && applyPlan && (
                <div className="absolute right-3 top-full z-20 mt-1 w-[340px] space-y-2.5 rounded-xl border border-line bg-panel p-3.5 text-[13px] shadow-lg">
                  {applyPlan.machine.length === 0 && applyPlan.work.length === 0 ? (
                    <p className="m-0 text-ink2">
                      {l("第 {n} 次的设置和现在的一样，不用改。", "Run #{n} already matches your current settings.", { n: shown.number })}
                    </p>
                  ) : (
                    <>
                      {applyPlan.machine.length > 0 && (
                        <ChangeList title={l("本机（所有作品）", "This Machine (All Projects)")} changes={applyPlan.machine} />
                      )}
                      {applyPlan.work.length > 0 && (
                        <ChangeList
                          title={l("作品「{title}」", "Project \"{title}\"", { title: shown.projectTitle })}
                          changes={applyPlan.work}
                        />
                      )}
                      <p className="m-0 text-xs text-ink2">{l("翻译服务和模型不会改。", "Translator provider and model will not be changed.")}</p>
                      <div className="flex justify-end gap-2">
                        <button
                          type="button"
                          onClick={() => setApplyOpen(false)}
                          className="rounded-md px-2.5 py-1 text-ink2 hover:bg-line/60"
                        >
                          {l("先不改", "Cancel")}
                        </button>
                        <button
                          type="button"
                          onClick={applyShown}
                          className="rounded-md bg-main px-2.5 py-1 font-semibold text-on-main hover:bg-main/90"
                        >
                          {l("改", "Apply")}
                        </button>
                      </div>
                    </>
                  )}
                </div>
              )}
            </>
          ) : (
            <span className="text-ink2">{l("还没有跑过", "No runs yet")}</span>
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
              {l(
                "选好页和参数，点左下角开始。跑完这里会显示：一共用了多久、平均每页多久、每一步各占多少、最慢的几页，以及每一页的成品。",
                "Choose pages and settings, then click Run on the bottom left. You'll see total time, time per page, step breakdown, slowest pages, and every finished page.",
              )}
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
                {shown.changes.length > 0
                  ? l("参数来自「{src}」 · 改了 {list}", "From \"{src}\" · Changed {list}", {
                      src: shown.sourceName,
                      list: shown.changes.map((c) => `${c.label} ${c.from} → ${c.to}`).join(l("、", ", ")),
                    })
                  : l("参数来自「{src}」 · 没有改动", "From \"{src}\" · Unchanged", { src: shown.sourceName })}
              </span>
            </>
          )}
        </div>
      </div>

      {/* Right: every run */}
      <div className="row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-l border-line bg-panel">
        <div className="flex items-center justify-between border-b border-line px-4 py-2">
          <div className="text-[13px] font-bold text-ink">
            {l("跑过的", "Runs")}
            {runs.length > 0 && <span className="ml-1 font-normal text-ink2">{runs.length}</span>}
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
          {runs.length === 0 && !live && <p className="px-1 text-[13px] text-ink2">{l("每跑一次，这里多一条记录。", "Completed runs appear here.")}</p>}
        </div>
        <div className="border-t border-line bg-sunk px-4 py-3 text-xs leading-relaxed text-ink2">
          {l(
            "保留最近 {n} 次。选一次，在上方「和」里挑另一次，就能并排比。",
            "Keeps the last {n} runs. Select one and pick another in \"vs.\" above to compare side by side.",
            { n: MAX_BENCH_RUNS },
          )}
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
