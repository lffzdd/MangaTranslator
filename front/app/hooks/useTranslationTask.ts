import { useState, useRef, useCallback, useMemo, useEffect } from "react";
import type {
  TaskState,
  QueuedFile,
  FileStatus,
  StatusKey,
  ChunkProcessingResult,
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
import { backendHeaders, connectBackend, quickCheckBackend, type BackendState } from "@/utils/backend";
import { addFinishedImage } from "@/utils/localStorage";

async function requestErrorMessage(response: Response): Promise<string> {
  const body = (await response.text().catch(() => "")).trim();
  let detail = body;
  try {
    const payload: unknown = JSON.parse(body);
    if (typeof payload === "object" && payload !== null && "detail" in payload) {
      const value = (payload as { detail?: unknown }).detail;
      detail = typeof value === "string" ? value : JSON.stringify(value);
    }
  } catch {
    // Fallback to raw text
  }
  const suffix = detail ? `：${detail.slice(0, 300)}` : "";
  return friendlyTranslationError(`提交翻译失败（HTTP ${response.status}）${suffix}`);
}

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
  vramProfile?: import("@/types").VramProfile;
  onProjectUpdated?: (project: ComicProject) => void;
  onFinishedImageAdded?: (img: FinishedImage) => void;
}

export function useTranslationTask({
  backend,
  setBackend,
  buildTranslationConfig,
  canStartTranslation,
  maxConcurrency,
  vramProfile = "auto",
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
      }

      setFiles(loadedFiles);
      setFileStatuses(loadedStatuses);

      // Detect interrupted crash / reload
      if (project) {
        if (project.status === "translating") {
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

  const requestTranslation = async (
    file: File,
    config: string,
    controller: AbortController
  ) => {
    if (backend.status !== "ready") {
      throw new Error(backend.status === "error" ? backend.message : "本地引擎仍在启动");
    }
    const formData = new FormData();
    formData.append("image", file);
    formData.append("config", config);

    const response = await fetch(`${backend.baseUrl}/translate/with-form/image/stream`, {
      method: "POST",
      body: formData,
      headers: backendHeaders(backend),
      signal: controller.signal,
    });

    if (!response.ok) {
      throw new Error(await requestErrorMessage(response));
    }

    return response;
  };

  const processStatusUpdate = useCallback(
    (
      statusCode: number,
      decodedData: string,
      fileId: string,
      data: Uint8Array
    ): "finished" | "error" | null => {
      switch (statusCode) {
        case 0: {
          const resultBlob = new Blob([data], { type: "image/png" });
          resultsRef.current.set(fileId, resultBlob);
          queueStatusUpdate(
            fileId,
            {
              status: "finished",
              result: resultBlob,
            },
            true // Immediate flush for completed image!
          );

          // Persist page translation in IndexedDB
          void updateProjectPageDB(fileId, {
            resultBlob,
            status: "finished",
            error: null,
          }).then(async () => {
            if (!activeProjectId) return;
            const project = await syncProjectStatsDB(activeProjectId);
            if (project && onProjectUpdated) onProjectUpdated(project);
          });

          const sourceFile = files.find((file) => file.id === fileId);
          const finishedImage: FinishedImage = {
            id: `${fileId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
            originalName: sourceFile?.file.name || "translated.png",
            result: resultBlob,
            finishedAt: new Date(),
            settings: {} as TranslationSettings,
            groupId: activeProjectId || undefined,
            pageIndex: sourceFile?.pageIndex || 0,
          };

          addFinishedImage(finishedImage);
          if (onFinishedImageAdded) onFinishedImageAdded(finishedImage);
          return "finished";
        }
        case 1: {
          if (typeof decodedData !== "string") return null;
          const newStatus = decodedData as Exclude<StatusKey, null>;
          if (newStatus.startsWith("model_download|")) {
            queueStatusUpdate(fileId, { status: "model_download", progress: newStatus }, false);
          } else {
            queueStatusUpdate(fileId, { status: newStatus }, false);
          }
          return null;
        }
        case 2: {
          queueStatusUpdate(
            fileId,
            {
              status: "error",
              error: friendlyTranslationError(decodedData),
            },
            true // Immediate flush for error!
          );
          void updateProjectPageDB(fileId, {
            status: "error",
            error: friendlyTranslationError(decodedData),
          });
          return "error";
        }
        case 3: {
          queueStatusUpdate(fileId, { status: "pending", queuePos: decodedData }, false);
          return null;
        }
        case 4: {
          queueStatusUpdate(fileId, { status: "pending", queuePos: null }, false);
          return null;
        }
        default:
          return null;
      }
    },
    [activeProjectId, files, queueStatusUpdate, onProjectUpdated, onFinishedImageAdded]
  );

  const processChunk = async (
    value: Uint8Array,
    buffer: Uint8Array,
    fileId: string
  ): Promise<ChunkProcessingResult> => {
    let updatedBuffer = new Uint8Array(buffer.length + value.length);
    updatedBuffer.set(buffer);
    updatedBuffer.set(value, buffer.length);
    let terminalStatus: "finished" | "error" | null = null;

    while (updatedBuffer.length >= 5) {
      const dataView = new DataView(
        updatedBuffer.buffer,
        updatedBuffer.byteOffset,
        updatedBuffer.byteLength
      );
      const statusCode = dataView.getUint8(0);
      const expectedSize = dataView.getUint32(1, false);

      if (updatedBuffer.length < 5 + expectedSize) {
        break;
      }

      const dataSlice = updatedBuffer.slice(5, 5 + expectedSize);
      const decodedData = new TextDecoder().decode(dataSlice);
      const statusResult = processStatusUpdate(statusCode, decodedData, fileId, dataSlice);
      if (statusResult) {
        terminalStatus = statusResult;
      }

      updatedBuffer = updatedBuffer.slice(5 + expectedSize);
    }

    return { updatedBuffer, terminalStatus };
  };

  const processSingleFileStream = async (queuedFile: QueuedFile, config: string) => {
    const { id, file } = queuedFile;
    const controller = new AbortController();
    requestControllersRef.current.set(id, controller);

    queueStatusUpdate(
      id,
      {
        status: "upload",
        progress: null,
        queuePos: null,
        error: null,
        result: null,
      },
      true
    );

    let errorAlreadyRecorded = false;

    try {
      const response = await requestTranslation(file, config, controller);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("无法读取服务器流式响应");

      let fileBuffer = new Uint8Array(0);
      let terminalStatus: "finished" | "error" | null = null;

      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            const result = await processChunk(value, fileBuffer, id);
            fileBuffer = result.updatedBuffer;
            if (result.terminalStatus) {
              terminalStatus = result.terminalStatus;
            }
          }
        }
      } finally {
        reader.releaseLock();
      }

      if (terminalStatus === "error") {
        errorAlreadyRecorded = true;
      } else if (terminalStatus !== "finished") {
        if (fileBuffer.length > 0) {
          throw new Error("翻译服务返回了不完整的数据，请重试此页");
        }
        if (!terminalStatus) {
          throw new Error("翻译连接已结束，但没有返回结果或错误说明，请重试此页");
        }
      }
    } catch (err) {
      console.error("Error processing file:", file.name, err);
      if (!errorAlreadyRecorded) {
        queueStatusUpdate(
          id,
          {
            status: "error",
            error: controller.signal.aborted
              ? "已由用户停止"
              : err instanceof Error
              ? err.message
              : "Unknown error",
          },
          true
        );
      }
    } finally {
      requestControllersRef.current.delete(id);
    }
  };

  const processTranslation = async (selectedFiles: QueuedFile[]) => {
    const config = buildTranslationConfig();
    const queue = [...selectedFiles];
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

    const effectiveConcurrency = vramProfile === "low" ? 1 : maxConcurrency;
    const workers = Array.from(
      { length: Math.min(effectiveConcurrency, queue.length) },
      async () => {
        while (queue.length > 0) {
          if (cancelRequestedRef.current || pauseRequestedRef.current) break;
          const file = queue.shift();
          if (!file) break;
          await processSingleFileStream(file, config);
          if (vramProfile === "low" && queue.length > 0) {
            // Buffer delay to permit GPU cache release
            await new Promise((r) => setTimeout(r, 120));
          }
        }
      }
    );

    try {
      await Promise.all(workers);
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
  };

  const resume = async () => {
    if (isProcessing) return;
    if (!canStartTranslation) return;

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
    requestControllersRef.current.forEach((controller) => controller.abort());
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
