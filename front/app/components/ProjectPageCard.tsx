import React from "react";
import { Icon } from "@iconify/react";
import type { QueuedFile, FileStatus } from "@/types";
import PreviewImage from "./PreviewImage";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { downloadBlob } from "@/utils/exportUtils";
import { formatDurationMs } from "@/utils/duration";
import { pageBucket } from "@/utils/pageStatus";
import {
  loadProjectPageOriginalThumbnailDB,
  loadProjectPageResultBlobDB,
  loadProjectPageResultThumbnailDB,
} from "@/utils/indexedDb";

const WORKSPACE_THUMB_CACHE_MAX = 400;
const workspaceThumbCache = new Map<string, Blob>();

function getCachedWorkspaceThumb(key: string): Blob | null {
  const hit = workspaceThumbCache.get(key);
  if (!hit) return null;
  // Refresh LRU recency
  workspaceThumbCache.delete(key);
  workspaceThumbCache.set(key, hit);
  return hit;
}

function setCachedWorkspaceThumb(key: string, blob: Blob): void {
  if (workspaceThumbCache.has(key)) {
    workspaceThumbCache.delete(key);
  } else if (workspaceThumbCache.size >= WORKSPACE_THUMB_CACHE_MAX) {
    const oldestKey = workspaceThumbCache.keys().next().value;
    if (oldestKey) workspaceThumbCache.delete(oldestKey);
  }
  workspaceThumbCache.set(key, blob);
}

export interface ProjectPageCardProps {
  file: QueuedFile;
  index: number;
  status: FileStatus | undefined;
  isProcessing: boolean;
  /** The job is paused: pages still inside the pipeline are parked, not running. */
  isPaused?: boolean;
  canStartTranslation?: boolean;
  startBlockedReason?: string | null;
  isSelected?: boolean;
  hasAnySelection?: boolean;
  onToggleSelect?: (fileId: string, event: React.MouseEvent) => void;
  onOpenCompare: (file: QueuedFile, resultBlob: Blob | null) => void;
  onRemoveFile: (fileId: string) => void;
  onTestSinglePage?: (file: QueuedFile) => void;
}

const ProjectPageCardComponent: React.FC<ProjectPageCardProps> = ({
  file,
  index,
  status,
  isProcessing,
  isPaused = false,
  canStartTranslation = true,
  startBlockedReason = null,
  isSelected = false,
  hasAnySelection = false,
  onToggleSelect,
  onOpenCompare,
  onRemoveFile,
  onTestSinglePage,
}) => {
  const isFinished = status?.status === "finished";
  const bucket = pageBucket(status?.status);
  const isErr = bucket === "error";
  const isBusy = bucket === "active";
  const isParked = isBusy && isPaused;

  const thumbContainerRef = React.useRef<HTMLDivElement>(null);
  const desiredThumbKind: "result" | "original" = isFinished ? "result" : "original";
  const thumbCacheKey = `${file.id}:${desiredThumbKind}`;

  // Hydrated blobs/URLs passed via props always take priority (e.g. freshly
  // completed or re-translated pages, or newly imported local File objects).
  const directBlob: Blob | null = isFinished
    ? file.resultThumbnail ||
      (status?.result instanceof Blob && status.result.size > 0 ? status.result : null)
    : file.originalThumbnail ||
      (file.file instanceof Blob && file.file.size > 0 ? file.file : null);
  const directUrl: string | null = isFinished
    ? file.resultThumbnailUrl || null
    : file.originalThumbnailUrl || null;

  // Keep fresh direct thumbnails mirrored in the LRU cache so scrolling away
  // and back preserves re-translated previews with zero extra network calls.
  React.useEffect(() => {
    if (directBlob && directBlob.size > 0) {
      setCachedWorkspaceThumb(thumbCacheKey, directBlob);
    }
  }, [thumbCacheKey, directBlob]);

  const [lazyThumbBlob, setLazyThumbBlob] = React.useState<Blob | null>(
    () => directBlob || getCachedWorkspaceThumb(thumbCacheKey)
  );
  const [lazyThumbFailed, setLazyThumbFailed] = React.useState(false);
  const [lazyRetryNonce, setLazyRetryNonce] = React.useState(0);

  React.useEffect(() => {
    if (directBlob || directUrl) {
      setLazyThumbBlob(directBlob);
      setLazyThumbFailed(false);
      return;
    }

    const cached = getCachedWorkspaceThumb(thumbCacheKey);
    if (cached && cached.size > 0) {
      setLazyThumbBlob(cached);
      setLazyThumbFailed(false);
      return;
    }

    setLazyThumbBlob(null);
    setLazyThumbFailed(false);

    const el = thumbContainerRef.current;
    if (!el || !file.id) return;

    let cancelled = false;
    let started = false;
    const fetchThumb = async () => {
      if (started || cancelled) return;
      started = true;
      let fetched: Blob | null = null;
      if (desiredThumbKind === "result") {
        fetched = await loadProjectPageResultThumbnailDB(file.id);
        if (!fetched || fetched.size === 0) {
          fetched = await loadProjectPageOriginalThumbnailDB(file.id);
        }
      } else {
        fetched = await loadProjectPageOriginalThumbnailDB(file.id);
      }
      if (cancelled) return;
      if (fetched && fetched.size > 0) {
        setCachedWorkspaceThumb(thumbCacheKey, fetched);
        setLazyThumbBlob(fetched);
        setLazyThumbFailed(false);
      } else {
        setLazyThumbFailed(true);
      }
    };

    if (typeof IntersectionObserver === "undefined") {
      void fetchThumb();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void fetchThumb();
        }
      },
      { rootMargin: "320px" }
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [file.id, desiredThumbKind, thumbCacheKey, directBlob, directUrl, lazyRetryNonce]);

  const resolvedThumbnail = directBlob || lazyThumbBlob;
  const resolvedThumbnailUrl = directUrl;
  const hasPreviewSource = Boolean(
    resolvedThumbnail || resolvedThumbnailUrl || (file.file && file.file.size > 0)
  );

  const [isDownloading, setIsDownloading] = React.useState(false);

  const handleDownloadSingle = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (isDownloading) return;
    setIsDownloading(true);
    try {
      const blob =
        status?.result instanceof Blob && status.result.size > 0
          ? status.result
          : await loadProjectPageResultBlobDB(file.id);
      if (blob && blob.size > 0) {
        downloadBlob(blob, file.file.name.replace(/\.[^.]+$/, ".png"));
      }
    } finally {
      setIsDownloading(false);
    }
  };

  const [busyElapsedSec, setBusyElapsedSec] = React.useState<number>(0);
  React.useEffect(() => {
    if (!isBusy) {
      setBusyElapsedSec(0);
      return;
    }
    if (isPaused) return;
    const timer = setInterval(() => {
      setBusyElapsedSec((s) => s + 1);
    }, 1000);
    return () => clearInterval(timer);
  }, [isBusy, isPaused]);

  return (
    <div
      onClick={(e) => {
        if (e.shiftKey && onToggleSelect) {
          onToggleSelect(file.id, e);
          return;
        }
        onOpenCompare(file, status?.result || null);
      }}
      className={`group relative comic-card-ratio rounded-xl overflow-hidden bg-white border transition-all flex flex-col shadow-2xs hover:shadow-md cursor-pointer ${
        isSelected
          ? "border-indigo-600 ring-2 ring-indigo-500 shadow-md bg-indigo-50/10"
          : isFinished
          ? "border-emerald-300 ring-1 ring-emerald-100"
          : isParked
          ? "border-amber-300 ring-1 ring-amber-100"
          : isBusy
          ? "border-indigo-400 ring-2 ring-indigo-100"
          : isErr
          ? "border-red-300 ring-1 ring-red-100"
          : "border-slate-200 hover:border-slate-300"
      }`}
    >
      {/* Thumbnail */}
      <div
        ref={thumbContainerRef}
        className="flex-1 w-full h-full relative overflow-hidden bg-slate-50"
      >
        {hasPreviewSource ? (
          <PreviewImage
            file={file.file}
            thumbnail={resolvedThumbnail}
            thumbnailUrl={resolvedThumbnailUrl}
          />
        ) : lazyThumbFailed ? (
          <div className="w-full h-full flex flex-col items-center justify-center bg-slate-100/90 text-slate-400 p-2 text-center select-none">
            <Icon icon="carbon:image-reference" className="w-6 h-6 mb-1 text-slate-400" />
            <span className="text-[10px] text-slate-500 font-medium">缩略图加载失败</span>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                setLazyRetryNonce((n) => n + 1);
              }}
              className="mt-1 text-[10px] text-indigo-600 hover:text-indigo-800 underline font-semibold cursor-pointer"
            >
              点击重试
            </button>
          </div>
        ) : (
          <div className="w-full h-full bg-gradient-to-b from-slate-100 via-slate-50 to-slate-200/70 animate-pulse flex flex-col items-center justify-center p-3 select-none">
            <div className="w-9 h-9 rounded-xl bg-slate-200/70 flex items-center justify-center text-slate-400/60 mb-2 shadow-2xs">
              <Icon icon="carbon:document-blank" className="w-5 h-5 opacity-60" />
            </div>
            <div className="w-14 h-1.5 rounded-full bg-slate-200/80" />
          </div>
        )}

        {isSelected && (
          <div className="absolute inset-0 bg-indigo-600/5 pointer-events-none z-1" />
        )}

        {/* Top Badges */}
        <div className="absolute top-1.5 left-1.5 flex items-center gap-1.5 z-10">
          {onToggleSelect && (
            <button
              type="button"
              aria-label={isSelected ? "取消选择" : "选中此页"}
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect(file.id, e);
              }}
              className={`w-5 h-5 rounded flex items-center justify-center transition-all ${
                isSelected
                  ? "bg-indigo-600 text-white shadow-xs ring-1 ring-white/50"
                  : hasAnySelection
                  ? "bg-white/90 hover:bg-indigo-50 text-transparent hover:text-indigo-400 border border-slate-300 shadow-2xs opacity-95"
                  : "bg-slate-900/60 hover:bg-slate-900/90 text-transparent hover:text-white/80 opacity-0 group-hover:opacity-100"
              }`}
            >
              <Icon icon="carbon:checkmark" className="w-3.5 h-3.5 stroke-[3]" />
            </button>
          )}
          <span className="bg-slate-900/80 text-white font-mono text-[9px] px-1.5 py-0.5 rounded backdrop-blur-xs font-semibold">
            #{index + 1}
          </span>
        </div>

        {/* Status Chips */}
        <div className="absolute top-1.5 right-1.5 flex items-center gap-1 z-10">
          {isFinished && (() => {
            const text = formatDurationMs(status?.durationMs);
            return (
              <span
                className="bg-emerald-600 text-white p-0.5 rounded-full shadow-xs flex items-center"
                title={text ? `汉化耗时: ${text}` : "已完成汉化"}
              >
                <Icon icon="carbon:checkmark" className="w-2.5 h-2.5 stroke-[2]" />
              </span>
            );
          })()}
          {isErr && (
            <span
              className="bg-red-500 text-white p-0.5 rounded-full shadow-xs"
              aria-label="翻译失败"
            >
              <Icon icon="carbon:warning" className="w-3 h-3" />
            </span>
          )}
          {isParked && (
            <span
              className="bg-amber-500/95 text-white text-[9px] font-medium px-1.5 py-0.5 rounded-full shadow-xs flex items-center gap-1"
              title="任务已暂停，此页停在这一步，继续后从这里接着处理"
            >
              <Icon icon="carbon:pause-filled" className="w-2.5 h-2.5" />
              <span>
                已暂停 ·{" "}
                {fetchStatusText(
                  status?.status ?? null,
                  status?.progress ?? null,
                  status?.queuePos ?? null,
                  status?.error ?? null
                )}
              </span>
            </span>
          )}
          {isBusy && !isParked && (
            <span className="bg-indigo-600/90 text-white text-[9px] font-medium px-1.5 py-0.5 rounded-full shadow-xs flex items-center gap-1">
              <Icon icon="carbon:circle-dash" className="w-2.5 h-2.5 animate-spin" />
              <span>
                {fetchStatusText(
                  status?.status ?? null,
                  status?.progress ?? null,
                  status?.queuePos ?? null,
                  status?.error ?? null
                )}
              </span>
              {busyElapsedSec > 0 && (
                <span className="font-mono text-indigo-200">({busyElapsedSec}s)</span>
              )}
            </span>
          )}
        </div>

        {/* Error Box — sits above hover/action controls with compact non-truncating retry & remove */}
        {isErr && (
          <div
            role="alert"
            className="absolute inset-x-0 bottom-0 z-20 border-t border-red-200 bg-red-50/95 px-2 py-1.5 text-xs leading-snug text-red-900 backdrop-blur-xs"
          >
            <div className="flex items-center justify-between gap-1">
              <div className="flex items-center gap-1 font-bold text-red-900 whitespace-nowrap">
                <Icon icon="carbon:warning-filled" className="h-3 w-3 shrink-0 text-red-600" />
                <span className="text-[11px]">翻译失败</span>
              </div>
              {!isProcessing && (
                <div className="flex items-center gap-0.5 shrink-0">
                  {onTestSinglePage && (
                    <button
                      type="button"
                      disabled={!canStartTranslation}
                      title={!canStartTranslation ? startBlockedReason || "请先完成右侧参数配置" : "重试翻译此页"}
                      onClick={(e) => {
                        e.stopPropagation();
                        onTestSinglePage(file);
                      }}
                      className="inline-flex items-center gap-0.5 rounded bg-red-600 px-1.5 py-0.5 text-[10px] font-semibold text-white hover:bg-red-700 disabled:opacity-40 disabled:cursor-not-allowed transition whitespace-nowrap"
                    >
                      <Icon icon="carbon:renew" className="w-2.5 h-2.5" />
                      重试
                    </button>
                  )}
                  <button
                    type="button"
                    title="移除此页"
                    onClick={(e) => {
                      e.stopPropagation();
                      if (confirm(`确定要从当前分卷移除“${file.file.name}”吗？`)) {
                        onRemoveFile(file.id);
                      }
                    }}
                    className="p-0.5 rounded text-red-700 hover:bg-red-200/70 transition"
                  >
                    <Icon icon="carbon:trash-can" className="w-3 h-3" />
                  </button>
                </div>
              )}
            </div>
            <p
              className="mt-1 line-clamp-2 break-words font-mono text-[10px] leading-snug text-red-800 font-medium"
              title={status?.error || "未收到错误详情"}
            >
              {status?.error || "未收到错误详情，请点击重试。"}
            </p>
          </div>
        )}

        {/* Bottom Quick-Action Hover Bar (hidden on error cards where inline controls are always visible) */}
        {!isErr && (
          <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-slate-950/90 via-slate-950/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between text-white z-10">
            <span className="text-xs font-semibold truncate max-w-[65%] text-slate-100">
              {file.file.name}
            </span>
            <div className="flex items-center gap-1">
              {isFinished && (
                <button
                  type="button"
                  disabled={isDownloading}
                  title="保存单张"
                  onClick={(e) => void handleDownloadSingle(e)}
                  className="p-1 hover:bg-white/20 rounded transition disabled:opacity-50"
                >
                  <Icon icon="carbon:download" className="w-3.5 h-3.5" />
                </button>
              )}
              {onTestSinglePage && !isProcessing && !isParked && (
                <button
                  type="button"
                  disabled={!canStartTranslation}
                  title={
                    !canStartTranslation
                      ? startBlockedReason || "请先完成右侧参数配置"
                      : status?.status === "finished"
                      ? "⚡️ 重新翻译此页"
                      : "⚡️ 翻译此页"
                  }
                  onClick={(e) => {
                    e.stopPropagation();
                    onTestSinglePage(file);
                  }}
                  className="p-1 hover:bg-amber-500/80 rounded transition text-amber-300 hover:text-white disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Icon
                    icon={status?.status === "finished" ? "carbon:renew" : "carbon:flash"}
                    className="w-3.5 h-3.5"
                  />
                </button>
              )}
              {!isProcessing && !isParked && (
                <button
                  type="button"
                  title="移除此页"
                  onClick={(e) => {
                    e.stopPropagation();
                    if (confirm(`确定要从当前分卷移除“${file.file.name}”吗？`)) {
                      onRemoveFile(file.id);
                    }
                  }}
                  className="p-1 hover:bg-red-500/80 rounded transition"
                >
                  <Icon icon="carbon:trash-can" className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export const ProjectPageCard = React.memo(
  ProjectPageCardComponent,
  (prev, next) => {
    return (
      prev.file.id === next.file.id &&
      prev.index === next.index &&
      prev.isProcessing === next.isProcessing &&
      prev.isPaused === next.isPaused &&
      prev.canStartTranslation === next.canStartTranslation &&
      prev.startBlockedReason === next.startBlockedReason &&
      prev.isSelected === next.isSelected &&
      prev.hasAnySelection === next.hasAnySelection &&
      prev.file.originalThumbnailUrl === next.file.originalThumbnailUrl &&
      prev.file.resultThumbnailUrl === next.file.resultThumbnailUrl &&
      prev.file.originalThumbnail === next.file.originalThumbnail &&
      prev.file.resultThumbnail === next.file.resultThumbnail &&
      prev.status?.status === next.status?.status &&
      prev.status?.progress === next.status?.progress &&
      prev.status?.queuePos === next.status?.queuePos &&
      prev.status?.durationMs === next.status?.durationMs &&
      prev.status?.result === next.status?.result &&
      prev.status?.error === next.status?.error
    );
  }
);
