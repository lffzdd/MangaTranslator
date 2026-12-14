import React, { useState, useEffect, useRef, useMemo } from "react";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { Select } from "@/ui/Select";
import { Icon } from "@iconify/react";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { LabCredentialPicker } from "./LabCredentialPicker";
import { useSettings, getTranslationReadiness } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import type {
  ComicProject,
  ProjectVolume,
  QueuedFile,
  CredentialBinding,
  PresetProfile,
  TranslationSettings,
  TranslatorKey,
} from "@/types";
import {
  commandJob,
  createTranslationJob,
  streamJobEvents,
  fetchPageBlob,
  fetchPageStep,
  getPageRegions,
  uploadPage,
  removePage,
  type ReadyBackend,
} from "@/api/client";
import { StepViewer, maskToOverlay, type TrialSteps } from "./StepViewer";
import type { DetectionTrace } from "./StepInside";
import { sampleFile } from "./PipelineSample";
import { STAGE_BY_ID, type StageId } from "@/pipeline/stages";
import { SETTING_GROUPS, changedKeys } from "@/screens/settings/schema";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels } from "@/utils/modelService";
import { getTranslatorLabel, needsManagedKey } from "@/config";
import { loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { volumeLabel } from "@/utils/volumeLabel";
import { addUserPreset, loadUserPresets, USER_PRESETS_CHANGED_EVENT } from "@/utils/userPresets";
import { buildConfigPayload } from "@/utils/translationConfig";
import { BUILTIN_PRESETS } from "@/screens/settings/presets";
import { TrialSettings, describeChanges, type SettingChange } from "./TrialSettings";
import { TrialRunCard, stageOfPhase, type LiveRun } from "./TrialRunCard";
import { clearLabTrials, fingerprint, loadLabTrials, saveLabTrial, MAX_LAB_TRIALS, type StoredLabTrial, type StoredStepFile } from "@/utils/labTrials";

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
  /** Everything the trial ran with, and what it changed from where it started. */
  settings: TranslationSettings;
  baselineName: string;
  changes: SettingChange[];
  /** The picture it ran on, to tell whether a later run can reuse its steps. */
  source: File | Blob;
  /** Its content fingerprint: a later run on the same picture can reuse its steps. */
  sourceHash: string;
  /** Set when this trial reused an earlier one's steps up to this one. */
  rerun?: { from: StageId; parentLabel: string; continues?: boolean };
  /** Set when the trial stopped after this step; it can be continued. */
  stoppedAfter?: StageId;
}

/**
 * The engine's name for each step a trial can be rerun from (the steps before
 * it are reused) or stop after (the trial can be continued later).
 */
const ENGINE_STAGE: Partial<Record<StageId, string>> = {
  detect: "detection",
  ocr: "ocr",
  merge: "merge",
  translate: "translation",
  mask: "mask",
  inpaint: "inpainting",
  render: "render",
};
/** Steps a trial can stop after. */
const STOP_STAGES: StageId[] = ["detect", "ocr", "merge", "translate", "mask", "inpaint"];
const STAGE_ORDER: StageId[] = ["prepare", "detect", "ocr", "merge", "translate", "mask", "inpaint", "render"];
const ENGINE_PHASES: Record<StageId, string[]> = {
  prepare: ["decode", "preprocessing"],
  detect: ["detection"],
  ocr: ["ocr"],
  merge: ["text_merge"],
  translate: ["translation"],
  mask: ["mask"],
  inpaint: ["inpainting"],
  render: ["rendering"],
};

/**
 * The earliest step a change of settings affects, or null when nothing that
 * changes the picture differs (运行速度 settings never do).
 */
function firstAffectedStage(settings: TranslationSettings, previous: TranslationSettings): StageId | null {
  const changed = changedKeys(settings, previous);
  let first: StageId | null = null;
  for (const group of SETTING_GROUPS) {
    if (!group.stage || !group.rows.some((row) => changed.has(row.key))) continue;
    if (first === null || STAGE_ORDER.indexOf(group.stage) < STAGE_ORDER.indexOf(first)) first = group.stage;
  }
  return first;
}

/** What a trial kept, as plain data, besides its pictures (see utils/labTrials). */
type TrialMeta = Omit<Snapshot, "id" | "createdAt" | "resultBlob" | "resultUrl" | "sourceUrl" | "source" | "steps"> & {
  steps: Pick<TrialSteps, "canvas" | "regions" | "candidates" | "maskMethod" | "dilation"> | null;
};

/** A trial's step view from its kept files; ``url`` makes (and tracks) object URLs. */
async function stepsFromFiles(
  data: NonNullable<TrialMeta["steps"]>,
  files: Partial<Record<StoredStepFile, Blob>>,
  url: (blob: Blob | null | undefined) => string | null,
): Promise<TrialSteps> {
  return {
    ...data,
    maskOverlayUrl: files.mask ? await maskToOverlay(files.mask) : null,
    baseUrl: url(files.base),
    preparedUrl: url(files.prepared),
    dbUrl: url(files.db),
    fragmentsUrl: url(files.fragments),
    crfUrl: url(files.crf),
    textmapUrl: url(files.textmap),
  };
}

const trialNumber = (label: string) => Number(/第 (\d+) 次/.exec(label)?.[1] ?? 0);

interface SinglePageLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  /** Opens the explainer at a step. */
  onExplain?: (stage: StageId) => void;
  /** From the explainer: open this step's settings, optionally with the sample page loaded. */
  request?: { stage: StageId; withSample: boolean; nonce: number } | null;
}

export const SinglePageLab: React.FC<SinglePageLabProps> = ({ onExplain, request, backend, projects, activeProjectId }) => {
  // Shared by both lab tabs, so switching tabs keeps the same layout.
  const column = useResizablePanel({ storageKey: "manga_studio_lab_column", defaultWidth: 340, min: 280, max: 560, edge: "right" });
  const { currentSettings, activeKeyProfileId } = useSettings();

  // Every setting of a trial lives here, starting from 翻译参数 or a preset.
  // Experimenting must never change a project's settings; keep a result with 存为预设.
  const [baseline, setBaseline] = useState<{ id: string; name: string; settings: TranslationSettings }>(() => ({
    id: "current",
    name: "当前翻译参数",
    settings: { ...currentSettings },
  }));
  const [trial, setTrial] = useState<TranslationSettings>(() => ({ ...currentSettings }));
  const [trialCredential, setTrialCredential] = useState<CredentialBinding | null>(null);
  const [settingsFocus, setSettingsFocus] = useState<{ stage: StageId; nonce: number } | null>(null);
  const [presetName, setPresetName] = useState("");
  const [presetNotice, setPresetNotice] = useState<string | null>(null);
  const [userPresets, setUserPresets] = useState<PresetProfile[]>(() => loadUserPresets());
  useEffect(() => {
    const reload = () => setUserPresets(loadUserPresets());
    window.addEventListener(USER_PRESETS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(USER_PRESETS_CHANGED_EVENT, reload);
  }, []);
  useEffect(() => {
    if (!request) return;
    setSettingsFocus({ stage: request.stage, nonce: request.nonce });
    if (!request.withSample) return;
    let alive = true;
    void sampleFile()
      .then((file) => {
        if (!alive) return;
        setSourceFile(file);
        setSourceFileName(file.name);
        setSelectedPageId("");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [request]);
  const trialTranslator = trial.translator;
  const trialModel = trial.llmModel ?? "";
  const pipelineMode = trial.pipelineMode ?? "translate";
  const pendingChanges = useMemo(() => describeChanges(trial, baseline.settings), [trial, baseline]);

  const startFrom = (id: string) => {
    const preset = [...BUILTIN_PRESETS, ...userPresets].find((p) => p.id === id);
    const settings: TranslationSettings = preset
      ? { ...currentSettings, ...preset.settings, activeKeyProfileId: currentSettings.activeKeyProfileId }
      : { ...currentSettings };
    setBaseline({ id: preset?.id ?? "current", name: preset?.name ?? "当前翻译参数", settings });
    setTrial(settings);
    if (settings.translator !== trial.translator) setTrialCredential(null);
  };

  const changeSetting = (key: keyof TranslationSettings, value: unknown) => {
    setTrial((current) => {
      const next = { ...current, [key]: value } as TranslationSettings;
      if (key === "translator") {
        // A key and a model name both belong to one provider.
        const models = getAvailableModels(value as TranslatorKey).models;
        if (!models.includes(next.llmModel ?? "")) next.llmModel = models[0] ?? "";
      }
      return next;
    });
    if (key === "translator") setTrialCredential(null);
  };

  const trialCredentialHandle = credentialFor(trialCredential, trialTranslator);
  const trialReadiness = getTranslationReadiness(pipelineMode, trialTranslator, trialCredentialHandle, trialModel, {
    requireModel: false,
    locationLabel: "左侧参数",
  });

  // Source image selection
  const [sourceFile, setSourceFile] = useState<File | Blob | null>(null);
  const [sourceFileName, setSourceFileName] = useState<string>("sample.png");
  const [sourcePreviewUrl, setSourcePreviewUrl] = useState<string | null>(null);

  // Project & volume page picker (prefer first project that actually has pages)
  const defaultProjectId = activeProjectId || projects.find((p) => (p.pageCount || 0) > 0)?.id || projects[0]?.id || "";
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
  const [runError, setRunError] = useState<string | null>(null);
  const [live, setLive] = useState<LiveRun | null>(null);
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const runningJob = useRef<string | null>(null);
  /** The last step a trial runs; "render" runs them all. */
  const [stopAt, setStopAt] = useState<StageId>("render");

  // Snapshot history
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [sourceHash, setSourceHash] = useState<string | null>(null);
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

  useEffect(() => {
    setSourceHash(null);
    if (!sourceFile) return;
    let alive = true;
    void fingerprint(sourceFile).then((hash) => alive && setSourceHash(hash));
    return () => {
      alive = false;
    };
  }, [sourceFile]);

  // Trials from earlier sessions: the newest few are kept on this computer.
  useEffect(() => {
    let alive = true;
    void loadLabTrials()
      .then(async (stored) => {
        const restored: Snapshot[] = [];
        for (const trial of stored) {
          const meta = trial.meta as unknown as TrialMeta;
          const url = (blob: Blob | null | undefined) => {
            if (!blob) return null;
            const made = URL.createObjectURL(blob);
            blobUrlsRef.current.add(made);
            return made;
          };
          const steps = meta.steps ? await stepsFromFiles(meta.steps, trial.files, url) : null;
          if (steps?.maskOverlayUrl) blobUrlsRef.current.add(steps.maskOverlayUrl);
          restored.push({
            ...meta,
            id: trial.id,
            createdAt: trial.createdAt,
            source: trial.source,
            resultBlob: trial.result,
            resultUrl: url(trial.result)!,
            sourceUrl: url(trial.source)!,
            steps,
          });
        }
        if (!alive || restored.length === 0) return;
        // A trial run before these loaded stays on top.
        setSnapshots((current) => [...current, ...restored.filter((r) => !current.some((c) => c.id === r.id))]);
        setActiveSnapshotId((current) => current ?? restored[0].id);
      })
      .catch((error) => console.warn("Could not load earlier lab trials:", error));
    return () => {
      alive = false;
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
  const handleRunTrial = async (rerun?: { parent: Snapshot; stage: StageId; continues?: boolean }) => {
    if (!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart) return;
    setIsRunning(true);
    setRunError(null);
    setStopping(false);
    const startIndex = rerun ? STAGE_ORDER.indexOf(rerun.stage) : 0;
    // Stopping before the first step that runs makes no sense: run to the end.
    const stopAfter = stopAt !== "render" && STAGE_ORDER.indexOf(stopAt) >= startIndex ? stopAt : undefined;
    const runLabel = `第 ${Math.max(0, ...snapshots.map((s) => trialNumber(s.label))) + 1} 次 · ${getTranslatorLabel(trial.translator)}`;
    const runSourceHash = sourceHash ?? (await fingerprint(sourceFile));
    const startedAt = Date.now();
    setLive({
      label: runLabel,
      from: rerun?.stage,
      parentLabel: rerun?.parent.label.split(" · ")[0],
      stopAfter,
      started: { prepare: startedAt },
      ended: {},
      current: "prepare",
    });
    // The step a failure belongs to: the one running when it happened.
    let currentStage: StageId | null = "prepare";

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
        sourceFile,
      );
      uploaded = true;

      // 2. Build configuration snapshot (trial-scoped engine/model overrides)
      const trialSettings = trial;
      const trialChanges = pendingChanges;
      const fullConfig = buildConfigPayload(trialSettings);
      // Ask the engine to keep each step's output so the trial can be viewed
      // step by step, and rerun from a later step.
      const snapshotId = `snap-${Date.now()}`;
      fullConfig.keepSteps = true;
      fullConfig.trialId = snapshotId;
      if (rerun) fullConfig.resumeFrom = { trialId: rerun.parent.id, stage: ENGINE_STAGE[rerun.stage] };
      if (stopAfter) fullConfig.stopAfter = ENGINE_STAGE[stopAfter];
      const job = await createTranslationJob(readyBackend, {
        projectId: null,
        pageIds: [trialPageId],
        config: fullConfig,
        credentialHandle: trialCredentialHandle ?? undefined,
      });
      runningJob.current = job.id;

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
            const stage = event.pageId ? stageOfPhase(event.phase) : null;
            if (stage && stage !== currentStage) {
              const at = Date.now();
              const previous = currentStage;
              currentStage = stage;
              setLive(
                (run) =>
                  run && {
                    ...run,
                    current: stage,
                    started: { ...run.started, [stage]: at },
                    ended: previous ? { ...run.ended, [previous]: at } : run.ended,
                  },
              );
            }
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
        controller.signal,
      );

      if (jobFailed || failureMessage) {
        if (rerun && (failureMessage as string | null)?.includes("no longer kept")) {
          throw new Error("这次试跑的前几步已经不在了（引擎只保留最近 8 次试跑），请整页重跑。");
        }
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
      let stepData: TrialMeta["steps"] = null;
      let files: Partial<Record<StoredStepFile, Blob>> = {};
      try {
        const step = (name: Parameters<typeof fetchPageStep>[2]) => fetchPageStep(readyBackend, trialPageId, name).catch(() => null);
        const [regions, mask, base, prepared, db, candidates, fragments, crf, textmap] = await Promise.all([
          getPageRegions(readyBackend, trialPageId),
          step("mask"),
          step("base"),
          step("prepared"),
          step("db"),
          step("candidates"),
          step("fragments"),
          step("crf"),
          step("textmap"),
        ]);
        files = Object.fromEntries(
          Object.entries({ mask, base, prepared, db, fragments, crf, textmap }).filter(([, blob]) => blob),
        ) as Partial<Record<StoredStepFile, Blob>>;
        const trace = candidates
          ? ((await candidates
              .text()
              .then(JSON.parse)
              .catch(() => null)) as DetectionTrace | null)
          : null;
        stepData = {
          canvas: regions?.canvas ?? null,
          regions: (regions?.regions ?? []).map((r) => ({
            id: r.id,
            lines: r.lines,
            bbox: r.bbox,
            sourceText: r.sourceText,
            translation: r.translation,
            direction: r.direction,
          })),
          candidates: trace,
          maskMethod: trialSettings.maskMethod ?? "fit_text",
          dilation: trialSettings.maskDilationOffset,
        };
        steps = await stepsFromFiles(stepData, files, (blob) => {
          if (!blob) return null;
          const url = URL.createObjectURL(blob);
          blobUrlsRef.current.add(url);
          return url;
        });
        if (steps.maskOverlayUrl) blobUrlsRef.current.add(steps.maskOverlayUrl);
      } catch (error) {
        console.warn("Could not read the trial's intermediate steps:", error);
      }

      // 5. Create new snapshot
      if (rerun) {
        // Steps before the rerun were reused: keep the parent's times for them.
        const reused = STAGE_ORDER.slice(0, STAGE_ORDER.indexOf(rerun.stage)).flatMap((stage) => ENGINE_PHASES[stage]);
        const earlier = Object.fromEntries(
          Object.entries(rerun.parent.phaseBreakdown).filter(([phase]) => reused.includes(phase) && phase !== "decode"),
        );
        phaseBreakdown = { ...earlier, ...phaseBreakdown };
      }
      const newSnapshot: Snapshot = {
        id: snapshotId,
        source: sourceFile,
        sourceHash: runSourceHash,
        rerun: rerun ? { from: rerun.stage, parentLabel: rerun.parent.label.split(" · ")[0], continues: rerun.continues } : undefined,
        createdAt: Date.now(),
        label: runLabel,
        stoppedAfter: stopAfter,
        configSummary: trialChanges.length === 0 ? `${baseline.name}，未改动` : trialChanges.map((c) => `${c.label} ${c.to}`).join(" · "),
        baselineName: baseline.name,
        changes: trialChanges,
        settings: trialSettings,
        totalDurationMs: durationMs,
        phaseBreakdown: phaseBreakdown,
        resultBlob,
        resultUrl,
        sourceUrl,
        steps,
      };

      setSnapshots((prev) => [newSnapshot, ...prev]);
      setLive(null);
      // Keep it for later sessions (the newest few only).
      const { id, createdAt, resultBlob: result, resultUrl: _r, sourceUrl: _s, source, steps: _steps, ...rest } = newSnapshot;
      const meta: TrialMeta = { ...rest, steps: stepData };
      void saveLabTrial({ id, createdAt, meta: meta as unknown as Record<string, unknown>, source, result, files } satisfies StoredLabTrial).catch(
        (error) => console.warn("Could not keep the lab trial:", error),
      );
      if (!activeSnapshotId) {
        setActiveSnapshotId(newSnapshot.id);
      } else {
        // If an active snapshot existed, make the new one the active and the old one compare target!
        setCompareSnapshotId(activeSnapshotId);
        setActiveSnapshotId(newSnapshot.id);
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const canceled = runningJob.current !== null && stoppingRef.current;
      const at = Date.now();
      setLive((run) =>
        run
          ? {
              ...run,
              ended: currentStage ? { ...run.ended, [currentStage]: at } : run.ended,
              failed: { stage: currentStage, message: msg, canceled },
            }
          : run,
      );
      if (!runningJob.current) setRunError(msg);
    } finally {
      runningJob.current = null;
      stoppingRef.current = false;
      setStopping(false);
      if (uploaded) {
        void removePage(readyBackend, trialPageId).catch(() => {});
      }
      setIsRunning(false);
    }
  };

  const activeSnapshot = snapshots.find((s) => s.id === activeSnapshotId) || snapshots[0] || null;
  // Only the steps after the earliest changed one need to run again.
  // A stopped trial can also be continued from the step after the last one it ran.
  const rerunPlan = useMemo(() => {
    if (!activeSnapshot || !sourceHash || activeSnapshot.sourceHash !== sourceHash) return null;
    const changed = firstAffectedStage(trial, activeSnapshot.settings);
    if (changed === "prepare") return null;
    const next = activeSnapshot.stoppedAfter ? STAGE_ORDER[STAGE_ORDER.indexOf(activeSnapshot.stoppedAfter) + 1] : null;
    const candidates = [changed, next].filter((stage): stage is StageId => !!stage && !!ENGINE_STAGE[stage]);
    if (candidates.length === 0) return null;
    const stage = candidates.reduce((a, b) => (STAGE_ORDER.indexOf(a) <= STAGE_ORDER.indexOf(b) ? a : b));
    return {
      parent: activeSnapshot,
      stage,
      continues: stage === next && (!changed || STAGE_ORDER.indexOf(changed) >= STAGE_ORDER.indexOf(stage)),
    };
  }, [activeSnapshot, sourceHash, trial]);
  const stopTrial = () => {
    if (!runningJob.current || backend.status !== "ready") return;
    stoppingRef.current = true;
    setStopping(true);
    void commandJob(backend as ReadyBackend, runningJob.current, "cancel").catch(() => {});
  };
  const compareSnapshot = snapshots.find((s) => s.id === compareSnapshotId) || null;

  return (
    // Three columns, each its own block: header / body / footer. The columns
    // share the grid's three rows (subgrid), so headers and footers line up
    // across them whatever their content.
    <div
      className="grid flex-1 overflow-hidden bg-sunk select-none"
      style={{ gridTemplateColumns: `${column.width}px minmax(0, 1fr) 18rem`, gridTemplateRows: "auto minmax(0, 1fr) auto" }}
    >
      {/* Left: the page and the settings to run with */}
      <div className="relative row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-r border-line bg-panel">
        <ResizeEdge {...column.edgeProps} inside label="调整左栏宽度" />
        <div
          className="flex min-w-0 items-baseline gap-2 border-b border-line px-4 py-2"
          title="换一组参数跑一页，和原图或上一次结果对比画面与耗时。"
        >
          <h2 className="m-0 shrink-0 self-center text-[15px] font-bold text-ink">单页试跑</h2>
          <p className="m-0 min-w-0 self-center truncate text-[13px] text-ink2">换一组参数跑一页，对比画面与耗时</p>
        </div>

        <div className="flex min-h-0 flex-col">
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
            <div className="space-y-2.5 px-4 py-3.5">
              <div>
                <div className="text-[13px] font-bold text-ink">2　这次用的参数</div>
                <div className="mt-0.5 text-xs text-ink2">全部参数都能改，只影响试跑，不改作品的设置。</div>
              </div>

              <div className="space-y-1.5">
                <span className="text-xs font-medium text-ink2">从哪套参数开始</span>
                <Select
                  size="sm"
                  aria-label="从哪套参数开始"
                  value={baseline.id}
                  onChange={startFrom}
                  options={[
                    { value: "current", label: "当前翻译参数" },
                    ...BUILTIN_PRESETS.map((p) => ({ value: p.id, label: p.name, hint: p.description })),
                    ...userPresets.map((p) => ({ value: p.id, label: p.name, hint: p.description ?? "我的预设" })),
                  ]}
                />
              </div>

              <div className="flex items-center justify-between text-xs">
                <span className={pendingChanges.length > 0 ? "font-bold text-accent-ink" : "text-ink2"}>
                  {pendingChanges.length > 0 ? `改了 ${pendingChanges.length} 项` : "还没有改动"}
                </span>
                {pendingChanges.length > 0 && (
                  <button
                    type="button"
                    onClick={() => {
                      setTrial(baseline.settings);
                      setTrialCredential(null);
                    }}
                    className="font-bold text-main hover:underline"
                  >
                    全部恢复
                  </button>
                )}
              </div>

              <TrialSettings
                backend={backend}
                value={trial}
                baseline={baseline.settings}
                onChange={changeSetting}
                focus={settingsFocus}
                disabled={isRunning}
                keyPicker={
                  pipelineMode === "translate" && needsManagedKey(trialTranslator) ? (
                    <LabCredentialPicker
                      provider={trialTranslator}
                      value={trialCredential}
                      onChange={setTrialCredential}
                      preferredProfileId={activeKeyProfileId}
                      disabled={isRunning}
                    />
                  ) : null
                }
              />
            </div>
          </div>

          {(runError || (!trialReadiness.canStart && trialReadiness.blockedReason)) && (
            <div className="shrink-0 space-y-2 border-t border-line/80 px-3.5 py-2.5">
              {!trialReadiness.canStart && trialReadiness.blockedReason && (
                <div className="text-xs text-warn bg-warn-soft p-2 rounded-lg border border-warn/30">{trialReadiness.blockedReason}</div>
              )}
              {runError && (
                <div className="text-xs text-accent-ink bg-accent-soft p-2 rounded-lg border border-accent/30">试跑失败: {runError}</div>
              )}
            </div>
          )}
        </div>
        {/* Run: always two rows, so the footer keeps its height. */}
        <div className="flex flex-col justify-center gap-2 border-t border-line bg-sunk p-3.5">
          {rerunPlan && !isRunning ? (
            <button
              type="button"
              onClick={() => void handleRunTrial(rerunPlan)}
              disabled={!sourceFile || backend.status !== "ready" || !trialReadiness.canStart}
              title="只跑受改动影响的步骤，前面的步骤沿用这次试跑的结果"
              className="w-full py-2.5 bg-main hover:bg-main/90 active:scale-98 disabled:opacity-50 text-on-main font-semibold text-[13px] rounded-xl shadow-xs transition flex items-center justify-center gap-1.5"
            >
              <Icon icon={rerunPlan.continues ? "carbon:play" : "carbon:redo"} className="w-4 h-4 shrink-0" />
              <span className="shrink-0">
                从「{STAGE_BY_ID[rerunPlan.stage].n} {STAGE_BY_ID[rerunPlan.stage].name}」{rerunPlan.continues ? "接着跑" : "重跑"}
              </span>
              <span className="truncate font-normal text-on-main/75">· 沿用{rerunPlan.parent.label.split(" · ")[0]}的前几步</span>
            </button>
          ) : (
            <button
              type="button"
              onClick={() => void handleRunTrial()}
              disabled={!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart}
              className="w-full py-2.5 bg-main hover:bg-main/90 active:scale-98 text-on-main shadow-xs rounded-xl text-[13px] font-semibold transition flex items-center justify-center gap-1.5 disabled:opacity-50 disabled:cursor-not-allowed"
            >
              {isRunning ? (
                <>
                  <Icon icon="carbon:progress-bar-round" className="w-4 h-4 animate-spin" />
                  正在运行，进度见右侧…
                </>
              ) : (
                <>
                  <Icon icon="carbon:flash-filled" className="w-4 h-4 text-warn/70" />
                  试跑这一页
                </>
              )}
            </button>
          )}
          <div className="flex items-center gap-2 text-xs text-ink2">
            <span className="shrink-0">跑到</span>
            <div className="min-w-0 flex-1">
              <Select
                size="sm"
                aria-label="跑到哪一步"
                value={stopAt}
                onChange={(value) => setStopAt(value as StageId)}
                disabled={isRunning}
                options={[
                  { value: "render", label: "跑完全部步骤" },
                  ...STOP_STAGES.map((stage) => ({
                    value: stage,
                    label: `停在「${STAGE_BY_ID[stage].n} ${STAGE_BY_ID[stage].name}」`,
                    hint: "之后可以接着跑",
                  })),
                ]}
              />
            </div>
            {rerunPlan && !isRunning && (
              <button
                type="button"
                onClick={() => void handleRunTrial()}
                disabled={!sourceFile || backend.status !== "ready" || !trialReadiness.canStart}
                title="不沿用之前的步骤，从头跑一遍"
                className="shrink-0 rounded-lg px-2 py-1.5 text-xs font-semibold text-main hover:bg-line/60 disabled:opacity-50"
              >
                整页重跑
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Center: the trial on view */}
      <div className="row-span-3 grid min-h-0 min-w-0 grid-rows-subgrid overflow-hidden">
        {/* Top Control Bar for Comparison */}
        <div className="min-h-[52px] border-b border-line bg-panel px-4 py-1.5 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 shrink-0">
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
              onStepChange={(stage) => setSettingsFocus({ stage, nonce: Date.now() })}
              reusedBefore={activeSnapshot.rerun?.from}
              stoppedAfter={activeSnapshot.stoppedAfter}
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
              <div className="absolute inset-0 overflow-hidden" style={{ width: `${sliderPosition}%` }}>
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
                <span className="text-[13px] font-semibold text-ink shrink-0">{compareSnapshot ? compareSnapshot.label : "原始原图"}</span>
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
        {/* Timing of the trial on view */}
        <div className="flex min-w-0 flex-col justify-center border-t border-line bg-panel px-4 py-2.5">
          {activeSnapshot && (
            <div>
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
      </div>

      {/* Right: every trial */}
      <div className="row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-l border-line bg-panel">
        <div className="flex items-center justify-between border-b border-line px-4">
          <div className="text-[13px] font-bold text-ink">
            试跑记录{snapshots.length > 0 && <span className="ml-1 font-normal text-ink2">{snapshots.length}</span>}
          </div>
          {snapshots.length > 0 && (
            <button type="button" onClick={() => {
                  setSnapshots([]);
                  setActiveSnapshotId(null);
                  setCompareSnapshotId(null);
                  void clearLabTrials().catch(() => {});
                }} className="text-xs text-ink hover:text-accent-ink transition">
              清空
            </button>
          )}
        </div>

        <div className="min-h-0 space-y-2.5 overflow-y-auto p-3">
          {live && (
            <TrialRunCard
              run={live}
              onStop={isRunning ? stopTrial : undefined}
              stopping={stopping}
              onDismiss={isRunning ? undefined : () => setLive(null)}
            />
          )}
          {snapshots.length === 0
            ? !live && (
                <div className="px-2 py-6 text-[13px] leading-relaxed text-ink2">
                  每跑一次，这里会多一条记录：用了什么参数、花了多久、每一步各占多少时间。点一条就能在中间查看，也可以拿两次结果互相对比。最近 {MAX_LAB_TRIALS} 次会保存在这台电脑上，下次打开还在。
                </div>
              )
            : snapshots.map((snap) => {
                const isSelected = snap.id === activeSnapshotId;
                return (
                  <div
                    key={snap.id}
                    onClick={() => setActiveSnapshotId(snap.id)}
                    className={`p-3 rounded-xl border transition cursor-pointer flex flex-col gap-1.5 ${
                      isSelected ? "border-main bg-main-soft/40 shadow-xs ring-1 ring-main" : "border-line hover:border-line bg-panel"
                    }`}
                  >
                    <div className="flex items-center justify-between text-[13px]">
                      <span className="font-bold text-ink truncate">{snap.label}</span>
                      <span className="text-xs font-semibold tabular-nums text-main">{(snap.totalDurationMs / 1000).toFixed(1)} 秒</span>
                    </div>

                    <div className="text-xs text-ink2">
                      {snap.rerun
                        ? `沿用${snap.rerun.parentLabel}，从「${STAGE_BY_ID[snap.rerun.from].n} ${STAGE_BY_ID[snap.rerun.from].name}」${snap.rerun.continues ? "接着跑" : "重跑"}`
                        : `从「${snap.baselineName}」开始${snap.changes.length === 0 ? "，未改动" : ""}`}
                      {snap.stoppedAfter && (
                        <span className="mt-0.5 block font-semibold text-warn">
                          停在「{STAGE_BY_ID[snap.stoppedAfter].n} {STAGE_BY_ID[snap.stoppedAfter].name}」，可以接着跑
                        </span>
                      )}
                    </div>
                    {snap.changes.length > 0 && (
                      <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
                        {snap.changes.map((change) => (
                          <li key={change.label} className="flex gap-1">
                            <span className="shrink-0 text-ink">{change.label}</span>
                            <span className="min-w-0 truncate text-ink2" title={`${change.from} → ${change.to}`}>
                              {change.from} → <span className="font-bold text-accent-ink">{change.to}</span>
                            </span>
                          </li>
                        ))}
                      </ul>
                    )}

                    <PhaseTimingBar phaseBreakdown={snap.phaseBreakdown} totalDurationMs={snap.totalDurationMs} showLegend={false} />
                  </div>
                );
              })}
        </div>
        {/* Keep a trial's parameters as a preset */}
        <div className="flex flex-col justify-center border-t border-line bg-sunk p-3">
          {/* Keep a trial's parameters as a preset for any project */}
          {activeSnapshot && (
            <form
              className="space-y-1.5"
              onSubmit={(event) => {
                event.preventDefault();
                const name = presetName.trim();
                if (!name) return;
                addUserPreset(name, { ...activeSnapshot.settings, activeKeyProfileId: undefined }, "来自调参实验室");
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
    </div>
  );
};
