import { describe, expect, it } from "vitest";
import type { QueueJob } from "@/api/client";
import { jobTitle, moved, volumeMarks } from "./volumeJobs";

const job = (id: string, state: QueueJob["state"], more: Partial<QueueJob> = {}): QueueJob => ({
  id,
  projectId: "p",
  projectTitle: "Book",
  volumeId: `v-${id}`,
  volumeName: `Book 第${id}卷`,
  volumeIndex: 0,
  volumeCount: 3,
  kind: "batch",
  state,
  inLine: true,
  translator: "deepseek",
  donePages: 0,
  failedPages: 0,
  totalPages: 1,
  ...more,
});

describe("volume jobs", () => {
  it("numbers the waiting volumes across all works", () => {
    const marks = volumeMarks([job("1", "running"), job("2", "queued", { projectId: "other" }), job("3", "queued")]);
    expect(marks.get("v-1")).toEqual({ state: "running", place: 0 });
    expect(marks.get("v-2")).toEqual({ state: "queued", place: 1 });
    expect(marks.get("v-3")).toEqual({ state: "queued", place: 2 });
  });

  it("shows a volume as running while one of its pages is translated on its own", () => {
    const marks = volumeMarks([job("single", "running", { volumeId: "v" }), job("1", "queued", { volumeId: "v" })]);
    expect(marks.get("v")?.state).toBe("running");
  });

  it("names the volume only when the work has several", () => {
    expect(jobTitle(job("2", "queued"))).toBe("Book · 第 2 卷");
    expect(jobTitle(job("2", "queued", { volumeCount: 1 }))).toBe("Book");
  });

  it("moves an item to another place", () => {
    expect(moved(["a", "b", "c"], 0, 2)).toEqual(["b", "c", "a"]);
    expect(moved(["a", "b", "c"], 2, 0)).toEqual(["c", "a", "b"]);
  });
});
