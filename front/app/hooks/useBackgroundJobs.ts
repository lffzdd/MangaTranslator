import { useCallback, useEffect, useRef, useState } from "react";
import { listProjectJobs } from "@/api/client";
import type { BackendState } from "@/utils/backend";

/** A job still running in the engine for a work that is no longer open. */
export interface BackgroundJob {
  projectId: string;
  done: number;
  failed: number;
  total: number;
  paused: boolean;
}

const POLL_MS = 2000;
const ENDED = new Set(["completed", "failed", "canceled", "interrupted"]);

/**
 * The translation task follows the open volume: leaving a volume that is
 * being translated leaves its job running in the engine, unseen. This keeps
 * an eye on such jobs (by asking the engine every 2 s) until they end, so the
 * nav and the task bar still show them.
 */
export function useBackgroundJobs(backend: BackendState) {
  const [watched, setWatched] = useState<string[]>([]);
  const [jobs, setJobs] = useState<Map<string, BackgroundJob>>(new Map());
  const backendRef = useRef(backend);
  backendRef.current = backend;

  const watch = useCallback((projectId: string) => {
    setWatched((ids) => (ids.includes(projectId) ? ids : [...ids, projectId]));
  }, []);

  useEffect(() => {
    if (watched.length === 0) return;
    let alive = true;
    const poll = async () => {
      const current = backendRef.current;
      if (current.status !== "ready") return;
      const found = new Map<string, BackgroundJob>();
      const ended: string[] = [];
      await Promise.all(
        watched.map(async (projectId) => {
          try {
            const active = await listProjectJobs(current, projectId, true);
            const job = active[0];
            if (!job) {
              ended.push(projectId);
              return;
            }
            found.set(projectId, {
              projectId,
              done: job.pages.filter((page) => page.state === "completed").length,
              failed: job.pages.filter((page) => page.state === "failed" || page.state === "interrupted").length,
              total: job.pages.length,
              paused: job.state === "paused" || job.state === "pausing",
            });
          } catch {
            // Engine busy or restarting: ask again next time.
            const previous = jobs.get(projectId);
            if (previous) found.set(projectId, previous);
          }
        }),
      );
      if (!alive) return;
      setJobs(found);
      if (ended.length > 0) setWatched((ids) => ids.filter((id) => !ended.includes(id)));
    };
    void poll();
    const timer = window.setInterval(() => void poll(), POLL_MS);
    return () => {
      alive = false;
      window.clearInterval(timer);
    };
    // `jobs` is only a fallback for a failed ask; it must not restart the timer.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [watched]);

  // Nothing watched: nothing to show.
  useEffect(() => {
    if (watched.length === 0) setJobs((current) => (current.size === 0 ? current : new Map()));
  }, [watched]);

  return { backgroundJobs: jobs, watchProject: watch };
}

export const isEndedJobState = (state: string) => ENDED.has(state);
