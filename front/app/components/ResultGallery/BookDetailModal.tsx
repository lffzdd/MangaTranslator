import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import type { ArchivedBook, ArchivedVolume, ArchivedPage } from "./types";
import type { OutputFormat } from "@/types";
import { getBlobUrl } from "@/utils/blobUrlCache";
import { downloadBlob } from "@/utils/exportUtils";
import { loadProjectPageResultBlobDB, loadProjectPageResultThumbnailDB } from "@/utils/indexedDb";

const LazyArchivedPageThumb: React.FC<{ page: ArchivedPage }> = ({ page }) => {
  const containerRef = useRef<HTMLDivElement>(null);
  const [blob, setBlob] = useState<Blob | null>(page.resultThumbnail || page.resultBlob || null);

  useEffect(() => {
    const initial = page.resultThumbnail || page.resultBlob || null;
    if (initial && initial.size > 0) {
      setBlob(initial);
      return;
    }
    setBlob(null);
    const el = containerRef.current;
    if (!el || !page.id) return;

    let cancelled = false;
    let loaded = false;
    const loadNow = () => {
      if (loaded || cancelled) return;
      loaded = true;
      void loadProjectPageResultThumbnailDB(page.id).then((fetched) => {
        if (!cancelled && fetched && fetched.size > 0) {
          setBlob(fetched);
        }
      });
    };

    if (typeof IntersectionObserver === "undefined") {
      loadNow();
      return () => {
        cancelled = true;
      };
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          loadNow();
        }
      },
      { rootMargin: "200px" }
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [page.id, page.resultThumbnail, page.resultBlob]);

  const url = blob ? getBlobUrl(blob) : null;

  return (
    <div ref={containerRef} className="w-full h-full bg-slate-100 flex items-center justify-center">
      {url ? (
        <img
          src={url}
          alt={page.name}
          className="w-full h-full object-cover group-hover:scale-103 transition-transform duration-200"
          loading="lazy"
        />
      ) : (
        <Icon icon="carbon:image" className="w-6 h-6 text-slate-300" />
      )}
    </div>
  );
};

interface BookDetailModalProps {
  book: ArchivedBook;
  isReaderOpen?: boolean;
  onClose: () => void;
  onOpenReader: (pages: ArchivedPage[], startIndex: number) => void;
  onExportVolume: (volume: ArchivedVolume, format: OutputFormat) => void;
  onExportBook: (book: ArchivedBook, format: OutputFormat) => void;
}

export const BookDetailModal: React.FC<BookDetailModalProps> = ({
  book,
  isReaderOpen = false,
  onClose,
  onOpenReader,
  onExportVolume,
  onExportBook,
}) => {
  const [selectedVolId, setSelectedVolId] = useState<string>(
    book.volumes[0]?.id || ""
  );
  const [exportFormat, setExportFormat] = useState<OutputFormat>(book.outputFormat || "cbz");

  useEffect(() => {
    setExportFormat(book.outputFormat || "cbz");
  }, [book.id, book.outputFormat]);

  useEffect(() => {
    if (!book.volumes.some((v) => v.id === selectedVolId)) {
      setSelectedVolId(book.volumes[0]?.id || "");
    }
  }, [book.volumes, selectedVolId]);

  useEffect(() => {
    if (isReaderOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose, isReaderOpen]);

  const activeVolume = book.volumes.find((v) => v.id === selectedVolId) || book.volumes[0];
  const allPages = book.volumes.flatMap((v) => v.pages);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`作品详情：${book.title}`}
      className="fixed inset-0 z-50 bg-slate-900/40 backdrop-blur-xs flex items-center justify-center p-4 select-none animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        className="w-full max-w-5xl h-[85vh] bg-white rounded-2xl shadow-2xl border border-slate-200 flex flex-col overflow-hidden animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Modal Header */}
        <div className="min-h-16 px-6 py-3 border-b border-slate-200 flex items-center justify-between gap-4 bg-slate-50/60 shrink-0">
          <div className="flex items-center gap-3 min-w-0 flex-1">
            <div className="w-10 h-10 rounded-xl bg-indigo-50 border border-indigo-100 flex items-center justify-center text-indigo-600 shrink-0">
              <Icon icon="carbon:book" className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1">
              <h2 className="font-bold text-base text-slate-900 truncate" title={book.title}>
                {book.title}
              </h2>
              <div className="flex items-center gap-2 text-xs text-slate-500 font-mono whitespace-nowrap">
                <span>{book.volumes.length} 卷</span>
                <span>•</span>
                <span>{book.finishedPages} / {book.totalPages} 页已汉化</span>
              </div>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0 whitespace-nowrap">
            <button
              type="button"
              onClick={() => onOpenReader(allPages, 0)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-semibold shadow-xs transition whitespace-nowrap"
            >
              <Icon icon="carbon:play" className="w-4 h-4 shrink-0" />
              <span>开始阅读审阅</span>
            </button>

            <div className="flex items-center bg-slate-100 p-0.5 rounded-lg border border-slate-200 text-[11px] font-semibold">
              {(["cbz", "epub", "zip"] as OutputFormat[]).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  onClick={() => setExportFormat(fmt)}
                  className={`px-2 py-1 rounded uppercase transition ${
                    exportFormat === fmt
                      ? "bg-white text-indigo-700 shadow-2xs"
                      : "text-slate-500 hover:text-slate-800"
                  }`}
                >
                  {fmt}
                </button>
              ))}
            </div>

            <button
              type="button"
              onClick={() => onExportBook(book, exportFormat)}
              className="flex items-center gap-1.5 px-3 py-1.5 bg-white hover:bg-slate-50 border border-slate-200 text-slate-700 rounded-lg text-xs font-semibold transition whitespace-nowrap"
            >
              <Icon icon="carbon:box" className="w-4 h-4 text-indigo-600 shrink-0" />
              <span>打包全作 ({exportFormat.toUpperCase()})</span>
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="关闭作品详情"
              title="关闭 (Esc)"
              className="p-1.5 text-slate-400 hover:text-slate-700 hover:bg-slate-100 rounded-lg transition ml-1 shrink-0"
            >
              <Icon icon="carbon:close" className="w-5 h-5" />
            </button>
          </div>
        </div>

        {/* Volume Selector Tabs */}
        {book.volumes.length > 1 && (
          <div className="px-6 py-2 border-b border-slate-100 bg-white flex items-center gap-1.5 overflow-x-auto shrink-0">
            {book.volumes.map((vol) => (
              <button
                key={vol.id}
                type="button"
                title={vol.name}
                onClick={() => setSelectedVolId(vol.id)}
                className={`px-3 py-1 rounded-lg text-xs font-semibold whitespace-nowrap transition flex items-center gap-1.5 shrink-0 ${
                  selectedVolId === vol.id
                    ? "bg-slate-900 text-white shadow-xs"
                    : "bg-slate-100 text-slate-600 hover:bg-slate-200"
                }`}
              >
                <span className="font-mono text-[10px] opacity-80">卷 {vol.order + 1}</span>
                <span className="max-w-[140px] truncate">{vol.name}</span>
                <span className="text-[10px] opacity-80">({vol.finishedPages}页)</span>
              </button>
            ))}
          </div>
        )}

        {/* Volume Header Action Bar */}
        {activeVolume && (
          <div className="px-6 py-2.5 bg-slate-50/80 border-b border-slate-200/80 flex items-center justify-between text-xs text-slate-600 shrink-0">
            <span className="font-semibold text-slate-800">
              {activeVolume.name} · 共 {activeVolume.pages.length} 页汉化成果
            </span>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => onOpenReader(activeVolume.pages, 0)}
                className="text-indigo-600 hover:text-indigo-800 font-semibold flex items-center gap-1"
              >
                <Icon icon="carbon:view" className="w-3.5 h-3.5" />
                从第 1 页开始审阅
              </button>
              <span>•</span>
              <button
                type="button"
                onClick={() => onExportVolume(activeVolume, exportFormat)}
                className="text-slate-700 hover:text-slate-900 font-semibold flex items-center gap-1"
              >
                <Icon icon="carbon:download" className="w-3.5 h-3.5" />
                单独打包本卷 ({exportFormat.toUpperCase()})
              </button>
            </div>
          </div>
        )}

        {/* Pages Grid Canvas */}
        <div className="flex-1 overflow-y-auto p-6 bg-slate-100/60">
          {activeVolume && activeVolume.pages.length > 0 ? (
            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3.5">
              {activeVolume.pages.map((page, idx) => (
                  <div
                    key={page.id}
                    onClick={() => onOpenReader(activeVolume.pages, idx)}
                    className="group relative comic-card-ratio rounded-xl overflow-hidden bg-white border border-slate-200 hover:border-indigo-400 hover:shadow-md transition-all cursor-pointer shadow-2xs"
                  >
                    <LazyArchivedPageThumb page={page} />

                    {/* Page Index Badge */}
                    <div className="absolute top-1.5 left-1.5 z-10">
                      <span className="bg-slate-900/80 text-white font-mono text-[10px] px-1.5 py-0.5 rounded backdrop-blur-xs font-semibold">
                        #{idx + 1}
                      </span>
                    </div>

                    {/* Bottom Hover Actions */}
                    <div className="absolute inset-x-0 bottom-0 p-1.5 bg-gradient-to-t from-slate-950/80 to-transparent opacity-0 group-hover:opacity-100 transition-opacity flex items-center justify-between text-white z-10">
                      <span className="text-[10px] truncate max-w-[70%]">{page.name}</span>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void (async () => {
                            const blob = page.resultBlob && page.resultBlob.size > 0
                              ? page.resultBlob
                              : await loadProjectPageResultBlobDB(page.id);
                            if (blob) downloadBlob(blob, page.name);
                          })();
                        }}
                        className="p-1 hover:bg-white/20 rounded"
                        title="另存为 PNG"
                      >
                        <Icon icon="carbon:download" className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
              ))}
            </div>
          ) : (
            <div className="h-full flex flex-col items-center justify-center text-slate-400 text-xs">
              该卷尚无已翻译完成的页面
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
export default BookDetailModal;
