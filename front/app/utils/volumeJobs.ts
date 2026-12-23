import type { QueueJob } from "@/api/client";
import { volumeLabel } from "@/utils/volumeLabel";

/** What the volume list shows next to a volume. */
export interface VolumeMark {
  state: QueueJob["state"];
  /** Place among all waiting volumes, from 1; 0 when not waiting. */
  place: number;
}

/** Marks by volume, from the whole queue: places count the volumes of other works too. */
export function volumeMarks(jobs: QueueJob[]): Map<string, VolumeMark> {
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

/** 「作品 · 第 2 卷」, or just the work when it has one volume. */
export function jobTitle(job: QueueJob): string {
  if (!job.volumeName || job.volumeCount <= 1) return job.projectTitle;
  return `${job.projectTitle} · ${volumeLabel(job.volumeName, job.volumeIndex)}`;
}

/** `ids` with the item at `from` moved to `to`. */
export function moved(ids: string[], from: number, to: number): string[] {
  const next = [...ids];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item);
  return next;
}
