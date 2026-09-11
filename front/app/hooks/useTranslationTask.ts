import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import type {
  TaskState,
  QueuedFile,
  FileStatus,
  StatusKey,
  ComicProject,
  FinishedImage,
  TranslationSettings,
} from "@/types";
import {
  loadProjectPagesDB,
  updateProjectPageDB,
  saveProjectDB,
  loadProjectByIdDB,
  syncProjectStatsDB,
  deleteProjectPageDB,
} from "@/utils/indexedDb";
import { connectBackend, quickCheckBackend, type BackendState } from "@/utils/backend";
import { addFinishedImage } from "@/utils/localStorage";
import {
  commandJob,
  createTranslationJob,
  fetchPageBlob,
  streamJobEvents,
  type JobEvent,
} from "@/api/client";

function friendlyTranslationError(message: string): string {
  const normalized = message.toLowerCase();
  if (normalized.includes("some method is already being executed") || normalized.includes("service busy")) {
    return "本地翻译引擎正在处理其他任务，请稍后重试此页。";
  }
  if (normalized.includes("429") || normalized.includes("rate limit") || normalized.includes("resource_exhausted")) {
    const modelMatch = message.match(/model[:\s]+['"]?([a-zA-Z0-9_.-]+)['"]?/i) || message.match(/models\/([a-zA-Z0-9_.-]+)/i);
    const modelName = modelMatch ? modelMatch[1] : null;
    const isDaily = normalized.includes("generaterequestsperday") || normalized.includes("per day") || normalized.includes("day");
    const detail = modelName ? `当前模型 [${modelName}] ` : "";
    const reason = isDaily ? "免费每日配额已耗尽" : "请求过于频繁或配额不足";
    return `翻译服务限流（429）：${detail}${reason}。请在设置中切换模型（推荐 gemini-flash-latest 或 deepseek-chat）重试。`;
  }
  return message;
}

export interface UseTranslationTaskOptions {
  backend: BackendState;
  setBackend: (state: BackendState) => void;
  buildTranslationConfig: () => string;
  canStartTranslation: boolean;
  maxConcurrency: number;
  credentialHandle?: string;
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
  onFinishedImageAdded,
}: UseTranslationTaskOptions) {
  const [taskState, setTaskState] = useState<TaskState>("idle");
  const [files, setFiles] = useState<QueuedFile[]>([]);
  const [fileStatuses, setFileStatuses] = useState<Map<string, FileStatus>>(new Map());
  const [activeProjectId, setActiveProjectId] = useState<string | null>(null);

  const cancelRequestedRef = useRef(false);
  const pauseRequestedRef = useRef(false);
  const requestControllersRef = useRef(new Map<string, AbortController>());
  const jobIdsRef = useRef(new Map<string, string>());
  const resultsRef = useRef(new Map<string, Blob>());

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
      pendingUpdatesRef.current.set(fileId, { ...existing, ...update });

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

  useEffect(() => {
    return () => {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current);
      }
    };
  }, []);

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
      if (st && st.status === "finished" && st.result instanceof Blob) cnt++;
    }
    return cnt;
  }, [fileStatuses]);

  // Load pages and detect interrupted/paused project states
  const loadPages = useCallback(
    async (projectId: string, volumeId: string | null = null) => {
      setActiveProjectId(projectId);
      resultsRef.current.clear();
      pendingUpdatesRef.current.clear();

      const project = await loadProjectByIdDB(projectId);
      const dbPages = await loadProjectPagesDB(projectId, volumeId || undefined);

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
        };
      });

      const loadedStatuses = new Map<string, FileStatus>();
      let hasUnfinished = false;
      let hasInterrupted = false;

      for (const p of dbPages) {
        loadedStatuses.set(p.id, {
          status: p.status,
          progress: p.progress || null,
          queuePos: p.queuePos || null,
          result: p.resultBlob || null,
          error: p.error || null,
        });
        if (p.resultBlob) {
          resultsRef.current.set(p.id, p.resultBlob);
        }
        if (p.status !== "finished") {
          hasUnfinished = true;
        }
        if (p.status === "interrupted") hasInterrupted = true;
      }

      setFiles(loadedFiles);
      setFileStatuses(loadedStatuses);

      // Detect interrupted crash / reload
      if (project) {
        if (project.status === "translating" || hasInterrupted) {
          // It was closed or reloaded mid-batch!
          setTaskState(hasUnfinished ? "interrupted" : "finished");
        } else if (project.status === "paused") {
          setTaskState("paused");
        } else {
          setTaskState("idle");
        }
      } else {
        setTaskState("idle");
      }
    },
    []
  );

  const processFilesJob = async (queuedFiles: QueuedFile[], config: string) => {
    if (queuedFiles.length === 0) return;
    const controller = new AbortController();
    const byId = new Map(queuedFiles.map((item) => [item.id, item]));
    for (const { id } of queuedFiles) {
      requestControllersRef.current.set(id, controller);
      queueStatusUpdate(id, {
        status: "upload",
        progress: null,
        queuePos: null,
        error: null,
        result: null,
      }, true);
    }

    try {
      if (backend.status !== "ready") throw new Error("本地引擎仍在启动");
      const job = await createTranslationJob(backend, {
        projectId: activeProjectId,
        pageIds: queuedFiles.map((item) => item.id),
        config: JSON.parse(config) as Record<string, unknown>,
        credentialHandle: credentialHandle || undefined,
      });
      for (const { id } of queuedFiles) jobIdsRef.current.set(id, job.id);
      let terminal: string | null = null;
      const handleEvent = async (event: JobEvent) => {
        const queuedFile = event.pageId ? byId.get(event.pageId) : undefined;
        if (event.pageId && !queuedFile) return;
        if (event.phase === "failed" && event.pageId) {
          const message = friendlyTranslationError(event.error || "翻译失败");
          queueStatusUpdate(event.pageId, { status: "error", error: message }, true);
          await updateProjectPageDB(event.pageId, { status: "error", error: message });
          return;
        }
        if (event.phase === "completed" && event.pageId && queuedFile) {
          const resultBlob = await fetchPageBlob(backend, event.pageId, "result");
          resultsRef.current.set(event.pageId, resultBlob);
          queueStatusUpdate(event.pageId, { status: "finished", result: resultBlob, error: null }, true);
          await updateProjectPageDB(event.pageId, { resultBlob, status: "finished", error: null });
          if (activeProjectId) {
            const project = await syncProjectStatsDB(activeProjectId);
            if (project && onProjectUpdated) onProjectUpdated(project);
          }
          const finishedImage: FinishedImage = {
            id: `${event.pageId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            originalName: queuedFile.file.name,
            result: resultBlob,
            finishedAt: new Date(),
            settings: {} as TranslationSettings,
            groupId: activeProjectId || undefined,
            pageIndex: queuedFile.pageIndex,
          };
          addFinishedImage(finishedImage);
          onFinishedImageAdded?.(finishedImage);
          return;
        }
        if (event.pageId === null && ["completed", "failed", "canceled", "interrupted"].includes(event.phase)) {
          terminal = event.phase;
          return;
        }
        const phaseMap: Record<string, Exclude<StatusKey, null>> = {
          preprocessing: "running_pre_translation_hooks",
          detection: "detection",
          ocr: "ocr",
          text_merge: "textline_merge",
          translation: "translating",
          mask: "mask-generation",
          inpainting: "inpainting",
          rendering: "rendering",
          running: "pending",
          paused: "pending",
        };
        const status = phaseMap[event.phase];
        if (status && event.pageId) {
          queueStatusUpdate(event.pageId, { status, progress: event.progress === null ? null : String(event.progress) });
        }
      };
      await streamJobEvents(backend, job.id, handleEvent, controller.signal);
      if (terminal === "failed") return;
      if (terminal !== "completed" && !controller.signal.aborted && !cancelRequestedRef.current) {
        throw new Error("翻译任务结束但未生成结果");
      }
    } catch (err) {
      console.error("Error processing translation job:", err);
      if (!controller.signal.aborted) {
        for (const { id } of queuedFiles) {
          if (resultsRef.current.has(id)) continue;
          queueStatusUpdate(id, {
            status: "error",
            error: err instanceof Error
              ? err.message
              : "Unknown error",
          }, true);
        }
      }
    } finally {
      for (const { id } of queuedFiles) {
        requestControllersRef.current.delete(id);
        jobIdsRef.current.delete(id);
      }
    }
  };

  const processTranslation = async (selectedFiles: QueuedFile[]) => {
    const config = buildTranslationConfig();
    cancelRequestedRef.current = false;
    pauseRequestedRef.current = false;
    setTaskState("running");

    // Persist project active translating state in IndexedDB
    if (activeProjectId) {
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
      await processFilesJob(selectedFiles, config);
    } catch (err) {
      console.error("Batch translation completed with errors:", err);
    } finally {
      // Determine final task state
      if (pauseRequestedRef.current) {
        setTaskState("paused");
        if (activeProjectId) {
          const proj = await loadProjectByIdDB(activeProjectId);
          if (proj) {
            const updated: ComicProject = { ...proj, status: "paused", updatedAt: Date.now() };
            void saveProjectDB(updated);
            if (onProjectUpdated) onProjectUpdated(updated);
          }
        }
      } else if (cancelRequestedRef.current) {
        setTaskState("idle");
        if (activeProjectId) {
          const proj = await loadProjectByIdDB(activeProjectId);
          if (proj) {
            const updated: ComicProject = { ...proj, status: "idle", updatedAt: Date.now() };
            void saveProjectDB(updated);
            if (onProjectUpdated) onProjectUpdated(updated);
          }
        }
      } else {
        setTaskState("finished");
        if (activeProjectId) {
          const proj = await loadProjectByIdDB(activeProjectId);
          if (proj) {
            const updated: ComicProject = { ...proj, status: "completed", updatedAt: Date.now() };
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

  const start = async () => {
    if (files.length === 0 || isProcessing) return;
    if (!canStartTranslation) return;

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

    const uncompleted = files.filter(
      (f) => fileStatuses.get(f.id)?.status !== "finished"
    );
    const targetFiles = uncompleted.length > 0 ? uncompleted : files;
    resetFileStatuses(targetFiles);
    await processTranslation(targetFiles);
  };

  const pause = () => {
    if (!isProcessing) return;
    pauseRequestedRef.current = true;
    setTaskState("paused");
    if (backend.status === "ready") {
      void Promise.all(
        Array.from(new Set(jobIdsRef.current.values()), (jobId) => commandJob(backend, jobId, "pause")),
      ).catch((error) => console.error("暂停任务失败:", error));
    }
  };

  const resume = async () => {
    if (isProcessing) return;
    if (!canStartTranslation) return;

    if (taskState === "paused" && jobIdsRef.current.size > 0 && backend.status === "ready") {
      pauseRequestedRef.current = false;
      await Promise.all(
        Array.from(new Set(jobIdsRef.current.values()), (jobId) => commandJob(backend, jobId, "resume")),
      );
      setTaskState("running");
      return;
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

  const retryFailed = async () => {
    if (isProcessing) return;
    if (!canStartTranslation) return;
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

    resetFileStatuses(failedFiles);
    await processTranslation(failedFiles);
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
    if (isProcessing) return;
    if (backend.status !== "ready") {
      setBackend(await connectBackend());
      return;
    }
    resetFileStatuses([queuedFile]);
    await processTranslation([queuedFile]);
  };

  return {
    taskState,
    files,
    fileStatuses,
    isProcessing,
    isProcessingAllFinished,
    finishedCountInWorkspace,
    loadPages,
    start,
    pause,
    resume,
    cancel,
    retryFailed,
    recoverInterrupted,
    removeFile,
    testSinglePage,
  };
}
