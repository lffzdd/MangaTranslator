import React, { useState, useEffect, useMemo } from "react";
import { Icon } from "@iconify/react";
import type { ComicProject, FinishedImage, OutputFormat } from "@/types";
import { exportPages, exportProjectDirectly, revealFile } from "@/utils/exportUtils";
import type { BackendState } from "@/utils/backend";
import { loadProjectPageResultBlobDB } from "@/utils/indexedDb";
import type { ArchivedBook, ArchivedVolume, ArchivedPage } from "./ResultGallery/types";
import { buildArchivedBooks } from "./ResultGallery/types";
import { BookCard } from "./ResultGallery/BookCard";
import { BookDetailModal } from "./ResultGallery/BookDetailModal";
import { GalleryReaderModal } from "./ResultGallery/GalleryReaderModal";

async function blobsForExport(pages: ArchivedPage[]): Promise<Array<{ name: string; blob: Blob; pageIndex: number }>> {
  const items = await Promise.all(pages.map(async (page, index) => {
    const blob = page.resultBlob && page.resultBlob.size > 0
      ? page.resultBlob
      : await loadProjectPageResultBlobDB(page.id);
    if (!blob || blob.size === 0) return null;
    // Preserve caller's already volume-ordered sequence rather than per-volume pageIndex.
    return { name: page.name, blob, pageIndex: index };
  }));
  return items.filter((item): item is { name: string; blob: Blob; pageIndex: number } => item !== null);
}

export interface ResultGalleryProps {
  backend?: BackendState | null;
  projects?: ComicProject[];
  finishedImages: FinishedImage[];
  onClearGallery: () => void;
  defaultFormat: OutputFormat;
  onGoToWorkspace?: (projectId?: string) => void;
}

export const ResultGallery: React.FC<ResultGalleryProps> = ({
  backend,
  projects = [],
  finishedImages = [],
  onClearGallery,
  defaultFormat,
  onGoToWorkspace,
}) => {
  const [books, setBooks] = useState<ArchivedBook[]>([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState("");
  const [filterMode, setFilterMode] = useState<"all" | "completed" | "in_progress">("all");
  const [viewMode, setViewMode] = useState<"grid" | "list">("grid");
  const [selectedBookId, setSelectedBookId] = useState<string | null>(null);
  const [exportNotice, setExportNotice] = useState<{ kind: "error" | "ok"; message: string } | null>(null);
  const [readerState, setReaderState] = useState<{
    bookTitle: string;
    pages: ArchivedPage[];
    initialIndex: number;
  } | null>(null);

  useEffect(() => {
    if (!exportNotice || exportNotice.kind !== "ok") return;
    const timer = window.setTimeout(() => {
      setExportNotice(null);
    }, 5000);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);

  useEffect(() => {
    let isMounted = true;
    void buildArchivedBooks(projects, finishedImages).then((res) => {
      if (isMounted) {
        setBooks(res);
        setLoading(false);
      }
    });
    return () => { isMounted = false; };
  }, [projects, finishedImages]);

  const totalFinishedPages = useMemo(
    () => books.reduce((acc, b) => acc + (b.finishedPages || 0), 0),
    [books]
  );

  const selectedBook = useMemo(
    () => (selectedBookId ? books.find((b) => b.id === selectedBookId) ?? null : null),
    [books, selectedBookId]
  );

  const hasActiveFilter = Boolean(search.trim()) || filterMode !== "all";

  const filteredBooks = useMemo(() => {
    return books.filter((b) => {
      if (search.trim() && !b.title.toLowerCase().includes(search.toLowerCase())) return false;
      const isComplete = b.finishedPages >= b.totalPages && b.totalPages > 0;
      if (filterMode === "completed" && !isComplete) return false;
      if (filterMode === "in_progress" && isComplete) return false;
      return true;
    });
  }, [books, search, filterMode]);

  const isEngineExportable = (book: ArchivedBook | null | undefined): boolean =>
    Boolean(
      backend &&
      backend.status === "ready" &&
      book?.id &&
      !book.isLegacy &&
      !book.id.startsWith("transient-") &&
      !book.id.startsWith("legacy-")
    );

  const handleExportBook = async (book: ArchivedBook, format: OutputFormat) => {
    setExportNotice(null);
    try {
      if (isEngineExportable(book) && backend && backend.status === "ready") {
        const res = await exportProjectDirectly(backend, book.id, undefined, format, book.title);
        if (res.status === "ok") {
          if (res.savedToDisk && res.targetPath) {
            void revealFile(backend, res.targetPath);
            setExportNotice({ kind: "ok", message: `已导出至 ${res.targetPath}` });
          } else {
            setExportNotice({ kind: "ok", message: `作品「${book.title}」已开始下载${res.filename ? `（${res.filename}）` : ""}` });
          }
        } else if (res.status === "error") {
          setExportNotice({ kind: "error", message: `导出失败：${res.message || "未知错误"}` });
        }
        return;
      }
      const pages = book.volumes.flatMap((v) => v.pages);
      if (!pages.length) {
        setExportNotice({ kind: "error", message: `作品「${book.title}」暂无可导出的已完成翻译页` });
        return;
      }
      const items = await blobsForExport(pages);
      if (!items.length) {
        setExportNotice({ kind: "error", message: `作品「${book.title}」缺少可读取的结果图像文件` });
        return;
      }
      await exportPages(format, items, book.title);
      setExportNotice({ kind: "ok", message: `作品「${book.title}」导出完成` });
    } catch (error) {
      setExportNotice({ kind: "error", message: `导出失败：${error instanceof Error ? error.message : String(error)}` });
    }
  };

  const handleExportVolume = async (volume: ArchivedVolume, format: OutputFormat) => {
    setExportNotice(null);
    try {
      if (isEngineExportable(selectedBook) && selectedBook && backend && backend.status === "ready") {
        const res = await exportProjectDirectly(backend, selectedBook.id, volume.id, format, volume.name);
        if (res.status === "ok") {
          if (res.savedToDisk && res.targetPath) {
            void revealFile(backend, res.targetPath);
            setExportNotice({ kind: "ok", message: `已导出至 ${res.targetPath}` });
          } else {
            setExportNotice({ kind: "ok", message: `分卷「${volume.name}」已开始下载${res.filename ? `（${res.filename}）` : ""}` });
          }
        } else if (res.status === "error") {
          setExportNotice({ kind: "error", message: `导出失败：${res.message || "未知错误"}` });
        }
        return;
      }
      if (!volume.pages.length) {
        setExportNotice({ kind: "error", message: `分卷「${volume.name}」暂无可导出的已完成翻译页` });
        return;
      }
      const items = await blobsForExport(volume.pages);
      if (!items.length) {
        setExportNotice({ kind: "error", message: `分卷「${volume.name}」缺少可读取的结果图像文件` });
        return;
      }
      await exportPages(format, items, volume.name);
      setExportNotice({ kind: "ok", message: `分卷「${volume.name}」导出完成` });
    } catch (error) {
      setExportNotice({ kind: "error", message: `导出失败：${error instanceof Error ? error.message : String(error)}` });
    }
  };

  return (
    <div className="flex-1 flex flex-col h-full overflow-hidden bg-slate-100/60 select-none">
      {exportNotice && (
        <div
          role="alert"
          className={`fixed bottom-6 right-6 z-[70] max-w-[min(90vw,460px)] rounded-xl px-4 py-2.5 border shadow-xl text-xs flex items-center justify-between gap-3 ${
            exportNotice.kind === "error"
              ? "bg-rose-50 border-rose-300 text-rose-900"
              : "bg-emerald-50 border-emerald-300 text-emerald-900"
          }`}
        >
          <span className="truncate font-medium" title={exportNotice.message}>{exportNotice.message}</span>
          <button
            type="button"
            onClick={() => setExportNotice(null)}
            className="px-2 py-0.5 rounded border border-current/20 hover:bg-black/5 font-semibold shrink-0"
          >
            关闭
          </button>
        </div>
      )}
      {/* Top Header & Shelf Stats */}
      <div className="h-13 px-5 border-b border-slate-200 bg-white flex items-center justify-between gap-3 text-xs shrink-0">
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2">
            <Icon icon="carbon:book" className="w-5 h-5 text-indigo-600" />
            <span className="font-bold text-sm text-slate-800">汉化书架与成果库</span>
          </div>
          <span className="text-slate-500 font-mono text-[11px] bg-slate-100 px-2 py-0.5 rounded-full border border-slate-200/60">
            {books.length} 部作品 · {totalFinishedPages} 页汉化成果
          </span>
        </div>

        <div className="flex items-center gap-2">
          {/* Search Input */}
          <div className="relative w-44 sm:w-56">
            <input
              type="text"
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder="按作品名快速筛选..."
              className="w-full bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1 text-xs text-slate-700 placeholder:text-slate-400 focus-visible:outline-hidden focus-visible:ring-1 focus-visible:ring-indigo-500"
            />
          </div>

          {/* Filter Pills */}
          <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 text-[11px] font-semibold">
            {(["all", "completed", "in_progress"] as const).map((mode) => (
              <button
                key={mode}
                type="button"
                onClick={() => setFilterMode(mode)}
                className={`px-2 py-0.5 rounded transition ${filterMode === mode ? "bg-white text-slate-900 shadow-2xs" : "text-slate-500 hover:text-slate-800"}`}
              >
                {mode === "all" ? "全部" : mode === "completed" ? "已完结" : "连载中"}
              </button>
            ))}
          </div>

          {/* View Mode */}
          <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200">
            <button
              type="button"
              onClick={() => setViewMode("grid")}
              className={`p-1 rounded ${viewMode === "grid" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-400"}`}
              title="书架卡片网格"
            >
              <Icon icon="carbon:grid" className="w-3.5 h-3.5" />
            </button>
            <button
              type="button"
              onClick={() => setViewMode("list")}
              className={`p-1 rounded ${viewMode === "list" ? "bg-white text-slate-900 shadow-2xs" : "text-slate-400"}`}
              title="紧凑列表"
            >
              <Icon icon="carbon:list" className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      </div>

      {/* Main Bookshelf Canvas */}
      <div className="flex-1 overflow-y-auto p-6 studio-canvas">
        {loading ? (
          <div className="h-full flex items-center justify-center text-slate-400 text-xs">正在装载书架与成果...</div>
        ) : filteredBooks.length === 0 ? (
          <div className="h-full min-h-[360px] flex flex-col items-center justify-center text-center p-8 bg-white/70 rounded-2xl border border-slate-200">
            <div className="w-14 h-14 rounded-2xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-500 mb-3">
              <Icon icon="carbon:book" className="w-7 h-7" />
            </div>
            <h4 className="text-sm font-bold text-slate-800">
              {hasActiveFilter ? "当前筛选条件下暂无匹配作品" : "书架暂无汉化作品"}
            </h4>
            <p className="text-xs text-slate-400 mt-1 max-w-sm">
              {hasActiveFilter
                ? "请尝试更换关键词，或切换回「全部」查看书架中的所有已完成作品。"
                : "在【工作区】完成翻译的漫画将自动归档收纳至此，支持全卷审阅与一键打包分发。"}
            </p>
            {hasActiveFilter ? (
              <button
                type="button"
                onClick={() => {
                  setSearch("");
                  setFilterMode("all");
                }}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl border border-slate-300 bg-white px-4 py-2 text-xs font-semibold text-slate-700 shadow-2xs hover:bg-slate-50"
              >
                清除筛选条件
              </button>
            ) : onGoToWorkspace && (
              <button
                type="button"
                onClick={() => onGoToWorkspace()}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-indigo-600 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-indigo-700"
              >
                <Icon icon="carbon:workspace" className="w-4 h-4" />
                前往工作区开始汉化
              </button>
            )}
          </div>
        ) : viewMode === "grid" ? (
          <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6 gap-5">
            {filteredBooks.map((book) => (
              <BookCard
                key={book.id}
                book={book}
                onInspectBook={(b) => setSelectedBookId(b.id)}
                onExportBook={handleExportBook}
                onOpenInWorkspace={(id) => onGoToWorkspace?.(id)}
              />
            ))}
          </div>
        ) : (
          <div className="bg-white rounded-xl border border-slate-200 divide-y divide-slate-100 overflow-hidden shadow-xs">
            {filteredBooks.map((b) => (
              <div key={b.id} className="p-4 flex items-center justify-between hover:bg-slate-50 transition cursor-pointer" onClick={() => setSelectedBookId(b.id)}>
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-indigo-50 text-indigo-600 flex items-center justify-center">
                    <Icon icon="carbon:book" className="w-4 h-4" />
                  </div>
                  <div>
                    <h4 className="font-semibold text-xs text-slate-800">{b.title}</h4>
                    <span className="text-[11px] text-slate-400 font-mono">{b.volumes.length} 卷 · {b.finishedPages}/{b.totalPages} 页</span>
                  </div>
                </div>
                <div className="flex items-center gap-2" onClick={(e) => e.stopPropagation()}>
                  <button type="button" onClick={() => handleExportBook(b, b.outputFormat)} className="px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 rounded-lg text-xs font-semibold">
                    打包 {b.outputFormat.toUpperCase()}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Book Detail & Chapters Drawer Modal */}
      {selectedBook && (
        <BookDetailModal
          book={selectedBook}
          isReaderOpen={Boolean(readerState)}
          onClose={() => setSelectedBookId(null)}
          onOpenReader={(pages, idx) => setReaderState({ bookTitle: selectedBook.title, pages, initialIndex: idx })}
          onExportVolume={handleExportVolume}
          onExportBook={handleExportBook}
        />
      )}

      {/* Fullscreen Proofreading Reader Modal */}
      {readerState && (
        <GalleryReaderModal
          bookTitle={readerState.bookTitle}
          pages={readerState.pages}
          initialIndex={readerState.initialIndex}
          onClose={() => setReaderState(null)}
        />
      )}
    </div>
  );
};
export default ResultGallery;
