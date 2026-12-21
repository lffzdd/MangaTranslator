import type { StatusKey } from "@/types";
import { pageBucket } from "@/utils/pageStatus";
import { localized, type Locale, type LocalizedText } from "@/i18n";

/** What a page looks like on the map and in the grid. */
export type PageKind = "done" | "run" | "pause" | "fail" | "queue";

export function pageKind(status: StatusKey | undefined, paused: boolean): PageKind {
  const bucket = pageBucket(status);
  if (bucket === "finished") return "done";
  if (bucket === "error") return "fail";
  if (bucket === "active") return paused ? "pause" : "run";
  return "queue";
}

const KIND_LABELS: Record<PageKind, LocalizedText> = {
  done: { "zh-CN": "已完成", en: "Done" },
  run: { "zh-CN": "处理中", en: "Processing" },
  pause: { "zh-CN": "暂停于中途", en: "Paused" },
  fail: { "zh-CN": "失败", en: "Failed" },
  queue: { "zh-CN": "排队", en: "Queued" },
};

export function kindLabel(kind: PageKind, locale?: Locale): string {
  return localized(KIND_LABELS[kind], undefined, locale);
}

export const KIND_LABEL: Record<PageKind, string> = {
  get done() {
    return kindLabel("done");
  },
  get run() {
    return kindLabel("run");
  },
  get pause() {
    return kindLabel("pause");
  },
  get fail() {
    return kindLabel("fail");
  },
  get queue() {
    return kindLabel("queue");
  },
};

export const KIND_BG: Record<PageKind, string> = {
  done: "bg-ok",
  run: "bg-main",
  pause: "bg-warn",
  fail: "bg-accent",
  queue: "bg-queue",
};
