import React from "react";
import { Icon } from "@iconify/react";
import type { ImportProgress } from "@/utils/comicArchive";

interface ImportHUDProps {
  progress: ImportProgress | null;
}

export const ImportHUD: React.FC<ImportHUDProps> = ({ progress }) => {
  if (!progress) return null;

  const hasPercentage =
    typeof progress.current === "number" &&
    typeof progress.total === "number" &&
    progress.total > 0;

  const percent = hasPercentage
    ? Math.min(100, Math.round((progress.current! / progress.total!) * 100))
    : null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="正在导入漫画包"
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/40 backdrop-blur-xs p-4 select-none animate-fade-in"
    >
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200/90 p-6 max-w-md w-full flex flex-col items-center text-center">
        {/* Animated Icon */}
        <div className="w-14 h-14 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 mb-4 shadow-xs relative">
          <Icon
            icon="carbon:inventory-management"
            className="w-7 h-7 animate-pulse"
          />
          <div className="absolute -top-1 -right-1 w-3.5 h-3.5 rounded-full bg-indigo-600 border-2 border-white animate-ping" />
        </div>

        {/* Title */}
        <h3 className="text-base font-bold text-slate-900">
          正在解析与载入漫画文件
        </h3>

        {/* Dynamic Progress Message */}
        <p className="text-xs text-slate-600 mt-2 line-clamp-2 break-words leading-relaxed font-medium">
          {progress.message}
        </p>

        {/* Progress Bar */}
        <div className="w-full mt-4">
          <div className="flex items-center justify-between text-xs text-slate-500 font-mono mb-1.5">
            <span>处理进度</span>
            <span className="font-semibold text-slate-800">
              {percent !== null ? `${percent}%` : "解析中…"}
            </span>
          </div>
          <div className="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
            {percent !== null ? (
              <div
                className="h-full bg-indigo-600 rounded-full transition-all duration-200"
                style={{ width: `${percent}%` }}
              />
            ) : (
              <div className="h-full bg-indigo-500/80 rounded-full w-1/3 animate-[indeterminate_1.5s_infinite_linear]" />
            )}
          </div>
        </div>

        {/* Safety note */}
        <p className="text-[11px] text-slate-400 mt-4 flex items-center gap-1.5">
          <Icon icon="carbon:security" className="w-3.5 h-3.5 text-emerald-600 shrink-0" />
          <span>原图正在安全存入本地高速 IndexedDB 数据库</span>
        </p>
      </div>
    </div>
  );
};
