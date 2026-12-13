import type { FileStatus, QueuedFile, StatusKey } from "@/types";
import { pageBucket } from "@/utils/pageStatus";
import { fetchStatusText } from "@/utils/fetchStatusText";

/** The pipeline in the order the engine runs it, with the names the page cards use. */
export const PIPELINE: { keys: StatusKey[]; label: string }[] = [
  { keys: ["running_pre_translation_hooks", "model_download"], label: "准备" },
  { keys: ["detection"], label: "文本检测" },
  { keys: ["ocr", "textline_merge"], label: "文字识别" },
  { keys: ["translating"], label: "翻译" },
  { keys: ["mask-generation", "inpainting"], label: "去字修复" },
  { keys: ["upscaling", "rendering"], label: "渲染排版" },
];

export interface LivePage {
  index: number;
  status: StatusKey;
  /** What the page is doing, e.g. 「文本检测」. */
  step: string;
  /** Model download line with size and percentage, when the page waits on one. */
  download: string | null;
}

/** Pages that are being worked on right now, in page order. */
export function livePages(files: QueuedFile[], statuses: Map<string, FileStatus>): LivePage[] {
  const pages: LivePage[] = [];
  files.forEach((file, index) => {
    const status = statuses.get(file.id);
    if (!status?.status || pageBucket(status.status) !== "active") return;
    const step = fetchStatusText(status.status, null, null, null) || "处理中";
    const download =
      status.status === "model_download" ? fetchStatusText(status.status, status.progress, null, null) : null;
    pages.push({ index, status: status.status, step, download });
  });
  return pages;
}

/** How many live pages sit in each pipeline stage. */
export function stageCounts(pages: LivePage[]): number[] {
  return PIPELINE.map((stage) => pages.filter((page) => stage.keys.includes(page.status)).length);
}

/** 1-based step number of a working page in PIPELINE, or 0 when it is not in a step yet. */
export function stepNumber(status: StatusKey): number {
  return PIPELINE.findIndex((stage) => stage.keys.includes(status)) + 1;
}
