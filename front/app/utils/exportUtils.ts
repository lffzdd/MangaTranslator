import { buildArchive, type ExportPage } from "./comicArchive";
import type { OutputFormat } from "@/types";

export function downloadBlob(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportAsCbz(
  items: Array<{ name: string; blob: Blob }>,
  archiveName = "translated_manga.cbz"
): Promise<void> {
  await exportPages("cbz", items.map((item, pageIndex) => ({ ...item, pageIndex })), archiveName);
}

export async function exportAsZip(
  items: Array<{ name: string; blob: Blob }>,
  archiveName = "translated_manga.zip"
): Promise<void> {
  await exportPages("zip", items.map((item, pageIndex) => ({ ...item, pageIndex })), archiveName);
}

export async function exportPages(format: OutputFormat, items: ExportPage[], archiveName: string): Promise<void> {
  if (!items.length) return;
  const title = archiveName.replace(/\.[^.]+$/, "");
  const { blob, filename } = await buildArchive(format, title, items);
  downloadBlob(blob, filename);
}
