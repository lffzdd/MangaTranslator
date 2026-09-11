import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { downloadBlob } from "@/utils/exportUtils";
import { CompareStage } from "./CompareStage";

interface CompareModalProps {
  originalFile: File | Blob | null;
  resultBlob: Blob | null;
  fileName: string;
  onClose: () => void;
  onPrev?: () => void;
  onNext?: () => void;
  hasPrev?: boolean;
  hasNext?: boolean;
  onFallbackLoadOriginal?: () => Promise<Blob | null>;
}

type ViewMode = "split" | "translated" | "original";

export const CompareModal: React.FC<CompareModalProps> = ({
  originalFile,
  resultBlob,
  fileName,
  onClose,
  onPrev,
  onNext,
  hasPrev = false,
  hasNext = false,
  onFallbackLoadOriginal,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>(resultBlob ? "split" : "original");
  const [isSpacePressed, setIsSpacePressed] = useState(false);

  // Keyboard navigation & hold Space to toggle original
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft" && hasPrev && onPrev) {
        onPrev();
      } else if (e.key === "ArrowRight" && hasNext && onNext) {
        onNext();
      } else if (e.code === "Space" && !e.repeat) {
        e.preventDefault();
        setIsSpacePressed(true);
      } else if (e.key === "1") {
        setViewMode("split");
      } else if (e.key === "2") {
        setViewMode("translated");
      } else if (e.key === "3") {
        setViewMode("original");
      }
    };

    const handleKeyUp = (e: KeyboardEvent) => {
      if (e.code === "Space") {
        e.preventDefault();
        setIsSpacePressed(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [onClose, onPrev, onNext, hasPrev, hasNext]);

  // Holding Space in single view flips to opposite mode
  const effectiveMode = isSpacePressed
    ? viewMode === "original"
      ? "translated"
      : "original"
    : viewMode;

  return (
    <div
      className="fixed inset-0 z-50 bg-slate-950/90 backdrop-blur-md flex flex-col select-none"
      onClick={onClose}
    >
      {/* Top Bar */}
      <div
        className="h-14 px-6 border-b border-slate-800 bg-slate-900/80 flex items-center justify-between text-slate-200 shrink-0"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-3">
          <span className="font-semibold text-sm text-white max-w-sm truncate">
            {fileName}
          </span>
          <span className="text-xs text-slate-400 bg-slate-800 px-2 py-0.5 rounded">
            {resultBlob ? "已完成汉化" : "等待处理"}
          </span>
        </div>

        {/* View Mode Segmented Control */}
        {resultBlob && (
          <div className="flex items-center bg-slate-800/90 p-0.5 rounded-lg border border-slate-700 text-xs">
            <button
              type="button"
              onClick={() => setViewMode("split")}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-medium ${
                viewMode === "split"
                  ? "bg-slate-700 text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Icon icon="carbon:split-screen" className="w-3.5 h-3.5" />
              并排对比 [1]
            </button>
            <button
              type="button"
              onClick={() => setViewMode("translated")}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-medium ${
                viewMode === "translated"
                  ? "bg-slate-700 text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Icon icon="carbon:checkmark-outline" className="w-3.5 h-3.5" />
              汉化成品 [2]
            </button>
            <button
              type="button"
              onClick={() => setViewMode("original")}
              className={`flex items-center gap-1.5 px-3 py-1 rounded-md transition font-medium ${
                viewMode === "original"
                  ? "bg-slate-700 text-white shadow-sm"
                  : "text-slate-400 hover:text-slate-200"
              }`}
            >
              <Icon icon="carbon:image" className="w-3.5 h-3.5" />
              原始生肉 [3]
            </button>
          </div>
        )}

        {/* Actions */}
        <div className="flex items-center gap-2">
          {resultBlob && (
            <button
              type="button"
              onClick={() => downloadBlob(resultBlob, fileName)}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-indigo-600 hover:bg-indigo-500 rounded-lg transition"
            >
              <Icon icon="carbon:download" className="w-3.5 h-3.5" />
              保存当前页
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition"
            title="关闭 (Esc)"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Preview Stage */}
      <div
        className="flex-1 overflow-hidden relative flex items-center justify-center p-6"
        onClick={(e) => e.stopPropagation()}
      >
        {hasPrev && onPrev && (
          <button
            type="button"
            onClick={onPrev}
            className="absolute left-4 top-1/2 -translate-y-1/2 z-20 p-3 text-slate-400 hover:text-white bg-slate-900/60 hover:bg-slate-800 rounded-full border border-slate-700/50 backdrop-blur transition shadow-xl"
            title="上一页 (←)"
          >
            <Icon icon="carbon:chevron-left" className="w-6 h-6" />
          </button>
        )}
        {hasNext && onNext && (
          <button
            type="button"
            onClick={onNext}
            className="absolute right-4 top-1/2 -translate-y-1/2 z-20 p-3 text-slate-400 hover:text-white bg-slate-900/60 hover:bg-slate-800 rounded-full border border-slate-700/50 backdrop-blur transition shadow-xl"
            title="下一页 (→)"
          >
            <Icon icon="carbon:chevron-right" className="w-6 h-6" />
          </button>
        )}

        <CompareStage
          effectiveMode={effectiveMode}
          originalFile={originalFile}
          resultBlob={resultBlob}
          onFallbackLoadOriginal={onFallbackLoadOriginal}
        />
      </div>

      {/* Footer shortcut tips */}
      <div className="h-9 px-6 bg-slate-900/90 border-t border-slate-800 flex items-center justify-center text-slate-400 text-[11px] gap-6 shrink-0">
        <span>按键翻页: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">←</kbd> <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">→</kbd></span>
        {resultBlob && <span>单图模式下按住 <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Space</kbd> 极速对比原图</span>}
        <span>切换视图: <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">1</kbd> / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">2</kbd> / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">3</kbd></span>
        <span>退出: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Esc</kbd></span>
      </div>
    </div>
  );
};

export default CompareModal;
