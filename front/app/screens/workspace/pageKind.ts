import type { StatusKey } from "@/types";
import { pageBucket } from "@/utils/pageStatus";

/** What a page looks like on the map and in the grid. */
export type PageKind = "done" | "run" | "pause" | "fail" | "queue";

export function pageKind(status: StatusKey | undefined, paused: boolean): PageKind {
  const bucket = pageBucket(status);
  if (bucket === "finished") return "done";
  if (bucket === "error") return "fail";
  if (bucket === "active") return paused ? "pause" : "run";
  return "queue";
}

export const KIND_LABEL: Record<PageKind, string> = {
  done: "已完成",
  run: "处理中",
  pause: "暂停于中途",
  fail: "失败",
  queue: "排队",
};

export const KIND_BG: Record<PageKind, string> = {
  done: "bg-ok",
  run: "bg-main",
  pause: "bg-warn",
  fail: "bg-accent",
  queue: "bg-queue",
};
