import React from "react";
import { Icon } from "@iconify/react";
import type { QueuedFile, FileStatus } from "@/types";
import PreviewImage from "./PreviewImage";
import { fetchStatusText } from "@/utils/fetchStatusText";
import { downloadBlob } from "@/utils/exportUtils";

export interface ProjectPageCardProps {
  file: QueuedFile;
  index: number;
  status: FileStatus | undefined;
  isProcessing: boolean;
  onOpenCompare: (file: QueuedFile, resultBlob: Blob | null) => void;
  onRemoveFile: (fileId: string) => void;
  onTestSinglePage?: (file: QueuedFile) => void;
}

const ProjectPageCardComponent: React.FC<ProjectPageCardProps> = ({
  file,
  index,
  status,
  isProcessing,
  onOpenCompare,
  onRemoveFile,
  onTestSinglePage,
}) => {
  const isFinished = status?.status === "finished";
  const isErr = status?.status === "error";
  const isBusy =
    status?.status !== null &&
    status?.status !== "finished" &&
    status?.status !== "error" &&
    status?.status !== "pending";

  return (
    <div
      onClick={() => onOpenCompare(file, status?.result || null)}
      className={`group relative comic-card-ratio rounded-xl overflow-hidden bg-white border transition-all flex flex-col shadow-2xs hover:shadow-md cursor-pointer ${
        isFinished
          ? "border-emerald-300 ring-1 ring-emerald-100"
          : isBusy
          ? "border-indigo-400 ring-2 ring-indigo-100"
          : isErr
          ? "border-red-300 ring-1 ring-red-100"
          : "border-slate-200 hover:border-slate-300"
      }`}
    >
      {/* Thumbnail */}
      <div className="flex-1 w-full h-full relative overflow-hidden bg-slate-50">
        <PreviewImage
          file={file.file}
          result={status?.result as File | null}
        />

        {/* Top Badges */}
        <div className="absolute top-1.5 left-1.5 flex items-center gap-1 z-10">
          <span className="bg-slate-900/80 text-white font-mono text-[9px] px-1.5 py-0.5 rounded backdrop-blur-xs font-semibold">
            #{index + 1}
          </span>
        </div>

        {/* Status Chips */}
        <div className="absolute top-1.5 right-1.5 flex items-center gap-1 z-10">
          {isFinished && (
            <span className="bg-emerald-500 text-white p-0.5 rounded-full shadow-xs">
              <Icon icon="carbon:checkmark" className="w-3 h-3" />
            </span>
          )}
          {isErr && (
            <span
              className="bg-red-500 text-white p-0.5 rounded-full shadow-xs"
              aria-label="翻译失败"
            >
              <Icon icon="carbon:warning" className="w-3 h-3" />
            </span>
          )}
          {isBusy && (
            <span className="bg-indigo-600/90 text-white text-[9px] font-medium px-1.5 py-0.5 rounded-full shadow-xs flex items-center gap-1 animate-pulse">
              <Icon icon="carbon:circle-dash" className="w-2.5 h-2.5 animate-spin" />
              <span>
                {fetchStatusText(
                  status?.status ?? null,
                  status?.progress ?? null,
                  status?.queuePos ?? null,
                  status?.error ?? null
                )}
              </span>
            </span>
          )}
        </div>

        {/* Error Box */}
        {isErr && (
          <div
            role="alert"
            className="absolute inset-x-0 bottom-0 z-20 border-t border-red-200 bg-red-50/95 px-2.5 py-2 text-xs leading-relaxed text-red-900 backdrop-blur-xs"
          >
            <div className="flex items-start gap-1.5 font-bold text-red-900">
              <Icon icon="carbon:warning-filled" className="mt-0.5 h-3.5 w-3.5 shrink-0 text-red-600" />
              <span>翻译失败</span>
            </div>
            <p
              className="mt-1 line-clamp-3 break-words font-mono text-[11px] leading-snug text-red-800 font-medium"
              title={status?.error || "未收到错误详情"}
            >
              {status?.error || "未收到错误详情，请点击一键重试。"}
            </p>
          </div>
        )}

        {/* Bottom Quick-Action Hover Bar */}
        <div className="absolute inset-x-0 bottom-0 p-2 bg-gradient-to-t from-slate-950/90 via-slate-950/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between text-white z-10">
          <span className="text-xs font-semibold truncate max-w-[65%] text-slate-100">
            {file.file.name}
          </span>
          <div className="flex items-center gap-1">
            {isFinished && status?.result && (
              <button
                type="button"
                title="保存单张"
                onClick={(e) => {
                  e.stopPropagation();
                  downloadBlob(
                    status.result!,
                    file.file.name.replace(/\.[^.]+$/, ".png")
                  );
                }}
                className="p-1 hover:bg-white/20 rounded transition"
              >
                <Icon icon="carbon:download" className="w-3.5 h-3.5" />
              </button>
            )}
            {onTestSinglePage && !isProcessing && (
              <button
                type="button"
                title="⚡️ 以右侧当前参数单独试调此页（快速打样）"
                onClick={(e) => {
                  e.stopPropagation();
                  onTestSinglePage(file);
                }}
                className="p-1 hover:bg-amber-500/80 rounded transition text-amber-300 hover:text-white"
              >
                <Icon icon="carbon:flash" className="w-3.5 h-3.5" />
              </button>
            )}
            {!isProcessing && (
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
      prev.status?.status === next.status?.status &&
      prev.status?.progress === next.status?.progress &&
      prev.status?.queuePos === next.status?.queuePos &&
      prev.status?.result === next.status?.result &&
      prev.status?.error === next.status?.error
    );
  }
);
