import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import type { ArchivedBook } from "./types";
import type { OutputFormat } from "@/types";
import { getBlobUrl } from "@/utils/blobUrlCache";

interface BookCardProps {
  book: ArchivedBook;
  onInspectBook: (book: ArchivedBook) => void;
  onExportBook: (book: ArchivedBook, format: OutputFormat) => void;
  onOpenInWorkspace?: (projectId: string) => void;
}

export const BookCard: React.FC<BookCardProps> = ({
  book,
  onInspectBook,
  onExportBook,
  onOpenInWorkspace,
}) => {
  const [showExportMenu, setShowExportMenu] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!showExportMenu) return;
    const handleOutside = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setShowExportMenu(false);
      }
    };
    const handleEsc = (event: KeyboardEvent) => {
      if (event.key === "Escape") setShowExportMenu(false);
    };
    window.addEventListener("mousedown", handleOutside);
    window.addEventListener("keydown", handleEsc);
    return () => {
      window.removeEventListener("mousedown", handleOutside);
      window.removeEventListener("keydown", handleEsc);
    };
  }, [showExportMenu]);

  const isComplete = book.finishedPages >= book.totalPages && book.totalPages > 0;
  const percent = book.totalPages > 0 ? Math.round((book.finishedPages / book.totalPages) * 100) : 0;
  const coverUrl = book.coverBlob ? getBlobUrl(book.coverBlob) : null;

  return (
    <div
      onClick={() => onInspectBook(book)}
      className="group relative flex flex-col bg-white rounded-2xl border border-slate-200/80 shadow-xs hover:shadow-xl hover:border-indigo-300 transition-all duration-200 overflow-hidden cursor-pointer select-none"
    >
      {/* Book Cover Area */}
      <div className="relative aspect-3/4 w-full bg-slate-900 overflow-hidden flex items-center justify-center">
        {coverUrl ? (
          <img
            src={coverUrl}
            alt={book.title}
            className="w-full h-full object-cover group-hover:scale-103 transition-transform duration-300"
            loading="lazy"
          />
        ) : (
          <div className="flex flex-col items-center justify-center text-slate-500 gap-2 p-4 text-center">
            <Icon icon="carbon:book" className="w-10 h-10 opacity-30 text-indigo-400" />
            <span className="text-[11px] text-slate-400">暂无封面缩略图</span>
          </div>
        )}

        {/* Spine 3D Lighting Effect */}
        <div className="absolute inset-y-0 left-0 w-3 bg-gradient-to-r from-black/40 via-black/10 to-transparent pointer-events-none" />

        {/* Top Badges */}
        <div className="absolute top-2.5 left-2.5 flex items-center gap-1.5 z-10">
          <span className="px-2 py-0.5 rounded-md bg-slate-900/85 backdrop-blur-md text-white text-[10px] font-mono font-bold tracking-wider uppercase shadow-xs">
            {book.outputFormat}
          </span>
          {book.isLegacy && (
            <span className="px-1.5 py-0.5 rounded-md bg-amber-500/90 text-white text-[9px] font-semibold">
              旧版导入
            </span>
          )}
        </div>

        {/* Completion Pill (Top Right) */}
        <div className="absolute top-2.5 right-2.5 z-10">
          <span
            className={`px-2 py-0.5 rounded-full text-[10px] font-bold shadow-xs backdrop-blur-md flex items-center gap-1 ${
              isComplete
                ? "bg-emerald-500/90 text-white"
                : "bg-indigo-600/90 text-white"
            }`}
          >
            {isComplete ? (
              <>
                <Icon icon="carbon:checkmark-filled" className="w-3 h-3" />
                全卷完结
              </>
            ) : (
              <>{percent}% 完工</>
            )}
          </span>
        </div>

        {/* Quick Read Overlay Button */}
        <div className="absolute inset-0 bg-slate-950/40 opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-center gap-2">
          <span className="px-3.5 py-1.5 rounded-xl bg-white/95 text-slate-900 font-bold text-xs shadow-lg flex items-center gap-1.5 transform translate-y-2 group-hover:translate-y-0 transition-transform">
            <Icon icon="carbon:book" className="w-4 h-4 text-indigo-600" />
            进入阅读审阅
          </span>
        </div>
      </div>

      {/* Book Meta & Action Footer */}
      <div className="p-3.5 flex-1 flex flex-col justify-between gap-3 bg-white">
        <div>
          <h3
            className="font-bold text-sm text-slate-800 line-clamp-1 group-hover:text-indigo-600 transition-colors"
            title={book.title}
          >
            {book.title}
          </h3>
          <div className="mt-1 flex items-center justify-between gap-2 text-xs text-slate-500 font-mono whitespace-nowrap">
            <span>{book.volumes.length} 卷</span>
            <span className="font-semibold text-slate-700">
              {book.finishedPages}/{book.totalPages} 页
            </span>
          </div>

          {/* Progress Bar */}
          <div className="mt-2 w-full h-1.5 bg-slate-100 rounded-full overflow-hidden">
            <div
              className={`h-full transition-all duration-300 ${
                isComplete ? "bg-emerald-500" : "bg-indigo-600"
              }`}
              style={{ width: `${percent}%` }}
            />
          </div>
        </div>

        {/* Footer Actions */}
        <div className="pt-2 border-t border-slate-100 flex items-center justify-between gap-2" onClick={(e) => e.stopPropagation()}>
          <div ref={menuRef} className="relative">
            <button
              type="button"
              onClick={() => setShowExportMenu(!showExportMenu)}
              className="flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-50 hover:bg-indigo-100 text-indigo-700 text-xs font-semibold transition active:scale-95"
              title="打包导出分发"
            >
              <Icon icon="carbon:box" className="w-3.5 h-3.5" />
              打包分发
              <Icon icon="carbon:chevron-down" className="w-3 h-3 ml-0.5" />
            </button>

            {/* Export Dropdown Menu */}
            {showExportMenu && (
              <div className="absolute left-0 bottom-full mb-1.5 w-32 bg-white rounded-xl shadow-xl border border-slate-200 py-1 z-30 animate-in fade-in zoom-in-95 duration-100 text-xs font-medium">
                {(["cbz", "zip", "epub"] as OutputFormat[]).map((fmt) => (
                  <button
                    key={fmt}
                    type="button"
                    onClick={() => {
                      setShowExportMenu(false);
                      onExportBook(book, fmt);
                    }}
                    className="w-full text-left px-3 py-1.5 hover:bg-indigo-50 hover:text-indigo-600 flex items-center justify-between"
                  >
                    <span>打包 {fmt.toUpperCase()}</span>
                    {fmt === book.outputFormat && (
                      <span className="text-[10px] text-indigo-500">默认</span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>

          {!book.isLegacy && onOpenInWorkspace && (
            <button
              type="button"
              onClick={() => onOpenInWorkspace(book.id)}
              className="p-1.5 rounded-lg text-slate-400 hover:text-slate-700 hover:bg-slate-100 transition"
              title="在工作区打开继续翻译"
            >
              <Icon icon="carbon:launch" className="w-4 h-4" />
            </button>
          )}
        </div>
      </div>
    </div>
  );
};
export default BookCard;
