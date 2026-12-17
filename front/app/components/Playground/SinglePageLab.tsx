import React, { useState, useCallback, useEffect, useRef, useMemo } from "react";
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
import { DEFAULT_STEP_VIEW, StepViewer, composite, maskToOverlay, type StepView, type TrialSteps } from "./StepViewer";
import type { DetectionTrace } from "./StepInside";
import { sampleFile } from "./PipelineSample";
import type { LabRequest } from "./PlaygroundView";
import { STAGE_BY_ID, type StageId } from "@/pipeline/stages";
import { SETTING_GROUPS, changedKeys } from "@/screens/settings/schema";
import { credentialFor } from "@/utils/credentials";
import { getAvailableModels } from "@/utils/modelService";
import { needsManagedKey } from "@/config";
import { loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { volumeLabel } from "@/utils/volumeLabel";
import { addUserPreset, loadUserPresets, USER_PRESETS_CHANGED_EVENT } from "@/utils/userPresets";
import { buildConfigPayload } from "@/utils/translationConfig";
import { BUILTIN_PRESETS } from "@/screens/settings/presets";
import { TrialSettings, describeChanges, type SettingChange } from "./TrialSettings";
import { StepTimes, TrialRunCard, stageOfPhase, type LiveRun } from "./TrialRunCard";
import {
  deleteLabTrials,
  fingerprint,
  loadLabTrials,
  saveLabTrial,
  MAX_LAB_RECORDS,
  type StoredLabTrial,
  type StoredStepFile,
} from "@/utils/labTrials";

/** Where a page came from, to open it again: a work's page, or a picture from disk. */
interface PageRef {
  projectId?: string;
  volumeId?: string;
  pageId?: string;
  /** e.g. 「雾之城 · 第 3 页」, or the file's name. */
  name: string;
}

/**
 * One version of a page's record: one set of settings run on that page.
 * All versions with the same ``sourceHash`` make up the page's record.
 */
interface Snapshot {
  /** The engine's trial id (it changes when the version is continued). */
  id: string;
  createdAt: number;
  /** 「第 N 版」 */
  label: string;
  version: number;
  /** The version it started from (its steps before ``rerun.from`` were reused). */
  basedOn?: number;
  page?: PageRef;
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

/** A copy of a picture held in memory (see the restore below). */
const inMemory = async (blob: Blob): Promise<Blob> => new Blob([await blob.arrayBuffer()], { type: blob.type || "image/png" });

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

const COMPARE_MODE_KEY = "manga_lab_compare_mode";
const DETECT_VIEW_KEY = "manga_lab_detect_view";
function readPreference(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}
function writePreference(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // ignore
  }
}

/**
 * What the run button does, worked out from the version on view and the
 * settings on the left:
 * - continue: the version stopped early and nothing it already ran changed:
 *   it runs on, and stays the same version;
 * - rerun: run the version on view again from the start (same settings);
 * - view: these settings are another version's: show that one instead;
 * - new: a new version, based on the one on view when its steps can be reused.
 */
type RunPlan =
  | { kind: "continue"; target: Snapshot; start: StageId }
  | { kind: "rerun"; target: Snapshot; start: "prepare" }
  | { kind: "view"; target: Snapshot }
  | { kind: "new"; basedOn: Snapshot | null; start: StageId };

const versionLabel = (n: number) => `第 ${n} 版`;

interface SinglePageLabProps {
  backend: BackendState;
  projects: ComicProject[];
  activeProjectId?: string | null;
  /** Opens the explainer at a step. */
  onExplain?: (stage: StageId) => void;
  /** From the explainer: open this step's settings, optionally with the sample page loaded. */
  request?: LabRequest | null;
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
  /** The version a run continues or redoes: its card shows the run. Null: a new version. */
  const [liveTargetId, setLiveTargetId] = useState<string | null>(null);
  /** Version cards opened to show their steps (the one on view always is). */
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const toggleSteps = (id: string) =>
    setExpanded((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  /** A version asked for while the left has changes not run yet. */
  const [pendingSwitch, setPendingSwitch] = useState<Snapshot | null>(null);
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false);
  const runningJob = useRef<string | null>(null);
  /** The last step a trial runs; "render" runs them all. */
  const [stopAt, setStopAt] = useState<StageId>("render");

  // Snapshot history
  const [snapshots, setSnapshots] = useState<Snapshot[]>([]);
  const [sourceHash, setSourceHash] = useState<string | null>(null);
  const [restored, setRestored] = useState(false);
  /** A page to select once its volume's pages have loaded (opening a record). */
  const pendingPickRef = useRef<{ volumeId?: string; pageId: string } | null>(null);
  const [activeSnapshotId, setActiveSnapshotId] = useState<string | null>(null);
  const [compareSnapshotId, setCompareSnapshotId] = useState<string | null>(null);

  // View mode: "split" (side-by-side) or "slider" (before/after curtain)
  const [compareMode, setCompareMode] = useState<"steps" | "split" | "slider">(() => {
    const saved = readPreference(COMPARE_MODE_KEY);
    return saved === "split" || saved === "slider" ? saved : "steps";
  });
  useEffect(() => writePreference(COMPARE_MODE_KEY, compareMode), [compareMode]);
  // Where the trials are looked at: kept while switching trials, so a new
  // trial opens on the same step, the same way.
  const [stepView, setStepView] = useState<StepView>(() => ({
    ...DEFAULT_STEP_VIEW,
    detectView: readPreference(DETECT_VIEW_KEY) === "pixels" ? "pixels" : "boxes",
  }));
  useEffect(() => writePreference(DETECT_VIEW_KEY, stepView.detectView), [stepView.detectView]);
  const [sliderPosition, setSliderPosition] = useState<number>(50); // 0 - 100%

  // An earlier page fetch must not replace a newer page, file or trial.
  const sourceRevision = useRef(0);
  const requestedSource = useRef(false);
  const hydrateSourceFromPage = useCallback(async (pageId: string, fallbackName: string) => {
    const revision = ++sourceRevision.current;
    setSelectedPageId(pageId);
    setSourceFileName(fallbackName);
    if (backend.status !== "ready") return;
    try {
      const blob = await fetchPageBlob(backend, pageId, "original");
      if (revision !== sourceRevision.current) return;
      setSourceFile(new File([blob], fallbackName, { type: blob.type || "image/png" }));
    } catch (err: unknown) {
      if (revision !== sourceRevision.current) return;
      const msg = err instanceof Error ? err.message : String(err);
      setRunError(`无法加载原图: ${msg}`);
    }
  }, [backend]);

  useEffect(() => {
    if (!request) return;
    if ("page" in request || request.withSample) requestedSource.current = true;
    if ("page" in request) {
      // From 多页跑分: that page, with that run's settings on the left.
      const { page, settings, settingsName } = request;
      carryRef.current = true;
      setBaseline({ id: "carried", name: settingsName, settings });
      setTrial(settings);
      setTrialCredential(null);
      const { projectId, volumeId } = pickRef.current;
      if (page.projectId !== projectId) {
        pendingPickRef.current = { volumeId: page.volumeId, pageId: page.pageId };
        setSelectedProjectId(page.projectId);
      } else if (page.volumeId && page.volumeId !== volumeId) {
        pendingPickRef.current = { volumeId: page.volumeId, pageId: page.pageId };
        setSelectedVolumeId(page.volumeId);
      }
      void hydrateSourceFromPage(page.pageId, page.name);
      return;
    }
    setSettingsFocus({ stage: request.stage, nonce: request.nonce });
    if (!request.withSample) return;
    let alive = true;
    const revision = ++sourceRevision.current;
    void sampleFile()
      .then((file) => {
        if (!alive || revision !== sourceRevision.current) return;
        setSourceFile(file);
        setSourceFileName(file.name);
        setSelectedPageId("");
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [request, hydrateSourceFromPage]);

  // Track created blob URLs for cleanup
  const blobUrlsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    const urls = blobUrlsRef.current;
    return () => {
      urls.forEach((url) => URL.revokeObjectURL(url));
      urls.clear();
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
          // WebKit cannot send a picture read back from IndexedDB in an upload:
          // keep in-memory copies instead.
          trial.source = await inMemory(trial.source);
          trial.result = await inMemory(trial.result);
          if (!alive) return;
          const url = (blob: Blob | null | undefined) => {
            if (!alive || !blob) return null;
            const made = URL.createObjectURL(blob);
            blobUrlsRef.current.add(made);
            return made;
          };
          const steps = meta.steps ? await stepsFromFiles(meta.steps, trial.files, url) : null;
          if (!alive) {
            if (steps?.maskOverlayUrl) URL.revokeObjectURL(steps.maskOverlayUrl);
            return;
          }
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
        if (!alive) return;
        // A version run before these loaded stays on top.
        setSnapshots((current) => [...current, ...restored.filter((r) => !current.some((c) => c.id === r.id))]);
        // Open the page worked on last, unless a page was asked for.
        if (restored.length > 0 && !requestedSource.current) openRecordPage(restored[0]);
        setRestored(true);
      })
      .catch((error) => {
        if (!alive) return;
        console.warn("Could not load earlier lab records:", error);
        setRestored(true);
      });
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
    setSourcePreviewUrl(url);
    return () => {
      URL.revokeObjectURL(url);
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
      const wanted = pendingPickRef.current?.volumeId;
      setSelectedVolumeId(ordered.find((v) => v.id === wanted)?.id || ordered[0]?.id || "");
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
    const initialRevision = sourceRevision.current;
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
        const pending = pendingPickRef.current;
        if (pending) {
          // Opening a record: its picture is already in place.
          pendingPickRef.current = null;
          setSelectedPageId(qFiles.some((f) => f.id === pending.pageId) ? pending.pageId : "");
        } else if (qFiles.length > 0 && initialRevision === sourceRevision.current) {
          void hydrateSourceFromPage(qFiles[0].id, qFiles[0].file.name);
        }
      })
      .finally(() => {
        if (!cancelled) setIsLoadingPages(false);
      });
    return () => {
      cancelled = true;
    };
  }, [selectedProjectId, selectedVolumeId, projectVolumes.length, hydrateSourceFromPage]);

  const selectLocalFile = (file: File) => {
    requestedSource.current = true;
    sourceRevision.current++;
    setSourceFile(file);
    setSourceFileName(file.name);
    setSelectedPageId("");
  };

  // Handle local file drop
  const handleDrop = (e: React.DragEvent<HTMLElement>) => {
    e.preventDefault();
    const files = Array.from(e.dataTransfer.files).filter((f) => f.type.startsWith("image/"));
    if (files.length > 0) {
      selectLocalFile(files[0]);
    }
  };

  const handleFileInput = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files;
    if (files && files.length > 0) {
      selectLocalFile(files[0]);
    }
  };

  const handlePickProjectPage = (pageId: string) => {
    const target = projectPages.find((p) => p.id === pageId);
    if (target) {
      requestedSource.current = true;
      void hydrateSourceFromPage(pageId, target.file.name);
    }
  };

  // ── Records: a page and its versions ──────────────────────────────────────

  // The selection, for opening a record from callbacks made earlier.
  const pickRef = useRef({ projectId: selectedProjectId, volumeId: selectedVolumeId, projects });
  pickRef.current = { projectId: selectedProjectId, volumeId: selectedVolumeId, projects };

  /** Shows a record's page on the left (its versions follow, through the picture). */
  function openRecordPage(version: Snapshot) {
    const ref = version.page;
    const { projectId, volumeId, projects: known } = pickRef.current;
    if (ref?.pageId && ref.projectId && known.some((p) => p.id === ref.projectId)) {
      if (ref.projectId !== projectId) {
        pendingPickRef.current = { volumeId: ref.volumeId, pageId: ref.pageId };
        setSelectedProjectId(ref.projectId);
      } else if (ref.volumeId && ref.volumeId !== volumeId) {
        pendingPickRef.current = { volumeId: ref.volumeId, pageId: ref.pageId };
        setSelectedVolumeId(ref.volumeId);
      } else {
        setSelectedPageId(ref.pageId);
      }
    } else {
      setSelectedPageId("");
    }
    requestedSource.current = true;
    sourceRevision.current++;
    setSourceFile(version.source);
    setSourceFileName(ref?.name ?? "图片");
  }

  /** Puts a version on view, with its settings on the left to go on from. */
  const openVersion = (version: Snapshot) => {
    setActiveSnapshotId(version.id);
    // Compared with the version it came from, else the original.
    setCompareSnapshotId(snapshots.find((s) => s.sourceHash === version.sourceHash && s.version === version.basedOn)?.id ?? null);
    setBaseline({ id: "version", name: version.label, settings: version.settings });
    if (version.settings.translator !== trial.translator) setTrialCredential(null);
    setTrial(version.settings);
  };

  /** Changes on the left that no version ran yet: opening another version would drop them. */
  const unrunChanges = (): number => {
    const onView = snapshots.find((s) => s.id === activeSnapshotId);
    return onView ? describeChanges(trial, onView.settings).length : pendingChanges.length;
  };
  const requestVersion = (version: Snapshot) => {
    if (version.id === activeSnapshotId) return;
    if (unrunChanges() > 0) setPendingSwitch(version);
    else openVersion(version);
  };

  // The page on the left decides the record: its newest version opens.
  const record = useMemo(
    () => (sourceHash ? snapshots.filter((s) => s.sourceHash === sourceHash).sort((a, b) => b.version - a.version) : []),
    [snapshots, sourceHash],
  );
  const openedFor = useRef<string | null>(null);
  /** Set when a page is opened with settings to keep (from 多页跑分). */
  const carryRef = useRef(false);
  useEffect(() => {
    if (!sourceHash || !restored || openedFor.current === sourceHash) return;
    openedFor.current = sourceHash;
    if (carryRef.current) {
      // Opened with settings of its own: keep them; show the page's newest version if it has one.
      carryRef.current = false;
      setActiveSnapshotId(record[0]?.id ?? null);
      setCompareSnapshotId(null);
      return;
    }
    if (record.length > 0) {
      openVersion(record[0]);
    } else {
      setActiveSnapshotId(null);
      setCompareSnapshotId(null);
      // A page tried for the first time keeps the settings on the left.
      if (baseline.id === "version") setBaseline({ id: "carried", name: "沿用的参数", settings: trial });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceHash, restored]);

  /** Every page with a record, newest first: its newest version stands for it. */
  const records = useMemo(() => {
    const newest = new Map<string, { latest: Snapshot; count: number; at: number }>();
    for (const s of snapshots) {
      const entry = newest.get(s.sourceHash);
      if (!entry) newest.set(s.sourceHash, { latest: s, count: 1, at: s.createdAt });
      else {
        entry.count += 1;
        entry.at = Math.max(entry.at, s.createdAt);
        if (s.version > entry.latest.version) entry.latest = s;
      }
    }
    return [...newest.entries()].sort((a, b) => b[1].at - a[1].at);
  }, [snapshots]);

  const pageRefNow = (): PageRef => {
    if (!selectedPageId) return { name: sourceFileName };
    const project = projects.find((p) => p.id === selectedProjectId);
    const index = projectPages.findIndex((p) => p.id === selectedPageId);
    return {
      projectId: selectedProjectId,
      volumeId: selectedVolumeId || undefined,
      pageId: selectedPageId,
      name: `${project?.title ?? "作品"} · 第 ${index + 1} 页`,
    };
  };

  // Run single-page trial
  const handleRunTrial = async (plan: Exclude<RunPlan, { kind: "view" }>) => {
    if (!sourceFile || isRunning || backend.status !== "ready" || !trialReadiness.canStart) return;
    setIsRunning(true);
    setRunError(null);
    setStopping(false);
    const startIndex = STAGE_ORDER.indexOf(plan.start);
    // Stopping before the first step that runs makes no sense: run to the end.
    const stopAfter = stopAt !== "render" && STAGE_ORDER.indexOf(stopAt) >= startIndex ? stopAt : undefined;
    // 跑到 remembers the end this run actually used.
    setStopAt(stopAfter ?? "render");
    const runSourceHash = sourceHash ?? (await fingerprint(sourceFile));
    const target = plan.kind === "new" ? null : plan.target;
    // The version whose steps before ``plan.start`` are reused.
    const resumeOf = plan.kind === "continue" ? plan.target : plan.kind === "new" && plan.start !== "prepare" ? plan.basedOn : null;
    const basedOn = plan.kind === "new" ? plan.basedOn : (record.find((v) => v.version === target?.basedOn) ?? null);
    const version = target ? target.version : Math.max(0, ...record.map((v) => v.version)) + 1;
    const runLabel = versionLabel(version);
    const startedAt = Date.now();
    setLiveTargetId(target?.id ?? null);
    setLive({
      label: runLabel,
      from: resumeOf ? plan.start : undefined,
      parentLabel: resumeOf ? (resumeOf === target ? "这一版" : resumeOf.label) : undefined,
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
        await inMemory(sourceFile),
      );
      uploaded = true;

      // 2. Build configuration snapshot (trial-scoped engine/model overrides)
      const trialSettings = trial;
      // What this version changed: from the version it is based on, else from where its settings started.
      // A continued version keeps how it began, plus any steps changed since.
      const trialChanges = basedOn
        ? describeChanges(trial, basedOn.settings)
        : target
          ? [...target.changes, ...describeChanges(trial, target.settings).filter((c) => !target.changes.some((t) => t.label === c.label))]
          : pendingChanges;
      const startName = target ? target.baselineName : baseline.name;
      const fullConfig = buildConfigPayload(trialSettings);
      // Ask the engine to keep each step's output so the trial can be viewed
      // step by step, and rerun from a later step.
      const snapshotId = `snap-${Date.now()}`;
      fullConfig.keepSteps = true;
      fullConfig.trialId = snapshotId;
      if (resumeOf) fullConfig.resumeFrom = { trialId: resumeOf.id, stage: ENGINE_STAGE[plan.start] };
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
        if (resumeOf && (failureMessage as string | null)?.includes("no longer kept")) {
          throw new Error(`${resumeOf.label}的前几步已经不在了（引擎只保留最近 8 次运行的中间结果），请整页重跑。`);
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
      if (resumeOf) {
        // Steps before the start were reused: keep their times.
        const reused = STAGE_ORDER.slice(0, startIndex).flatMap((stage) => ENGINE_PHASES[stage]);
        const earlier = Object.fromEntries(
          Object.entries(resumeOf.phaseBreakdown).filter(([phase]) => reused.includes(phase) && phase !== "decode"),
        );
        phaseBreakdown = { ...earlier, ...phaseBreakdown };
      }
      const newSnapshot: Snapshot = {
        id: snapshotId,
        source: sourceFile,
        sourceHash: runSourceHash,
        version,
        basedOn: basedOn?.version,
        page: pageRefNow(),
        // A continued version keeps how it began; a new one records what it reused.
        rerun:
          plan.kind === "continue"
            ? plan.target.rerun
            : plan.kind === "new" && resumeOf
              ? { from: plan.start, parentLabel: resumeOf.label }
              : undefined,
        createdAt: Date.now(),
        label: runLabel,
        stoppedAfter: stopAfter,
        configSummary: trialChanges.length === 0 ? `${startName}，未改动` : trialChanges.map((c) => `${c.label} ${c.to}`).join(" · "),
        baselineName: startName,
        changes: trialChanges,
        settings: trialSettings,
        totalDurationMs: plan.kind === "continue" ? plan.target.totalDurationMs + durationMs : durationMs,
        phaseBreakdown: phaseBreakdown,
        resultBlob,
        resultUrl,
        sourceUrl,
        steps,
      };

      // A continued or rerun version takes its own place; a new one goes on top.
      setSnapshots((prev) => (target ? prev.map((s) => (s.id === target.id ? newSnapshot : s)) : [newSnapshot, ...prev]));
      setLive(null);
      // Keep it for later sessions (the newest pages only).
      const { id, createdAt, resultBlob: result, resultUrl: _r, sourceUrl: _s, source, steps: _steps, ...rest } = newSnapshot;
      const meta: TrialMeta = { ...rest, steps: stepData };
      void saveLabTrial(
        {
          id,
          recordKey: runSourceHash,
          createdAt,
          meta: meta as unknown as Record<string, unknown>,
          source,
          result,
          files,
        } satisfies StoredLabTrial,
        target?.id,
      ).catch((error) => console.warn("Could not keep the lab version:", error));
      // On view: the new version, against the one it came from (else the original).
      setActiveSnapshotId(newSnapshot.id);
      setCompareSnapshotId(basedOn?.id ?? null);
      // The settings on the left are now this version's.
      setBaseline({ id: "version", name: runLabel, settings: trialSettings });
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

  const activeSnapshot = snapshots.find((s) => s.id === activeSnapshotId) || null;
  const runPlan = useMemo((): RunPlan | null => {
    if (!sourceHash) return null;
    const onView = record.find((v) => v.id === activeSnapshot?.id) ?? record[0];
    if (!onView) return { kind: "new", basedOn: null, start: "prepare" };
    const changed = firstAffectedStage(trial, onView.settings);
    const at = (stage: StageId) => STAGE_ORDER.indexOf(stage);
    // Stopped early, and nothing it already ran changed: it runs on.
    if (onView.stoppedAfter && (!changed || at(changed) > at(onView.stoppedAfter))) {
      return { kind: "continue", target: onView, start: STAGE_ORDER[at(onView.stoppedAfter) + 1] };
    }
    if (!changed) return { kind: "rerun", target: onView, start: "prepare" };
    // Back to settings tried before: that version, not a new one.
    const same = record.find((v) => v !== onView && firstAffectedStage(trial, v.settings) === null);
    if (same) return { kind: "view", target: same };
    return { kind: "new", basedOn: onView, start: ENGINE_STAGE[changed] ? changed : "prepare" };
  }, [record, activeSnapshot, sourceHash, trial]);
  // 整页重跑: from the first step, without reusing any version.
  const fromScratch = (): Exclude<RunPlan, { kind: "view" }> => {
    const same = record.find((v) => firstAffectedStage(trial, v.settings) === null);
    return same ? { kind: "rerun", target: same, start: "prepare" } : { kind: "new", basedOn: activeSnapshot ?? null, start: "prepare" };
  };
  const stopTrial = () => {
    if (!runningJob.current || backend.status !== "ready") return;
    stoppingRef.current = true;
    setStopping(true);
    void commandJob(backend as ReadyBackend, runningJob.current, "cancel").catch(() => {});
  };
  const compareSnapshot = snapshots.find((s) => s.id === compareSnapshotId) || null;

  // 左右并排 / 拉链对比 compare one step's picture: by default the step on view
  // (when it has a picture of its own), else the final result.
  const [compareStage, setCompareStage] = useState<"auto" | "result" | "detect" | "mask" | "inpaint">("auto");
  const shownStage =
    compareStage !== "auto"
      ? compareStage
      : stepView.stage === "detect" || stepView.stage === "mask" || stepView.stage === "inpaint"
        ? stepView.stage
        : "result";
  const [maskPictures, setMaskPictures] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (shownStage !== "mask" || compareMode === "steps") return;
    for (const snap of [activeSnapshot, compareSnapshot]) {
      const steps = snap?.steps;
      if (!snap || !steps?.maskOverlayUrl || maskPictures.has(snap.id)) continue;
      void composite(steps.preparedUrl ?? snap.sourceUrl, steps.maskOverlayUrl).then((url) => {
        blobUrlsRef.current.add(url);
        setMaskPictures((current) => new Map(current).set(snap.id, url));
      });
    }
  }, [shownStage, compareMode, activeSnapshot, compareSnapshot, maskPictures]);
  /** A version's picture of the compared step; null when it did not run that far. The original has only itself. */
  const pictureOf = (snap: Snapshot | null): string | null => {
    if (!snap) return sourcePreviewUrl;
    const ran = (stage: StageId) => !snap.stoppedAfter || STAGE_ORDER.indexOf(stage) <= STAGE_ORDER.indexOf(snap.stoppedAfter);
    switch (shownStage) {
      case "detect":
        return snap.steps?.textmapUrl ?? null;
      case "mask":
        return ran("mask") ? (maskPictures.get(snap.id) ?? null) : null;
      case "inpaint":
        return ran("inpaint") ? (snap.steps?.baseUrl ?? null) : null;
      default:
        return ran("render") ? snap.resultUrl : null;
    }
  };
  const STAGE_NAMES = { result: "最终结果", detect: "1 文字像素", mask: "5 遮罩细化", inpaint: "6 去字修复" } as const;
  const activePicture = activeSnapshot ? pictureOf(activeSnapshot) : null;
  const comparePicture = pictureOf(compareSnapshot);

  // What the run button says: the action, on which version, and which steps.
  const runStartIndex = runPlan && runPlan.kind !== "view" ? STAGE_ORDER.indexOf(runPlan.start) : 0;
  const stopShown: StageId = stopAt !== "render" && STAGE_ORDER.indexOf(stopAt) >= runStartIndex ? stopAt : "render";
  const stepNo = (stage: StageId) => Math.max(1, STAGE_BY_ID[stage].n);
  const nextVersion = Math.max(0, ...record.map((v) => v.version)) + 1;
  const range = (start: StageId) => `第 ${stepNo(start)} → ${stepNo(stopShown)} 步`;
  const [runText, runRange, runIcon, runTitle] = ((): [string, string, string, string] => {
    if (!runPlan) return ["试跑这一页", "", "carbon:flash-filled", "先在上面选一页"];
    switch (runPlan.kind) {
      case "continue":
        return [`接着跑${runPlan.target.label}`, range(runPlan.start), "carbon:play", "这一版停在了半路：跑完剩下的步骤，还是同一版"];
      case "rerun":
        return [
          `再跑一次${runPlan.target.label}`,
          `参数没变 · ${range("prepare")}`,
          "carbon:renew",
          "参数和这一版一样：从头再跑一次，结果更新到这一版",
        ];
      case "view":
        return [`查看${runPlan.target.label}`, "参数和它相同", "carbon:view", "这组参数已经跑过，不用再跑"];
      case "new": {
        const reuse =
          runPlan.basedOn && runPlan.start !== "prepare"
            ? ` · ${stepNo("detect")}–${stepNo(runPlan.start) - 1} 沿用${runPlan.basedOn.label}`
            : "";
        return [
          `试跑${versionLabel(nextVersion)}`,
          `${range(runPlan.start)}${stepNo(runPlan.start) > stepNo("detect") ? reuse : ""}`,
          runPlan.basedOn ? "carbon:redo" : "carbon:flash-filled",
          runPlan.basedOn ? `新的一版，基于${runPlan.basedOn.label}：只跑受改动影响的步骤` : "这一页的第一版",
        ];
      }
    }
  })();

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
                    ...(baseline.id === "version" || baseline.id === "carried"
                      ? [
                          {
                            value: baseline.id,
                            label: baseline.name,
                            hint: baseline.id === "version" ? "这一页的这个版本" : "从上一页带过来的",
                          },
                        ]
                      : []),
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
          <button
            type="button"
            onClick={() => {
              if (!runPlan) return;
              if (runPlan.kind === "view") openVersion(runPlan.target);
              else void handleRunTrial(runPlan);
            }}
            disabled={
              !runPlan || isRunning || (runPlan.kind !== "view" && (!sourceFile || backend.status !== "ready" || !trialReadiness.canStart))
            }
            title={runTitle}
            className="flex w-full items-center justify-center gap-1.5 rounded-xl bg-main py-2.5 text-[13px] font-semibold text-on-main shadow-xs transition hover:bg-main/90 active:scale-98 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {isRunning ? (
              <>
                <Icon icon="carbon:progress-bar-round" className="h-4 w-4 animate-spin" />
                正在运行，进度见右侧…
              </>
            ) : (
              <>
                <Icon icon={runIcon} className="h-4 w-4 shrink-0" />
                <span className="shrink-0">{runText}</span>
                {runRange && <span className="truncate font-normal text-on-main/75">· {runRange}</span>}
              </>
            )}
          </button>
          <div className="flex items-center gap-2 text-xs text-ink2">
            <span className="shrink-0">跑到</span>
            <div className="min-w-0 flex-1">
              <Select
                size="sm"
                aria-label="跑到哪一步"
                value={stopShown}
                onChange={(value) => setStopAt(value as StageId)}
                disabled={isRunning || runPlan?.kind === "view"}
                options={[
                  { value: "render", label: "跑完全部步骤" },
                  ...STOP_STAGES.filter((stage) => STAGE_ORDER.indexOf(stage) >= runStartIndex).map((stage) => ({
                    value: stage,
                    label: `停在「${STAGE_BY_ID[stage].n} ${STAGE_BY_ID[stage].name}」`,
                    hint: "之后可以接着跑",
                  })),
                ]}
              />
            </div>
            {!isRunning && runPlan && (runPlan.kind === "continue" || (runPlan.kind === "new" && runPlan.start !== "prepare")) && (
              <button
                type="button"
                onClick={() => void handleRunTrial(fromScratch())}
                disabled={!sourceFile || backend.status !== "ready" || !trialReadiness.canStart}
                title="不沿用任何一版，从第 1 步跑起"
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
            <div className="flex shrink-0 gap-0.5">
              <button
                type="button"
                onClick={() => setCompareMode("steps")}
                title="一步步看这一页：找到了哪些字、认成什么、擦了哪里"
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "steps" ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:flow" className="w-3.5 h-3.5 shrink-0" />
                逐步查看
              </button>
              <button
                type="button"
                onClick={() => setCompareMode("slider")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "slider" ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:split-screen" className="w-3.5 h-3.5 shrink-0" />
                拉链对比
              </button>
              <button
                type="button"
                onClick={() => setCompareMode("split")}
                className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 whitespace-nowrap ${
                  compareMode === "split" ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"
                }`}
              >
                <Icon icon="carbon:column" className="w-3.5 h-3.5 shrink-0" />
                左右并排
              </button>
            </div>
          </div>

          {/* Compare Targets Dropdown */}
          {activeSnapshot && (
            <div className="flex items-center gap-2 text-[13px] min-w-0 flex-wrap">
              <div className={`flex items-center gap-1.5 whitespace-nowrap ${compareMode === "steps" ? "hidden" : ""}`}>
                <span className="text-ink2">比步骤</span>
                <div className="w-[128px]">
                  <Select
                    size="sm"
                    aria-label="比哪一步的画面"
                    value={shownStage}
                    onChange={(next) => setCompareStage(next as typeof compareStage)}
                    options={(["result", "detect", "mask", "inpaint"] as const).map((key) => ({ value: key, label: STAGE_NAMES[key] }))}
                  />
                </div>
              </div>
              <div className={`flex items-center gap-1.5 whitespace-nowrap ${compareMode === "steps" ? "hidden" : ""}`}>
                <span className="text-ink2">和</span>
                <div className="w-[96px]">
                  <Select
                    size="sm"
                    aria-label="和谁对比"
                    value={compareSnapshotId || "original"}
                    onChange={(next) => setCompareSnapshotId(next === "original" ? null : next)}
                    options={[
                      { value: "original", label: "原图" },
                      ...record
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
              view={stepView}
              onViewChange={setStepView}
            />
          ) : !activePicture || !comparePicture ? (
            <div className="max-w-sm text-center text-[13px] leading-relaxed text-ink2">
              {!activePicture ? activeSnapshot.label : compareSnapshot?.label}还没跑到「{STAGE_NAMES[shownStage]}
              」，换一步比，或者先接着跑完。
            </div>
          ) : compareMode === "slider" ? (
            /* Slider / Curtain Mode */
            <div
              className="relative select-none overflow-hidden rounded-lg border border-line bg-panel shadow-2xl"
              onMouseMove={(e) => {
                const rect = e.currentTarget.getBoundingClientRect();
                const x = Math.max(0, Math.min(e.clientX - rect.left, rect.width));
                setSliderPosition((x / rect.width) * 100);
              }}
            >
              <img src={activePicture} alt="" className="pointer-events-none block max-h-[calc(100vh-295px)] max-w-full object-contain" />
              <div className="absolute inset-0 overflow-hidden" style={{ width: `${sliderPosition}%` }}>
                <img src={comparePicture} alt="" className="pointer-events-none block h-full w-auto max-w-none" />
              </div>
              <div
                className="pointer-events-none absolute bottom-0 top-0 w-0.5 cursor-ew-resize bg-panel shadow-[0_0_8px_rgba(0,0,0,0.6)]"
                style={{ left: `${sliderPosition}%` }}
              >
                <div className="absolute top-1/2 -ml-3.5 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-panel text-ink shadow-lg">
                  <Icon icon="carbon:arrows-horizontal" className="h-4 w-4" />
                </div>
              </div>
              <div className="absolute left-2.5 top-2.5 rounded-md bg-black/70 px-2 py-1 text-xs font-medium text-white backdrop-blur-xs">
                {compareSnapshot ? compareSnapshot.label : "原图"}
              </div>
              <div className="absolute right-2.5 top-2.5 rounded-md bg-main/90 px-2 py-1 text-xs font-medium text-on-main backdrop-blur-xs">
                {activeSnapshot.label}
              </div>
            </div>
          ) : (
            /* Side-by-Side Dual View */
            <div className="flex max-h-full max-w-full items-center justify-center gap-4">
              <div className="flex min-w-0 flex-col items-center gap-1.5">
                <span className="shrink-0 text-[13px] font-semibold text-ink">{compareSnapshot ? compareSnapshot.label : "原图"}</span>
                <div className="relative overflow-hidden rounded-lg border border-line bg-panel shadow-md">
                  <img src={comparePicture} alt="" className="block max-h-[calc(100vh-320px)] max-w-full object-contain" />
                </div>
              </div>
              <div className="flex min-w-0 flex-col items-center gap-1.5">
                <span className="shrink-0 text-[13px] font-semibold text-main">{activeSnapshot.label}</span>
                <div className="relative overflow-hidden rounded-lg border border-main bg-panel shadow-md">
                  <img src={activePicture} alt="" className="block max-h-[calc(100vh-320px)] max-w-full object-contain" />
                </div>
              </div>
            </div>
          )}
        </div>
        {/* Timing of the version on view */}
        <div className="flex min-w-0 flex-col justify-center border-t border-line bg-panel px-4 py-2.5">
          {activeSnapshot && (
            <div>
              <div className="mb-1.5 flex items-center justify-between gap-3 text-[13px] font-medium text-ink">
                <span className="flex shrink-0 items-center gap-1.5 whitespace-nowrap">
                  <span className="h-2 w-2 rounded-full bg-main" />
                  <strong>{activeSnapshot.label}</strong> 耗时拆解:
                  <span className="ml-1 font-mono font-bold text-main">
                    {activeSnapshot.totalDurationMs} ms ({(activeSnapshot.totalDurationMs / 1000).toFixed(2)}s)
                  </span>
                </span>
                <span className="truncate text-xs text-ink2" title={activeSnapshot.configSummary}>
                  {activeSnapshot.changes.length > 0
                    ? `改了 ${activeSnapshot.changes.map((c) => `${c.label} ${c.from} → ${c.to}`).join("、")} · `
                    : ""}
                  {activeSnapshot.configSummary}
                </span>
              </div>
              <PhaseTimingBar phaseBreakdown={activeSnapshot.phaseBreakdown} totalDurationMs={activeSnapshot.totalDurationMs} showLegend />
            </div>
          )}
        </div>
      </div>

      {/* Right: the page's record, version by version */}
      <div className="row-span-3 grid min-h-0 grid-rows-subgrid overflow-hidden border-l border-line bg-panel">
        <div className="flex min-w-0 items-center gap-2 border-b border-line px-3 py-2">
          {records.length > 0 ? (
            <div className="min-w-0 flex-1">
              <Select
                size="sm"
                aria-label="调过的页"
                value={sourceHash && records.some(([key]) => key === sourceHash) ? sourceHash : "__new"}
                onChange={(key) => {
                  const entry = records.find(([k]) => k === key);
                  if (entry) openRecordPage(entry[1].latest);
                }}
                disabled={isRunning}
                options={[
                  ...(sourceHash && !records.some(([key]) => key === sourceHash) ? [{ value: "__new", label: "这一页 · 还没跑过" }] : []),
                  ...records.map(([key, entry]) => ({
                    value: key,
                    label: entry.latest.page?.name ?? "电脑里的图",
                    hint: `${entry.count} 个版本`,
                  })),
                ]}
              />
            </div>
          ) : (
            <div className="flex-1 text-[13px] font-bold text-ink">这一页的版本</div>
          )}
          {record.length > 0 && !isRunning && (
            <button
              type="button"
              title="删除这一页的所有版本"
              aria-label="删除这一页的所有版本"
              onClick={() => {
                const ids = record.map((v) => v.id);
                setSnapshots((prev) => prev.filter((v) => !ids.includes(v.id)));
                setActiveSnapshotId(null);
                setCompareSnapshotId(null);
                openedFor.current = null;
                void deleteLabTrials(ids).catch(() => {});
              }}
              className="shrink-0 rounded-md p-1 text-ink2 transition hover:bg-line/60 hover:text-accent-ink"
            >
              <Icon icon="carbon:trash-can" className="h-4 w-4" />
            </button>
          )}
        </div>

        <div className="min-h-0 space-y-2.5 overflow-y-auto p-3">
          {pendingSwitch && (
            <div className="space-y-2 rounded-xl border border-warn/40 bg-warn-soft p-3 text-xs text-ink">
              <p className="m-0 leading-relaxed">
                左边有 {unrunChanges()} 项改动还没跑。换到{pendingSwitch.label}，这些改动会被它的参数替换。
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={() => {
                    openVersion(pendingSwitch);
                    setPendingSwitch(null);
                  }}
                  className="rounded-md bg-main px-2.5 py-1 font-semibold text-on-main hover:bg-main/90"
                >
                  换过去
                </button>
                <button
                  type="button"
                  onClick={() => setPendingSwitch(null)}
                  className="rounded-md px-2.5 py-1 font-semibold text-ink2 hover:bg-line/60"
                >
                  先不换
                </button>
              </div>
            </div>
          )}
          {live && !liveTargetId && (
            <TrialRunCard
              run={live}
              onStop={isRunning ? stopTrial : undefined}
              stopping={stopping}
              onDismiss={isRunning ? undefined : () => setLive(null)}
            />
          )}
          {record.length === 0
            ? !live && (
                <div className="px-2 py-6 text-[13px] leading-relaxed text-ink2">
                  每一页有自己的一份记录。在这一页上每试一组参数，这里就多一个版本：改了什么、花了多久。点一个版本，中间显示它的结果，左边换成它的参数，可以接着改。调回之前试过的参数不会多出版本。最近{" "}
                  {MAX_LAB_RECORDS} 页的记录会保存在这台电脑上。
                </div>
              )
            : record.map((snap) => {
                // A run on this version shows in its place.
                if (live && liveTargetId === snap.id) {
                  return (
                    <TrialRunCard
                      key={snap.id}
                      run={live}
                      onStop={isRunning ? stopTrial : undefined}
                      stopping={stopping}
                      onDismiss={isRunning ? undefined : () => setLive(null)}
                    />
                  );
                }
                const isSelected = snap.id === activeSnapshotId;
                const open = expanded.has(snap.id);
                return (
                  <div
                    key={snap.id}
                    onClick={() => !isRunning && requestVersion(snap)}
                    className={`flex cursor-pointer flex-col gap-1.5 rounded-xl border p-3 transition ${
                      isSelected ? "border-main bg-main-soft/40 shadow-xs ring-1 ring-main" : "border-line bg-panel hover:border-ink2/40"
                    }`}
                  >
                    <div className="flex items-center gap-2 text-[13px]">
                      <span className="min-w-0 flex-1 truncate font-bold text-ink">{snap.label}</span>
                      <span className="text-xs font-semibold tabular-nums text-main">{(snap.totalDurationMs / 1000).toFixed(1)} 秒</span>
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-hidden
                        onClick={(event) => {
                          event.stopPropagation();
                          toggleSteps(snap.id);
                        }}
                        className="-mr-1 rounded p-0.5 text-ink2 hover:bg-line/60 hover:text-ink"
                      >
                        <Icon icon={open ? "carbon:chevron-up" : "carbon:chevron-down"} className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    <div className="text-xs text-ink2">
                      {snap.basedOn
                        ? `基于第 ${snap.basedOn} 版${snap.rerun ? `，从「${STAGE_BY_ID[snap.rerun.from].n} ${STAGE_BY_ID[snap.rerun.from].name}」起` : ""}`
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

                    {/* The timing half opens the steps; the rest of the card picks the version. */}
                    <div
                      role="button"
                      tabIndex={0}
                      aria-expanded={open}
                      aria-label={open ? "收起每一步的用时" : "展开每一步的用时"}
                      title={open ? "收起" : "看每一步的用时"}
                      onClick={(event) => {
                        event.stopPropagation();
                        toggleSteps(snap.id);
                      }}
                      onKeyDown={(event) => {
                        if (event.key !== "Enter" && event.key !== " ") return;
                        event.preventDefault();
                        event.stopPropagation();
                        toggleSteps(snap.id);
                      }}
                      className="-mx-1.5 -mb-1.5 cursor-pointer rounded-lg px-1.5 py-1.5 hover:bg-line/40"
                    >
                      {open ? (
                        <StepTimes
                          phaseBreakdown={snap.phaseBreakdown}
                          from={snap.rerun?.from}
                          parentLabel={snap.basedOn ? `第 ${snap.basedOn} 版` : undefined}
                          stoppedAfter={snap.stoppedAfter}
                        />
                      ) : (
                        <PhaseTimingBar phaseBreakdown={snap.phaseBreakdown} totalDurationMs={snap.totalDurationMs} showLegend={false} />
                      )}
                    </div>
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
