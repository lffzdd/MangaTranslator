import { describe, expect, it } from "vitest";
import type { FileStatus, QueuedFile, StatusKey } from "@/types";
import { livePages, stageCounts } from "./liveSteps";

const file = (id: string) => ({ id, file: new File([], `${id}.png`) }) as unknown as QueuedFile;
const status = (s: StatusKey, progress: string | null = null): FileStatus => ({
  status: s,
  progress,
  queuePos: null,
  result: null,
  error: null,
});

describe("livePages", () => {
  const files = ["a", "b", "c", "d", "e"].map(file);
  const statuses = new Map<string, FileStatus>([
    ["a", status("finished")],
    ["b", status("inpainting")],
    ["c", status("detection")],
    ["d", status("pending")],
    ["e", status("model_download", "model_download|修图|lama.ckpt|52428800|209715200")],
  ]);

  it("lists only pages being worked on, in page order, with their step", () => {
    const pages = livePages(files, statuses);
    expect(pages.map((p) => p.index)).toEqual([1, 2, 4]);
    expect(pages[0].step).toBe("去字修复");
    expect(pages[1].step).toBe("文本检测");
  });

  it("carries the model download line with size and percentage", () => {
    const download = livePages(files, statuses)[2].download;
    expect(download).toContain("lama.ckpt");
    expect(download).toContain("25%");
  });

  it("counts pages per pipeline stage", () => {
    // 读图准备, 文本检测, 文字识别, 合并文本行, 翻译, 遮罩细化, 去字修复, 渲染排版
    expect(stageCounts(livePages(files, statuses))).toEqual([1, 1, 0, 0, 0, 0, 1, 0]);
  });
});
