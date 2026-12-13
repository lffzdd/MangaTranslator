import React, { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import type { FinishedImage, OutputFormat } from "@/types";
import { exportPages } from "@/utils/exportUtils";
import type { ArchivedBook, ArchivedPage, ArchivedVolume } from "./types";
import { buildArchivedBooks } from "./types";
import { BookDetailModal } from "./BookDetailModal";
import { GalleryReaderModal } from "./GalleryReaderModal";

export interface LegacyResultsPanelProps {
  finishedImages: FinishedImage[];
  onClear: () => void;
}

function exportItems(pages: ArchivedPage[]): Array<{ name: string; blob: Blob; pageIndex: number }> {
  return pages
    .map((page, index) => (page.resultBlob && page.resultBlob.size > 0
      ? { name: page.name, blob: page.resultBlob, pageIndex: index }
      : null))
    .filter((item): item is { name: string; blob: Blob; pageIndex: number } => item !== null);
}

/**
 * Results from the old single-image flow are not projects. They used to have
 * their own top-level tab; now they are one quiet row on the bookshelf.
 */
export const LegacyResultsPanel: React.FC<LegacyResultsPanelProps> = ({ finishedImages, onClear }) => {
  const [books, setBooks] = useState<ArchivedBook[]>([]);
  const [openBookId, setOpenBookId] = useState<string | null>(null);
  const [reader, setReader] = useState<{ title: string; pages: ArchivedPage[]; index: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    void buildArchivedBooks([], finishedImages).then((result) => {
      if (alive) setBooks(result);
    });
    return () => {
      alive = false;
    };
  }, [finishedImages]);

  if (books.length === 0) return null;

  const totalPages = books.reduce((sum, book) => sum + book.finishedPages, 0);
  const openBook = books.find((book) => book.id === openBookId) ?? null;

  const runExport = async (title: string, pages: ArchivedPage[], format: OutputFormat) => {
    const items = exportItems(pages);
    if (items.length === 0) {
      setNotice(`「${title}」没有可导出的图片`);
      return;
    }
    try {
      await exportPages(format, items, title);
      setNotice(`「${title}」导出完成`);
    } catch (error) {
      setNotice(`导出失败：${error instanceof Error ? error.message : String(error)}`);
    }
  };

  return (
    <section className="mt-8 rounded-xl border border-slate-200 bg-white px-4 py-3 text-xs text-slate-600">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2">
          <Icon icon="carbon:archive" className="h-4 w-4 text-slate-400" />
          <span className="font-semibold text-slate-700">旧版单图成果</span>
          <span className="text-slate-500">{totalPages} 页，不属于任何项目</span>
        </div>
        <div className="flex items-center gap-1.5">
          {books.map((book) => (
            <button
              key={book.id}
              type="button"
              onClick={() => setOpenBookId(book.id)}
              className="rounded-lg border border-slate-200 bg-slate-50 px-2.5 py-1 font-semibold text-slate-700 hover:bg-white"
            >
              查看「{book.title}」
            </button>
          ))}
          <button
            type="button"
            onClick={() => {
              if (confirm("确定清空所有旧版单图成果吗？此操作不可撤销，项目中的页面不受影响。")) onClear();
            }}
            className="rounded-lg px-2 py-1 font-semibold text-slate-500 hover:bg-red-50 hover:text-red-700"
          >
            清空
          </button>
        </div>
      </div>
      {notice && (
        <div role="status" className="mt-2 flex items-center justify-between rounded-lg bg-slate-50 px-2.5 py-1.5">
          <span>{notice}</span>
          <button type="button" onClick={() => setNotice(null)} aria-label="关闭提示" className="rounded p-0.5 hover:bg-slate-200">
            <Icon icon="carbon:close" className="h-3 w-3" />
          </button>
        </div>
      )}

      {openBook && (
        <BookDetailModal
          book={openBook}
          isReaderOpen={Boolean(reader)}
          onClose={() => setOpenBookId(null)}
          onOpenReader={(pages, index) => setReader({ title: openBook.title, pages, index })}
          onExportVolume={(volume: ArchivedVolume, format) => void runExport(volume.name, volume.pages, format)}
          onExportBook={(book, format) => void runExport(book.title, book.volumes.flatMap((v) => v.pages), format)}
        />
      )}
      {reader && (
        <GalleryReaderModal
          bookTitle={reader.title}
          pages={reader.pages}
          initialIndex={reader.index}
          onClose={() => setReader(null)}
        />
      )}
    </section>
  );
};

export default LegacyResultsPanel;
