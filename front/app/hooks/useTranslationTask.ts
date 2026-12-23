import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import type {
  TaskState,
  QueuedFile,
  FileStatus,
  ComicProject,
  FinishedImage,
  StatusKey,
} from "@/types";
import type { StageId } from "@/pipeline/stages";
import { stageOfStatus } from "@/pipeline/runSteps";
import {
  isEngineRepositoryConfigured,
  loadProjectPagesDB,
  updateProjectPageDB,
  saveProjectDB,
  loadProjectByIdDB,
  syncProjectStatsDB,
  deleteProjectPageDB,
} from "@/utils/indexedDb";
import { connectBackend, quickCheckBackend, type BackendState } from "@/utils/backend";
import {
  commandJob,
  createTranslationJob,
  fetchPageThumbnail,
  listProjectJobs,
  streamJobEvents,
  type JobEvent,
  type JobKind,
  type TranslationJob,
} from "@/api/client";
import { getBlobUrl } from "@/utils/blobUrlCache";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { normalizePageStatus } from "@/utils/pageStatus";
import { L } from "@/i18n";

export interface BatchTimingInfo {
  elapsedMs: number;
  speedSec: number | null;
  remainingSec: number | null;
  finishedCount: number;
  /** Pages of this run that failed. */
  failedCount: number;
  totalCount: number;
}

export interface UseTranslationTaskOptions {
  backend: BackendState;
  setBackend: (state: BackendState) => void;
  buildTranslationConfig: () => string;
  canStartTranslation: boolean;
  maxConcurrency: number;
  credentialHandle?: import("@/types").CredentialHandle;
  vramProfile?: import("@/types").VramProfile;
  onProjectUpdated?: (project: ComicProject) => void;
  onFinishedImageAdded?: (img: FinishedImage) => void;
}

export function useTranslationTask({
  backend,
  setBackend,
  buildTranslationConfig,
  canStartTranslation,
  credentialHandle,
  onProjectUpdated,
  onFinishedImageAdded: _onFinishedImageAdded,
}: UseTranslationTaskOptions) {
  const [taskState, setTaskState] = useState<TaskState>("idle");
  const [files, setFiles] = useState<QueuedFile[]>([]);
  const [fileStatuses, setFileStatuses] = useState<Map<string, FileStatus>>(new Map());
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);
  const [activeVolumeIdInTask, setActiveVolumeIdInTask] = useState<string | null>(null);
  const [isLoadingPages, setIsLoadingPages] = useState<boolean>(false);
  const [batchTiming, setBatchTiming] = useState<BatchTimingInfo | null>(null);
  const [runsVersion, setRunsVersion] = useState<number>(0);

  const backendRef = useRef(backend);
  backendRef.current = backend;
  const pageLoadRequestRef = useRef<number>(0);
  const loadedKeyRef = useRef<string | null>(null);
  const cancelRequestedRef = useRef(false);
  const pauseRequestedRef = useRef(false);
  const pausePromiseRef = useRef<Promise<void> | null>(null);
  const requestControllersRef = useRef(new Map<string, AbortController>());
  const detachedStreamsRef = useRef(new WeakSet<AbortController>());
  const jobIdsRef = useRef(new Map<string, string>());
  const resultsRef = useRef(new Map<string, Blob>());

  const batchStartTimeRef = useRef<number | null>(null);
  const batchTotalCountRef = useRef<number>(0);
  const batchFinishedCountRef = useRef<number>(0);
  const batchFailedRef = useRef<Set<string>>(new Set());
  // Completion receipts are intentionally separate from result-blob hydration.
  // A slow IndexedDB write must never make the visible job progress lag SSE.
  const completionTimesRef = useRef<number[]>([]);
  const completedPageIdsRef = useRef(new Set<string>());
  const projectStatsSyncTimerRef = useRef<number | null>(null);

  // Micro-buffer for high-frequency SSE status updates to prevent frame drops
  const pendingUpdatesRef = useRef(new Map<string, Partial<FileStatus>>());
  const flushTimerRef = useRef<number | null>(null);

  const flushStatusUpdates = useCallback(() => {
    if (pendingUpdatesRef.current.size === 0) return;
    const updates = new Map(pendingUpdatesRef.current);
    pendingUpdatesRef.current.clear();

    setFileStatuses((prev) => {
      const next = new Map(prev);
      for (const [fileId, update] of updates.entries()) {
        const current = next.get(fileId) || {
          status: null,
          progress: null,
          queuePos: null,
          result: null,
          error: null,
        };
        next.set(fileId, { ...current, ...update });
      }
      return next;
    });
  }, []);

  const queueStatusUpdate = useCallback(
    (fileId: string, update: Partial<FileStatus>, immediate = false) => {
      const existing = pendingUpdatesRef.current.get(fileId) || {};
      pendingUpdatesRef.current.set(fileId, { ...existing, ...update, updatedAt: Date.now() });

      if (immediate) {
        if (flushTimerRef.current !== null) {
          window.clearTimeout(flushTimerRef.current);
          flushTimerRef.current = null;
        }
        flushStatusUpdates();
      } else if (flushTimerRef.current === null) {
        flushTimerRef.current = window.setTimeout(() => {
          flushTimerRef.current = null;
          flushStatusUpdates();
        }, 50); // 50ms smooth batch throttle
      }
    },
    [flushStatusUpdates]
  );

  // The step each running page is on and when it entered it, so replayed or
  // repeated events of the same step keep the original start time.
  const stepStartsRef = useRef(new Map<string, { stage: StageId | null; since: number }>());
  const queuePhaseUpdate = useCallback(
    (event: JobEvent, status: NonNullable<StatusKey>) => {
      const pageId = event.pageId!;
      const stage = stageOfStatus(status);
      let current = stepStartsRef.current.get(pageId);
      if (!current || current.stage !== stage) {
        current = { stage, since: event.at ?? Date.now() };
        stepStartsRef.current.set(pageId, current);
      }
      queueStatusUpdate(pageId, {
        status,
        progress: event.progress === null ? null : String(event.progress),
        stepSince: stage ? current.since : null,
      });
    },
    [queueStatusUpdate]
  );

  const refreshBatchTiming = useCallback((now = Date.now(), isTerminal = false) => {
    const startedAt = batchStartTimeRef.current;
    if (!startedAt) return;

    const finished = batchFinishedCountRef.current;
    const total = batchTotalCountRef.current;
    const recentCompletions = completionTimesRef.current.filter((time) => now - time <= 30_000);
    completionTimesRef.current = recentCompletions;

    // ETA uses recent completed-page throughput, not elapsed/finished. The
    // latter is distorted by model warm-up and by pages running in parallel.
    let speedSec: number | null = null;
    let remainingSec: number | null = null;
    if (recentCompletions.length >= 2) {
      const first = recentCompletions[0];
      const last = recentCompletions[recentCompletions.length - 1];
      const windowSec = Math.max(1, (last - first) / 1000);
      speedSec = windowSec / (recentCompletions.length - 1);
      remainingSec = Math.max(0, Math.round(speedSec * Math.max(0, total - finished)));
    }

    setBatchTiming({
      elapsedMs: now - startedAt,
      speedSec,
      remainingSec: isTerminal ? 0 : remainingSec,
      finishedCount: finished,
      failedCount: batchFailedRef.current.size,
      totalCount: total,
    });
  }, []);

  const scheduleProjectStatsSync = useCallback(() => {
    if (!activeProjectId || projectStatsSyncTimerRef.current !== null) return;
    projectStatsSyncTimerRef.current = window.setTimeout(() => {
      projectStatsSyncTimerRef.current = null;
      void syncProjectStatsDB(activeProjectId)
        .then((project) => {
          if (project && onProjectUpdated) onProjectUpdated(project);
        })
        .catch((error) => console.error("Unable to update project statistics:", error));
    }, 200);
  }, [activeProjectId, onProjectUpdated]);

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
      if (projectStatsSyncTimerRef.current !== null) {
        window.clearTimeout(projectStatsSyncTimerRef.current);
      }
    };
  }, []);

  // Batch timing ticker effect during active translation runs
  useEffect(() => {
    if (taskState !== "running") return;

    const interval = window.setInterval(() => {
      refreshBatchTiming();
    }, 1000);

    return () => window.clearInterval(interval);
  }, [refreshBatchTiming, taskState]);

  // Workspace processing computed flags
  const isProcessing = useMemo(() => {
    return taskState === "running" || taskState === "canceling";
  }, [taskState]);

  const isProcessingAllFinished = useMemo(() => {
    if (files.length === 0 || fileStatuses.size === 0) return false;
    return Array.from(fileStatuses.values()).every((status) => {
      if (!status || status.status === null) return false;
      return status.status === "finished";
    });
  }, [files, fileStatuses]);

  const finishedCountInWorkspace = useMemo(() => {
    let cnt = 0;
    for (const st of fileStatuses.values()) {
      if (st && st.status === "finished") cnt++;
    }
    return cnt;
  }, [fileStatuses]);

  const detachActiveStreams = useCallback(() => {
    const controllers = new Set(requestControllersRef.current.values());
    controllers.forEach((controller) => {
      detachedStreamsRef.current.add(controller);
      controller.abort();
    });
    requestControllersRef.current.clear();
    jobIdsRef.current.clear();
  }, []);

  const streamExistingJob = useCallback(
    async (
      readyBackend: Extract<BackendState, { status: "ready" }>,
      job: TranslationJob,
      trackedFiles: QueuedFile[],
      loadGeneration: number,
    ) => {
      const controller = new AbortController();
      const byId = new Map(trackedFiles.map((item) => [item.id, item]));
      for (const { id } of trackedFiles) {
        requestControllersRef.current.set(id, controller);
        jobIdsRef.current.set(id, job.id);
      }
      cancelRequestedRef.current = false;
      pauseRequestedRef.current = job.state === "paused" || job.state === "pausing";
      const attachedQueued = job.state === "queued";
      setTaskState(pauseRequestedRef.current ? "paused" : attachedQueued ? "queued" : "running");

      let terminal: string | null = null;
      const resultHydrations = new Set<Promise<void>>();
      const trackResultHydration = (task: Promise<void>) => {
        resultHydrations.add(task);
        void task.finally(() => resultHydrations.delete(task));
      };

      const handleEvent = (event: JobEvent) => {
        if (detachedStreamsRef.current.has(controller) || loadGeneration !== pageLoadRequestRef.current) {
          return;
        }
        const queuedFile = event.pageId ? byId.get(event.pageId) : undefined;
        if (event.pageId && !queuedFile) return;
        // Re-attaching replays the job's events from the start. A page already
        // finished stays finished: its replayed earlier steps must not move it
        // back (they did, and its own completion was then skipped as a repeat).
        if (event.pageId && completedPageIdsRef.current.has(event.pageId)) return;
        if (event.phase === "paused" && event.pageId === null) {
          pauseRequestedRef.current = true;
          setTaskState("paused");
          return;
        }
        if (event.phase === "queued" && event.pageId === null) {
          // Back in the queue after the engine was closed: the pages that were
          // under way start over.
          for (const { id } of trackedFiles) {
            if (completedPageIdsRef.current.has(id) || batchFailedRef.current.has(id)) continue;
            queueStatusUpdate(id, { status: "pending", progress: null }, true);
          }
          // For a job whose turn has come this is only a replay.
          if (attachedQueued) {
            pauseRequestedRef.current = false;
            setTaskState("queued");
          }
          return;
        }
        if (event.phase === "running" && event.pageId === null) {
          if (attachedQueued) batchStartTimeRef.current = event.at ?? Date.now();
          pauseRequestedRef.current = false;
          setTaskState("running");
          return;
        }
        if (event.phase === "failed" && event.pageId) {
          const message = friendlyTranslationError(event.error || L("翻译失败", "Translation failed"));
          queueStatusUpdate(event.pageId, { status: "error", error: message }, true);
          batchFailedRef.current.add(event.pageId);
          refreshBatchTiming();
          scheduleProjectStatsSync();
          return;
        }
        if (event.phase === "completed" && event.pageId && queuedFile) {
          if (completedPageIdsRef.current.has(event.pageId)) return;
          completedPageIdsRef.current.add(event.pageId);
          const receivedAt = Date.now();
          batchFinishedCountRef.current += 1;
          completionTimesRef.current.push(receivedAt);
          refreshBatchTiming(receivedAt);
          queueStatusUpdate(event.pageId, {
            status: "finished",
            result: null,
            error: null,
            durationMs: event.durationMs ?? null,
            phaseBreakdown: event.phaseBreakdown ?? null,
            ...(event.lastTranslator !== undefined ? { lastTranslator: event.lastTranslator } : {}),
            ...(event.lastModel !== undefined ? { lastModel: event.lastModel } : {}),
            ...(event.usage !== undefined ? { lastUsage: event.usage } : {}),
            lastJobId: event.jobId,
          }, true);
          trackResultHydration((async () => {
            try {
              const resultThumb = await fetchPageThumbnail(readyBackend, event.pageId!, "result");
              const resultThumbUrl = getBlobUrl(resultThumb);
              if (detachedStreamsRef.current.has(controller) || loadGeneration !== pageLoadRequestRef.current) return;
              setFiles((prev) =>
                prev.map((file) =>
                  file.id === event.pageId
                    ? { ...file, resultThumbnail: resultThumb, resultThumbnailUrl: resultThumbUrl }
                    : file
                )
              );
              scheduleProjectStatsSync();
            } catch (error) {
              console.warn("Unable to hydrate result thumbnail for completed page:", error);
              scheduleProjectStatsSync();
            }
          })());
          return;
        }
        if (event.pageId === null && ["completed", "failed", "canceled", "interrupted"].includes(event.phase)) {
          terminal = event.phase;
          pauseRequestedRef.current = false;
          return;
        }
        const status = event.pageId ? normalizePageStatus(event.phase) : null;
        if (status && event.pageId) {
          queuePhaseUpdate(event, status);
        }
      };

      try {
        await streamJobEvents(readyBackend, job.id, handleEvent, controller.signal);
        await Promise.allSettled(resultHydrations);
      } catch (error) {
        if (!controller.signal.aborted && !detachedStreamsRef.current.has(controller)) {
          console.error("Re-attached job stream failed:", error);
        }
      } finally {
        for (const { id } of trackedFiles) {
          if (requestControllersRef.current.get(id) === controller) {
            requestControllersRef.current.delete(id);
          }
          if (jobIdsRef.current.get(id) === job.id) {
            jobIdsRef.current.delete(id);
          }
        }
        if (!detachedStreamsRef.current.has(controller) && loadGeneration === pageLoadRequestRef.current) {
          if (cancelRequestedRef.current || terminal === "canceled") {
            setTaskState("idle");
          } else if (terminal === "interrupted") {
            setTaskState("interrupted");
          } else {
            setTaskState("finished");
          }
          cancelRequestedRef.current = false;
          pauseRequestedRef.current = false;
          scheduleProjectStatsSync();
        }
      }
    },
    [queuePhaseUpdate, queueStatusUpdate, refreshBatchTiming, scheduleProjectStatsSync]
  );

  // Load pages and detect interrupted/paused/active project states
  const loadPages = useCallback(
    async (projectId: string, volumeId: string | null = null) => {
      const requestId = ++pageLoadRequestRef.current;
      // Quietly detach any previous SSE stream so stale events from another
      // volume/project cannot bleed into the newly opened workspace.
      detachActiveStreams();
      setIsLoadingPages(true);
      const loadKey = `${projectId}:${volumeId ?? ""}`;
      if (loadedKeyRef.current !== loadKey) {
        // The task on screen belonged to the volume being left; whether this
        // one has a task is found out below.
        loadedKeyRef.current = loadKey;
        setTaskState("idle");
        setBatchTiming(null);
      }
      setActiveProjectId(projectId);
      setActiveVolumeIdInTask(volumeId);
      resultsRef.current.clear();
      pendingUpdatesRef.current.clear();

      try {
        const project = await loadProjectByIdDB(projectId);
        const dbPages = await loadProjectPagesDB(projectId, volumeId || undefined, {
          includeThumbnails: false,
        });

        if (requestId !== pageLoadRequestRef.current) return;

        const loadedFiles: QueuedFile[] = dbPages.map((p) => {
          let fileObj: File;
          if (p.originalBlob instanceof File) {
            fileObj = p.originalBlob;
          } else if (p.originalBlob instanceof Blob) {
            fileObj = new File([p.originalBlob], p.name, {
              type: p.originalBlob.type || "image/png",
            });
          } else {
            fileObj = new File([], p.name, { type: "image/png" });
          }
          return {
            id: p.id,
            file: fileObj,
            sourcePath: p.sourcePath,
            groupId: p.volumeId,
            pageIndex: p.pageIndex,
            originalThumbnail: p.originalThumbnail,
            resultThumbnail: p.resultThumbnail,
            originalThumbnailUrl: p.originalThumbnailUrl,
            resultThumbnailUrl: p.resultThumbnailUrl,
          };
        });

        const loadedStatuses = new Map<string, FileStatus>();
        let hasUnfinished = false;
        let hasInterrupted = false;
        completedPageIdsRef.current.clear();
        stepStartsRef.current.clear();

        for (const p of dbPages) {
          loadedStatuses.set(p.id, {
            status: normalizePageStatus(p.status),
            progress: p.progress || null,
            queuePos: p.queuePos || null,
            result: p.resultBlob || null,
            error: p.error || null,
            durationMs: p.durationMs || null,
            phaseBreakdown: p.phaseBreakdown || null,
            lastTranslator: p.lastTranslator ?? null,
            lastModel: p.lastModel ?? null,
            lastJobId: p.lastJobId ?? null,
            lastUsage: p.lastUsage ?? null,
          });
          if (p.resultBlob) {
            resultsRef.current.set(p.id, p.resultBlob);
          }
          if (p.status === "finished") {
            completedPageIdsRef.current.add(p.id);
          } else {
            hasUnfinished = true;
          }
          if (p.status === "interrupted") hasInterrupted = true;
        }

        setFiles(loadedFiles);
        setFileStatuses(loadedStatuses);

        // If the backend still has an active job for these pages (e.g. after
        // navigating away or reloading the webview), re-attach instead of
        // falsely declaring it interrupted and spawning a duplicate job.
        const currentBackend = backendRef.current;
        let busyElsewhere = false;
        if (currentBackend.status === "ready" && loadedFiles.length > 0) {
          try {
            const activeJobs = await listProjectJobs(currentBackend, projectId, true);
            if (requestId !== pageLoadRequestRef.current) return;
            const loadedIdSet = new Set(loadedFiles.map((f) => f.id));
            const matchingJob = activeJobs.find((job) =>
              job.pages.some((p) => loadedIdSet.has(p.pageId))
            );
            busyElsewhere = !matchingJob && activeJobs.length > 0;
            if (matchingJob) {
              const jobPageIds = new Set(matchingJob.pages.map((p) => p.pageId));
              const trackedFiles = loadedFiles.filter((f) => jobPageIds.has(f.id));
              // The job, not the page's last result, says what is done: a page
              // run again still reads "finished" until it starts, and would
              // otherwise ignore its new events.
              const notDone = matchingJob.pages.filter((p) => p.state !== "completed").map((p) => p.pageId);
              for (const id of notDone) {
                if (!completedPageIdsRef.current.delete(id)) continue;
                queueStatusUpdate(id, { status: "pending", progress: null }, true);
              }
              batchStartTimeRef.current = Date.now() - (matchingJob.activeDurationMs ?? 0);
              batchTotalCountRef.current = trackedFiles.length;
              batchFailedRef.current = new Set();
              batchFinishedCountRef.current = trackedFiles.filter((f) =>
                completedPageIdsRef.current.has(f.id)
              ).length;
              completionTimesRef.current = [];
              void streamExistingJob(currentBackend, matchingJob, trackedFiles, requestId);
              return;
            }
          } catch (error) {
            console.warn("Unable to inspect active project jobs:", error);
          }
        }

        // Detect interrupted crash / reload
        if (project) {
          // While another volume is translated, the work's status speaks of that one.
          if ((project.status === "translating" && !busyElsewhere) || hasInterrupted) {
            // It was closed or reloaded mid-batch!
            setTaskState(hasUnfinished ? "interrupted" : "finished");
          } else if (project.status === "paused" && !busyElsewhere) {
            setTaskState("paused");
          } else {
            setTaskState("idle");
          }
        } else {
          setTaskState("idle");
        }
      } finally {
        if (requestId === pageLoadRequestRef.current) {
          setIsLoadingPages(false);
        }
      }
    },
    [detachActiveStreams, queueStatusUpdate, streamExistingJob]
  );

  const processFilesJob = async (queuedFiles: QueuedFile[], config: string, kind?: JobKind) => {
    if (queuedFiles.length === 0) return;
    const controller = new AbortController();
    const byId = new Map(queuedFiles.map((item) => [item.id, item]));
    for (const { id } of queuedFiles) {
      requestControllersRef.current.set(id, controller);
      queueStatusUpdate(id, {
        // Originals are already persisted before a job is created. Until the
        // backend grants this page a concurrency slot it is genuinely queued.
        status: "pending",
        progress: null,
        queuePos: null,
        error: null,
        result: null,
      }, true);
    }

    try {
      if (backend.status !== "ready") throw new Error(L("本地引擎仍在启动", "Local engine is still starting"));
      const job = await createTranslationJob(backend, {
        projectId: activeProjectId,
        pageIds: queuedFiles.map((item) => item.id),
        config: JSON.parse(config) as Record<string, unknown>,
        credentialHandle: credentialHandle || undefined,
        ...(kind ? { kind } : {}),
      });
      // Another volume was opened meanwhile: the job goes on in the engine and
      // must not become the target of that volume's pause and stop buttons.
      if (detachedStreamsRef.current.has(controller)) return;
      for (const { id } of queuedFiles) jobIdsRef.current.set(id, job.id);
      let terminal: string | null = null;
      const resultHydrations = new Set<Promise<void>>();
      const trackResultHydration = (task: Promise<void>) => {
        resultHydrations.add(task);
        void task.finally(() => resultHydrations.delete(task));
      };
      let waiting = false;
      const handleEvent = (event: JobEvent) => {
        if (detachedStreamsRef.current.has(controller)) return;
        if (event.pageId === null && event.phase === "queued") {
          waiting = true;
          if (!cancelRequestedRef.current) setTaskState("queued");
          return;
        }
        if (event.pageId === null && event.phase === "running" && waiting) {
          // Its turn has come: the time spent waiting is not part of the run.
          waiting = false;
          batchStartTimeRef.current = event.at ?? Date.now();
          if (!cancelRequestedRef.current) setTaskState("running");
          return;
        }
        const queuedFile = event.pageId ? byId.get(event.pageId) : undefined;
        if (event.pageId && !queuedFile) return;
        // A reconnect may replay events: a finished page never moves back.
        if (event.pageId && completedPageIdsRef.current.has(event.pageId)) return;
        if (event.phase === "failed" && event.pageId) {
          const message = friendlyTranslationError(event.error || L("翻译失败", "Translation failed"));
          queueStatusUpdate(event.pageId, { status: "error", error: message }, true);
          batchFailedRef.current.add(event.pageId);
          refreshBatchTiming();
          if (!isEngineRepositoryConfigured()) {
            void updateProjectPageDB(event.pageId, { status: "error", error: message })
              .catch((error) => console.error("Unable to persist failed page status:", error));
          }
          scheduleProjectStatsSync();
          return;
        }
        if (event.phase === "completed" && event.pageId && queuedFile) {
          // A reconnect may replay completion events. Count and hydrate each
          // page once, using SSE receipt time as the actual progress source.
          if (completedPageIdsRef.current.has(event.pageId)) return;
          completedPageIdsRef.current.add(event.pageId);
          const receivedAt = Date.now();
          batchFinishedCountRef.current += 1;
          completionTimesRef.current.push(receivedAt);
          refreshBatchTiming(receivedAt);
          const durationMs = event.durationMs ?? null;
          const phaseBreakdown = event.phaseBreakdown ?? null;
          queueStatusUpdate(event.pageId, {
            status: "finished",
            // The task is complete as soon as the backend says so. Result
            // transfer/persistence continues independently and must not hold
            // up later SSE progress events.
            result: null,
            error: null,
            durationMs,
            phaseBreakdown,
            ...(event.lastTranslator !== undefined ? { lastTranslator: event.lastTranslator } : {}),
            ...(event.lastModel !== undefined ? { lastModel: event.lastModel } : {}),
            ...(event.usage !== undefined ? { lastUsage: event.usage } : {}),
            lastJobId: event.jobId,
          }, true);
          trackResultHydration((async () => {
            try {
              const resultThumb = await fetchPageThumbnail(backend, event.pageId!, "result");
              const resultThumbUrl = getBlobUrl(resultThumb);
              if (detachedStreamsRef.current.has(controller)) return;
              setFiles((prev) =>
                prev.map((file) =>
                  file.id === event.pageId
                    ? { ...file, resultThumbnail: resultThumb, resultThumbnailUrl: resultThumbUrl }
                    : file
                )
              );
              if (!isEngineRepositoryConfigured()) {
                await updateProjectPageDB(event.pageId!, {
                  status: "finished",
                  error: null,
                  durationMs,
                  phaseBreakdown,
                });
              }
              scheduleProjectStatsSync();
            } catch (error) {
              // The engine already saved and verified the translated result on
              // disk; a transient thumbnail fetch failure must not flip the
              // page back to "error" and trigger duplicate paid translation.
              console.warn("Unable to hydrate completed page thumbnail:", error);
              scheduleProjectStatsSync();
            }
          })());
          return;
        }
        if (event.pageId === null && ["completed", "failed", "canceled", "interrupted"].includes(event.phase)) {
          terminal = event.phase;
          pauseRequestedRef.current = false;
          return;
        }
        const status = event.pageId ? normalizePageStatus(event.phase) : null;
        if (status && event.pageId) {
          queuePhaseUpdate(event, status);
        }
      };
      await streamJobEvents(backend, job.id, handleEvent, controller.signal);
      // Keep persisted project pages reliable without ever stalling the live
      // event stream above. These transfers normally finish while later pages
      // are still being processed.
      await Promise.allSettled(resultHydrations);
      if (terminal === "failed") return;
      if (terminal !== "completed" && !controller.signal.aborted && !cancelRequestedRef.current) {
        throw new Error(L("翻译任务结束但未生成结果", "Translation job ended without producing a result"));
      }
    } catch (err) {
      console.error("Error processing translation job:", err);
      if (!controller.signal.aborted && !detachedStreamsRef.current.has(controller)) {
        for (const { id } of queuedFiles) {
          if (completedPageIdsRef.current.has(id) || resultsRef.current.has(id)) continue;
          queueStatusUpdate(id, {
            status: "error",
            error: err instanceof Error
              ? err.message
              : L("未知错误", "Unknown error"),
          }, true);
        }
      }
    } finally {
      for (const { id } of queuedFiles) {
        if (requestControllersRef.current.get(id) === controller) {
          requestControllersRef.current.delete(id);
        }
        jobIdsRef.current.delete(id);
      }
    }
  };

  const processTranslation = async (selectedFiles: QueuedFile[], kind?: JobKind) => {
    const runGeneration = pageLoadRequestRef.current;
    const config = buildTranslationConfig();
    cancelRequestedRef.current = false;
    pauseRequestedRef.current = false;
    setTaskState("running");

    batchStartTimeRef.current = Date.now();
    batchTotalCountRef.current = selectedFiles.length;
    batchFinishedCountRef.current = 0;
    batchFailedRef.current = new Set();
    completionTimesRef.current = [];
    completedPageIdsRef.current.clear();
    stepStartsRef.current.clear();
    setBatchTiming({
      elapsedMs: 0,
      speedSec: null,
      remainingSec: null,
      finishedCount: 0,
      failedCount: 0,
      totalCount: selectedFiles.length,
    });

    // Persist project active translating state only in IndexedDB fallback mode;
    // the desktop engine owns project.status transitions in SQLite.
    if (activeProjectId && !isEngineRepositoryConfigured()) {
      const proj = await loadProjectByIdDB(activeProjectId);
      if (proj) {
        const updated: ComicProject = { ...proj, status: "translating", updatedAt: Date.now() };
        await saveProjectDB(updated);
        if (onProjectUpdated) onProjectUpdated(updated);
      }
    }

    try {
      // One persisted backend job owns the complete page list. The engine is
      // the sole scheduler and resource-lock owner; UI concurrency settings
      // remain part of the immutable snapshot for pipeline batching policy.
      await processFilesJob(selectedFiles, config, kind);
    } catch (err) {
      console.error("Batch translation completed with errors:", err);
    } finally {
      if (runGeneration !== pageLoadRequestRef.current) {
        // The user navigated to another volume/project while this stream was detached.
        // The catch above handles every error, so returning here hides none.
        // eslint-disable-next-line no-unsafe-finally
        return;
      }
      if (batchStartTimeRef.current) {
        refreshBatchTiming(Date.now(), true);
      }
      setRunsVersion((v) => v + 1);

      // Determine final task state (cancel always wins over a prior pause).
      if (cancelRequestedRef.current) {
        setTaskState("idle");
      } else if (pauseRequestedRef.current) {
        setTaskState("paused");
      } else {
        setTaskState("finished");
      }

      if (activeProjectId) {
        const proj = await loadProjectByIdDB(activeProjectId);
        if (proj) {
          if (isEngineRepositoryConfigured()) {
            if (onProjectUpdated) onProjectUpdated(proj);
          } else {
            const nextStatus = cancelRequestedRef.current
              ? "idle"
              : pauseRequestedRef.current
              ? "paused"
              : "completed";
            const updated: ComicProject = { ...proj, status: nextStatus, updatedAt: Date.now() };
            void saveProjectDB(updated);
            if (onProjectUpdated) onProjectUpdated(updated);
          }
        }
      }
      cancelRequestedRef.current = false;
      pauseRequestedRef.current = false;
    }
  };

  const resetFileStatuses = (selectedFiles: QueuedFile[]) => {
    selectedFiles.forEach((file) => {
      resultsRef.current.delete(file.id);
    });
    setFileStatuses((previous) => {
      const next = new Map(previous);
      selectedFiles.forEach((file) => {
        next.set(file.id, {
          status: null,
          progress: null,
          queuePos: null,
          result: null,
          error: null,
        });
      });
      return next;
    });
  };

  const start = async (requestedFiles?: QueuedFile[]) => {
    if (files.length === 0 || isProcessing || isLoadingPages || taskState === "queued") return;
    if (!canStartTranslation) return;
    const generation = pageLoadRequestRef.current;

    // Quick-verify the backend is still alive before starting.
    // The cached `backend` state may be stale if the server crashed after a previous cancel.
    if (backend.status === "ready") {
      const check = await quickCheckBackend(backend);
      if (check.status !== "ready") {
        setBackend(check);
        return;
      }
    } else {
      setBackend(await connectBackend());
      return;
    }

    let targetFiles: QueuedFile[];
    if (requestedFiles && requestedFiles.length > 0) {
      targetFiles = requestedFiles;
    } else {
      const uncompleted = files.filter(
        (f) => fileStatuses.get(f.id)?.status !== "finished"
      );
      targetFiles = uncompleted.length > 0 ? uncompleted : files;
    }
    // Another volume was opened while the engine was being checked.
    if (generation !== pageLoadRequestRef.current) return;
    resetFileStatuses(targetFiles);
    await processTranslation(targetFiles);
  };

  const pause = () => {
    if (!isProcessing) return;
    pauseRequestedRef.current = true;
    setTaskState("paused");
    if (backend.status === "ready") {
      const jobIds = Array.from(new Set(jobIdsRef.current.values()));
      const pendingPause = Promise.all(
        jobIds.map((jobId) => commandJob(backend, jobId, "pause")),
      )
        .then((responses) => {
          const allTerminal = responses.length > 0 && responses.every((job) =>
            ["completed", "failed", "canceled", "interrupted"].includes(job.state)
          );
          if (allTerminal) {
            pauseRequestedRef.current = false;
          }
        })
        .catch((error) => {
          console.error("Failed to pause job:", error);
          pauseRequestedRef.current = false;
        })
        .finally(() => {
          if (pausePromiseRef.current === pendingPause) {
            pausePromiseRef.current = null;
          }
        });
      pausePromiseRef.current = pendingPause;
    }
  };

  const resume = async () => {
    if (isProcessing) return;
    if (!canStartTranslation) return;

    // Wait for any in-flight pause command to settle so the backend is in
    // "paused" (not "pausing") before issuing "resume".
    if (pausePromiseRef.current) {
      await pausePromiseRef.current;
    }

    if (taskState === "paused" && jobIdsRef.current.size > 0 && backend.status === "ready") {
      pauseRequestedRef.current = false;
      try {
        await Promise.all(
          Array.from(new Set(jobIdsRef.current.values()), (jobId) => commandJob(backend, jobId, "resume")),
        );
        setTaskState("running");
        return;
      } catch (error) {
        // Stale or already-finished paused job (e.g. after engine restart):
        // clear tracked job IDs and fall through to uncompleted-page recovery.
        console.warn("Unable to resume paused job directly; falling back to uncompleted pages:", error);
        jobIdsRef.current.clear();
      }
    }

    if (backend.status === "ready") {
      const check = await quickCheckBackend(backend);
      if (check.status !== "ready") {
        setBackend(check);
        return;
      }
    } else {
      setBackend(await connectBackend());
      return;
    }

    const uncompleted = files.filter(
      (f) => fileStatuses.get(f.id)?.status !== "finished"
    );
    if (uncompleted.length === 0) {
      setTaskState("finished");
      return;
    }
    await processTranslation(uncompleted);
  };

  const cancel = () => {
    setTaskState("canceling");
    pauseRequestedRef.current = false;
    cancelRequestedRef.current = true;
    if (backend.status !== "ready") {
      requestControllersRef.current.forEach((controller) => controller.abort());
      return;
    }
    void Promise.all(
      Array.from(new Set(jobIdsRef.current.values()), (jobId) => commandJob(backend, jobId, "cancel")),
    ).finally(() => {
      requestControllersRef.current.forEach((controller) => controller.abort());
    });
  };

  /**
   * Put volumes in line without opening them: their pages that are not done
   * yet, with the settings of this moment. Volumes with a job are left alone.
   */
  const enqueueVolumes = async (projectId: string, volumeIds: string[]) => {
    const current = backendRef.current;
    if (!canStartTranslation || current.status !== "ready") return;
    const config = JSON.parse(buildTranslationConfig()) as Record<string, unknown>;
    const busy = new Set((await listProjectJobs(current, projectId, true)).map((job) => job.volumeId));
    let added = 0;
    try {
      for (const volumeId of volumeIds) {
        if (busy.has(volumeId)) continue;
        const pages = await loadProjectPagesDB(projectId, volumeId, { includeThumbnails: false });
        const pageIds = pages.filter((page) => page.status !== "finished").map((page) => page.id);
        if (pageIds.length === 0) continue;
        await createTranslationJob(current, {
          projectId,
          pageIds,
          config,
          credentialHandle: credentialHandle || undefined,
        });
        added++;
      }
    } finally {
      // The volume on screen by now may be one of them: follow its new job.
      const onScreen = volumeIds.find((volumeId) => loadedKeyRef.current === `${projectId}:${volumeId}`);
      if (added > 0 && onScreen) await loadPages(projectId, onScreen);
    }
  };

  /** Take a volume out of the line. One whose turn has come meanwhile goes on. */
  const dequeueVolume = async (projectId: string, volumeId: string) => {
    const current = backendRef.current;
    if (current.status !== "ready") return;
    const waiting = (await listProjectJobs(current, projectId, true)).filter(
      (job) => job.volumeId === volumeId && job.state === "queued",
    );
    for (const job of waiting) await commandJob(current, job.id, "cancel");
    // Pages to be translated again show their present translation again.
    if (loadedKeyRef.current === `${projectId}:${volumeId}`) await loadPages(projectId, volumeId);
  };

  const retryFailed = async () => {
    if (isProcessing || isLoadingPages || taskState === "queued") return;
    if (!canStartTranslation) return;
    const generation = pageLoadRequestRef.current;
    const failedFiles = files.filter((file) => fileStatuses.get(file.id)?.status === "error");
    if (failedFiles.length === 0) return;

    if (backend.status === "ready") {
      const check = await quickCheckBackend(backend);
      if (check.status !== "ready") {
        setBackend(check);
        return;
      }
    } else {
      setBackend(await connectBackend());
      return;
    }

    if (generation !== pageLoadRequestRef.current) return;
    resetFileStatuses(failedFiles);
    await processTranslation(failedFiles, "retry");
  };

  const recoverInterrupted = async () => {
    await resume();
  };

  const removeFile = async (fileId: string) => {
    setFiles((prev) => prev.filter((f) => f.id !== fileId));
    setFileStatuses((prev) => {
      const next = new Map(prev);
      next.delete(fileId);
      return next;
    });

    if (activeProjectId) {
      await deleteProjectPageDB(fileId);
      const project = await syncProjectStatsDB(activeProjectId);
      if (project && onProjectUpdated) onProjectUpdated(project);
    }
  };

  const testSinglePage = async (queuedFile: QueuedFile) => {
    if (isProcessing || isLoadingPages || taskState === "queued") return;
    if (!canStartTranslation) return;
    if (backend.status !== "ready") {
      setBackend(await connectBackend());
      return;
    }
    resetFileStatuses([queuedFile]);
    await processTranslation([queuedFile], "single");
  };

  return {
    taskState,
    activeProjectIdInTask: activeProjectId,
    activeVolumeIdInTask,
    files,
    fileStatuses,
    isLoadingPages,
    batchTiming,
    runsVersion,
    isProcessing,
    isProcessingAllFinished,
    finishedCountInWorkspace,
    loadPages,
    start,
    pause,
    resume,
    cancel,
    enqueueVolumes,
    dequeueVolume,
    retryFailed,
    recoverInterrupted,
    removeFile,
    testSinglePage,
  };
}
