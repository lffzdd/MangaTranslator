import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { getBlobUrl, retryBlobUrl } from "@/utils/blobUrlCache";

interface CompareStageProps {
  effectiveMode: "split" | "translated" | "original";
  originalFile: Blob | File | null;
  resultBlob: Blob | null;
  onFallbackLoadOriginal?: () => Promise<Blob | null>;
}

export const CompareStage: React.FC<CompareStageProps> = ({
  effectiveMode,
  originalFile,
  resultBlob,
  onFallbackLoadOriginal,
}) => {
  const [activeOriginal, setActiveOriginal] = useState<Blob | File | null>(originalFile);
  const [originalUrl, setOriginalUrl] = useState<string | null>(() => getBlobUrl(originalFile));
  const [resultUrl, setResultUrl] = useState<string | null>(() => getBlobUrl(resultBlob));
  const [originalErr, setOriginalErr] = useState(false);
  const [resultErr, setResultErr] = useState(false);

  useEffect(() => {
    setActiveOriginal(originalFile);
    setOriginalUrl(getBlobUrl(originalFile));
    setOriginalErr(false);
  }, [originalFile]);

  useEffect(() => {
    setResultUrl(getBlobUrl(resultBlob));
    setResultErr(false);
  }, [resultBlob]);

  const handleRetryOriginal = async () => {
    setOriginalErr(false);
    const retried = retryBlobUrl(activeOriginal);
    if (retried) {
      setOriginalUrl(retried);
      return;
    }
    if (onFallbackLoadOriginal) {
      const recovered = await onFallbackLoadOriginal();
      if (recovered) {
        setActiveOriginal(recovered);
        setOriginalUrl(getBlobUrl(recovered));
        return;
      }
    }
    setOriginalErr(true);
  };

  const handleRetryResult = () => {
    setResultErr(false);
    const retried = retryBlobUrl(resultBlob);
    if (retried) setResultUrl(retried);
    else setResultErr(true);
  };

  if (effectiveMode === "split") {
    return (
      <div className="h-full w-full flex items-center justify-center gap-4 max-w-6xl">
        {/* Left: Original Raw */}
        <div className="h-full flex-1 flex flex-col items-center justify-center bg-slate-900/50 rounded-xl border border-slate-800/80 p-3 relative overflow-hidden">
          <span className="absolute top-3 left-3 bg-slate-800/80 text-slate-300 text-[10px] font-mono px-2 py-0.5 rounded border border-slate-700/50 z-10">
            RAW 原始原图
          </span>
          {originalUrl && !originalErr ? (
            <img
              src={originalUrl}
              alt="RAW 原始原图"
              onError={() => void handleRetryOriginal()}
              className="max-h-full max-w-full object-contain rounded shadow-lg"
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
        <div className="h-full flex-1 flex flex-col items-center justify-center bg-slate-900/50 rounded-xl border border-slate-800/80 p-3 relative overflow-hidden">
          <span className="absolute top-3 left-3 bg-indigo-950/80 text-indigo-300 text-[10px] font-mono px-2 py-0.5 rounded border border-indigo-700/50 z-10">
            TRANSLATED 汉化成品
          </span>
          {resultUrl && !resultErr ? (
            <img
              src={resultUrl}
              alt="TRANSLATED 汉化成品"
              onError={handleRetryResult}
              className="max-h-full max-w-full object-contain rounded shadow-lg"
            />
          ) : (
            <div className="text-slate-500 text-xs">暂无汉化结果</div>
          )}
        </div>
      </div>
    );
  }

  // Single View Mode (Translated or Original)
  const singleUrl = effectiveMode === "translated" ? (resultUrl || originalUrl) : originalUrl;
  const singleErr = effectiveMode === "translated" ? resultErr : originalErr;

  return (
    <div className="h-full w-full flex items-center justify-center relative">
      <span className="absolute top-3 left-6 bg-slate-900/80 text-slate-300 text-xs font-mono px-3 py-1 rounded-full border border-slate-700 z-10">
        {effectiveMode === "translated" ? "汉化成品（按住空格闪切原图）" : "原始生肉（按住空格闪切汉化）"}
      </span>
      {singleUrl && !singleErr ? (
        <img
          src={singleUrl}
          alt={effectiveMode}
          onError={effectiveMode === "translated" ? handleRetryResult : () => void handleRetryOriginal()}
          className="max-h-full max-w-full object-contain rounded-lg shadow-2xl"
        />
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
