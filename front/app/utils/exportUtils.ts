import { buildArchive, type ExportPage } from "./comicArchive";
import type { OutputFormat } from "@/types";
import type { BackendState } from "./backend";
import { L } from "@/i18n";

export interface DirectExportResult {
  status: "ok" | "cancelled" | "error";
  targetPath?: string;
  filename?: string;
  savedToDisk?: boolean;
  pageCount?: number;
  sizeBytes?: number;
  message?: string;
}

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

export type SavePathResult =
  | { status: "selected"; path: string }
  | { status: "cancelled" }
  | { status: "unavailable" };

/**
 * Ask user for native file save location using Tauri dialog (if available).
 */
export async function promptSavePath(defaultFilename: string, format: OutputFormat): Promise<SavePathResult> {
  try {
    const { save } = await import("@tauri-apps/plugin-dialog");
    const ext = format.toLowerCase();
    const filterMap: Record<OutputFormat, { name: string; extensions: string[] }> = {
      cbz: { name: "Comic Book ZIP (*.cbz)", extensions: ["cbz"] },
      zip: { name: L("ZIP 压缩包 (*.zip)", "ZIP Archive (*.zip)"), extensions: ["zip"] },
      epub: { name: L("EPUB 电子书 (*.epub)", "EPUB E-book (*.epub)"), extensions: ["epub"] },
    };
    const filter = filterMap[format] || { name: L("{fmt} 文件", "{fmt} File", { fmt: format.toUpperCase() }), extensions: [ext] };
    const result = await save({
      defaultPath: defaultFilename,
      filters: [filter, { name: L("所有文件 (*.*)", "All Files (*.*)"), extensions: ["*"] }],
    });
    if (!result) return { status: "cancelled" };
    return { status: "selected", path: result };
  } catch (error) {
    console.warn("Tauri save dialog not available, falling back:", error);
    return { status: "unavailable" };
  }
}

export type ExportScope = "finished_only" | "all";

/** Ask for a folder to save exports into. "unavailable" outside the desktop app. */
export async function pickExportFolder(): Promise<string | null | "unavailable"> {
  try {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const result = await open({ directory: true, multiple: false, title: L("选择导出到哪个文件夹", "Choose export folder") });
    return typeof result === "string" ? result : null;
  } catch {
    return "unavailable";
  }
}

export function safeFileName(name: string): string {
  return name.replace(/[\\/:*?"<>|]/g, "_").trim() || "translated_manga";
}

export function joinPath(folder: string, file: string): string {
  const sep = folder.includes("\\") && !folder.includes("/") ? "\\" : "/";
  return folder.endsWith(sep) ? `${folder}${file}` : `${folder}${sep}${file}`;
}

/**
 * Packs pages with the engine. With a target path the engine writes the file
 * there; without one the archive comes back and is downloaded by the browser.
 */
export async function exportWithEngine(
  backend: Extract<BackendState, { status: "ready" }>,
  input: {
    projectId: string;
    volumeId?: string;
    format: OutputFormat;
    scope: ExportScope;
    filename: string;
    targetPath: string | null;
  }
): Promise<DirectExportResult> {
  try {
    const response = await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(input.projectId)}/export`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}),
      },
      body: JSON.stringify({
        format: input.format,
        volumeId: input.volumeId || null,
        targetPath: input.targetPath,
        scope: input.scope,
      }),
    });
    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ detail: `HTTP ${response.status}` }));
      return { status: "error", message: String(errorData.detail || `HTTP ${response.status}`) };
    }
    if (input.targetPath) {
      const data = await response.json();
      return {
        status: "ok",
        targetPath: data.targetPath || input.targetPath,
        filename: input.filename,
        savedToDisk: true,
        pageCount: data.pageCount,
        sizeBytes: data.sizeBytes,
      };
    }
    const blob = await response.blob();
    downloadBlob(blob, input.filename);
    return { status: "ok", filename: input.filename, savedToDisk: false, sizeBytes: blob.size };
  } catch (err: unknown) {
    return { status: "error", message: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Request OS to open the file manager and select/reveal the exported file.
 */
export async function revealFile(backend: BackendState, filePath: string): Promise<void> {
  if (backend.status !== "ready") return;
  try {
    await fetch(`${backend.baseUrl}/v1/system/reveal-file`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}),
      },
      body: JSON.stringify({ path: filePath }),
    });
  } catch (error) {
    console.warn("Unable to reveal file in system file manager:", error);
  }
}

/**
 * Export project pages directly via the local Python engine without pulling
 * hundreds of image blobs through browser RAM.
 */
export async function exportProjectDirectly(
  backend: BackendState,
  projectId: string,
  volumeId: string | undefined,
  format: OutputFormat,
  suggestedTitle: string
): Promise<DirectExportResult> {
  const ext = format.toLowerCase();
  const safeTitle = suggestedTitle.replace(/[\\/:*?"<>|]/g, "_").trim() || "translated_manga";
  const defaultFilename = safeTitle.endsWith(`.${ext}`) ? safeTitle : `${safeTitle}.${ext}`;

  const saveResult = await promptSavePath(defaultFilename, format);
  if (saveResult.status === "cancelled") {
    return { status: "cancelled" };
  }
  const targetPath = saveResult.status === "selected" ? saveResult.path : null;

  // 2. If backend is ready, invoke direct backend packaging
  if (backend.status === "ready") {
    try {
      const response = await fetch(`${backend.baseUrl}/v1/projects/${encodeURIComponent(projectId)}/export`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : {}),
        },
        body: JSON.stringify({
          format,
          volumeId: volumeId || null,
          targetPath: targetPath || null,
          scope: "finished_only",
        }),
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ detail: `HTTP ${response.status}` }));
        throw new Error(errorData.detail || `HTTP ${response.status}`);
      }

      if (targetPath) {
        const data = await response.json();
        return {
          status: "ok",
          targetPath: data.targetPath || targetPath,
          filename: defaultFilename,
          savedToDisk: true,
          pageCount: data.pageCount,
          sizeBytes: data.sizeBytes,
        };
      } else {
        // Fallback for browser mode without target path: download returned blob.
        // Do NOT populate targetPath with a bare filename (would 404 on /reveal-file).
        const blob = await response.blob();
        downloadBlob(blob, defaultFilename);
        return {
          status: "ok",
          filename: defaultFilename,
          savedToDisk: false,
          sizeBytes: blob.size,
        };
      }
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "error", message: msg };
    }
  }

  return { status: "error", message: L("本地引擎未连接", "Local engine is not connected") };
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
