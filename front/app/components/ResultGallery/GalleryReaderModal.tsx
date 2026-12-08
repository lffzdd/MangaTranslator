import React, { useState, useEffect, useCallback } from "react";
import { Icon } from "@iconify/react";
import type { ArchivedPage } from "./types";
import { getBlobUrl } from "@/utils/blobUrlCache";
import { downloadBlob } from "@/utils/exportUtils";
import { loadProjectPageOriginalBlobDB, loadProjectPageResultBlobDB } from "@/utils/indexedDb";
import { useImageZoomPan } from "@/hooks/useImageZoomPan";

interface GalleryReaderModalProps {
  bookTitle: string;
  pages: ArchivedPage[];
  initialIndex?: number;
  onClose: () => void;
}

export const GalleryReaderModal: React.FC<GalleryReaderModalProps> = ({
  bookTitle,
  pages,
  initialIndex = 0,
  onClose,
}) => {
  const [currentIndex, setCurrentIndex] = useState(initialIndex);
  const [showOriginal, setShowOriginal] = useState(false);
  const [hydratedResult, setHydratedResult] = useState<Blob | null>(null);
  const [hydratedOriginal, setHydratedOriginal] = useState<Blob | null>(null);

  const currentPage = pages[currentIndex];
  const zoomPan = useImageZoomPan(currentPage?.id ?? currentIndex);
  const hasOriginal = Boolean(hydratedOriginal && hydratedOriginal.size > 0);

  const translatedUrl = hydratedResult ? getBlobUrl(hydratedResult) : (currentPage?.resultThumbnail ? getBlobUrl(currentPage.resultThumbnail) : null);
  const originalUrl = hasOriginal ? getBlobUrl(hydratedOriginal!) : null;

  const currentUrl = showOriginal && originalUrl ? originalUrl : translatedUrl;

  useEffect(() => {
    let cancelled = false;
    setShowOriginal(false);
    const page = pages[currentIndex];
    setHydratedResult(page?.resultBlob || page?.resultThumbnail || null);
    setHydratedOriginal(page?.originalBlob || null);
    if (!page?.id) return;
    void Promise.all([
      page.resultBlob && page.resultBlob.size > 0
        ? Promise.resolve(page.resultBlob)
        : loadProjectPageResultBlobDB(page.id),
      page.originalBlob && page.originalBlob.size > 0
        ? Promise.resolve(page.originalBlob)
        : loadProjectPageOriginalBlobDB(page.id),
    ]).then(([result, original]) => {
      if (cancelled) return;
      if (result && result.size > 0) setHydratedResult(result);
      if (original && original.size > 0) setHydratedOriginal(original);
    });
    return () => {
      cancelled = true;
    };
  }, [pages, currentIndex]);

  const handlePrev = useCallback(() => {
    setCurrentIndex((prev) => (prev > 0 ? prev - 1 : pages.length - 1));
  }, [pages.length]);

  const handleNext = useCallback(() => {
    setCurrentIndex((prev) => (prev < pages.length - 1 ? prev + 1 : 0));
  }, [pages.length]);

  // Keyboard navigation & flash toggle
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        onClose();
      } else if (e.key === "ArrowLeft") {
        handlePrev();
      } else if (e.key === "ArrowRight") {
        handleNext();
      } else if (e.code === "Space" && !e.repeat && hasOriginal) {
        e.preventDefault();
        setShowOriginal(true);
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
        setShowOriginal(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("keyup", handleKeyUp);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("keyup", handleKeyUp);
    };
  }, [handlePrev, handleNext, onClose, hasOriginal, zoomPan.zoomIn, zoomPan.zoomOut, zoomPan.resetZoom]);

  if (!currentPage) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`审阅阅读器：${bookTitle}`}
      className="fixed inset-0 z-50 bg-slate-950/95 backdrop-blur-md flex flex-col select-none animate-in fade-in duration-150"
    >
      {/* Top Navbar */}
      <div className="h-13 px-5 border-b border-slate-800/80 bg-slate-900/90 flex items-center justify-between text-slate-200 shrink-0">
        <div className="flex items-center gap-3 min-w-0">
          <span className="font-bold text-sm text-white truncate max-w-sm" title={bookTitle}>
            {bookTitle}
          </span>
          <span className="px-2.5 py-0.5 rounded-full bg-slate-800 text-slate-300 font-mono text-xs font-semibold">
            {currentIndex + 1} / {pages.length} 页
          </span>
          <span className="text-xs text-slate-400 truncate max-w-xs hidden sm:inline">
            {currentPage.name}
          </span>
        </div>

        {/* Center Control / QA Tip */}
        <div className="hidden md:flex items-center gap-2">
          {hasOriginal ? (
            <button
              type="button"
              onMouseDown={() => setShowOriginal(true)}
              onMouseUp={() => setShowOriginal(false)}
              onMouseLeave={() => setShowOriginal(false)}
              className={`px-3 py-1 rounded-lg text-xs font-medium border transition flex items-center gap-1.5 ${
                showOriginal
                  ? "bg-amber-500/20 border-amber-500 text-amber-300"
                  : "bg-slate-800/60 border-slate-700 text-slate-300 hover:bg-slate-800"
              }`}
            >
              <Icon icon="carbon:compare" className="w-3.5 h-3.5" />
              <span>{showOriginal ? "松开看译文" : "长按或空格闪切生肉"}</span>
            </button>
          ) : (
            <span className="text-[11px] text-slate-500">（该页未归档原始底图）</span>
          )}
        </div>

        {/* Right Actions */}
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

          <button
            type="button"
            disabled={!hydratedResult}
            onClick={() => hydratedResult && downloadBlob(hydratedResult, currentPage.name)}
            className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 disabled:cursor-not-allowed text-white text-xs font-semibold transition"
          >
            <Icon icon="carbon:download" className="w-3.5 h-3.5" />
            保存当前页
          </button>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 rounded-lg text-slate-400 hover:text-white hover:bg-slate-800 transition"
            title="关闭 (ESC)"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>
      </div>

      {/* Main Reader Stage */}
      <div
        onWheel={zoomPan.handleWheel}
        onDoubleClick={zoomPan.handleDoubleClick}
        onPointerDown={zoomPan.handlePointerDown}
        onPointerMove={zoomPan.handlePointerMove}
        onPointerUp={zoomPan.handlePointerUp}
        onPointerCancel={zoomPan.handlePointerUp}
        className={`flex-1 relative flex items-center justify-center p-4 overflow-hidden ${zoomPan.stageCursorClass}`}
      >
        {/* Navigation Arrows */}
        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={handlePrev}
          className="absolute left-4 top-1/2 -translate-y-1/2 z-20 p-3.5 rounded-full bg-slate-900/60 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-700/60 backdrop-blur transition shadow-xl"
          title="上一页 (←)"
        >
          <Icon icon="carbon:chevron-left" className="w-6 h-6" />
        </button>

        <button
          type="button"
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onClick={handleNext}
          className="absolute right-4 top-1/2 -translate-y-1/2 z-20 p-3.5 rounded-full bg-slate-900/60 hover:bg-slate-800 text-slate-400 hover:text-white border border-slate-700/60 backdrop-blur transition shadow-xl"
          title="下一页 (→)"
        >
          <Icon icon="carbon:chevron-right" className="w-6 h-6" />
        </button>

        {/* Image Display */}
        {currentUrl ? (
          <img
            src={currentUrl}
            alt={currentPage.name}
            draggable={false}
            style={zoomPan.imageStyle}
            className="max-h-full max-w-full object-contain rounded shadow-2xl select-none"
          />
        ) : (
          <div className="flex flex-col items-center gap-2.5 text-slate-400 text-xs">
            <Icon icon="carbon:circle-dash" className="w-7 h-7 animate-spin text-indigo-400" />
            <span>正在读取高清页面...</span>
          </div>
        )}

        {/* Status Indicator Tag */}
        <div className="absolute bottom-4 left-1/2 -translate-x-1/2 z-20 pointer-events-none">
          <span
            className={`px-3 py-1 rounded-full text-xs font-bold tracking-wide backdrop-blur-md border shadow-lg ${
              showOriginal
                ? "bg-amber-500/90 text-white border-amber-400"
                : "bg-slate-900/80 text-emerald-400 border-slate-700"
            }`}
          >
            {showOriginal ? "🔍 正在审阅生肉原图" : "✨ 汉化完成熟肉"}
          </span>
        </div>
      </div>

      {/* Footer shortcut tips */}
      <div className="h-9 px-6 bg-slate-900/90 border-t border-slate-800 flex items-center justify-center text-slate-400 text-[11px] gap-5 shrink-0 flex-wrap">
        <span>按键翻页: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">←</kbd> <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">→</kbd></span>
        <span>缩放看字: 滚轮 / 双击 / <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">+</kbd><kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">-</kbd> · <kbd className="font-mono bg-slate-800 text-slate-300 px-1 py-0.5 rounded border border-slate-700">0</kbd> 复位</span>
        {hasOriginal && <span>按住 <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Space</kbd> 闪切生肉原图</span>}
        <span>退出: <kbd className="font-mono bg-slate-800 text-slate-300 px-1.5 py-0.5 rounded border border-slate-700">Esc</kbd></span>
      </div>
    </div>
  );
};
export default GalleryReaderModal;
