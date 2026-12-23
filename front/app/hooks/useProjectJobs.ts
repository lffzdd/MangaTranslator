import { useCallback, useEffect, useRef, useState } from "react";
import { listProjectJobs } from "@/api/client";
import type { BackendState } from "@/utils/backend";
import { toVolumeJobs, type VolumeJob } from "@/utils/volumeJobs";

const POLL_MS = 2000;
const NONE: VolumeJob[] = [];

/**
 * Every unfinished job of the open work, running or waiting its turn, in the
 * order they run. The translation task only follows the volume on screen; this
 * covers the others. Asks again every 2 s while there is any, and whenever
 * `nudge` changes.
 */
export function useProjectJobs(backend: BackendState, projectId: string | null, nudge: string) {
  const [state, setState] = useState<{ projectId: string | null; jobs: VolumeJob[] }>({ projectId: null, jobs: NONE });
  const backendRef = useRef(backend);
  backendRef.current = backend;
  const latest = useRef(0);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const current = backendRef.current;
    if (!projectId || current.status !== "ready") return;
    try {
      const jobs = toVolumeJobs(await listProjectJobs(current, projectId, true));
      if (request !== latest.current) return;
      setState((previous) =>
        previous.projectId === projectId && JSON.stringify(previous.jobs) === JSON.stringify(jobs) ? previous : { projectId, jobs },
      );
    } catch {
      // Engine busy or restarting: keep what is known and ask again next time.
    }
  }, [projectId]);

  useEffect(() => {
    void refresh();
  }, [refresh, nudge, backend.status]);

  const jobs = state.projectId === projectId ? state.jobs : NONE;
  const any = jobs.length > 0;
  useEffect(() => {
    if (!any) return;
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [any, refresh]);

  return { jobs, refresh };
}
