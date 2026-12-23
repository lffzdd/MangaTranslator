import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  ComicProject,
  FileStatus,
  OutputFormat,
  ProjectVolume,
  QueuedFile,
  StatusKey,
  TaskState,
} from "@/types";
import type { BatchTimingInfo } from "@/hooks/useTranslationTask";
import { Button, Chip } from "@/ui/Button";
import { ConfirmDialog } from "@/ui/ConfirmDialog";
import { formatDate, formatEta } from "@/ui/format";
import { volumeLabel } from "@/utils/volumeLabel";
import { computeShiftRangeSelection, resolveTargetFiles } from "@/utils/workspaceSelection";
import { summarizeBatchErrors, type ErrorRecoveryAction } from "@/utils/errorMessages";
import { loadProjectPagesDB } from "@/utils/indexedDb";
import { normalizePageStatus } from "@/utils/pageStatus";
import { PageCard } from "./PageCard";
import { ProgressMap, type MapRow } from "./ProgressMap";
import { livePages, stageCounts } from "./liveSteps";
import { RUN_STEPS, stepName } from "@/pipeline/runSteps";
import { VolumeRail } from "./VolumeRail";
import { ProofView } from "../proof/ProofView";
import { recallWorkSpot, rememberWorkSpot } from "@/utils/workMemory";
import { ExportDialog } from "./ExportDialog";
import { listRuns, type JobDetailPage, type JobRunItem, type ReadyBackend, type TranslationQueue } from "@/api/client";
import { LastRunReceipt } from "@/components/RunHistory/LastRunReceipt";
import { RunHistoryDrawer } from "@/components/RunHistory/RunHistoryDrawer";
import { pageKind, type PageKind } from "./pageKind";
import { volumeMarks } from "@/utils/volumeJobs";
import { dragHasFiles, filesFromDrop } from "@/utils/dropFiles";
import { useI18n } from "@/i18n";

type Filter = "all" | "run" | "fail" | "done" | "queue";

export interface WorkspaceProps {
  backend: ReadyBackend | null;
  project: ComicProject;
  volumes: ProjectVolume[];
  activeVolumeId: string | null;
  files: QueuedFile[];
  fileStatuses: Map<string, FileStatus>;
  isLoadingPages: boolean;
  batchTiming: BatchTimingInfo | null;
  runsVersion?: number;
  taskState: TaskState;
  isProcessing: boolean;
  /** Volume of this project that the current job belongs to. */
  runningVolumeId: string | null;
  /** Everything being translated or waiting, other works included. */
  queue: TranslationQueue;
  onResumeQueue: () => void;
  onEnqueueVolumes: (volumeIds: string[]) => void;
  onDequeueVolume: (volumeId: string) => void;
  canStartTranslation: boolean;
  startBlockedReason: string | null;
  settingsSummary: string;
  /** Asked from outside, e.g. the 待处理 entry in the side bar. */
  requestedFilter: { filter: Filter; nonce: number } | null;
  /** Asked from outside, e.g. jumping to a page from Run History. */
  requestedPage?: { pageId: string; volumeId?: string | null; nonce: number } | null;
  notice: string | null;
  onDismissNotice: () => void;

  onOpenSettings: () => void;
  onBackToLibrary: () => void;
  onRemediationAction: (action: Exclude<ErrorRecoveryAction, null>) => void;
  onSelectVolume: (volumeId: string) => void;
  onAddVolumeInputs: (files: File[]) => Promise<void>;
  onRenameVolume: (volumeId: string, name: string) => void;
  onReorderVolume: (volumeId: string, toIndex: number) => void;
  onDeleteVolume: (volumeId: string) => void;
  onRenameProject: (title: string) => void;
  onChangeOutputFormat: (format: OutputFormat) => void;
  onStart: (files: QueuedFile[]) => void;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
  onRetryFailed: () => void;
  onRecoverInterrupted: () => void;
  onRetranslatePage: (file: QueuedFile) => void;
  onRemovePage: (fileId: string) => void;
  onReloadActiveVolume?: () => void;
}

const GRID_GAP = 12;
const MIN_CARD = 128;

/** Short form of the engine's "can't start" reason for the header pill. */
function blockedLabel(reason: string | null, l: (zh: string, en: string) => string): string {
  if (!reason) return l("参数未完成", "Incomplete setup");
  const lower = reason.toLowerCase();
  if (lower.includes("antigravity") || lower.includes("agy") || lower.includes("login") || lower.includes("sign in") || reason.includes("登录")) {
    return l("登录 Antigravity CLI", "Sign in to Antigravity");
  }
  if (lower.includes("api key") || lower.includes("credential") || reason.includes("密钥")) {
    return l("选择 API Key", "Select API Key");
  }
  if (lower.includes("model") || reason.includes("模型")) {
    return l("选择翻译模型", "Select model");
  }
  if (lower.includes("unsupported") || lower.includes("not supported") || reason.includes("暂不支持")) {
    return l("换一个翻译服务", "Switch provider");
  }
  return l("参数未完成", "Incomplete setup");
}
/** Below these window widths the volume list folds to a strip, so the page keeps its room. */
const RAIL_AUTO_COLLAPSE_GRID = 1000;
const RAIL_AUTO_COLLAPSE_PROOF = 1360;

function useWindowWidth(): number {
  const [width, setWidth] = useState(() => (typeof window === "undefined" ? 1440 : window.innerWidth));
  useEffect(() => {
    const onResize = () => setWidth(window.innerWidth);
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  return width;
}

const CARD_CHROME = 62; // padding, status line and page number under the 3:4 thumbnail

export const Workspace: React.FC<WorkspaceProps> = (props) => {
  const { l, locale } = useI18n();
  const {
    backend,
    project,
    volumes,
    activeVolumeId,
    files,
    fileStatuses,
    isLoadingPages,
    batchTiming,
    runsVersion = 0,
    taskState,
    isProcessing,
    runningVolumeId,
    queue,
    canStartTranslation,
    startBlockedReason,
    settingsSummary,
    requestedFilter,
    requestedPage = null,
    notice,
    onDismissNotice,
  } = props;

  const paused = taskState === "paused";
  const queued = taskState === "queued";
  // The open volume has a job. isProcessing is false while paused or waiting,
  // but the job still owns its volume.
  const jobActive = isProcessing || paused || queued || taskState === "canceling";
  // Some volume of this work has one: volumes can be opened, not rearranged.
  const bookBusy = jobActive || queue.jobs.some((job) => job.projectId === project.id);
  // A volume started now has to wait its turn.
  const joinsQueue = queue.held || queue.jobs.some((job) => job.inLine);
  const marks = useMemo(() => {
    const next = volumeMarks(queue.jobs);
    // The open volume's own state is known at once, the list a moment later.
    if (activeVolumeId && jobActive) {
      const known = next.get(activeVolumeId);
      if (!queued) next.set(activeVolumeId, { state: paused ? "paused" : "running", place: 0 });
      else if (known?.state !== "queued") next.set(activeVolumeId, { state: "queued", place: 0 });
    }
    return next;
  }, [queue.jobs, activeVolumeId, jobActive, queued, paused]);
  const [filter, setFilter] = useState<Filter>("all");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const lastSelectedRef = useRef<string | null>(null);
  const [highlightId, setHighlightId] = useState<string | null>(null);
  const [renaming, setRenaming] = useState(false);
  const [titleDraft, setTitleDraft] = useState(project.title);
  const [errorDetailsOpen, setErrorDetailsOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [confirmRemove, setConfirmRemove] = useState(false);
  const [runHistoryState, setRunHistoryState] = useState<{ open: boolean; jobId: string | null }>({ open: false, jobId: null });
  const [latestRun, setLatestRun] = useState<JobRunItem | null>(null);
  const [totalRunCount, setTotalRunCount] = useState(0);
  const pendingPageIdJump = useRef<string | null>(null);
  // Page shown in the proofreading view; null shows the progress grid.
  const [proofIndex, setProofIndex] = useState<number | null>(null);
  const [thumbVersions, setThumbVersions] = useState<Map<string, number>>(new Map());
  const bumpThumb = useCallback(
    (pageId: string) => setThumbVersions((previous) => new Map(previous).set(pageId, (previous.get(pageId) ?? 0) + 1)),
    [],
  );
  const appendInput = useRef<HTMLInputElement>(null);
  const appendFolderInput = useRef<HTMLInputElement>(null);
  const [addMenuOpen, setAddMenuOpen] = useState(false);
  const [dropping, setDropping] = useState(false);
  const windowWidth = useWindowWidth();

  // Load latest run receipt & total count for this work whenever it opens or a job finishes.
  useEffect(() => {
    if (!backend) {
      setLatestRun(null);
      setTotalRunCount(0);
      return;
    }
    let cancelled = false;
    let retryTimer: number | null = null;
    const fetchLatest = () => {
      void listRuns(backend, { projectId: project.id, limit: 1 })
        .then((res) => {
          if (cancelled) return;
          const run = res.runs[0] ?? null;
          setLatestRun(run);
          setTotalRunCount(res.total);
          if (run?.summary?.quota?.pending && retryTimer === null) {
            retryTimer = window.setTimeout(() => {
              retryTimer = null;
              if (!cancelled) fetchLatest();
            }, 4500);
          }
        })
        .catch(() => {
          if (!cancelled) {
            setLatestRun(null);
            setTotalRunCount(0);
          }
        });
    };
    fetchLatest();
    return () => {
      cancelled = true;
      if (retryTimer !== null) window.clearTimeout(retryTimer);
    };
  }, [backend, project.id, runsVersion, isProcessing]);

  // Jump from external navigation (e.g. global RunsScreen) to a specific page.
  useEffect(() => {
    if (!requestedPage) return;
    setProofIndex(null);
    setFilter("all");
    pendingPageIdJump.current = requestedPage.pageId;
    if (requestedPage.volumeId && requestedPage.volumeId !== activeVolumeId) {
      props.onSelectVolume(requestedPage.volumeId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedPage?.nonce]);

  // 「待处理」 in the nav: leave proofreading and show the failed pages from the top.
  useEffect(() => {
    if (!requestedFilter) return;
    restoreRef.current = null;
    setProofIndex(null);
    setFilter(requestedFilter.filter);
    window.setTimeout(() => gridRef.current?.scrollTo({ top: 0 }), 50);
  }, [requestedFilter]);

  // A new volume or project starts clean. Proofreading stays open across a volume
  // switch (on the new volume's first page) and closes with another project,
  // unless that project was left on an open page this session: it reopens there.
  const shownProjectRef = useRef<string | null>(null);
  const shownVolumeRef = useRef<string | null>(null);
  /** A page to reopen once the volume's pages have loaded. */
  const restoreRef = useRef<string | null>(null);
  useEffect(() => {
    const sameProject = shownProjectRef.current === project.id;
    // A work opens on no volume, then its volume is picked: that is still arriving.
    const arriving = !sameProject || shownVolumeRef.current === null;
    shownProjectRef.current = project.id;
    shownVolumeRef.current = activeVolumeId;
    // Keep 待处理's filter only for the switch it caused (its nonce is the click time).
    const justRequested = requestedFilter && Date.now() - requestedFilter.nonce < 5000;
    setFilter((current) => (justRequested && current === requestedFilter.filter ? current : "all"));
    setSelectedIds(new Set());
    lastSelectedRef.current = null;
    setErrorDetailsOpen(false);
    const spot = arriving ? recallWorkSpot(project.id) : undefined;
    restoreRef.current = !justRequested && spot?.volumeId === activeVolumeId ? spot.pageId : null;
    setProofIndex((current) => (sameProject && current !== null ? 0 : null));
    gridRef.current?.scrollTo({ top: 0 });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.id, activeVolumeId]);

  useEffect(() => setTitleDraft(project.title), [project.title]);

  // Reopen the remembered page when its volume's pages arrive (a few seconds at most).
  useEffect(() => {
    const pageId = restoreRef.current;
    if (!pageId) return;
    const index = files.findIndex((file) => file.id === pageId);
    if (index >= 0) {
      restoreRef.current = null;
      setProofIndex(index);
      return;
    }
    const timer = window.setTimeout(() => {
      if (restoreRef.current === pageId) restoreRef.current = null;
    }, 4000);
    return () => window.clearTimeout(timer);
  }, [files]);

  // Remember where this work is left, for coming back to it this session.
  useEffect(() => {
    if (restoreRef.current || !activeVolumeId) return;
    const pageId = proofIndex === null ? null : (files[proofIndex]?.id ?? null);
    if (proofIndex !== null && !pageId) return;
    rememberWorkSpot(project.id, { volumeId: activeVolumeId, pageId });
  }, [project.id, activeVolumeId, proofIndex, files]);

  const kinds = useMemo(
    () => files.map((file) => pageKind(fileStatuses.get(file.id)?.status, paused)),
    [files, fileStatuses, paused],
  );

  const counts = useMemo(() => {
    const c: Record<PageKind, number> = { done: 0, run: 0, pause: 0, fail: 0, queue: 0 };
    for (const kind of kinds) c[kind]++;
    return c;
  }, [kinds]);

  // Drop a filter that no longer matches anything, e.g. after retrying all failures.
  // Only when they emptied in this volume: while 待处理 is switching work or
  // volume, the pages on screen briefly belong to another one.
  const lastCounts = useRef<{ volume: string | null; fail: number; run: number }>({ volume: null, fail: 0, run: 0 });
  useEffect(() => {
    const run = counts.run + counts.pause;
    const before = lastCounts.current;
    const sameVolume = before.volume === activeVolumeId && !isLoadingPages;
    if (sameVolume && filter === "fail" && before.fail > 0 && counts.fail === 0) setFilter("all");
    if (sameVolume && filter === "run" && before.run > 0 && run === 0) setFilter("all");
    if (!isLoadingPages) lastCounts.current = { volume: activeVolumeId, fail: counts.fail, run };
  }, [filter, counts.fail, counts.run, counts.pause, isLoadingPages, activeVolumeId]);

  useEffect(() => {
    const valid = new Set(files.map((file) => file.id));
    setSelectedIds((previous) => {
      const next = new Set([...previous].filter((id) => valid.has(id)));
      return next.size === previous.size ? previous : next;
    });
  }, [files]);

  const visible = useMemo(() => {
    const out: { file: QueuedFile; index: number; kind: PageKind }[] = [];
    files.forEach((file, index) => {
      const kind = kinds[index];
      const keep =
        filter === "all" ||
        (filter === "run" && (kind === "run" || kind === "pause")) ||
        (filter === "fail" && kind === "fail") ||
        (filter === "done" && kind === "done") ||
        (filter === "queue" && kind === "queue");
      if (keep) out.push({ file, index, kind });
    });
    return out;
  }, [files, kinds, filter]);

  // ---- Progress map: the open volume is live, the others come from the engine.
  const [otherKinds, setOtherKinds] = useState<Map<string, PageKind[]>>(new Map());
  const volumeCountsKey = volumes.map((v) => `${v.id}:${v.finishedCount}/${v.pageCount}:${marks.get(v.id)?.state ?? ""}`).join("|");
  useEffect(() => {
    if (volumes.length <= 1) {
      setOtherKinds(new Map());
      return;
    }
    let cancelled = false;
    void loadProjectPagesDB(project.id, undefined, { includeThumbnails: false })
      .then((pages) => {
        if (cancelled) return;
        const byVolume = new Map<string, { index: number; status: StatusKey }[]>();
        for (const page of pages) {
          const list = byVolume.get(page.volumeId) ?? [];
          list.push({ index: page.pageIndex, status: normalizePageStatus(page.status) });
          byVolume.set(page.volumeId, list);
        }
        const next = new Map<string, PageKind[]>();
        for (const [volumeId, list] of byVolume) {
          list.sort((a, b) => a.index - b.index);
          next.set(volumeId, list.map((item) => pageKind(item.status, false)));
        }
        setOtherKinds(next);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [project.id, volumes.length, volumeCountsKey]);

  const mapRows: MapRow[] = useMemo(() => {
    void locale;
    if (volumes.length <= 1) {
      return [{ volumeId: activeVolumeId ?? "only", label: l("全部", "All"), kinds, idle: !jobActive }];
    }
    return volumes.map((volume, index) => ({
      volumeId: volume.id,
      label: volumeLabel(volume.name, index),
      idle: !marks.has(volume.id),
      kinds:
        volume.id === activeVolumeId
          ? kinds
          : otherKinds.get(volume.id) ??
            Array.from({ length: volume.pageCount }, (_, i) => (i < volume.finishedCount ? "done" : "queue")),
    }));
  }, [volumes, activeVolumeId, kinds, otherKinds, marks, jobActive, l, locale]);

  // ---- Virtualized grid
  const gridVisible = proofIndex === null;
  const gridRef = useRef<HTMLDivElement>(null);
  const [gridBox, setGridBox] = useState({ width: 1000, height: 800, top: 0 });
  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) =>
      setGridBox((box) => ({ ...box, width: entry.contentRect.width, height: entry.contentRect.height })),
    );
    observer.observe(el);
    return () => observer.disconnect();
    // The grid element is replaced when the proofreading view closes.
  }, [gridVisible]);
  const columns = Math.max(2, Math.floor((gridBox.width + GRID_GAP) / (MIN_CARD + GRID_GAP)));
  const cardWidth = (gridBox.width - (columns - 1) * GRID_GAP) / columns;
  const rowHeight = (cardWidth - 16) * (4 / 3) + CARD_CHROME + GRID_GAP;
  const totalRows = Math.ceil(visible.length / columns);
  const firstRow = Math.max(0, Math.floor(gridBox.top / rowHeight) - 2);
  const lastRow = Math.min(totalRows - 1, Math.ceil((gridBox.top + gridBox.height) / rowHeight) + 2);
  const windowed = visible.length > 60;
  const slice = windowed ? visible.slice(firstRow * columns, (lastRow + 1) * columns) : visible;

  const scrollToPage = useCallback(
    (fileId: string) => {
      const position = visible.findIndex((item) => item.file.id === fileId);
      if (position < 0 || !gridRef.current) return;
      const row = Math.floor(position / columns);
      gridRef.current.scrollTo({ top: Math.max(0, row * rowHeight - 40), behavior: "smooth" });
      setHighlightId(fileId);
      window.setTimeout(() => setHighlightId((id) => (id === fileId ? null : id)), 1800);
    },
    [visible, columns, rowHeight],
  );

  const pendingJump = useRef<number | null>(null);
  const handleMapPick = (volumeId: string, pageIndex: number) => {
    if (volumeId === activeVolumeId || volumes.length <= 1) {
      const file = files[pageIndex];
      if (!file) return;
      if (!visible.some((item) => item.file.id === file.id)) {
        setFilter("all");
        pendingJump.current = pageIndex;
        return;
      }
      scrollToPage(file.id);
      return;
    }
    pendingJump.current = pageIndex;
    props.onSelectVolume(volumeId);
  };
  // Finish a jump once the filter or volume change has landed.
  useEffect(() => {
    const index = pendingJump.current;
    if (index == null || isLoadingPages) return;
    const file = files[index];
    if (!file || !visible.some((item) => item.file.id === file.id)) return;
    pendingJump.current = null;
    scrollToPage(file.id);
  }, [files, visible, isLoadingPages, scrollToPage]);

  useEffect(() => {
    const targetId = pendingPageIdJump.current;
    if (!targetId || isLoadingPages) return;
    if (!files.some((file) => file.id === targetId)) return;
    pendingPageIdJump.current = null;
    scrollToPage(targetId);
  }, [files, isLoadingPages, scrollToPage]);

  const handleJumpToRunPage = useCallback(
    (page: JobDetailPage) => {
      setProofIndex(null);
      setFilter("all");
      if (page.volumeId && page.volumeId !== activeVolumeId) {
        pendingPageIdJump.current = page.pageId;
        props.onSelectVolume(page.volumeId);
      } else {
        window.setTimeout(() => scrollToPage(page.pageId), 30);
      }
    },
    [activeVolumeId, props, scrollToPage],
  );

  // ---- Selection
  const toggleSelect = useCallback(
    (fileId: string, event: React.MouseEvent) => {
      // Read the anchor now: the updater below runs later, after it moved.
      const anchor = lastSelectedRef.current;
      const shift = event.shiftKey;
      setSelectedIds((previous) => {
        if (shift) {
          return computeShiftRangeSelection(
            visible.map((item) => item.file.id),
            anchor,
            fileId,
            previous,
          );
        }
        const next = new Set(previous);
        if (next.has(fileId)) next.delete(fileId);
        else next.add(fileId);
        return next;
      });
      lastSelectedRef.current = fileId;
    },
    [visible],
  );
  const openProof = useCallback(
    (file: QueuedFile) => {
      const index = files.findIndex((item) => item.id === file.id);
      if (index >= 0) setProofIndex(index);
    },
    [files],
  );

  const clearSelection = () => {
    setSelectedIds(new Set());
    lastSelectedRef.current = null;
  };

  const targets = resolveTargetFiles(files, selectedIds, fileStatuses);

  // ---- Errors
  const failed = useMemo(
    () =>
      files
        .map((file, index) => ({ file, index, status: fileStatuses.get(file.id) }))
        .filter((_, i) => kinds[i] === "fail"),
    [files, fileStatuses, kinds],
  );
  const errorSummary = useMemo(() => {
    void locale;
    return summarizeBatchErrors(failed.map((item) => item.status?.error));
  }, [failed, locale]);

  // ---- Header numbers
  const activeIndex = volumes.findIndex((v) => v.id === activeVolumeId);
  const activeVolume = activeIndex >= 0 ? volumes[activeIndex] : null;
  const bookTotal = volumes.reduce((sum, v) => sum + (v.id === activeVolumeId ? files.length : v.pageCount), 0);
  const bookDone = volumes.reduce((sum, v) => sum + (v.id === activeVolumeId ? counts.done : v.finishedCount), 0);
  const isRunningHere = jobActive && !queued && runningVolumeId === activeVolumeId;
  const queuePlace = (activeVolumeId && marks.get(activeVolumeId)?.place) || 0;
  const selectedDone = files.reduce((n, file, i) => n + (selectedIds.has(file.id) && kinds[i] === "done" ? 1 : 0), 0);
  // What the engine is doing right now, so a run never looks like it is just waiting.
  const live = useMemo(() => {
    void locale;
    return isRunningHere ? livePages(files, fileStatuses) : [];
  }, [isRunningHere, files, fileStatuses, locale]);
  const liveStages = useMemo(() => stageCounts(live), [live]);
  const download = live.find((page) => page.download)?.download ?? null;
  // Until the first page of a run finishes, the engine is usually still loading models.
  const doneAtStart = useRef<number | null>(null);
  if (!isRunningHere) doneAtStart.current = null;
  else if (doneAtStart.current === null) doneAtStart.current = counts.done;
  const warmingUp = isRunningHere && !paused && doneAtStart.current !== null && counts.done === doneAtStart.current;
  const stateText = isRunningHere
    ? taskState === "canceling"
      ? l("正在停止", "Stopping")
      : paused
      ? l("已暂停", "Paused")
      : l("翻译中", "Translating")
    : queued
    ? queue.held
      ? l("队列已暂停", "Queue paused")
      : queuePlace > 0
      ? l("排队中，第 {n} 个", "Queued, #{n} in line", { n: queuePlace })
      : l("排队中", "Queued")
    : taskState === "interrupted"
    ? l("上次中断", "Interrupted")
    : counts.done === files.length && files.length > 0
    ? l("已完成", "Completed")
    : counts.done > 0
    ? l("未完成", "In progress")
    : l("未开始", "Not started");
  const eta = isRunningHere && !paused ? formatEta(batchTiming?.remainingSec) : null;
  const speed = isRunningHere && batchTiming?.speedSec != null ? l("{sec} 秒/页", "{sec}s/page", { sec: batchTiming.speedSec.toFixed(1) }) : null;

  const commitTitle = () => {
    const next = titleDraft.trim();
    if (next && next !== project.title) props.onRenameProject(next);
    setRenaming(false);
  };

  // ---- Run button
  let runButton: React.ReactNode = null;
  if (isRunningHere && taskState === "running") {
    runButton = (
      <Button className="whitespace-nowrap" onClick={props.onPause} title={l("平稳暂停，已完成的页都保留", "Pause gracefully — finished pages are kept")}>
        {l("暂停", "Pause")}
      </Button>
    );
  } else if (isRunningHere && paused) {
    runButton = (
      <>
        <Button
          variant="quiet"
          className="whitespace-nowrap"
          onClick={props.onCancel}
          title={l("结束本次任务。已完成的页保留，停在中途的页回到未翻译", "End this run. Finished pages are kept; in-progress pages return to untranslated.")}
        >
          {l("结束任务", "End Run")}
        </Button>
        <Button className="whitespace-nowrap" onClick={props.onResume} disabled={!canStartTranslation} title={startBlockedReason ?? undefined}>
          {l("继续", "Resume")}
        </Button>
      </>
    );
  } else if (isRunningHere && taskState === "canceling") {
    runButton = (
      <Button className="whitespace-nowrap" disabled>
        {l("正在停止…", "Stopping…")}
      </Button>
    );
  } else if (queued && activeVolumeId) {
    runButton = (
      <>
        <Button
          variant={queue.held ? "quiet" : "outline"}
          className="whitespace-nowrap"
          onClick={() => props.onDequeueVolume(activeVolumeId)}
          title={l("轮到时会自动开始。移出后这一卷保持原样", "Starts by itself when its turn comes. Removing it leaves this volume as it was.")}
        >
          {l("移出队列", "Leave Queue")}
        </Button>
        {queue.held && (
          <Button className="whitespace-nowrap" onClick={props.onResumeQueue} title={l("从上次停下的地方接着翻整个队列", "Go on with the whole queue from where it stopped")}>
            {l("继续队列", "Continue Queue")}
          </Button>
        )}
      </>
    );
  } else if (files.length > 0) {
    const label = joinsQueue
      ? l("排队翻译 {n} 页", targets.length === 1 ? "Queue 1 page" : "Queue {n} pages", { n: targets.length })
      : selectedIds.size > 0
        ? l("翻译已选 {n} 页", targets.length === 1 ? "Translate 1 selected" : "Translate {n} selected", { n: targets.length })
        : counts.done === files.length
        ? l("全部重翻", "Retranslate All")
        : counts.done > 0
        ? l("继续翻译 {n} 页", targets.length === 1 ? "Resume 1 page" : "Resume {n} pages", { n: targets.length })
        : l("开始翻译 {n} 页", targets.length === 1 ? "Translate 1 page" : "Translate {n} pages", { n: targets.length });
    runButton = (
      <Button
        className="whitespace-nowrap"
        onClick={() => props.onStart(targets)}
        disabled={!canStartTranslation || isLoadingPages}
        title={
          startBlockedReason ??
          (joinsQueue ? l("前面还有卷没翻完，这一卷会排在后面，轮到时自动开始", "Other volumes come first. This one waits its turn and starts by itself.") : undefined)
        }
      >
        {label}
      </Button>
    );
  }

  type FilterDef = { key: Filter; label: string; count: number; tone?: "accent" };
  const filterDefs: FilterDef[] = [
    { key: "all", label: l("全部", "All"), count: files.length },
    { key: "run", label: paused ? l("停在中途", "Paused") : l("处理中", "Processing"), count: counts.run + counts.pause },
    { key: "fail", label: l("失败", "Failed"), count: counts.fail, tone: "accent" },
    { key: "done", label: l("已完成", "Done"), count: counts.done },
    { key: "queue", label: jobActive ? l("排队", "Queued") : l("未翻译", "Untranslated"), count: counts.queue },
  ];
  const filters = filterDefs.filter((f) => f.key === "all" || f.count > 0 || f.key === filter);

  return (
    <div
      className="relative flex min-h-0 flex-1 flex-col"
      onDragOver={(e) => {
        if (!dragHasFiles(e) || bookBusy) return;
        e.preventDefault();
        setDropping(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropping(false);
      }}
      onDrop={(e) => {
        if (!dragHasFiles(e) || bookBusy) return;
        e.preventDefault();
        setDropping(false);
        void filesFromDrop(e.dataTransfer).then((dropped) => {
          if (dropped.length > 0) void props.onAddVolumeInputs(dropped);
        });
      }}
    >
      {/* Work header */}
      <div className="flex h-[72px] flex-none items-center gap-3 border-b border-line bg-panel px-6">
        <button
          type="button"
          onClick={props.onBackToLibrary}
          title={l("回到作品库", "Back to Library")}
          className="-ml-2 flex h-9 flex-none items-center gap-1 whitespace-nowrap rounded-lg px-2 text-sm text-ink2 hover:bg-sunk hover:text-ink"
        >
          <span className="text-lg leading-none">‹</span>
          {l("作品库", "Library")}
        </button>
        <span className="h-8 w-px flex-none bg-line" />
        <div className="flex min-w-0 flex-col gap-0.5">
          {renaming ? (
            <input
              autoFocus
              aria-label={l("作品名", "Work title")}
              value={titleDraft}
              onChange={(e) => setTitleDraft(e.target.value)}
              onBlur={commitTitle}
              onKeyDown={(e) => {
                if (e.key === "Enter") commitTitle();
                if (e.key === "Escape") {
                  setTitleDraft(project.title);
                  setRenaming(false);
                }
              }}
              className="h-9 rounded-md border border-main bg-bg px-2 font-serif text-[22px] font-bold text-ink outline-none"
            />
          ) : (
            <button
              type="button"
              onClick={() => setRenaming(true)}
              title={l("点击改名", "Click to rename")}
              className="truncate text-left font-serif text-[22px] font-bold hover:text-main"
            >
              {project.title}
            </button>
          )}
          <div className="flex items-center gap-2 text-[13px] text-ink2">
            <span className="truncate">
              {volumes.length > 1
                ? l("{v} 卷 · {p} 页 · 导入于 {date}", "{v} vols · {p} pages · Imported {date}", {
                    v: volumes.length,
                    p: bookTotal,
                    date: formatDate(project.createdAt),
                  })
                : l("单卷 · {p} 页 · 导入于 {date}", bookTotal === 1 ? "1 vol · 1 page · Imported {date}" : "1 vol · {p} pages · Imported {date}", {
                    p: bookTotal,
                    date: formatDate(project.createdAt),
                  })}
            </span>
            <span className="relative flex-none">
              <button
                type="button"
                disabled={bookBusy}
                aria-expanded={addMenuOpen}
                onClick={() => setAddMenuOpen((open) => !open)}
                onBlur={() => window.setTimeout(() => setAddMenuOpen(false), 150)}
                title={bookBusy ? l("翻译进行中，结束后再添加卷", "Translation in progress — wait until it finishes to add volumes") : l("把下一卷加进这部作品", "Add another volume to this work")}
                className="whitespace-nowrap rounded px-1 font-bold text-main hover:underline disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:no-underline"
              >
                {l("＋ 添加卷", "+ Add volume")}
              </button>
              {addMenuOpen && (
                <span role="menu" className="absolute left-0 top-6 z-30 flex w-56 flex-col rounded-lg border border-line bg-panel py-1 text-sm text-ink shadow-lg">
                  <button
                    type="button"
                    role="menuitem"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setAddMenuOpen(false);
                      appendInput.current?.click();
                    }}
                    className="whitespace-nowrap px-3 py-2 text-left hover:bg-sunk"
                  >
                    {l("选择 EPUB、CBZ 或图片…", "Choose EPUB, CBZ, or images…")}
                  </button>
                  <button
                    type="button"
                    role="menuitem"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setAddMenuOpen(false);
                      appendFolderInput.current?.click();
                    }}
                    className="whitespace-nowrap px-3 py-2 text-left hover:bg-sunk"
                  >
                    {l("选择图片文件夹…", "Choose image folder…")}
                  </button>
                  <span className="px-3 pb-1.5 pt-1 text-xs leading-snug text-ink2">{l("也可以直接拖进窗口。", "Or drag files right into this window.")}</span>
                </span>
              )}
            </span>
          </div>
        </div>
        <div className="flex-1" />
        <button
          type="button"
          onClick={props.onOpenSettings}
          title={canStartTranslation ? l("修改这部作品的翻译参数", "Edit translation settings for this work") : startBlockedReason ?? undefined}
          className={`h-[38px] min-w-0 max-w-[38%] truncate rounded-full border px-3.5 text-sm ${
            canStartTranslation ? "border-line bg-bg text-ink hover:border-ink2" : "border-warn bg-warn-soft text-ink"
          }`}
        >
          {canStartTranslation ? settingsSummary : l("需要设置：{reason}", "Setup needed: {reason}", { reason: blockedLabel(startBlockedReason, l) })}
        </button>
        {runButton}
        <Button
          variant="ghost"
          className="whitespace-nowrap"
          title={l("查看这部作品历次翻译耗时、生效模型与 Token 用量", "View past run durations, models, and token usage for this work")}
          onClick={() => setRunHistoryState({ open: true, jobId: null })}
        >
          {l("记录", "History")}
          {totalRunCount > 0 ? ` ${totalRunCount}` : ""}
        </Button>
        <Button
          variant={proofIndex !== null ? "primary" : "ghost"}
          className="whitespace-nowrap"
          aria-pressed={proofIndex !== null}
          disabled={proofIndex === null && counts.done === 0}
          title={counts.done === 0 ? l("还没有翻译完成的页", "No finished pages yet") : l("逐页查看译文，点气泡直接改", "Inspect pages and click bubbles to edit")}
          onClick={() => {
            if (proofIndex !== null) {
              setProofIndex(null);
              return;
            }
            const first = kinds.findIndex((kind) => kind === "done");
            setProofIndex(first >= 0 ? first : 0);
          }}
        >
          {l("校对", "Proofread")}
        </Button>
        <div className="relative">
          <Button
            variant="primary"
            className="whitespace-nowrap"
            disabled={counts.done === 0 && bookDone === 0}
            aria-expanded={exportOpen}
            onClick={() => setExportOpen((open) => !open)}
          >
            {l("导出", "Export")}
          </Button>
          {exportOpen && (
            <ExportDialog
              backend={backend}
              projectId={project.id}
              title={project.title}
              format={project.outputFormat}
              volumes={volumes.map((v) =>
                v.id === activeVolumeId ? { ...v, finishedCount: counts.done, pageCount: files.length || v.pageCount } : v
              )}
              activeVolumeId={activeVolumeId}
              onChangeFormat={props.onChangeOutputFormat}
              onClose={() => setExportOpen(false)}
            />
          )}
        </div>
      </div>

      <div className="flex min-h-0 flex-1">
        {volumes.length > 1 && (
          <VolumeRail
            volumes={volumes}
            activeVolumeId={activeVolumeId}
            activeStats={{ finished: counts.done, total: files.length, failed: counts.fail }}
            marks={marks}
            locked={bookBusy}
            canTranslate={canStartTranslation}
            onEnqueue={props.onEnqueueVolumes}
            onDequeue={props.onDequeueVolume}
            autoCollapse={windowWidth < (proofIndex !== null ? RAIL_AUTO_COLLAPSE_PROOF : RAIL_AUTO_COLLAPSE_GRID)}
            onSelect={props.onSelectVolume}
            onAppend={() => appendInput.current?.click()}
            onRename={props.onRenameVolume}
            onReorder={props.onReorderVolume}
            onDelete={props.onDeleteVolume}
          />
        )}
        <input
          ref={appendInput}
          type="file"
          multiple
          hidden
          accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length > 0) void props.onAddVolumeInputs(picked);
            e.target.value = "";
          }}
        />
        <input
          ref={appendFolderInput}
          type="file"
          hidden
          // @ts-expect-error webkitdirectory is not in the DOM typings
          webkitdirectory=""
          onChange={(e) => {
            const picked = Array.from(e.target.files ?? []);
            if (picked.length > 0) void props.onAddVolumeInputs(picked);
            e.target.value = "";
          }}
        />
      {proofIndex !== null ? (
        <ProofView
          backend={backend}
          files={files}
          loadingPages={isLoadingPages}
          fileStatuses={fileStatuses}
          index={Math.min(proofIndex, Math.max(0, files.length - 1))}
          volumeName={activeVolume && volumes.length > 1 ? volumeLabel(activeVolume.name, activeIndex) : null}
          jobActive={jobActive}
          paused={paused}
          canRetranslate={canStartTranslation}
          retranslateBlockedReason={startBlockedReason}
          thumbVersions={thumbVersions}
          onIndexChange={setProofIndex}
          onBack={() => {
            const file = files[proofIndex];
            setProofIndex(null);
            if (file) window.setTimeout(() => scrollToPage(file.id), 50);
          }}
          onRetranslate={props.onRetranslatePage}
          onPageRendered={bumpThumb}
        />
      ) : (
        <div className="flex min-w-0 flex-1 flex-col gap-3.5 px-6 pt-[18px]">
          {/* Progress summary */}
          <div className="flex items-end gap-4">
            <div className="flex min-w-0 flex-col gap-1">
              <div className="flex min-w-0 items-baseline gap-2 text-sm text-ink2">
                <span className="flex-none">
                  {activeVolume && volumes.length > 1 ? `${volumeLabel(activeVolume.name, activeIndex)} · ` : ""}
                  {stateText}
                </span>
                {activeVolume && volumes.length > 1 && volumeLabel(activeVolume.name, activeIndex) !== activeVolume.name && (
                  <span className="min-w-0 truncate text-xs text-ink2/80" title={activeVolume.name}>
                    {activeVolume.name}
                  </span>
                )}
              </div>
              <div className="text-[26px] font-bold">
                {counts.done}
                <span className="text-base font-normal text-ink2">{l(" / {n} 页完成", " / {n} pages done", { n: files.length })}</span>
              </div>
            </div>
            <div className="flex-1" />
            <div className="text-right text-sm leading-relaxed text-ink2">
              {eta ? l("剩余{eta}", "{eta} left", { eta }) : speed ?? (isRunningHere && !paused ? l("正在估算剩余时间", "Estimating time left") : "")}
              {(eta || speed) && speed && eta ? ` · ${speed}` : ""}
              {volumes.length > 1 && (
                <>
                  <br />
                  {l("全书 {done} / {total}", "Book {done} / {total}", { done: bookDone, total: bookTotal })}
                </>
              )}
            </div>
          </div>

          {isRunningHere && !paused && taskState !== "canceling" && (
            <div className="flex flex-col gap-2 rounded-xl border border-line bg-panel px-4 py-3 text-sm" aria-live="polite">
              <div className="flex flex-wrap items-center gap-1.5">
                {RUN_STEPS.map((step, i) => {
                  const n = liveStages[i];
                  return (
                    <React.Fragment key={step.stage}>
                      {i > 0 && <span className="text-line">›</span>}
                      <span
                        className={`whitespace-nowrap rounded-md px-2 py-0.5 ${
                          n > 0 ? "bg-main-soft font-bold text-ink" : "text-ink2/70"
                        }`}
                      >
                        {stepName(step.stage)}
                        {n > 0 && <span className="ml-1 font-normal text-ink2">{l("{n} 页", "{n}p", { n })}</span>}
                      </span>
                    </React.Fragment>
                  );
                })}
                <span className="flex-1" />
                <span className="whitespace-nowrap text-ink2">{l("排队 {n} 页", "{n} queued", { n: counts.queue })}</span>
              </div>
              <div className="flex min-w-0 items-center gap-2 text-ink2">
                <span className="h-2 w-2 flex-none animate-pulse rounded-full bg-main" />
                <span className="min-w-0 truncate">
                  {download
                    ? download
                    : live.length > 0
                    ? live
                        .slice(0, 4)
                        .map((page) => l("第 {n} 页 {step}", "Page {n}: {step}", { n: page.index + 1, step: page.step }))
                        .join(" · ") +
                      (live.length > 4 ? l(" 等 {n} 页", " (+{more} more)", { n: live.length, more: live.length - 4 }) : "")
                    : l("正在把页面交给引擎…", "Sending pages to engine…")}
                </span>
              </div>
              {warmingUp && !download && (
                <div className="text-[13px] leading-relaxed text-ink2">
                  {l(
                    "引擎要先把检测、识别、修图模型载入内存，第一页通常要多等几十秒，之后会快很多。",
                    "The engine loads detection, OCR, and inpainting models into memory first — the first page takes a bit longer, then speeds up.",
                  )}
                </div>
              )}
            </div>
          )}

          {!jobActive && latestRun && (
            <LastRunReceipt
              run={latestRun}
              totalRuns={totalRunCount}
              onInspect={(jobId) => setRunHistoryState({ open: true, jobId })}
              onOpenHistory={() => setRunHistoryState({ open: true, jobId: null })}
            />
          )}

          {files.length > 0 && <ProgressMap rows={mapRows} activeVolumeId={activeVolumeId} onPick={handleMapPick} />}

          {taskState === "interrupted" && !jobActive && counts.done < files.length && (
            <Banner
              tone="warn"
              title={l("上次翻译中途被中断", "Previous run was interrupted")}
              body={l("已完成的 {n} 页都保存好了，可以从停下的地方接着翻。", "All {n} completed pages are saved — you can pick up right where it left off.", { n: counts.done })}
              actions={
                <Button
                  variant="primary"
                  size="sm"
                  className="whitespace-nowrap"
                  onClick={props.onRecoverInterrupted}
                  disabled={!canStartTranslation}
                  title={startBlockedReason ?? undefined}
                >
                  {l(
                    "继续剩下的 {n} 页",
                    files.length - counts.done === 1 ? "Resume remaining page" : "Resume remaining {n} pages",
                    { n: files.length - counts.done },
                  )}
                </Button>
              }
            />
          )}

          {counts.fail > 0 && (
            <Banner
              tone="accent"
              title={
                errorSummary && errorSummary.primary.category !== "unknown"
                  ? l("{n} 页翻译失败：{title}", "{n} failed: {title}", { n: counts.fail, title: errorSummary.primary.title })
                  : l("{n} 页翻译失败", counts.fail === 1 ? "1 page failed" : "{n} pages failed", { n: counts.fail })
              }
              body={
                <>
                  {errorSummary && errorSummary.primary.category !== "unknown"
                    ? `${errorSummary.primary.message} ${errorSummary.primary.hint}`
                    : l("其他页不受影响。可以重试失败页，或展开看原始报错。", "Other pages are unaffected. Retry the failed pages or expand raw errors below.")}{" "}
                  <button
                    type="button"
                    onClick={() => setErrorDetailsOpen((open) => !open)}
                    className="whitespace-nowrap text-ink2 underline-offset-2 hover:underline"
                    aria-expanded={errorDetailsOpen}
                  >
                    {errorDetailsOpen ? l("收起原始报错 ▴", "Hide raw errors ▴") : l("原始报错 ▸", "Raw errors ▸")}
                  </button>
                </>
              }
              actions={
                <>
                  {errorSummary?.primary.action && (
                    <Button
                      size="sm"
                      variant="outline"
                      className="whitespace-nowrap !border-accent-ink !bg-transparent !text-accent-ink"
                      onClick={() => props.onRemediationAction(errorSummary.primary.action!)}
                    >
                      {errorSummary.primary.actionLabel ?? l("去修复", "Fix")}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="danger"
                    className="whitespace-nowrap"
                    onClick={props.onRetryFailed}
                    disabled={jobActive || !canStartTranslation}
                    title={startBlockedReason ?? undefined}
                  >
                    {l("重试失败页", "Retry Failed")}
                  </Button>
                </>
              }
            >
              {errorDetailsOpen && (
                <ul className="mt-2 flex max-h-40 select-text flex-col gap-1 overflow-y-auto">
                  {failed.map(({ file, index, status }) => (
                    <li key={file.id} className="flex items-center gap-2 text-[13px]">
                      <button
                        type="button"
                        onClick={() => scrollToPage(file.id)}
                        className="shrink-0 font-bold text-ink hover:underline"
                      >
                        {l("第 {n} 页", "Page {n}", { n: index + 1 })}
                      </button>
                      <span className="truncate font-mono text-ink2" title={status?.error ?? undefined}>
                        {status?.error || l("请求中断", "Request interrupted")}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </Banner>
          )}

          {notice && (
            <Banner
              tone="warn"
              title={notice}
              actions={
                <button type="button" onClick={onDismissNotice} aria-label={l("关闭提示", "Dismiss notice")} className="px-1 text-ink2 hover:text-ink">
                  ✕
                </button>
              }
            />
          )}

          {/* Filters and selection */}
          {files.length > 0 && (
            <div className="flex items-center gap-1.5">
              {filters.map((f) => (
                <Chip key={f.key} active={filter === f.key} onClick={() => setFilter(f.key)} tone={f.tone} className="whitespace-nowrap">
                  {f.label} {f.count}
                </Chip>
              ))}
              <div className="flex-1" />
              {selectedIds.size > 0 ? (
                <div className="flex items-center gap-2 text-sm">
                  <span className="whitespace-nowrap font-bold">
                    {l("已选 {n} 页", selectedIds.size === 1 ? "1 selected" : "{n} selected", { n: selectedIds.size })}
                    {selectedDone > 0 && selectedDone < selectedIds.size && (
                      <span className="font-normal text-ink2">{l(" · 其中 {n} 页已完成", " · {n} done", { n: selectedDone })}</span>
                    )}
                  </span>
                  <Button
                    size="sm"
                    className="whitespace-nowrap"
                    onClick={() => {
                      props.onStart(files.filter((file) => selectedIds.has(file.id)));
                      clearSelection();
                    }}
                    disabled={jobActive || !canStartTranslation}
                    title={
                      startBlockedReason ??
                      (selectedDone === 0
                        ? l("翻译选中的页", "Translate selected pages")
                        : selectedDone === selectedIds.size
                        ? l("重新翻译选中的页，现在的译文和改动会被替换", "Retranslate selected pages — existing translations and edits will be replaced")
                        : l(
                            "翻译选中的页；已完成的 {n} 页会重新翻译，现在的译文和改动会被替换",
                            "Translate selected pages; {n} completed page(s) will be retranslated, replacing existing edits",
                            { n: selectedDone },
                          ))
                    }
                  >
                    {selectedDone === 0
                      ? l("翻译", "Translate")
                      : selectedDone === selectedIds.size
                      ? l("重翻", "Retranslate")
                      : l("翻译与重翻", "Translate & Retranslate")}
                  </Button>
                  <Button
                    size="sm"
                    className="whitespace-nowrap !text-accent-ink"
                    disabled={jobActive}
                    onClick={() => setConfirmRemove(true)}
                  >
                    {l("移除", "Remove")}
                  </Button>
                  <Button size="sm" variant="quiet" className="whitespace-nowrap" onClick={clearSelection}>
                    {l("取消", "Cancel")}
                  </Button>
                </div>
              ) : (
                <span className="whitespace-nowrap text-[13px] text-ink2">
                  {l("按住 Shift 或 ⌘ 点页面可多选", "Hold Shift or ⌘ while clicking to select multiple")}
                </span>
              )}
            </div>
          )}

          {/* Grid */}
          <div
            ref={gridRef}
            onScroll={(e) => {
              const top = e.currentTarget.scrollTop;
              setGridBox((box) => (Math.abs(box.top - top) < rowHeight / 3 ? box : { ...box, top }));
            }}
            className="min-h-0 flex-1 overflow-y-auto pb-4"
          >
            {isLoadingPages && files.length === 0 ? (
              <div className="py-16 text-center text-ink2">{l("正在读取页面…", "Loading pages…")}</div>
            ) : files.length === 0 ? (
              <button
                type="button"
                onClick={() => appendInput.current?.click()}
                className="flex w-full flex-col items-center gap-2 rounded-xl border-[1.5px] border-dashed border-line px-6 py-16 text-center text-ink2 hover:border-main"
              >
                <span className="text-base font-bold text-ink">
                  {volumes.length === 0 ? l("这部作品还没有卷", "No volumes in this work yet") : l("这一卷还没有页面", "No pages in this volume yet")}
                </span>
                <span className="text-sm">
                  {l(
                    "点这里选择 EPUB、CBZ 或图片，或把文件、整个文件夹拖进来，会作为新卷加入这部作品。一次拖入多卷会按卷号排好。",
                    "Click to choose EPUB, CBZ, or images — or drag files or folders here to add them as volumes. Multiple volumes are sorted automatically.",
                  )}
                </span>
              </button>
            ) : visible.length === 0 ? (
              <div className="flex flex-col items-center gap-3 py-16 text-ink2">
                <span>{l("这个筛选下没有页面", "No pages match this filter")}</span>
                <Button size="sm" onClick={() => setFilter("all")}>
                  {l("显示全部", "Show all")}
                </Button>
              </div>
            ) : (
              <div
                className="grid"
                style={{
                  gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
                  gap: GRID_GAP,
                  paddingTop: windowed ? firstRow * rowHeight : 0,
                  paddingBottom: windowed ? Math.max(0, (totalRows - 1 - lastRow) * rowHeight) : 0,
                }}
              >
                {slice.map(({ file, index, kind }) => (
                  <PageCard
                    key={file.id}
                    file={file}
                    index={index}
                    status={fileStatuses.get(file.id)}
                    kind={kind}
                    idle={!jobActive}
                    selected={selectedIds.has(file.id)}
                    highlighted={highlightId === file.id}
                    thumbVersion={thumbVersions.get(file.id) ?? 0}
                    onOpen={openProof}
                    onToggleSelect={toggleSelect}
                  />
                ))}
              </div>
            )}
          </div>
        </div>
      )}
      </div>
      {dropping && (
        <div className="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-2xl border-2 border-dashed border-main bg-main-soft/90 text-lg font-bold text-ink">
          {l("松手，作为新卷加入「{title}」", 'Drop to add as new volume to "{title}"', { title: project.title })}
        </div>
      )}
      {confirmRemove && (
        <RemoveDialog
          count={selectedIds.size}
          onCancel={() => setConfirmRemove(false)}
          onConfirm={() => {
            setConfirmRemove(false);
            for (const id of selectedIds) props.onRemovePage(id);
            clearSelection();
          }}
        />
      )}
      {runHistoryState.open && (
        <RunHistoryDrawer
          backend={backend}
          projectId={project.id}
          projectTitle={project.title}
          initialJobId={runHistoryState.jobId}
          jobActive={jobActive}
          runsVersion={runsVersion}
          onJumpToPage={handleJumpToRunPage}
          onRetriedJob={props.onReloadActiveVolume}
          onClose={() => setRunHistoryState({ open: false, jobId: null })}
        />
      )}
    </div>
  );
};

const RemoveDialog: React.FC<{ count: number; onConfirm: () => void; onCancel: () => void }> = ({
  count,
  onConfirm,
  onCancel,
}) => {
  const { l } = useI18n();
  return (
    <ConfirmDialog
      title={l("从这一卷移除 {n} 页？", count === 1 ? "Remove 1 page from this volume?" : "Remove {n} pages from this volume?", { n: count })}
      body={l("会删除这些页的原图和译图，移除后不能恢复。", "This permanently deletes the original and translated images for these pages.")}
      confirmLabel={l("移除", "Remove")}
      danger
      onConfirm={onConfirm}
      onCancel={onCancel}
    />
  );
};

const Banner: React.FC<{
  tone: "accent" | "warn";
  title: React.ReactNode;
  body?: React.ReactNode;
  actions?: React.ReactNode;
  children?: React.ReactNode;
}> = ({ tone, title, body, actions, children }) => (
  <div role={tone === "accent" ? "alert" : "status"} className={`rounded-xl px-4 py-3 ${tone === "accent" ? "bg-accent-soft" : "bg-warn-soft"}`}>
    <div className="flex items-start gap-3.5">
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className={`text-[15px] font-bold ${tone === "accent" ? "text-accent-ink" : "text-ink"}`}>{title}</div>
        {body && <div className="select-text text-sm leading-relaxed text-ink">{body}</div>}
      </div>
      {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
    </div>
    {children}
  </div>
);

