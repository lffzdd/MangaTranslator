import { strToU8, unzipSync, zipSync } from "fflate";
import type { ImportGroup, OutputFormat, QueuedFile, SourceKind } from "@/types";
import { getLocale, L } from "@/i18n";

const IMAGE_RE = /\.(png|jpe?g|bmp|webp)$/i;
const IMAGE_MIME: Record<string, string> = {
  png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", bmp: "image/bmp", webp: "image/webp",
};

export interface ImportResult {
  groups: ImportGroup[];
  files: QueuedFile[];
  errors: string[];
  /** Name of the one folder everything came from (a picked or dropped series folder). */
  rootFolder: string | null;
}

export interface ExportPage { name: string; blob: Blob; pageIndex: number }

const natural = (a: string, b: string) => a.localeCompare(b, undefined, { numeric: true, sensitivity: "base" });
const stripExtension = (name: string) => name.replace(/\.[^.]+$/, "") || "translated_manga";
const imageMime = (name: string) => IMAGE_MIME[name.split(".").pop()?.toLowerCase() || ""] || "image/png";
const isImagePath = (name: string) => IMAGE_RE.test(name) && !/(^|\/)__MACOSX\//.test(name);

function group(name: string, kind: SourceKind): ImportGroup {
  // Folder names keep their dots ("Vol.1"); file names lose the extension.
  return { id: crypto.randomUUID(), name: kind === "folder" ? name : stripExtension(name), kind };
}

function queuedFromFiles(
  input: File[],
  target: ImportGroup,
  sourcePaths = input.map((file) => file.name),
  preserveOrder = false,
): QueuedFile[] {
  const pages = input.map((file, index) => ({
    id: crypto.randomUUID(), file, sourcePath: sourcePaths[index] || file.name,
    groupId: target.id, pageIndex: index,
  }));
  return (preserveOrder ? pages : pages.sort((a, b) => natural(a.sourcePath, b.sourcePath)))
    .map((item, index) => ({ ...item, pageIndex: index }));
}

function resolveEntryPath(entries: Record<string, Uint8Array>, path: string): string | null {
  if (entries[path]) return path;
  try {
    const decoded = decodeURIComponent(path);
    if (entries[decoded]) return decoded;
  } catch {}
  return null;
}

function joinPath(base: string, href: string): string {
  const raw = href.split("#")[0].split("?")[0];
  const parts = [...base.split("/"), ...raw.split("/")];
  const normalized: string[] = [];
  for (const part of parts) {
    if (!part || part === ".") continue;
    if (part === "..") normalized.pop(); else normalized.push(part);
  }
  return normalized.join("/");
}

function epubImagePaths(entries: Record<string, Uint8Array>): string[] {
  const decode = (value: Uint8Array) => new TextDecoder().decode(value);
  const container = entries["META-INF/container.xml"];
  if (!container) throw new Error(L("EPUB 缺少 META-INF/container.xml", "EPUB is missing META-INF/container.xml"));
  const rawRootfile = /full-path\s*=\s*["']([^"']+)["']/.exec(decode(container))?.[1];
  const rootfile = rawRootfile ? resolveEntryPath(entries, rawRootfile) : null;
  if (!rootfile || !entries[rootfile]) throw new Error(L("EPUB 缺少内容清单（OPF）", "EPUB is missing its content manifest (OPF)"));
  const opf = decode(entries[rootfile]);
  const opfDir = rootfile.includes("/") ? rootfile.slice(0, rootfile.lastIndexOf("/")) : "";
  const manifest = new Map<string, { path: string; media: string }>();
  for (const match of opf.matchAll(/<item\b([^>]+)>/gi)) {
    const attrs = match[1];
    const id = /\bid\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
    const href = /\bhref\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1];
    const media = /\bmedia-type\s*=\s*["']([^"']+)["']/.exec(attrs)?.[1] || "";
    if (id && href) {
      const joined = joinPath(opfDir, href);
      const resolved = resolveEntryPath(entries, joined) || joined;
      manifest.set(id, { path: resolved, media });
    }
  }
  const ordered: string[] = [];
  // Match both HTML `<img src="...">` and SVG fixed-layout `<image xlink:href="...">` / `<image href="...">`
  const imageTagPattern = /<(?:img\b[^>]*\bsrc|image\b[^>]*\b(?:xlink:)?href)\s*=\s*["']([^"']+)["'][^>]*>/gi;
  for (const match of opf.matchAll(/<itemref\b[^>]*\bidref\s*=\s*["']([^"']+)["'][^>]*>/gi)) {
    const item = manifest.get(match[1]);
    if (!item || !entries[item.path]) continue;
    const doc = decode(entries[item.path]);
    const docDir = item.path.includes("/") ? item.path.slice(0, item.path.lastIndexOf("/")) : "";
    for (const image of doc.matchAll(imageTagPattern)) {
      const joined = joinPath(docDir, image[1]);
      const resolved = resolveEntryPath(entries, joined);
      if (resolved && isImagePath(resolved) && !ordered.includes(resolved)) ordered.push(resolved);
    }
  }
  if (ordered.length) return ordered;
  return [...manifest.values()].filter((item) => item.media.startsWith("image/") && entries[item.path]).map((item) => item.path).sort(natural);
}

export interface ImportProgress {
  message: string;
  current?: number;
  total?: number;
  filename?: string;
}

async function expandArchive(
  file: File,
  kind: "archive" | "epub",
  onProgress?: (progress: ImportProgress) => void
): Promise<{ target: ImportGroup; pages: QueuedFile[] }> {
  const sizeMb = (file.size / (1024 * 1024)).toFixed(1);
  onProgress?.({
    message: L("正在读取漫画包: {name} ({sizeMb} MB)...", "Reading archive: {name} ({sizeMb} MB)...", { name: file.name, sizeMb }),
    filename: file.name,
  });
  await new Promise((r) => setTimeout(r, 16));

  const buffer = await file.arrayBuffer();
  onProgress?.({
    message: L("正在解压并提取图片: {name}...", "Extracting images: {name}...", { name: file.name }),
    filename: file.name,
  });
  await new Promise((r) => setTimeout(r, 16));

  const entries = unzipSync(new Uint8Array(buffer));
  const paths = kind === "epub" ? epubImagePaths(entries) : Object.keys(entries).filter(isImagePath).sort(natural);
  if (!paths.length) {
    throw new Error(
      kind === "epub"
        ? L("这个 EPUB 没有可翻译的漫画图片页", "No translatable manga image pages found in this EPUB")
        : L("压缩包内没有可翻译的图片", "No translatable images found in archive"),
    );
  }

  onProgress?.({
    message: L("已解析出 {n} 张画页，正在构建缓存...", "Found {n} pages, preparing cache...", { n: paths.length }),
    current: paths.length,
    total: paths.length,
    filename: file.name,
  });
  await new Promise((r) => setTimeout(r, 16));

  const target = group(file.name, kind);
  const images = paths.map((path) => new File([entries[path]], path.split("/").pop() || path, { type: imageMime(path) }));
  return { target, pages: queuedFromFiles(images, target, paths, kind === "epub") };
}

export async function importComicInputs(
  inputs: File[],
  onProgress?: (progress: ImportProgress) => void
): Promise<ImportResult> {
  const groups: ImportGroup[] = [];
  const files: QueuedFile[] = [];
  const errors: string[] = [];
  const folders = new Map<string, File[]>();
  const totalInputs = inputs.length;

  for (const [idx, file] of inputs.entries()) {
    onProgress?.({
      message: L("正在导入 ({current}/{total}): {name}", "Importing ({current}/{total}): {name}", {
        current: idx + 1,
        total: totalInputs,
        name: file.name,
      }),
      current: idx + 1,
      total: totalInputs,
      filename: file.name,
    });
    const lower = file.name.toLowerCase();
    if (file.webkitRelativePath && isImagePath(file.webkitRelativePath)) {
      // Each folder that holds images is one volume: "Series/Vol 1/001.jpg" → "Series/Vol 1".
      const folder = file.webkitRelativePath.split("/").slice(0, -1).join("/") || L("图片目录", "Image Folder");
      folders.set(folder, [...(folders.get(folder) || []), file]);
    } else if (IMAGE_RE.test(lower)) {
      const target = group(file.name, "single");
      groups.push(target);
      files.push(...queuedFromFiles([file], target));
    } else if (lower.endsWith(".cbz") || lower.endsWith(".zip") || lower.endsWith(".epub")) {
      try {
        const result = await expandArchive(file, lower.endsWith(".epub") ? "epub" : "archive", onProgress);
        groups.push(result.target);
        files.push(...result.pages);
      } catch (error) {
        errors.push(
          L("{name}：{reason}", "{name}: {reason}", {
            name: file.name,
            reason: error instanceof Error ? error.message : L("无法读取", "Unable to read"),
          }),
        );
      }
    } else {
      errors.push(L("{name}：仅支持图片、CBZ、ZIP 与图片型 EPUB", "{name}: Only images, CBZ, ZIP, and image-based EPUB files are supported", { name: file.name }));
    }
  }

  for (const [path, folderFiles] of folders) {
    const name = path.split("/").pop() || path;
    onProgress?.({
      message: L("正在处理目录: {name} ({n} 张图片)...", "Processing folder: {name} ({n} images)...", { name, n: folderFiles.length }),
      filename: name,
    });
    const target = group(name, "folder");
    groups.push(target);
    files.push(...queuedFromFiles(folderFiles, target, folderFiles.map((file) => file.webkitRelativePath)));
  }

  const tops = new Set(inputs.map((file) => (file.webkitRelativePath ? file.webkitRelativePath.split("/")[0] : "")));
  const rootFolder = tops.size === 1 && !tops.has("") ? [...tops][0] : null;
  return { groups, files, errors, rootFolder };
}

/**
 * Series name behind a volume's name: "海边的灯塔 第2卷 [汉化]" → "海边的灯塔".
 * Used to title new works and to spot a work that a new volume belongs to.
 */
export function seriesName(name: string): string {
  let text = name.normalize("NFKC").replace(/\.(epub|cbz|zip)$/i, "");
  text = text.replace(/[[【(（][^\]】)）]*[\]】)）]/g, " ");
  text = text.replace(/第\s*\d{1,4}\s*[卷巻册冊集部话話]/g, " ");
  text = text.replace(/(?:^|[\s_\-.])(?:vol(?:ume)?|v)\.?\s*\d{1,4}\b/gi, " ");
  text = text.replace(/\d{1,4}\s*[卷巻册冊]/g, " ");
  text = text.replace(/[\s_\-.:：·]+\d{1,3}\s*$/, " ");
  text = text.replace(/[\s_\-.:：·]+$/, "").replace(/^[\s_\-.:：·]+/, "").replace(/\s+/g, " ").trim();
  return text || name.trim();
}

/** Loose key for comparing series names: case, width and punctuation do not matter. */
export function seriesKey(name: string): string {
  return seriesName(name).toLowerCase().replace(/[\s_\-.:：·・,，!！?？'"“”‘’]/g, "");
}

function xml(value: string) { return value.replace(/[<>&"']/g, (char) => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;", '"': "&quot;", "'": "&apos;" })[char] || char); }

export async function buildArchive(format: OutputFormat, title: string, pages: ExportPage[]): Promise<{ blob: Blob; filename: string }> {
  const ordered = [...pages].sort((a, b) => a.pageIndex - b.pageIndex);
  const assets: Record<string, Uint8Array> = {};
  for (const [index, page] of ordered.entries()) assets[`images/${String(index + 1).padStart(4, "0")}.png`] = new Uint8Array(await page.blob.arrayBuffer());
  if (format === "cbz" || format === "zip") {
    const zipped = zipSync(assets, { level: 0 });
    return { blob: new Blob([zipped], { type: format === "cbz" ? "application/vnd.comicbook+zip" : "application/zip" }), filename: `${title}.${format}` };
  }
  const manifest = ordered.map((_, index) => `<item id="img${index}" href="images/${String(index + 1).padStart(4, "0")}.png" media-type="image/png"/><item id="page${index}" href="pages/${String(index + 1).padStart(4, "0")}.xhtml" media-type="application/xhtml+xml"/>`).join("");
  const spine = ordered.map((_, index) => `<itemref idref="page${index}"/>`).join("");
  const nav = ordered.map((_, index) => `<li><a href="pages/${String(index + 1).padStart(4, "0")}.xhtml">${L("第 {n} 页", "Page {n}", { n: index + 1 })}</a></li>`).join("");
  const epubAssets: Record<string, Uint8Array> = { mimetype: strToU8("application/epub+zip") };
  epubAssets["META-INF/container.xml"] = strToU8(`<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container"><rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`);
  epubAssets["OEBPS/content.opf"] = strToU8(`<?xml version="1.0" encoding="UTF-8"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="book"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="book">urn:uuid:${crypto.randomUUID()}</dc:identifier><dc:title>${xml(title)}</dc:title><dc:language>${getLocale() === "en" ? "en" : "zh"}</dc:language></metadata><manifest><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>${manifest}</manifest><spine>${spine}</spine></package>`);
  epubAssets["OEBPS/nav.xhtml"] = strToU8(`<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><body><nav epub:type="toc" xmlns:epub="http://www.idpf.org/2007/ops"><ol>${nav}</ol></nav></body></html>`);
  ordered.forEach((_, index) => { const name = String(index + 1).padStart(4, "0"); epubAssets[`OEBPS/pages/${name}.xhtml`] = strToU8(`<!doctype html><html xmlns="http://www.w3.org/1999/xhtml"><head><meta name="viewport" content="width=device-width"/></head><body style="margin:0"><img src="../images/${name}.png" style="width:100%;display:block" alt="${L("第 {n} 页", "Page {n}", { n: index + 1 })}"/></body></html>`); });
  Object.entries(assets).filter(([path]) => path.startsWith("images/")).forEach(([path, data]) => { epubAssets[`OEBPS/${path}`] = data; });
  return { blob: new Blob([zipSync(epubAssets, { level: 0 })], { type: "application/epub+zip" }), filename: `${title}.epub` };
}
