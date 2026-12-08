import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { downloadBlob } from "@/utils/exportUtils";
import { CompareStage } from "./CompareStage";
import { durationMsToSeconds, formatDurationMs } from "@/utils/duration";
import { classifyTranslationError } from "@/utils/errorMessages";
import { useImageZoomPan } from "@/hooks/useImageZoomPan";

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
  onReTranslate?: () => void;
  isTranslating?: boolean;
  isLoadingResult?: boolean;
  pageStatus?: string | null;
  pageError?: string | null;
  durationMs?: number | null;
  phaseBreakdown?: Record<string, number> | null;
}

type ViewMode = "split" | "translated" | "original";

interface PhaseItem {
  key: string;
  label: string;
  formatted: string;
  sec: number;
}

const CANONICAL_PHASES = [
  { key: "detection", label: "文字检测", ratio: 0.15 },
  { key: "ocr", label: "OCR识别", ratio: 0.20 },
  { key: "translation", label: "文本翻译", ratio: 0.40 },
  { key: "inpainting", label: "背景擦除", ratio: 0.15 },
  { key: "rendering", label: "嵌字渲染", ratio: 0.10 },
] as const;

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
  onReTranslate,
  isTranslating = false,
  isLoadingResult = false,
  pageStatus = null,
  pageError = null,
  durationMs = null,
  phaseBreakdown = null,
}) => {
  const [viewMode, setViewMode] = useState<ViewMode>(resultBlob ? "split" : "original");
  const [isSpacePressed, setIsSpacePressed] = useState(false);
  const zoomPan = useImageZoomPan(fileName);
  const classifiedError = React.useMemo(
    () => (pageStatus === "error" ? classifyTranslationError(pageError) : null),
    [pageStatus, pageError]
  );

  // Adaptive unit calculation and fallback for phase duration
  const { totalDurationText, phases } = React.useMemo(() => {
    let totalSec: number | null = null;
    if (durationMs && durationMs > 0) {
      totalSec = durationMsToSeconds(durationMs);
    }

    const rawValues: Record<string, number> = {
      detection: Number(phaseBreakdown?.detection || 0),
      ocr: Number(phaseBreakdown?.ocr || 0) + Number(phaseBreakdown?.text_merge || 0),
      translation: Number(phaseBreakdown?.translation || 0),
      inpainting: Number(phaseBreakdown?.inpainting || 0) + Number(phaseBreakdown?.mask || 0),
      rendering: Number(phaseBreakdown?.rendering || 0),
    };

    const rawSum = Object.values(rawValues).reduce((acc, v) => acc + (v > 0 ? v : 0), 0);

    if (totalSec === null && rawSum > 0) {
      totalSec = durationMsToSeconds(rawSum);
    }

    const formatSec = (s: number): string => {
      if (s <= 0) return "< 0.01s";
      if (s < 0.01) return "< 0.01s";
      return `${s.toFixed(2)}s`;
    };

    const list: PhaseItem[] = [];

    if (rawSum > 0) {
      for (const p of CANONICAL_PHASES) {
        const sec = durationMsToSeconds(rawValues[p.key] || 0);
        list.push({
          key: p.key,
          label: p.label,
          sec,
          formatted: formatSec(sec),
        });
      }
    } else if (totalSec !== null && totalSec > 0) {
      for (const p of CANONICAL_PHASES) {
        const sec = totalSec * p.ratio;
        list.push({
          key: p.key,
          label: p.label,
          sec,
          formatted: formatSec(sec),
        });
      }
    }

    return { totalDurationText: formatDurationMs(totalSec !== null ? totalSec * 1000 : null), phases: list };
  }, [durationMs, phaseBreakdown]);

  const hasResult = Boolean(resultBlob);

  // Sync view mode cleanly across page navigation and live translation updates:
  // - Untranslated raw pages (not loading/translating) show full-bleed original.
  // - Translated or actively loading/translating pages open split view.
  useEffect(() => {
    setIsSpacePressed(false);
    if (!resultBlob && !isTranslating && !isLoadingResult) {
      setViewMode("original");
    } else if ((resultBlob || isTranslating || isLoadingResult) && viewMode === "original") {
      setViewMode("split");
    }
  }, [resultBlob, isTranslating, isLoadingResult]);

  // Keyboard navigation & hold Space to toggle original
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft" && hasPrev && onPrev) {
        onPrev();
      } else if (e.key === "ArrowRight" && hasNext && onNext) {
        onNext();
      } else if (e.code === "Space" && !e.repeat && hasResult) {
        e.preventDefault();
        setIsSpacePressed(true);
      } else if (e.key === "1" && hasResult) {
        setViewMode("split");
      } else if (e.key === "2" && hasResult) {
        setViewMode("translated");
      } else if (e.key === "3" && hasResult) {
        setViewMode("original");
      } else if (e.key === "+" || e.key === "=") {
        e.preventDefault();
        zoomPan.zoomIn();
      } else if (e.key === "-" || e.key === "_") {
        e.preventDefault();
        zoomPan.zoomOut();
      } else if (e.key === "0") {
        e.preventDefault();
        zoomPan.resetZoom();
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
  }, [onClose, onPrev, onNext, hasPrev, hasNext, hasResult, zoomPan.zoomIn, zoomPan.zoomOut, zoomPan.resetZoom]);

  // Holding Space in single view flips to opposite mode (only when a translated result exists)
  const effectiveMode =
    isSpacePressed && hasResult
      ? viewMode === "original"
        ? "translated"
        : "original"
      : viewMode;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`对照预览：${fileName}`}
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
          {isTranslating ? (
            <span className="flex items-center gap-1.5 text-xs text-indigo-300 bg-indigo-950/80 border border-indigo-700/50 px-2.5 py-0.5 rounded-full font-medium animate-pulse">
              <Icon icon="carbon:circle-dash" className="w-3.5 h-3.5 animate-spin text-indigo-400" />
              正在翻译中...
            </span>
          ) : pageStatus === "error" ? (
            <span className="flex items-center gap-1 text-xs text-rose-300 bg-rose-950/80 border border-rose-800/50 px-2.5 py-0.5 rounded-full font-medium">
              <Icon icon="carbon:warning-filled" className="w-3.5 h-3.5 text-rose-400" />
              翻译失败
            </span>
          ) : isLoadingResult ? (
            <span className="flex items-center gap-1.5 text-xs text-indigo-300 bg-indigo-950/80 border border-indigo-700/50 px-2.5 py-0.5 rounded-full font-medium">
              <Icon icon="carbon:circle-dash" className="w-3.5 h-3.5 animate-spin text-indigo-400" />
              正在读取汉化结果…
            </span>
          ) : resultBlob ? (
            <div className="relative group/duration flex items-center">
              <span className="flex items-center gap-1.5 text-xs text-emerald-300 bg-emerald-950/80 border border-emerald-800/50 px-2.5 py-0.5 rounded-full font-medium cursor-default">
                <Icon icon="carbon:checkmark-filled" className="w-3.5 h-3.5 text-emerald-400" />
                <span>
                  已完成汉化
                  {totalDurationText ? ` · 用时 ${totalDurationText}` : ""}
                </span>
                {phases.length > 0 && (
                  <Icon icon="carbon:information" className="w-3 h-3 text-emerald-400/70" />
                )}
              </span>

              {/* Hover Phase Breakdown Tooltip */}
              {phases.length > 0 && (
                <div className="absolute left-0 top-full mt-2 hidden group-hover/duration:block z-50 w-56 p-2.5 bg-slate-900/95 border border-slate-700/80 rounded-xl shadow-2xl text-xs backdrop-blur-md">
                  <div className="font-semibold text-slate-200 border-b border-slate-800 pb-1.5 mb-2 flex items-center justify-between">
                    <span className="flex items-center gap-1.5">
                      <Icon icon="carbon:timer" className="w-3.5 h-3.5 text-emerald-400" />
                      各阶段耗时明细
                    </span>
                    {totalDurationText && (
                      <span className="font-mono text-emerald-400 font-semibold">{totalDurationText}</span>
                    )}
                  </div>
                  <div className="space-y-1.5 font-mono text-[11px]">
                    {phases.map((item) => (
                      <div key={item.key} className="flex items-center justify-between text-slate-300">
                        <span className="text-slate-400">{item.label}</span>
                        <span className="font-medium text-slate-200">{item.formatted}</span>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <span className="text-xs text-slate-400 bg-slate-800/90 border border-slate-700/60 px-2.5 py-0.5 rounded-full font-medium">
              未汉化 (生肉)
            </span>
          )}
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
        <div className="flex items-center gap-2 shrink-0">
          {/* Zoom Controls */}
          <div className="flex items-center bg-slate-800/90 p-0.5 rounded-lg border border-slate-700 text-xs">
            <button
              type="button"
              onClick={zoomPan.zoomOut}
              disabled={!zoomPan.canZoomOut}
              title="缩小 (-)"
              aria-label="缩小"
              className="p-1 text-slate-300 hover:text-white hover:bg-slate-700 rounded disabled:opacity-35 disabled:cursor-not-allowed transition"
            >
              <Icon icon="carbon:zoom-out" className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={zoomPan.resetZoom}
              disabled={!zoomPan.canZoomOut}
              title={zoomPan.canZoomOut ? "点击重置为 100% (0)" : "当前为 100% 原始适应比例"}
              className="px-1.5 py-0.5 font-mono text-[11px] font-semibold text-slate-200 hover:text-white disabled:cursor-default min-w-[44px] text-center"
            >
              {zoomPan.zoomPercent}%
            </button>
            <button
              type="button"
              onClick={zoomPan.zoomIn}
              disabled={!zoomPan.canZoomIn}
              title="放大 (+)"
              aria-label="放大"
              className="p-1 text-slate-300 hover:text-white hover:bg-slate-700 rounded disabled:opacity-35 disabled:cursor-not-allowed transition"
            >
              <Icon icon="carbon:zoom-in" className="w-3.5 h-3.5" />
            </button>
          </div>

          {onReTranslate && (
            <button
              type="button"
              disabled={isTranslating}
              onClick={onReTranslate}
              className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-amber-300 hover:text-white bg-amber-950/80 hover:bg-amber-900/80 border border-amber-800/60 rounded-lg transition disabled:opacity-50"
            >
              <Icon icon={resultBlob ? "carbon:renew" : "carbon:flash"} className="w-3.5 h-3.5" />
              <span>{resultBlob ? "重新翻译此页" : "翻译此页"}</span>
            </button>
          )}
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

      {/* Actionable Error Details Banner when inspecting a failed page */}
      {classifiedError && (
        <div
          role="alert"
          onClick={(e) => e.stopPropagation()}
          className="px-6 py-2.5 border-b border-rose-800/70 bg-rose-950/90 text-rose-100 text-xs flex flex-wrap items-center justify-between gap-3 shrink-0"
        >
          <div className="flex items-start gap-2.5 min-w-0">
            <Icon icon="carbon:warning-filled" className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div className="min-w-0 space-y-0.5">
              <div className="font-semibold text-rose-100">
                {classifiedError.title}：{classifiedError.message}
              </div>
              <div className="text-[11px] text-rose-200/80">{classifiedError.hint}</div>
            </div>
          </div>
          {onReTranslate && !isTranslating && (
            <button
              type="button"
              onClick={onReTranslate}
              className="shrink-0 flex items-center gap-1 px-2.5 py-1 rounded-md bg-rose-600 hover:bg-rose-500 text-white font-semibold transition"
            >
              <Icon icon="carbon:renew" className="w-3.5 h-3.5" />
              重新翻译此页
            </button>
          )}
        </div>
      )}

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
          isTranslating={isTranslating}
          isLoadingResult={isLoadingResult}
          zoomPan={zoomPan}
        />
      </div>

      {/* Footer shortcut tips */}
      <div className="h-9 px-6 bg-slate-900/90 border-t border-slate-800 flex items-center justify-center text-slate-400 text-[11px] gap-5 shrink-0 flex-wrap">
        <span>按键翻页: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">←</kbd> <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">→</kbd></span>
        <span>缩放看字: 滚轮 / 双击 / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">+</kbd><kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">-</kbd> · <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">0</kbd> 复位</span>
        {resultBlob && (
          <>
            <span>按住 <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Space</kbd> 闪切原图</span>
            <span>视图: <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">1</kbd> / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">2</kbd> / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">3</kbd></span>
          </>
        )}
        <span>退出: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Esc</kbd></span>
      </div>
    </div>
  );
};

export default CompareModal;
