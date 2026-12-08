import React, { useState, useEffect, useRef } from "react";
import { Icon } from "@iconify/react";
import { getBlobUrl, retryBlobUrl } from "@/utils/blobUrlCache";
import type { ZoomPanState } from "@/hooks/useImageZoomPan";

interface CompareStageProps {
  effectiveMode: "split" | "translated" | "original";
  originalFile: Blob | File | null;
  resultBlob: Blob | null;
  onFallbackLoadOriginal?: () => Promise<Blob | null>;
  isTranslating?: boolean;
  isLoadingResult?: boolean;
  zoomPan?: ZoomPanState;
}

export const CompareStage: React.FC<CompareStageProps> = ({
  effectiveMode,
  originalFile,
  resultBlob,
  onFallbackLoadOriginal,
  isTranslating = false,
  isLoadingResult = false,
  zoomPan,
}) => {
  const [activeOriginal, setActiveOriginal] = useState<Blob | File | null>(originalFile);
  const [originalUrl, setOriginalUrl] = useState<string | null>(() => getBlobUrl(originalFile));
  const [resultUrl, setResultUrl] = useState<string | null>(() => getBlobUrl(resultBlob));
  const [originalErr, setOriginalErr] = useState(false);
  const [resultErr, setResultErr] = useState(false);

  const retryOriginalCountRef = useRef(0);
  const isRetryingOriginalRef = useRef(false);
  const retryResultCountRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    retryOriginalCountRef.current = 0;
    setActiveOriginal(originalFile);
    const url = getBlobUrl(originalFile);
    setOriginalUrl(url);
    setOriginalErr(false);

    // If original URL cannot be generated, try fallback load immediately
    if (!url && onFallbackLoadOriginal) {
      void onFallbackLoadOriginal().then((recovered) => {
        if (cancelled) return;
        if (recovered && recovered.size > 0) {
          setActiveOriginal(recovered);
          setOriginalUrl(getBlobUrl(recovered));
        }
      });
    }
    return () => {
      cancelled = true;
    };
  }, [originalFile, onFallbackLoadOriginal]);

  useEffect(() => {
    retryResultCountRef.current = 0;
    setResultUrl(getBlobUrl(resultBlob));
    setResultErr(false);
  }, [resultBlob]);

  const handleRetryOriginal = async () => {
    if (isRetryingOriginalRef.current || retryOriginalCountRef.current >= 2) {
      setOriginalErr(true);
      return;
    }
    isRetryingOriginalRef.current = true;
    retryOriginalCountRef.current += 1;

    try {
      if (onFallbackLoadOriginal) {
        const recovered = await onFallbackLoadOriginal();
        if (recovered && recovered.size > 0) {
          setActiveOriginal(recovered);
          setOriginalUrl(getBlobUrl(recovered));
          setOriginalErr(false);
          return;
        }
      }
      if (activeOriginal && activeOriginal.size > 0) {
        const retried = retryBlobUrl(activeOriginal);
        if (retried) {
          setOriginalUrl(retried);
          setOriginalErr(false);
          return;
        }
      }
      setOriginalErr(true);
    } finally {
      isRetryingOriginalRef.current = false;
    }
  };

  const handleRetryResult = () => {
    if (retryResultCountRef.current >= 2) {
      setResultErr(true);
      return;
    }
    retryResultCountRef.current += 1;
    if (resultBlob && resultBlob.size > 0) {
      const retried = retryBlobUrl(resultBlob);
      if (retried) {
        setResultUrl(retried);
        setResultErr(false);
        return;
      }
    }
    setResultErr(true);
  };

  const interactiveHandlers = zoomPan
    ? {
        onWheel: zoomPan.handleWheel,
        onDoubleClick: zoomPan.handleDoubleClick,
        onPointerDown: zoomPan.handlePointerDown,
        onPointerMove: zoomPan.handlePointerMove,
        onPointerUp: zoomPan.handlePointerUp,
        onPointerCancel: zoomPan.handlePointerUp,
      }
    : {};
  const zoomCursor = zoomPan?.stageCursorClass || "";
  const zoomStyle = zoomPan?.imageStyle;

  if (effectiveMode === "split") {
    return (
      <div className="h-full w-full flex items-center justify-center gap-4 max-w-6xl">
        {/* Left: Original Raw */}
        <div
          {...interactiveHandlers}
          className={`h-full flex-1 flex flex-col items-center justify-center bg-slate-900/50 rounded-xl border border-slate-800/80 p-3 relative overflow-hidden ${zoomCursor}`}
        >
          <span className="absolute top-3 left-3 bg-slate-800/80 text-slate-300 text-[10px] font-mono px-2 py-0.5 rounded border border-slate-700/50 z-10 pointer-events-none">
            RAW 原始原图
          </span>
          {originalUrl && !originalErr ? (
            <img
              src={originalUrl}
              alt="RAW 原始原图"
              draggable={false}
              style={zoomStyle}
              onError={() => void handleRetryOriginal()}
              className="w-full h-full object-contain rounded shadow-lg select-none"
            />
          ) : (
            <div className="flex flex-col items-center text-slate-400 text-xs gap-2">
              <Icon icon="carbon:warning" className="w-6 h-6 text-amber-400" />
              <span>原图加载失败或无数据</span>
              <button
                type="button"
                onClick={() => void handleRetryOriginal()}
                className="px-2.5 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded border border-slate-600 text-xs font-medium transition"
              >
                重试加载原图
              </button>
            </div>
          )}
        </div>

        {/* Right: Translated */}
        <div
          {...interactiveHandlers}
          className={`h-full flex-1 flex flex-col items-center justify-center bg-slate-900/50 rounded-xl border border-slate-800/80 p-3 relative overflow-hidden ${zoomCursor}`}
        >
          <span className="absolute top-3 left-3 bg-indigo-950/80 text-indigo-300 text-[10px] font-mono px-2 py-0.5 rounded border border-indigo-700/50 z-10 pointer-events-none">
            TRANSLATED 汉化成品
          </span>
          {resultUrl && !resultErr ? (
            <img
              src={resultUrl}
              alt="TRANSLATED 汉化成品"
              draggable={false}
              style={zoomStyle}
              onError={handleRetryResult}
              className="w-full h-full object-contain rounded shadow-lg select-none"
            />
          ) : isTranslating ? (
            <div className="flex flex-col items-center text-indigo-400 text-xs gap-3 p-4 text-center">
              <Icon icon="carbon:circle-dash" className="w-8 h-8 animate-spin text-indigo-500" />
              <span className="font-medium text-slate-200">正在翻译当前页面...</span>
              <span className="text-[11px] text-slate-500">文字识别、涂抹擦除与嵌字翻译中</span>
            </div>
          ) : isLoadingResult ? (
            <div className="flex flex-col items-center text-indigo-400 text-xs gap-3 p-4 text-center">
              <Icon icon="carbon:circle-dash" className="w-8 h-8 animate-spin text-indigo-500" />
              <span className="font-medium text-slate-200">正在读取已保存的汉化结果...</span>
            </div>
          ) : (
            <div className="text-slate-500 text-xs">暂无汉化结果</div>
          )}
        </div>
      </div>
    );
  }

  // Single View Mode (Translated or Original)
  const isTranslated = effectiveMode === "translated";
  const singleUrl = isTranslated ? (resultUrl || originalUrl) : originalUrl;
  const singleErr = isTranslated ? (resultUrl ? resultErr : originalErr) : originalErr;

  return (
    <div
      {...interactiveHandlers}
      className={`h-full w-full flex items-center justify-center relative overflow-hidden ${zoomCursor}`}
    >
      <span className="absolute top-3 left-6 bg-slate-900/80 text-slate-300 text-xs font-mono px-3 py-1 rounded-full border border-slate-700 z-10 pointer-events-none">
        {effectiveMode === "translated"
          ? "汉化成品（按住空格闪切原图）"
          : resultUrl
          ? "原始生肉（按住空格闪切汉化）"
          : "原始生肉（尚未翻译）"}
      </span>
      {singleUrl && !singleErr ? (
        <img
          src={singleUrl}
          alt={effectiveMode}
          draggable={false}
          style={zoomStyle}
          onError={effectiveMode === "translated" ? handleRetryResult : () => void handleRetryOriginal()}
          className="w-full h-full object-contain rounded-lg shadow-2xl select-none"
        />
      ) : isTranslated && isTranslating ? (
        <div className="flex flex-col items-center text-indigo-400 text-xs gap-3 p-6 text-center">
          <Icon icon="carbon:circle-dash" className="w-10 h-10 animate-spin text-indigo-500" />
          <span className="font-medium text-slate-200 text-sm">正在翻译当前页面...</span>
          <span className="text-xs text-slate-500">文字识别、涂抹擦除与嵌字翻译中</span>
        </div>
      ) : isTranslated && isLoadingResult ? (
        <div className="flex flex-col items-center text-indigo-400 text-xs gap-3 p-6 text-center">
          <Icon icon="carbon:circle-dash" className="w-10 h-10 animate-spin text-indigo-500" />
          <span className="font-medium text-slate-200 text-sm">正在读取已保存的汉化结果...</span>
        </div>
      ) : (
        <div className="flex flex-col items-center text-slate-400 text-xs gap-2">
          <Icon icon="carbon:warning" className="w-7 h-7 text-amber-400" />
          <span>图片加载失败</span>
          <button
            type="button"
            onClick={effectiveMode === "translated" ? handleRetryResult : () => void handleRetryOriginal()}
            className="px-3 py-1.5 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded-lg border border-slate-600 text-xs font-semibold transition"
          >
            点击重试
          </button>
        </div>
      )}
    </div>
  );
};

export default CompareStage;
