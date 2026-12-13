import type React from "react";
/**
 * Files from a drop, with dropped folders opened up. A plain `dataTransfer.files`
 * lists a dropped folder as one empty entry, so folders of images would import as
 * nothing. Files inside folders get a `webkitRelativePath` ("Series/Vol 1/001.jpg"),
 * the same shape a folder picker gives, so the importer treats both alike.
 *
 * Call it from the drop handler itself: the entries must be taken before the
 * handler returns, after that the browser empties the DataTransfer.
 */
export async function filesFromDrop(dataTransfer: DataTransfer | null): Promise<File[]> {
  if (!dataTransfer) return [];
  const items = Array.from(dataTransfer.items ?? []).filter((item) => item.kind === "file");
  const entries = items.map((item) => (typeof item.webkitGetAsEntry === "function" ? item.webkitGetAsEntry() : null));
  if (!entries.some(Boolean)) return Array.from(dataTransfer.files ?? []);
  // getAsFile must also run now, for items that have no entry.
  const loose = items.map((item, index) => (entries[index] ? null : item.getAsFile()));

  const out: File[] = [];
  for (let index = 0; index < items.length; index++) {
    const entry = entries[index];
    if (entry) await collect(entry, "", out);
    else if (loose[index]) out.push(loose[index] as File);
  }
  return out;
}

async function collect(entry: FileSystemEntry, parent: string, out: File[]): Promise<void> {
  if (entry.name.startsWith(".")) return; // .DS_Store and other hidden files
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) => (entry as FileSystemFileEntry).file(resolve, reject));
    if (parent) Object.defineProperty(file, "webkitRelativePath", { value: `${parent}/${file.name}` });
    out.push(file);
    return;
  }
  if (entry.isDirectory) {
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    // readEntries hands out folders in batches; keep asking until it returns none.
    for (;;) {
      const batch = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (batch.length === 0) break;
      for (const child of batch) await collect(child, path, out);
    }
  }
}

/** True while something dragged over the page carries files (not text or a page element). */
export function dragHasFiles(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer?.types ?? []).includes("Files");
}
