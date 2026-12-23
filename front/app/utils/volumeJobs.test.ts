import { describe, expect, it } from "vitest";
import type { TranslationJob } from "@/api/client";
import { currentJob, toVolumeJobs, volumeMarks } from "./volumeJobs";

const job = (id: string, state: TranslationJob["state"], pages: string[] = ["queued"]): TranslationJob => ({
  id,
  projectId: "p",
  volumeId: `v-${id}`,
  state,
  pages: pages.map((page, position) => ({ pageId: `${id}-${position}`, position, state: page, error: null })),
});

describe("volume jobs", () => {
  // The engine answers newest first.
  const jobs = toVolumeJobs([job("c", "queued"), job("b", "queued"), job("a", "running", ["completed", "failed", "running"])]);

  it("lists jobs in the order they run, with their progress", () => {
    expect(jobs.map((item) => item.id)).toEqual(["a", "b", "c"]);
    expect(jobs[0]).toMatchObject({ state: "running", done: 1, failed: 1, total: 3 });
  });

  it("numbers the waiting volumes only", () => {
    const marks = volumeMarks(jobs);
    expect(marks.get("v-a")).toEqual({ state: "running", place: 0 });
    expect(marks.get("v-b")).toEqual({ state: "queued", place: 1 });
    expect(marks.get("v-c")).toEqual({ state: "queued", place: 2 });
  });

  it("shows the job under way rather than one waiting", () => {
    expect(currentJob([...jobs].reverse())?.id).toBe("a");
    expect(currentJob(jobs.slice(1))?.id).toBe("b");
    expect(currentJob([])).toBeUndefined();
  });

  it("treats a pausing job as paused", () => {
    expect(toVolumeJobs([job("a", "pausing")])[0].state).toBe("paused");
  });
});
