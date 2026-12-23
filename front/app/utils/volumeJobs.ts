import type { TranslationJob } from "@/api/client";

/** An unfinished job of the open work, as the volume list needs it. */
export interface VolumeJob {
  id: string;
  volumeId: string | null;
  state: "running" | "paused" | "queued";
  done: number;
  failed: number;
  total: number;
}

/** What the volume list shows next to a volume. */
export interface VolumeMark {
  state: VolumeJob["state"];
  /** Place among the waiting volumes, from 1; 0 when not waiting. */
  place: number;
}

/** The engine lists newest first; the result is in the order the jobs run. */
export function toVolumeJobs(jobs: TranslationJob[]): VolumeJob[] {
  return [...jobs].reverse().map((job) => ({
    id: job.id,
    volumeId: job.volumeId ?? null,
    state: job.state === "queued" ? "queued" : job.state === "paused" || job.state === "pausing" ? "paused" : "running",
    done: job.pages.filter((page) => page.state === "completed").length,
    failed: job.pages.filter((page) => page.state === "failed" || page.state === "interrupted").length,
    total: job.pages.length,
  }));
}

/** The job to show for a work: the one under way, else the next in line. */
export function currentJob<T extends { state: VolumeJob["state"] }>(jobs: T[]): T | undefined {
  return jobs.find((job) => job.state !== "queued") ?? jobs[0];
}

export function volumeMarks(jobs: VolumeJob[]): Map<string, VolumeMark> {
  const marks = new Map<string, VolumeMark>();
  let place = 0;
  for (const job of jobs) {
    if (job.state === "queued") place++;
    if (!job.volumeId) continue;
    // A page retranslated on its own runs beside the volume's queued job.
    if (job.state === "queued" && marks.has(job.volumeId)) continue;
    marks.set(job.volumeId, { state: job.state, place: job.state === "queued" ? place : 0 });
  }
  return marks;
}
