import React, { useRef, useState, useMemo } from "react";
import { Icon } from "@iconify/react";
import { fetchStatusText } from "@/utils/fetchStatusText";
import type { FileStatus, OutputFormat, QueuedFile, ComicProject } from "@/types";
import PreviewImage from "./PreviewImage";
import { downloadBlob } from "@/utils/exportUtils";

export interface ImageHandlingAreaProps {
  files: QueuedFile[];
  fileStatuses: Map<string, FileStatus>;
  isProcessing: boolean;
  isProcessingAllFinished: boolean;
  activeProject?: ComicProject | null;

  handleFileChange: (e: React.ChangeEvent<HTMLInputElement>) => void;
  handleDrop: (e: React.DragEvent<HTMLDivElement>) => void;
  handleSubmit: () => void;
  clearForm: () => void;
  removeFile: (fileId: string) => void;
  onOpenCompare: (file: QueuedFile, resultBlob: Blob | null) => void;
  onExportCbz?: () => void;
  onExportZip?: () => void;
  onExportProject?: () => void;
  onRetryFailed?: () => void;
  onCancel?: () => void;
  outputFormat: OutputFormat;
  setOutputFormat: (format: OutputFormat) => void;
  importNotice?: string | null;
  onConvertInputs?: (inputs: File[]) => void;
}

type FilterStatus = "all" | "processing" | "finished" | "pending" | "error";

export const ImageHandlingArea: React.FC<ImageHandlingAreaProps> = ({
  files,
  fileStatuses,
  isProcessing,
  isProcessingAllFinished,
  activeProject,
  handleFileChange,
  handleDrop,
  handleSubmit,
  clearForm,
  removeFile,
  onOpenCompare,
  onExportCbz,
  onExportZip,
  onExportProject,
  onRetryFailed,
  onCancel,
  outputFormat,
  setOutputFormat,
  importNotice,
  onConvertInputs,
}) => {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const dirInputRef = useRef<HTMLInputElement>(null);
  const convertInputRef = useRef<HTMLInputElement>(null);
  const convertFolderRef = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState<FilterStatus>("all");

  const stats = useMemo(() => {
    let finished = 0;
    let error = 0;
    let processing = 0;
    let pending = 0;

    for (const status of fileStatuses.values()) {
      if (!status) continue;
      if (status.status === "finished") finished++;
      else if (status.status === "error") error++;
      else if (status.status === "pending") pending++;
      else if (status.status !== null) processing++;
    }

    return { finished, error, processing, pending, total: files.length };
  }, [files, fileStatuses]);

  const filteredFiles = useMemo(() => {
    if (filter === "all") return files;
    return files.filter((file) => {
      const st = fileStatuses.get(file.id);
      if (filter === "finished") return st?.status === "finished";
      if (filter === "error") return st?.status === "error";
      if (filter === "pending") return st?.status === "pending" || st?.status === null;
      if (filter === "processing")
        return (
          st?.status !== null &&
          st?.status !== "finished" &&
          st?.status !== "error" &&
          st?.status !== "pending"
        );
      return true;
    });
  }, [files, fileStatuses, filter]);

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-100/60">
      {/* Sub-toolbar */}
      <div className="h-11 px-4 border-b border-slate-200 bg-white flex items-center justify-between text-xs shrink-0 select-none gap-2">
        {/* Left: Project title & Filter tabs */}
        <div className="flex items-center gap-1.5 min-w-0">
          {activeProject && (
            <div className="flex items-center gap-1.5 px-2 py-0.5 bg-slate-100/80 border border-slate-200 rounded-md shrink-0 max-w-[180px] sm:max-w-[240px]">
              <Icon icon="carbon:book" className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
              <span className="font-bold text-slate-800 truncate" title={activeProject.title}>
                {activeProject.title}
              </span>
            </div>
          )}
          {activeProject && <div className="h-4 w-px bg-slate-200 mx-0.5 shrink-0" />}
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
              className={`px-2.5 py-1 rounded-md font-medium transition flex items-center gap-1 ${
                filter === "processing"
                  ? "bg-amber-100 text-amber-900 font-semibold"
                  : "text-amber-700 hover:bg-amber-50"
              }`}
            >
              <span className="w-1.5 h-1.5 rounded-full bg-amber-500 animate-pulse" />
              进行中 ({stats.processing})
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
              已完成 ({stats.finished})
            </button>
          )}

          {stats.error > 0 && !isProcessing && (
            <button
              type="button"
              onClick={onRetryFailed}
              className="flex items-center gap-1 px-2.5 py-1 bg-amber-50 hover:bg-amber-100 text-amber-800 font-semibold rounded-lg border border-amber-200 transition"
            >
              <Icon icon="carbon:renew" className="w-3.5 h-3.5" />
              仅重试失败项 ({stats.error})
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
              异常 ({stats.error})
            </button>
          )}
        </div>

        {/* Right: Actions */}
        <div className="flex items-center gap-2">
          {/* File Adders */}
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-medium rounded-lg transition"
            title="添加图片、CBZ、ZIP 或漫画 EPUB"
          >
            <Icon icon="carbon:add" className="w-3.5 h-3.5 text-slate-500" />
            添加图片 / 漫画包
          </button>
          <button
            type="button"
            onClick={() => dirInputRef.current?.click()}
            className="flex items-center gap-1 px-2.5 py-1 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 font-medium rounded-lg transition"
            title="选择整卷漫画文件夹导入"
          >
            <Icon icon="carbon:folder-add" className="w-3.5 h-3.5 text-slate-500" />
            导入文件夹
          </button>
          <select
            value={outputFormat}
            onChange={(event) => setOutputFormat(event.target.value as OutputFormat)}
            aria-label="输出格式"
            className="rounded-lg border border-slate-200 bg-white px-2 py-1 font-semibold text-slate-700"
            title="目录、CBZ、ZIP 与 EPUB 完成后按此格式独立导出；单图始终输出 PNG"
          >
            <option value="cbz">输出 CBZ</option>
            <option value="epub">输出 EPUB</option>
            <option value="zip">输出 ZIP</option>
          </select>
          <button
            type="button"
            onClick={() => convertInputRef.current?.click()}
            className="flex items-center gap-1 px-2.5 py-1 text-slate-600 hover:bg-slate-50 border border-slate-200 rounded-lg font-medium transition"
            title="不翻译，直接把漫画包或图片目录转换为所选格式"
          >
            <Icon icon="carbon:ibm-watson-discovery" className="w-3.5 h-3.5" />
            格式转换
          </button>
          <button
            type="button"
            onClick={() => convertFolderRef.current?.click()}
            className="px-2 py-1 text-slate-500 hover:bg-slate-50 rounded-lg"
            title="选择图片目录并直接转换"
            aria-label="转换图片目录"
          >
            <Icon icon="carbon:folder" className="w-3.5 h-3.5" />
          </button>

          {/* Start / Export / Clear Buttons */}
          {files.length > 0 && !isProcessing && (
            <button
              type="button"
              onClick={clearForm}
              className="px-2.5 py-1 text-slate-500 hover:text-red-600 hover:bg-slate-50 rounded-lg transition"
            >
              清空
            </button>
          )}

          {stats.finished > 0 && (
            <button
              type="button"
              onClick={onExportProject || onExportCbz}
              className="flex items-center gap-1 px-3 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 font-semibold rounded-lg border border-indigo-200/80 transition"
              title={`按 ${outputFormat.toUpperCase()} 导出当前作品`}
            >
              <Icon icon="carbon:box" className="w-3.5 h-3.5 text-indigo-600" />
              导出当前作品 ({stats.finished}/{files.length})
            </button>
          )}

          {!isProcessing && !isProcessingAllFinished && files.length > 0 && (
            <button
              type="button"
              onClick={handleSubmit}
              className="flex items-center gap-1.5 px-3.5 py-1 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white font-semibold rounded-lg shadow-xs transition"
            >
              <Icon icon="carbon:play-filled-alt" className="w-3.5 h-3.5" />
              {stats.finished > 0
                ? `继续翻译未完成页 (${files.length - stats.finished} 页)`
                : `开始翻译当前作品 (${files.length} 页)`}
            </button>
          )}

          {isProcessing && (
            <>
              <div className="flex items-center gap-1.5 px-3 py-1 bg-indigo-50 border border-indigo-200 text-indigo-700 font-medium rounded-lg animate-pulse">
                <Icon icon="carbon:in-progress" className="w-3.5 h-3.5 animate-spin" />
                正在并发处理 ({stats.finished}/{files.length})
              </div>
              <button
                type="button"
                onClick={onCancel}
                className="px-2.5 py-1 text-red-700 hover:bg-red-50 border border-red-200 rounded-lg font-medium transition"
              >
                停止批处理
              </button>
            </>
          )}
        </div>
      </div>

      {/* Hidden File Inputs */}
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
        className="hidden"
        onChange={handleFileChange}
      />
      <input
        ref={convertFolderRef}
        type="file"
        multiple
        {...({ webkitdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
        className="hidden"
        onChange={(event) => {
          if (event.target.files) onConvertInputs?.(Array.from(event.target.files));
          event.target.value = "";
        }}
      />
      <input
        ref={convertInputRef}
        type="file"
        multiple
        accept="image/png,image/jpeg,image/bmp,image/webp,.cbz,.zip,.epub"
        className="hidden"
        onChange={(event) => {
          if (event.target.files) onConvertInputs?.(Array.from(event.target.files));
          event.target.value = "";
        }}
      />
      <input
        ref={dirInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: "" } as React.InputHTMLAttributes<HTMLInputElement>)}
        className="hidden"
        onChange={handleFileChange}
      />

      {/* Main Canvas Stage */}
      <div
        className="flex-1 overflow-y-auto p-4 studio-canvas"
        onDrop={handleDrop}
        onDragOver={(e) => e.preventDefault()}
      >
        {/* Empty State */}
        {files.length === 0 ? (
          <div
            className="h-full min-h-[420px] flex flex-col items-center justify-center text-center p-8 border-2 border-dashed border-slate-300 hover:border-slate-400 bg-white/70 backdrop-blur-xs rounded-2xl cursor-pointer transition"
            onClick={() => fileInputRef.current?.click()}
          >
            <div className="w-14 h-14 rounded-2xl bg-slate-100 flex items-center justify-center text-slate-500 mb-4 shadow-2xs">
              <Icon icon="carbon:book" className="w-7 h-7" />
            </div>
            <h3 className="text-base font-bold text-slate-800 tracking-tight">
              拖入漫画图片、CBZ / ZIP / EPUB 或整话目录
            </h3>
            <p className="text-xs text-slate-400 mt-1 max-w-sm">
              EPUB 仅支持图片型漫画；每部作品单独翻译、缓存与打包，单图直接输出 PNG。
            </p>

            <div className="mt-6 flex items-center gap-3">
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  fileInputRef.current?.click();
                }}
                className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 active:scale-95 text-white text-xs font-semibold rounded-xl shadow-xs transition"
              >
                <Icon icon="carbon:document-add" className="w-4 h-4" />
                选择单图 / 漫画包
              </button>
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  dirInputRef.current?.click();
                }}
                className="flex items-center gap-1.5 px-4 py-2 bg-white hover:bg-slate-50 border border-slate-300 text-slate-700 text-xs font-semibold rounded-xl transition"
              >
                <Icon icon="carbon:folder-add" className="w-4 h-4" />
                选择整卷文件夹
              </button>
            </div>
          </div>
        ) : (
          /* Active Grid State */
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 2xl:grid-cols-8 gap-3.5">
            {filteredFiles.map((file, idx) => {
              const status = fileStatuses.get(file.id);
              const isFinished = status?.status === "finished";
              const isErr = status?.status === "error";
              const isBusy =
                status?.status !== null &&
                status?.status !== "finished" &&
                status?.status !== "error" &&
                status?.status !== "pending";

              return (
                <div
                  key={file.id}
                  onClick={() => !isErr && onOpenCompare(file, status?.result || null)}
                  className={`group relative comic-card-ratio rounded-xl overflow-hidden bg-white border transition-all flex flex-col shadow-2xs hover:shadow-md ${
                    isFinished
                      ? "border-emerald-300 ring-1 ring-emerald-100"
                      : isBusy
                      ? "border-indigo-400 ring-2 ring-indigo-100"
                      : isErr
                      ? "border-red-300 ring-1 ring-red-100"
                      : "border-slate-200 hover:border-slate-300"
                  } ${isErr ? "cursor-default" : "cursor-pointer"}`}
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
                        #{idx + 1}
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
                        <span className="bg-red-500 text-white p-0.5 rounded-full shadow-xs" aria-label="翻译失败">
                          <Icon icon="carbon:warning" className="w-3 h-3" />
                        </span>
                      )}
                      {isBusy && (
                        <span className="bg-indigo-600/90 text-white text-[9px] font-medium px-1.5 py-0.5 rounded-full shadow-xs flex items-center gap-1 animate-pulse">
                          <Icon icon="carbon:circle-dash" className="w-2.5 h-2.5 animate-spin" />
                          {fetchStatusText(
                            status?.status ?? null,
                            status?.progress ?? null,
                            status?.queuePos ?? null,
                            status?.error ?? null
                          )}
                        </span>
                      )}
                    </div>

                    {isErr && (
                      <div
                        role="alert"
                        className="absolute inset-x-0 bottom-0 z-20 border-t border-red-200 bg-red-50/95 px-2 py-1.5 text-[10px] leading-4 text-red-800 backdrop-blur-sm"
                      >
                        <div className="flex items-start gap-1 font-semibold">
                          <Icon icon="carbon:warning" className="mt-0.5 h-3 w-3 shrink-0" />
                          <span>翻译失败</span>
                        </div>
                        <p className="mt-0.5 line-clamp-3 break-words font-mono text-[9px] leading-3 text-red-700" title={status?.error || "未收到错误详情"}>
                          {status?.error || "未收到错误详情，请点击“仅重试失败项”。"}
                        </p>
                      </div>
                    )}

                    {/* Bottom Quick-Action Hover Bar */}
                    <div className="absolute inset-x-0 bottom-0 p-1.5 bg-gradient-to-t from-slate-950/80 via-slate-950/40 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between text-white z-10">
                      <span className="text-[10px] font-medium truncate max-w-[65%] text-slate-200">
                        {file.file.name}
                      </span>
                      <div className="flex items-center gap-1">
                        {isFinished && (
                          <button
                            type="button"
                            title="保存单张"
                            onClick={(e) => {
                              e.stopPropagation();
                              if (status?.result) {
                                downloadBlob(status.result, file.file.name.replace(/\.[^.]+$/, ".png"));
                              }
                            }}
                            className="p-1 hover:bg-white/20 rounded transition"
                          >
                            <Icon icon="carbon:download" className="w-3.5 h-3.5" />
                          </button>
                        )}
                        {!isProcessing && (
                          <button
                            type="button"
                            title="移除此页"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeFile(file.id);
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
            })}
          </div>
        )}
        {importNotice && (
          <div role="status" className="mt-3 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
            {importNotice}
          </div>
        )}
      </div>
    </div>
  );
};

export default ImageHandlingArea;
