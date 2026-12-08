import React, { useRef, useState, useMemo, useEffect } from "react";
import { Icon } from "@iconify/react";
import type {
  ComicProject,
  ProjectVolume,
  QueuedFile,
  FileStatus,
  OutputFormat,
  TaskState,
} from "@/types";
import { ProjectPageCard } from "./ProjectPageCard";
import { fetchStatusText } from "@/utils/fetchStatusText";
import type { BatchTimingInfo } from "@/hooks/useTranslationTask";
import {
  computeShiftRangeSelection,
  invertSelection,
  resolveTargetFiles,
} from "@/utils/workspaceSelection";
import {
  summarizeBatchErrors,
  type ErrorRecoveryAction,
} from "@/utils/errorMessages";

function blockedStartButtonLabel(reason: string | null | undefined): string {
  if (!reason) return "请先完成参数配置";
  if (reason.includes("模型")) return "请先选择翻译模型";
  if (reason.includes("暂不支持")) return "当前引擎暂不可用";
  if (reason.includes("API Key") || reason.includes("密钥")) return "请先选择 API Key";
  return "请先完成参数配置";
}

function formatDuration(ms: number): string {
  if (ms <= 0) return "00:00";
  const totalSeconds = Math.floor(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) {
    return `${hours.toString().padStart(2, "0")}:${minutes
      .toString()
      .padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }
  return `${minutes.toString().padStart(2, "0")}:${seconds
    .toString()
    .padStart(2, "0")}`;
}

function formatSeconds(sec: number): string {
  if (sec <= 0) return "00:00";
  const hours = Math.floor(sec / 3600);
  const minutes = Math.floor((sec % 3600) / 60);
  const seconds = Math.floor(sec % 60);
  if (hours > 0) {
    return `${hours.toString().padStart(2, "0")}:${minutes
      .toString()
      .padStart(2, "0")}:${seconds.toString().padStart(2, "0")}`;
  }
  return `${minutes.toString().padStart(2, "0")}:${seconds
    .toString()
    .padStart(2, "0")}`;
}

export interface ProjectWorkspaceProps {
  project: ComicProject;
  volumes: ProjectVolume[];
  activeVolumeId: string | null;
  files: QueuedFile[];
  fileStatuses: Map<string, FileStatus>;
  isLoadingPages?: boolean;
  batchTiming?: BatchTimingInfo | null;
  taskState?: TaskState;
  isProcessing: boolean;
  isProcessingAllFinished: boolean;
  isCanceling?: boolean;
  canStartTranslation: boolean;
  startBlockedReason?: string | null;
  isInspectorOpen?: boolean;
  onOpenInspector?: () => void;
  onRemediationAction?: (action: Exclude<ErrorRecoveryAction, null>) => void;

  onBackToProject: () => void;
  onSelectVolume?: (volumeId: string) => void;
  onAddVolumeInputs: (files: File[]) => Promise<void>;
  onRenameProject: (newTitle: string) => void;
  onChangeOutputFormat: (format: OutputFormat) => void;

  handleSubmit: (files?: QueuedFile[]) => void;
  handlePause?: () => void;
  handleResume?: () => void;
  handleCancel: () => void;
  handleRetryFailed: () => void;
  handleRecoverInterrupted?: () => void;
  handleOpenCompare: (file: QueuedFile, resultBlob: Blob | null) => void;
  handleExportCurrent: () => void;
  handleRemoveFile: (fileId: string) => void;
  handleTestSinglePage?: (file: QueuedFile) => void;
  importNotice?: string | null;
  onDismissImportNotice?: () => void;
}

type FilterStatus = "all" | "processing" | "finished" | "pending" | "error";

export const ProjectWorkspace: React.FC<ProjectWorkspaceProps> = ({
  project,
  volumes,
  activeVolumeId,
  files,
  fileStatuses,
  isLoadingPages = false,
  batchTiming = null,
  taskState = "idle",
  isProcessing,
  isProcessingAllFinished,
  isCanceling = false,
  canStartTranslation,
  startBlockedReason,
  isInspectorOpen = true,
  onOpenInspector,
  onRemediationAction,
  onBackToProject,
  onSelectVolume,
  onAddVolumeInputs,
  onRenameProject,
  onChangeOutputFormat,
  handleSubmit,
  handlePause,
  handleResume,
  handleCancel,
  handleRetryFailed,
  handleRecoverInterrupted,
  handleOpenCompare,
  handleExportCurrent,
  handleRemoveFile,
  handleTestSinglePage,
  importNotice,
  onDismissImportNotice,
}) => {
  const [filter, setFilter] = useState<FilterStatus>("all");
  const [isRenaming, setIsRenaming] = useState(false);
  const [projectTitleInput, setProjectTitleInput] = useState(project.title);
  const [isErrorDetailsOpen, setIsErrorDetailsOpen] = useState(false);
  const [showBatchSummary, setShowBatchSummary] = useState(true);

  useEffect(() => {
    if (taskState === "running") {
      setShowBatchSummary(true);
    }
  }, [taskState]);

  useEffect(() => {
    setProjectTitleInput(project.title);
    setIsRenaming(false);
  }, [project.id, project.title]);

  const addFileInputRef = useRef<HTMLInputElement>(null);
  const addFolderInputRef = useRef<HTMLInputElement>(null);
  const lastSelectedIdRef = useRef<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());

  // Statistics for currently visible files
  const stats = useMemo(() => {
    let finished = 0;
    let error = 0;
    let processing = 0;
    let pending = 0;

    for (const file of files) {
      const status = fileStatuses.get(file.id);
      if (!status) {
        pending++;
        continue;
      }
      if (status.status === "finished") finished++;
      else if (status.status === "error") error++;
      else if (status.status === "pending") pending++;
      else if (status.status !== null) processing++;
      else pending++;
    }

    return { finished, error, processing, pending, total: files.length };
  }, [files, fileStatuses]);

  const originalIndexById = useMemo(
    () => new Map(files.map((file, idx) => [file.id, idx])),
    [files]
  );

  // Filtered files according to filter tab
  const filteredFiles = useMemo(() => {
    if (filter === "all") return files;
    return files.filter((file) => {
      const st = fileStatuses.get(file.id);
      if (filter === "finished") return st?.status === "finished";
      if (filter === "error") return st?.status === "error";
      if (filter === "pending") return !st?.status || st.status === "pending";
      if (filter === "processing")
        return (
          Boolean(st?.status) &&
          st?.status !== "finished" &&
          st?.status !== "error" &&
          st?.status !== "pending"
        );
      return true;
    });
  }, [files, fileStatuses, filter]);

  // Prevent getting stuck on an invisible empty filter tab after retrying errors
  // or finishing all processing pages.
  useEffect(() => {
    if (filter === "error" && stats.error === 0) {
      setFilter("all");
    } else if (filter === "processing" && stats.processing === 0) {
      setFilter("all");
    }
  }, [filter, stats.error, stats.processing]);

  useEffect(() => {
    const valid = new Set(files.map((file) => file.id));
    setSelectedIds((prev) => {
      const next = new Set(Array.from(prev).filter((id) => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [files]);

  const handleToggleSelect = (fileId: string, event: React.MouseEvent) => {
    setSelectedIds((prev) => {
      if (event.shiftKey) {
        return computeShiftRangeSelection(
          filteredFiles.map((file) => file.id),
          lastSelectedIdRef.current,
          fileId,
          prev,
        );
      }
      const next = new Set(prev);
      if (next.has(fileId)) next.delete(fileId);
      else next.add(fileId);
      return next;
    });
    lastSelectedIdRef.current = fileId;
  };

  const handleSelectAllVisible = () => {
    setSelectedIds(new Set(filteredFiles.map((file) => file.id)));
  };

  const handleInvertVisible = () => {
    setSelectedIds(invertSelection(filteredFiles.map((file) => file.id), selectedIds));
  };

  const handleClearSelection = () => {
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
  };

  const translationTargets = resolveTargetFiles(files, selectedIds, fileStatuses);

  // Extract all failed files with their indices and errors for batch error recovery
  const failedItems = useMemo(() => {
    return files
      .map((f, idx) => ({ file: f, index: idx, status: fileStatuses.get(f.id) }))
      .filter((item) => item.status?.status === "error");
  }, [files, fileStatuses]);

  const batchErrorSummary = useMemo(
    () => summarizeBatchErrors(failedItems.map((item) => item.status?.error)),
    [failedItems]
  );

  const activeProcessingItems = useMemo(() => {
    const activeStatuses = new Set([
      "upload",
      "detection",
      "running_pre_translation_hooks",
      "model_download",
      "ocr",
      "textline_merge",
      "mask-generation",
      "inpainting",
      "upscaling",
      "translating",
      "rendering",
    ]);
    return files
      .map((file, index) => ({ file, index, status: fileStatuses.get(file.id) }))
      .filter((item) => item.status?.status && activeStatuses.has(item.status.status))
      // Parallel jobs finish out of input order. Show the page that actually
      // reported progress most recently, not the first unfinished page.
      .sort((left, right) => (right.status?.updatedAt ?? 0) - (left.status?.updatedAt ?? 0));
  }, [files, fileStatuses]);

  const activeProcessingItem = activeProcessingItems[0] || null;
  const activeProcessingCount = activeProcessingItems.length;

  const processingProgress = useMemo(() => {
    if (!isProcessing || files.length === 0) return 0;
    // Overall progress is completion-based. A made-up partial-page fraction is
    // especially misleading while multiple pages are in flight.
    return Math.min(100, Math.round((stats.finished / files.length) * 100));
  }, [files.length, isProcessing, stats.finished]);

  const isPreparingModels = activeProcessingItems.some((item) =>
    item.status?.status === "running_pre_translation_hooks" || item.status?.status === "model_download"
  );

  const activeVolumeIndex = useMemo(() => {
    if (!activeVolumeId) return -1;
    return volumes.findIndex((v) => v.id === activeVolumeId);
  }, [volumes, activeVolumeId]);

  const activeVolume = activeVolumeIndex >= 0 ? volumes[activeVolumeIndex] : null;
  const prevVolume = activeVolumeIndex > 0 ? volumes[activeVolumeIndex - 1] : null;
  const nextVolume =
    activeVolumeIndex >= 0 && activeVolumeIndex < volumes.length - 1
      ? volumes[activeVolumeIndex + 1]
      : null;

  const handleSaveTitle = () => {
    const trimmed = projectTitleInput.trim();
    if (trimmed && trimmed !== project.title) {
      onRenameProject(trimmed);
    }
    setIsRenaming(false);
  };

  const handleDropAdditional = async (e: React.DragEvent<HTMLDivElement>) => {
    e.preventDefault();
    const dropped = Array.from(e.dataTransfer?.files || []);
    if (dropped.length > 0) {
      await onAddVolumeInputs(dropped);
    }
  };

  // Virtual Grid Windowing State & Logic for large galleries
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [containerHeight, setContainerHeight] = useState(800);
  const [containerWidth, setContainerWidth] = useState(1200);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const ro = new ResizeObserver((entries) => {
      for (const entry of entries) {
        if (entry.contentRect) {
          setContainerWidth(entry.contentRect.width);
          setContainerHeight(entry.contentRect.height);
        }
      }
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    setFilter("all");
    setIsErrorDetailsOpen(false);
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
    setScrollTop(0);
    if (containerRef.current) {
      containerRef.current.scrollTop = 0;
    }
  }, [project.id, activeVolumeId]);

  const handleScroll = (e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  };

  const columnCount = useMemo(() => {
    if (containerWidth < 640) return 2;
    if (containerWidth < 768) return 3;
    if (containerWidth < 1024) return 4;
    if (containerWidth < 1280) return 5;
    if (containerWidth < 1536) return 6;
    return 8;
  }, [containerWidth]);

  const rowHeight = useMemo(() => {
    const gap = 14;
    const availableWidth = Math.max(300, containerWidth - 32);
    const colWidth = (availableWidth - (columnCount - 1) * gap) / columnCount;
    // Matches .comic-card-ratio (aspect-ratio: 1 / 1.414) in app.css
    return colWidth * 1.414 + gap;
  }, [containerWidth, columnCount]);

  const { visibleFiles, startIndex, topPadding, bottomPadding } = useMemo(() => {
    const total = filteredFiles.length;
    if (total <= 40 || rowHeight <= 0) {
      return { visibleFiles: filteredFiles, startIndex: 0, topPadding: 0, bottomPadding: 0 };
    }
    const totalRows = Math.ceil(total / columnCount);
    const startRow = Math.max(0, Math.floor(scrollTop / rowHeight) - 2);
    const endRow = Math.min(totalRows - 1, Math.ceil((scrollTop + containerHeight) / rowHeight) + 2);
    const startIdx = startRow * columnCount;
    const endIdx = Math.min(total, (endRow + 1) * columnCount);
    const topPad = startRow * rowHeight;
    const bottomPad = Math.max(0, (totalRows - 1 - endRow) * rowHeight);

    return {
      visibleFiles: filteredFiles.slice(startIdx, endIdx),
      startIndex: startIdx,
      topPadding: topPad,
      bottomPadding: bottomPad,
    };
  }, [filteredFiles, columnCount, rowHeight, scrollTop, containerHeight]);

  return (
    <div
      className="flex-1 flex flex-col h-full overflow-hidden bg-slate-100/60 select-none"
      onDrop={handleDropAdditional}
      onDragOver={(e) => e.preventDefault()}
    >
      {/* 1. Top Navigation & Breadcrumbs Bar */}
      <div className="bg-white border-b border-slate-200 px-4 py-2.5 flex items-center justify-between gap-4 shrink-0 shadow-2xs">
        {/* Left: Back button + Project Title */}
        <div className="flex items-center gap-3 min-w-0">
          <button
            type="button"
            onClick={onBackToProject}
            className="flex items-center gap-1.5 px-3 py-1.5 text-sm font-semibold text-slate-700 hover:text-slate-900 bg-slate-100 hover:bg-slate-200/80 rounded-lg transition active:scale-95 shrink-0"
            title="返回项目分卷"
          >
            <Icon icon="carbon:arrow-left" className="w-4 h-4" />
            <span>项目</span>
          </button>

          <div className="h-4 w-px bg-slate-200 shrink-0" />

          {/* Project Title (Editable) */}
          {isRenaming ? (
            <div className="flex items-center gap-1">
              <input
                type="text"
                value={projectTitleInput}
                onChange={(e) => setProjectTitleInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveTitle();
                  if (e.key === "Escape") setIsRenaming(false);
                }}
                autoFocus
                className="px-2.5 py-1 text-base font-bold text-slate-900 bg-slate-50 border border-indigo-500 rounded-lg focus:outline-none"
              />
              <button
                type="button"
                onClick={handleSaveTitle}
                className="p-1 text-indigo-600 hover:bg-indigo-50 rounded-lg"
              >
                <Icon icon="carbon:checkmark" className="w-4 h-4" />
              </button>
            </div>
          ) : (
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <h2
                onClick={() => {
                  setProjectTitleInput(project.title);
                  setIsRenaming(true);
                }}
                className="text-base font-bold text-slate-900 min-w-0 max-w-[24vw] cursor-pointer hover:text-indigo-600 transition flex items-center gap-1.5"
                title={`点击重命名作品：${project.title}`}
              >
                <span className="truncate">{project.title}</span>
                <Icon icon="carbon:edit" className="w-3.5 h-3.5 text-slate-400 opacity-60 shrink-0" />
              </h2>
              {activeVolume && (
                <>
                  <Icon icon="carbon:chevron-right" className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                  {volumes.length > 1 && onSelectVolume ? (
                    <div className="flex items-center gap-1 min-w-0">
                      <button
                        type="button"
                        disabled={!prevVolume || isProcessing}
                        onClick={() => prevVolume && onSelectVolume(prevVolume.id)}
                        title={
                          isProcessing
                            ? "翻译进行中，暂不可切卷"
                            : prevVolume
                            ? `切换到上一卷：卷 ${activeVolumeIndex} · ${prevVolume.name}`
                            : "已是第一卷"
                        }
                        aria-label="上一卷"
                        className="p-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-white text-slate-600 hover:text-slate-900 disabled:opacity-35 disabled:cursor-not-allowed transition shrink-0"
                      >
                        <Icon icon="carbon:chevron-left" className="w-3.5 h-3.5" />
                      </button>
                      <select
                        value={activeVolume.id}
                        disabled={isProcessing}
                        onChange={(e) => onSelectVolume(e.target.value)}
                        aria-label="切换分卷"
                        title={
                          isProcessing
                            ? "翻译进行中，请先暂停或等待完成后再切换分卷"
                            : `当前第 ${activeVolumeIndex + 1} 卷：${activeVolume.name}（点击快速切卷）`
                        }
                        className="max-w-[220px] xl:max-w-[300px] truncate rounded-lg border border-slate-200 bg-slate-50 hover:bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 focus:outline-none focus:border-indigo-500 disabled:opacity-60 disabled:cursor-not-allowed"
                      >
                        {volumes.map((vol, idx) => (
                          <option key={vol.id} value={vol.id}>
                            {`卷 ${idx + 1} (${vol.finishedCount}/${vol.pageCount}) · ${vol.name}`}
                          </option>
                        ))}
                      </select>
                      <button
                        type="button"
                        disabled={!nextVolume || isProcessing}
                        onClick={() => nextVolume && onSelectVolume(nextVolume.id)}
                        title={
                          isProcessing
                            ? "翻译进行中，暂不可切卷"
                            : nextVolume
                            ? `切换到下一卷：卷 ${activeVolumeIndex + 2} · ${nextVolume.name}`
                            : "已是最后一卷"
                        }
                        aria-label="下一卷"
                        className="p-1 rounded-md border border-slate-200 bg-slate-50 hover:bg-white text-slate-600 hover:text-slate-900 disabled:opacity-35 disabled:cursor-not-allowed transition shrink-0"
                      >
                        <Icon icon="carbon:chevron-right" className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  ) : (
                    <span
                      className="max-w-[28vw] truncate text-sm font-semibold text-slate-600"
                      title={activeVolume.name}
                    >
                      {`卷 ${activeVolumeIndex + 1} · ${activeVolume.name}`}
                    </span>
                  )}
                </>
              )}
            </div>
          )}
        </div>

        {/* Right: Add volume / Chapter button + Format Picker */}
        <div className="flex items-center gap-2 shrink-0">
          {/* Hidden inputs */}
          <input
            ref={addFileInputRef}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void onAddVolumeInputs(Array.from(e.target.files));
              }
              e.target.value = "";
            }}
          />
          <input
            ref={addFolderInputRef}
            type="file"
            multiple
            {...({ webkitdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
            className="hidden"
            onChange={(e) => {
              if (e.target.files?.length) {
                void onAddVolumeInputs(Array.from(e.target.files));
              }
              e.target.value = "";
            }}
          />

          <select
            value={project.outputFormat}
            onChange={(e) => onChangeOutputFormat(e.target.value as OutputFormat)}
            aria-label="打包格式"
            className="rounded-lg border border-slate-200 bg-slate-50 hover:bg-white px-2.5 py-1 text-xs font-semibold text-slate-700 focus:outline-none focus:border-indigo-500"
            title="导出打包输出格式"
          >
            <option value="cbz">输出 CBZ 漫画</option>
            <option value="epub">输出 EPUB 电子书</option>
            <option value="zip">输出 ZIP 压缩包</option>
          </select>

          <button
            type="button"
            onClick={() => addFileInputRef.current?.click()}
            className="flex items-center gap-1.5 px-3 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold rounded-lg border border-indigo-200/80 transition active:scale-95"
            title="向当前漫画追加第 2 卷、第 3 卷或后续章节"
          >
            <Icon icon="carbon:add" className="w-3.5 h-3.5" />
            <span>追加卷 / 章节包</span>
          </button>

          <button
            type="button"
            onClick={() => addFolderInputRef.current?.click()}
            className="flex items-center gap-1.5 px-2.5 py-1 bg-white hover:bg-slate-50 text-slate-600 text-xs font-medium rounded-lg border border-slate-200 transition"
            title="追加整卷图片目录"
          >
            <Icon icon="carbon:folder-add" className="w-3.5 h-3.5 text-slate-500" />
            <span>追加目录</span>
          </button>
        </div>
      </div>

      {/* 2. Action Toolbar */}
      <div className="bg-white border-b border-slate-200 px-4 py-2 flex items-center justify-between gap-3 text-xs shrink-0 flex-wrap">
        {/* Left: Filter Tabs */}
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            onClick={() => setFilter("all")}
            className={`px-2.5 py-1 rounded-md font-medium transition ${
              filter === "all"
                ? "bg-slate-100 text-slate-900 font-semibold"
                : "text-slate-500 hover:text-slate-800"
            }`}
          >
            全部 ({stats.total})
          </button>

          {stats.processing > 0 && (
            <button
              type="button"
              onClick={() => setFilter("processing")}
              className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1.5 ${
                filter === "processing"
                  ? "bg-amber-100 text-amber-900 font-semibold"
                  : "text-amber-700 hover:bg-amber-50"
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
              <span>进行中 ({stats.processing})</span>
            </button>
          )}

          {stats.finished > 0 && (
            <button
              type="button"
              onClick={() => setFilter("finished")}
              className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 ${
                filter === "finished"
                  ? "bg-emerald-100 text-emerald-900 font-semibold"
                  : "text-emerald-700 hover:bg-emerald-50"
              }`}
            >
              <Icon icon="carbon:checkmark" className="w-3.5 h-3.5 text-emerald-600" />
              <span>已完成 ({stats.finished})</span>
            </button>
          )}

          {stats.error > 0 && (
            <button
              type="button"
              onClick={() => setFilter("error")}
              className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 ${
                filter === "error"
                  ? "bg-red-100 text-red-900 font-semibold"
                  : "text-red-700 hover:bg-red-50"
              }`}
            >
              <Icon icon="carbon:warning" className="w-3.5 h-3.5 text-red-600" />
              <span>异常 ({stats.error})</span>
            </button>
          )}

          {files.length > 0 && (
            <div
              className="flex items-center gap-1 ml-1 pl-2 border-l border-slate-200"
              title="悬停卡片左上角勾选，或按住 Shift 点击卡片可连续区间多选"
            >
              <span className="text-[11px] font-medium text-slate-500">
                {selectedIds.size > 0 ? `已选 ${selectedIds.size}` : "多选"}
              </span>
              <button
                type="button"
                onClick={handleSelectAllVisible}
                className="px-1.5 py-0.5 text-[11px] font-semibold text-slate-600 hover:text-indigo-700 hover:bg-indigo-50 rounded"
              >
                全选
              </button>
              <button
                type="button"
                onClick={handleInvertVisible}
                className="px-1.5 py-0.5 text-[11px] font-semibold text-slate-600 hover:text-indigo-700 hover:bg-indigo-50 rounded"
              >
                反选
              </button>
              {selectedIds.size > 0 ? (
                <button
                  type="button"
                  onClick={handleClearSelection}
                  className="px-1.5 py-0.5 text-[11px] font-semibold text-slate-500 hover:text-slate-800 hover:bg-slate-100 rounded"
                >
                  清除
                </button>
              ) : (
                <span className="hidden md:inline text-[10px] text-slate-400 ml-0.5">
                  (Shift 连选)
                </span>
              )}
            </div>
          )}
        </div>

        {/* Right: Actions */}
        <div className="flex items-center gap-2.5 shrink-0 whitespace-nowrap">
          {stats.error > 0 && !isProcessing && (
            <button
              type="button"
              disabled={!canStartTranslation}
              title={startBlockedReason || undefined}
              onClick={handleRetryFailed}
              className="flex items-center gap-1.5 px-3 py-1 bg-amber-50 hover:bg-amber-100 disabled:opacity-50 disabled:cursor-not-allowed text-amber-800 font-semibold rounded-lg border border-amber-200 transition"
            >
              <Icon icon="carbon:renew" className="w-3.5 h-3.5" />
              <span>仅重试异常项 ({stats.error})</span>
            </button>
          )}

          {stats.finished > 0 && (
            <button
              type="button"
              onClick={handleExportCurrent}
              className="flex items-center gap-1.5 px-3 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold rounded-lg border border-indigo-200/80 transition"
              title={`导出已翻译页面为 ${project.outputFormat.toUpperCase()}`}
            >
              <Icon icon="carbon:box" className="w-3.5 h-3.5 text-indigo-600" />
              <span>
                导出{activeVolume ? "当前卷" : "整部作品"} ({stats.finished}/{files.length})
              </span>
            </button>
          )}

          {/* Normal Ready / Start Button */}
          {taskState !== "running" && taskState !== "paused" && !isProcessing && !isProcessingAllFinished && files.length > 0 && (
            <div className="flex flex-col items-end gap-1">
              <button
                type="button"
                disabled={!canStartTranslation}
                onClick={() => handleSubmit(translationTargets)}
                title={startBlockedReason || undefined}
                className="flex items-center gap-1.5 px-4 py-1.5 bg-indigo-600 hover:bg-indigo-700 active:scale-95 disabled:cursor-not-allowed disabled:bg-slate-400 disabled:text-white text-white text-sm font-semibold rounded-lg shadow-xs transition"
              >
                <Icon icon="carbon:play-filled-alt" className="w-4 h-4" />
                <span>
                  {canStartTranslation
                    ? selectedIds.size > 0
                      ? `翻译已选 (${translationTargets.length} 页)`
                      : stats.finished > 0
                      ? `继续翻译未完成页 (${translationTargets.length} 页)`
                      : `开始批量翻译 (${translationTargets.length} 页)`
                    : blockedStartButtonLabel(startBlockedReason)}
                </span>
              </button>
              {!canStartTranslation && startBlockedReason && (
                <div className="flex items-center gap-1.5 text-[11px] font-medium text-amber-700">
                  <span>{startBlockedReason}</span>
                  {!isInspectorOpen && onOpenInspector && (
                    <button
                      type="button"
                      onClick={onOpenInspector}
                      className="underline font-semibold text-indigo-700 hover:text-indigo-900"
                    >
                      展开参数面板
                    </button>
                  )}
                </div>
              )}
            </div>
          )}

          {/* Paused State Controls */}
          {taskState === "paused" && (
            <>
              <div className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-100 border border-amber-300 text-amber-900 text-xs font-bold rounded-lg shadow-2xs">
                <Icon icon="carbon:pause-filled" className="w-3.5 h-3.5 text-amber-700" />
                <span>任务已暂停 ({stats.finished}/{files.length})</span>
              </div>
              <button
                type="button"
                disabled={!canStartTranslation}
                title={startBlockedReason || undefined}
                onClick={handleResume || (() => handleSubmit())}
                className="flex items-center gap-1.5 px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold rounded-lg shadow-xs transition"
              >
                <Icon icon="carbon:play-filled-alt" className="w-3.5 h-3.5" />
                <span>继续翻译剩余页 ({files.length - stats.finished} 页)</span>
              </button>
              <button
                type="button"
                onClick={handleCancel}
                className="px-2.5 py-1.5 text-slate-600 hover:text-slate-800 hover:bg-slate-100 border border-slate-200 rounded-lg text-xs font-semibold transition"
              >
                重置
              </button>
            </>
          )}

          {/* Running State Controls */}
          {taskState === "running" && (
            <>
              <div className="flex items-center gap-1.5 px-3.5 py-1.5 bg-indigo-50 border border-indigo-200 text-indigo-700 text-sm font-medium rounded-lg">
                <Icon icon="carbon:in-progress" className="w-4 h-4 animate-spin" />
                <span>
                  正在处理 ({stats.finished}/{files.length})
                </span>
                {batchTiming && batchTiming.elapsedMs > 0 && (
                  <span className="font-mono text-xs text-indigo-900 bg-white/80 px-1.5 py-0.5 rounded border border-indigo-200/60 ml-0.5">
                    ⏱ {formatDuration(batchTiming.elapsedMs)}
                  </span>
                )}
              </div>
              {handlePause && (
                <button
                  type="button"
                  onClick={handlePause}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-amber-50 hover:bg-amber-100 text-amber-800 border border-amber-200 rounded-lg text-xs font-bold transition active:scale-95 shadow-2xs"
                  title="平稳暂停当前任务，保留已完成进度"
                >
                  <Icon icon="carbon:pause-filled" className="w-3.5 h-3.5" />
                  <span>暂停</span>
                </button>
              )}
              {isCanceling ? (
                <div className="flex items-center gap-1.5 px-3.5 py-1.5 bg-amber-50 border border-amber-200 text-amber-800 text-sm font-semibold rounded-lg shadow-2xs animate-pulse">
                  <Icon icon="carbon:circle-dash" className="w-4 h-4 animate-spin text-amber-600" />
                  <span>正在安全中止任务…</span>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={handleCancel}
                  className="px-3 py-1.5 text-red-700 hover:bg-red-50 border border-red-200 rounded-lg text-xs font-semibold transition active:scale-95"
                >
                  停止批处理
                </button>
              )}
            </>
          )}
        </div>
      </div>

      {isProcessing && (
        <div
          role="status"
          aria-live="polite"
          className="shrink-0 border-b border-indigo-100 bg-indigo-50/80 px-4 py-2.5 text-xs"
        >
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-indigo-600 text-white shadow-xs">
                <Icon icon="carbon:in-progress" className="h-4 w-4 animate-spin" />
              </span>
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-bold text-indigo-950">
                  <span>{isCanceling ? "正在安全中止任务" : "正在处理"}</span>
                  {!isCanceling && activeProcessingItem && (
                    <span className="font-semibold text-indigo-700">
                      最近进展：第 {activeProcessingItem.index + 1} 页
                    </span>
                  )}
                  {!isCanceling && !activeProcessingItem && (
                    <span className="font-semibold text-indigo-700">等待下一页</span>
                  )}
                </div>
                {!isCanceling && activeProcessingItem && (
                  <div className="mt-0.5 flex max-w-[min(68vw,720px)] flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-indigo-700">
                    <span className="truncate" title={activeProcessingItem.file.file.name}>
                      {activeProcessingItem.file.file.name}
                    </span>
                    <span className="rounded-full bg-white/80 px-2 py-0.5 font-bold text-indigo-800">
                      {fetchStatusText(
                        activeProcessingItem.status?.status ?? null,
                        activeProcessingItem.status?.progress ?? null,
                        activeProcessingItem.status?.queuePos ?? null,
                        activeProcessingItem.status?.error ?? null
                      ) || "处理中"}
                    </span>
                    {isPreparingModels && (
                      <span className="font-medium text-amber-700">
                        首次运行可能需要下载模型，请保持应用打开
                      </span>
                    )}
                  </div>
                )}
              </div>
            </div>

            {/* Timing & Speed Metrics Dashboard */}
            <div className="flex flex-wrap items-center gap-2 font-mono text-xs">
              {batchTiming && (
                <div className="flex items-center gap-2 bg-white/90 border border-indigo-200/80 rounded-lg px-2.5 py-1 text-indigo-900 shadow-2xs">
                  <span className="flex items-center gap-1 font-semibold" title="从任务开始至今的实际墙钟耗时">
                    <Icon icon="carbon:time" className="w-3.5 h-3.5 text-indigo-600" />
                    <span>{formatDuration(batchTiming.elapsedMs)}</span>
                  </span>
                  <span className="text-indigo-300">|</span>
                  <span className="flex items-center gap-1" title="按最近 30 秒完成吞吐计算，不包含模型预热期">
                    <Icon icon="carbon:flash" className="w-3.5 h-3.5 text-amber-600" />
                    <span>{batchTiming.speedSec !== null ? `${batchTiming.speedSec.toFixed(1)}s/页` : "计算中..."}</span>
                  </span>
                  <span className="text-indigo-300">|</span>
                  <span className="flex items-center gap-1 text-slate-700" title="按最近 30 秒完成吞吐估算；前两页完成前不会猜测">
                    <Icon icon="carbon:hourglass" className="w-3.5 h-3.5 text-slate-500" />
                    <span>
                      {batchTiming.remainingSec !== null
                        ? `~${formatSeconds(batchTiming.remainingSec)}`
                        : "预估中..."}
                    </span>
                  </span>
                </div>
              )}

              <div className="flex shrink-0 items-center gap-2 font-semibold text-indigo-800 ml-1">
                <span>已完成 {stats.finished} / {files.length}</span>
                {activeProcessingCount > 0 && <span className="text-indigo-600">在途 {activeProcessingCount}</span>}
                {stats.pending > 0 && <span className="text-indigo-600">排队 {stats.pending}</span>}
              </div>
            </div>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-indigo-100" aria-label={`总体进度 ${processingProgress}%`}>
            <div
              className="h-full rounded-full bg-indigo-600 transition-[width] duration-500"
              style={{ width: `${processingProgress}%` }}
            />
          </div>
        </div>
      )}

      {/* 4. Main Canvas Stage (Gallery Grid with Virtualization) */}
      <div ref={containerRef} onScroll={handleScroll} className="flex-1 overflow-y-auto p-4">
        {/* Batch Completed Summary Banner */}
        {taskState === "finished" && batchTiming && batchTiming.finishedCount > 0 && showBatchSummary && (
          <div
            role="status"
            className="mb-4 rounded-xl border border-emerald-300 bg-emerald-50/95 p-3.5 shadow-2xs transition-all flex items-center justify-between gap-3"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-lg bg-emerald-100 flex items-center justify-center text-emerald-700 shrink-0">
                <Icon icon="carbon:checkmark-filled" className="w-5 h-5" />
              </div>
              <div>
                <h4 className="text-xs sm:text-sm font-bold text-emerald-950">
                  批处理翻译已完成！
                </h4>
                <div className="flex flex-wrap items-center gap-2 text-xs text-emerald-800 font-mono mt-0.5">
                  <span>共完成 {batchTiming.finishedCount} 页</span>
                  <span>·</span>
                  <span>总用时 {formatDuration(batchTiming.elapsedMs)}</span>
                  {batchTiming.speedSec !== null && (
                    <>
                      <span>·</span>
                      <span>平均速度 {batchTiming.speedSec.toFixed(1)}s/页</span>
                    </>
                  )}
                </div>
              </div>
            </div>
            <button
              type="button"
              onClick={() => setShowBatchSummary(false)}
              className="p-1 hover:bg-emerald-200/60 rounded-lg text-emerald-800 transition"
              title="关闭提示"
            >
              <Icon icon="carbon:close" className="w-4 h-4" />
            </button>
          </div>
        )}

        {/* Interruption Recovery Banner */}
        {taskState === "interrupted" && stats.finished < files.length && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-amber-300 bg-amber-50/95 p-3.5 shadow-2xs transition-all"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start sm:items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-amber-100 flex items-center justify-center text-amber-700 shrink-0">
                  <Icon icon="carbon:restart" className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs sm:text-sm font-bold text-amber-900">
                      检测到上次批处理任务意外中断
                    </h4>
                    <span className="text-xs font-semibold text-emerald-800 bg-emerald-100 px-2 py-0.5 rounded-full">
                      已安全保全 {stats.finished} 页
                    </span>
                  </div>
                  <p className="text-xs text-amber-800/90 mt-0.5 font-medium">
                    由于刷新页面或意外退出，批处理在途中中断。所有已完成页面均已保全在本地库中，您可以一键恢复未完成的页面。
                  </p>
                </div>
              </div>

              <button
                type="button"
                disabled={!canStartTranslation}
                title={startBlockedReason || undefined}
                onClick={handleRecoverInterrupted || handleResume || (() => handleSubmit())}
                className="flex items-center gap-1.5 px-4 py-2 rounded-lg bg-amber-600 hover:bg-amber-700 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-bold shadow-xs transition shrink-0"
              >
                <Icon icon="carbon:play-filled-alt" className="w-4 h-4" />
                <span>一键恢复未完成翻译 ({files.length - stats.finished} 页)</span>
              </button>
            </div>
          </div>
        )}

        {/* Batch Error Recovery Banner */}
        {stats.error > 0 && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-rose-200 bg-rose-50/90 p-3.5 shadow-2xs transition-all"
          >
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start sm:items-center gap-2.5">
                <div className="w-8 h-8 rounded-lg bg-rose-100 flex items-center justify-center text-rose-600 shrink-0">
                  <Icon icon="carbon:warning-alt-filled" className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex items-center gap-2">
                    <h4 className="text-xs sm:text-sm font-bold text-rose-900">
                      批处理异常：检测到 {stats.error} 页翻译未成功
                      {batchErrorSummary && batchErrorSummary.primary.category !== "unknown" && (
                        <span className="ml-1.5 font-semibold text-rose-700">
                          （主因：{batchErrorSummary.primary.title}）
                        </span>
                      )}
                    </h4>
                    <span className="text-xs font-semibold text-rose-700 bg-rose-100 px-2 py-0.5 rounded-full">
                      已保全 {stats.finished} 页
                    </span>
                  </div>
                  <p className="text-xs text-rose-800/90 mt-0.5 font-medium">
                    {batchErrorSummary && batchErrorSummary.primary.category !== "unknown"
                      ? `${batchErrorSummary.primary.message} ${batchErrorSummary.primary.hint}`
                      : "已成功翻译的页面已完整保存在本地数据库中，不受影响。您可以一键重试异常项，或展开查看具体报错原因。"}
                  </p>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 shrink-0 self-end sm:self-center">
                {batchErrorSummary?.primary.action && onRemediationAction && (
                  <button
                    type="button"
                    onClick={() => onRemediationAction(batchErrorSummary.primary.action!)}
                    className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-indigo-300 bg-indigo-50 hover:bg-indigo-100 text-indigo-800 text-xs font-bold transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
                  >
                    <Icon icon="carbon:tools" className="w-3.5 h-3.5" />
                    <span>{batchErrorSummary.primary.actionLabel || "一键修复"}</span>
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setIsErrorDetailsOpen((prev) => !prev)}
                  aria-expanded={isErrorDetailsOpen}
                  className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-rose-200 bg-white hover:bg-rose-50 text-rose-800 text-xs font-semibold transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-rose-500"
                >
                  <Icon
                    icon="carbon:chevron-down"
                    className={`w-3.5 h-3.5 transition-transform ${
                      isErrorDetailsOpen ? "rotate-180" : ""
                    }`}
                  />
                  <span>{isErrorDetailsOpen ? "收起错误明细" : "查看错误明细"}</span>
                </button>

                <button
                  type="button"
                  onClick={() => setFilter(filter === "error" ? "all" : "error")}
                  className={`px-2.5 py-1.5 rounded-lg border text-xs font-semibold transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-rose-500 ${
                    filter === "error"
                      ? "bg-rose-200 border-rose-300 text-rose-900"
                      : "border-rose-200 bg-white hover:bg-rose-50 text-rose-800"
                  }`}
                >
                  {filter === "error" ? "显示全部画页" : "仅看失败页"}
                </button>

                <button
                  type="button"
                  disabled={isProcessing || !canStartTranslation}
                  title={startBlockedReason || undefined}
                  onClick={handleRetryFailed}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-700 active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold shadow-xs transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-rose-500"
                >
                  <Icon icon="carbon:renew" className="w-3.5 h-3.5" />
                  <span>一键重试失败项 ({stats.error})</span>
                </button>
              </div>
            </div>

            {/* Expandable Error Details List */}
            {isErrorDetailsOpen && (
              <div className="mt-3 pt-3 border-t border-rose-200">
                <div className="max-h-48 overflow-y-auto space-y-1.5 pr-1">
                  {failedItems.map(({ file: f, index, status: st }) => (
                    <div
                      key={f.id}
                      className="flex items-center justify-between gap-3 px-2.5 py-1.5 bg-white rounded-lg border border-rose-200/80 text-xs"
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        <span className="font-mono text-xs font-bold text-slate-600 shrink-0">
                          #{index + 1}
                        </span>
                        <span className="font-medium text-slate-800 truncate" title={f.file.name}>
                          {f.file.name}
                        </span>
                      </div>
                      <div className="flex items-center gap-2 shrink-0">
                        <span className="font-mono text-xs text-rose-700 bg-rose-50 px-2 py-0.5 rounded border border-rose-200 max-w-xs truncate" title={st?.error || "请求中断或异常"}>
                          {st?.error || "请求中断或异常"}
                        </span>
                        <button
                          type="button"
                          onClick={() => handleOpenCompare(f, st?.result || null)}
                          className="text-xs text-indigo-600 hover:text-indigo-800 hover:underline font-semibold"
                        >
                          查看原图
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {isLoadingPages && files.length === 0 ? (
          <div className="h-full min-h-[320px] flex flex-col items-center justify-center gap-2.5 text-slate-500 text-xs">
            <Icon icon="carbon:circle-dash" className="w-7 h-7 animate-spin text-indigo-500" />
            <span>正在加载分卷画页…</span>
          </div>
        ) : files.length === 0 ? (
          <div
            onClick={() => addFileInputRef.current?.click()}
            className="h-full min-h-[360px] flex flex-col items-center justify-center p-8 border-2 border-dashed border-slate-300 hover:border-indigo-400 bg-white/70 rounded-2xl cursor-pointer transition text-center"
          >
            <div className="w-14 h-14 rounded-2xl bg-indigo-50 flex items-center justify-center text-indigo-600 mb-3 shadow-2xs">
              <Icon icon="carbon:document-add" className="w-7 h-7" />
            </div>
            <h3 className="text-sm font-bold text-slate-800">
              {activeVolume ? `分卷 "${activeVolume.name}" 暂无图片` : "当前作品暂无图片"}
            </h3>
            <p className="text-xs text-slate-600 mt-1 max-w-sm">
              点击上方“追加卷 / 章节包”或直接拖放 EPUB、CBZ 或漫画文件夹到此处。
            </p>
          </div>
        ) : filteredFiles.length === 0 ? (
          <div className="h-full min-h-[280px] flex flex-col items-center justify-center p-8 border border-slate-200 bg-white/80 rounded-2xl text-center">
            <p className="text-sm font-semibold text-slate-700">当前筛选条件下暂无画页</p>
            <p className="text-xs text-slate-500 mt-1">可切回「全部」查看本分卷所有 {files.length} 页。</p>
            <button
              type="button"
              onClick={() => setFilter("all")}
              className="mt-3 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-indigo-700 transition"
            >
              显示全部画页
            </button>
          </div>
        ) : (
          <div
            style={{
              paddingTop: topPadding > 0 ? `${topPadding}px` : undefined,
              paddingBottom: bottomPadding > 0 ? `${bottomPadding}px` : undefined,
            }}
            className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8 gap-3.5"
          >
            {visibleFiles.map((file, visibleIdx) => {
              const idx = originalIndexById.get(file.id) ?? (startIndex + visibleIdx);
              const status = fileStatuses.get(file.id);

              return (
                <ProjectPageCard
                  key={file.id}
                  file={file}
                  index={idx}
                  status={status}
                  isProcessing={isProcessing}
                  canStartTranslation={canStartTranslation}
                  startBlockedReason={startBlockedReason}
                  isSelected={selectedIds.has(file.id)}
                  hasAnySelection={selectedIds.size > 0}
                  onToggleSelect={handleToggleSelect}
                  onOpenCompare={handleOpenCompare}
                  onRemoveFile={handleRemoveFile}
                  onTestSinglePage={handleTestSinglePage}
                />
              );
            })}
          </div>
        )}

        {importNotice && (
          <div
            role="status"
            className="mt-3 flex items-start justify-between gap-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800"
          >
            <span>{importNotice}</span>
            {onDismissImportNotice && (
              <button
                type="button"
                onClick={onDismissImportNotice}
                aria-label="关闭提示"
                className="shrink-0 rounded p-0.5 hover:bg-amber-100"
              >
                <Icon icon="carbon:close" className="w-3.5 h-3.5" />
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
};

export default ProjectWorkspace;
