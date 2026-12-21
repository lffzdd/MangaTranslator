import type { ComicProject, OutputFormat, SourceKind, FinishedImage, ProjectVolume } from "@/types";
import { L } from "@/i18n";
import { loadProjectPageResultThumbnailDB, loadProjectPagesDB, loadVolumesByProjectDB } from "@/utils/indexedDb";

export interface ArchivedPage {
  id: string;
  pageIndex: number;
  name: string;
  resultBlob?: Blob | null;
  resultThumbnail?: Blob | null;
  originalBlob?: Blob | null;
  volumeId?: string;
  volumeName?: string;
}

export interface ArchivedVolume {
  id: string;
  name: string;
  order: number;
  totalPages: number;
  finishedPages: number;
  pages: ArchivedPage[];
}

export interface ArchivedBook {
  id: string;
  title: string;
  sourceKind: SourceKind;
  outputFormat: OutputFormat;
  updatedAt: number;
  totalPages: number;
  finishedPages: number;
  coverBlob?: Blob | null;
  volumes: ArchivedVolume[];
  isLegacy?: boolean;
}

/**
 * Builds unified archived books by combining active ComicProjects with any legacy FinishedImages
 */
export async function buildArchivedBooks(
  projects: ComicProject[],
  legacyImages: FinishedImage[]
): Promise<ArchivedBook[]> {
  const books: ArchivedBook[] = [];

  // 1. Process active projects with finished pages
  for (const project of projects) {
    if ((project.finishedCount || 0) === 0) continue;

    try {
      const [vols, pages] = await Promise.all([
        loadVolumesByProjectDB(project.id),
        // Metadata-only load: avoids fetching thousands of thumbnails up front on
        // multi-volume books. Only the book cover is fetched here; BookDetailModal
        // lazy-loads visible page thumbnails on demand.
        loadProjectPagesDB(project.id, undefined, { includeThumbnails: false }),
      ]);

      const finishedPages = pages.filter((p) => p.status === "finished");
      if (finishedPages.length === 0) continue;

      const volMap = new Map<string, ProjectVolume>(vols.map((v) => [v.id, v]));
      const volGroupMap = new Map<string, ArchivedPage[]>();

      for (const p of finishedPages) {
        const vId = p.volumeId || "default";
        const list = volGroupMap.get(vId) || [];
        list.push({
          id: p.id,
          pageIndex: p.pageIndex,
          name: p.name,
          resultBlob: p.resultBlob,
          resultThumbnail: p.resultThumbnail,
          originalBlob: p.originalBlob,
          volumeId: p.volumeId,
          volumeName: volMap.get(vId)?.name || L("默认分卷", "Default Volume"),
        });
        volGroupMap.set(vId, list);
      }

      const volumes: ArchivedVolume[] = [];
      for (const [vId, pList] of volGroupMap.entries()) {
        const vol = volMap.get(vId);
        volumes.push({
          id: vId,
          name: vol?.name || L("第 1 卷", "Volume 1"),
          order: vol?.order ?? 0,
          totalPages: vol?.pageCount || pList.length,
          finishedPages: pList.length,
          pages: pList.sort((a, b) => a.pageIndex - b.pageIndex),
        });
      }
      volumes.sort((a, b) => a.order - b.order);

      const firstPage = volumes[0]?.pages[0];
      let firstCover = firstPage?.resultThumbnail || firstPage?.resultBlob || null;
      if (!firstCover && firstPage?.id) {
        firstCover = await loadProjectPageResultThumbnailDB(firstPage.id).catch(() => null);
      }

      books.push({
        id: project.id,
        title: project.title,
        sourceKind: project.sourceKind,
        outputFormat: project.outputFormat || "cbz",
        updatedAt: project.updatedAt || Date.now(),
        totalPages: project.pageCount || finishedPages.length,
        finishedPages: finishedPages.length,
        coverBlob: firstCover,
        volumes,
      });
    } catch (e) {
      console.warn(`Failed to compile archived book for ${project.title}:`, e);
    }
  }

  // 2. Handle legacy FinishedImages (backward compatibility)
  if (legacyImages.length > 0) {
    const legacyMap = new Map<string, FinishedImage[]>();
    for (const img of legacyImages) {
      if (!img || !(img.result instanceof Blob)) continue;
      const grp = img.groupName || L("历史成果合集", "Legacy Collection");
      const list = legacyMap.get(grp) || [];
      list.push(img);
      legacyMap.set(grp, list);
    }

    for (const [grpName, imgList] of legacyMap.entries()) {
      const sorted = imgList.sort((a, b) => (a.pageIndex ?? 0) - (b.pageIndex ?? 0));
      const pages: ArchivedPage[] = sorted.map((item, idx) => ({
        id: item.id,
        pageIndex: item.pageIndex ?? idx,
        name: item.originalName,
        resultBlob: item.result,
        originalBlob: null,
      }));

      books.push({
        id: `legacy-${grpName}`,
        title: grpName,
        sourceKind: imgList[0]?.groupKind || "folder",
        outputFormat: "cbz",
        updatedAt: imgList[0]?.finishedAt ? new Date(imgList[0].finishedAt).getTime() : Date.now(),
        totalPages: pages.length,
        finishedPages: pages.length,
        coverBlob: pages[0]?.resultBlob || null,
        volumes: [
          {
            id: `legacy-vol-${grpName}`,
            name: L("成果全集", "All Results"),
            order: 0,
            totalPages: pages.length,
            finishedPages: pages.length,
            pages,
          },
        ],
        isLegacy: true,
      });
    }
  }

  return books.sort((a, b) => b.updatedAt - a.updatedAt);
}
