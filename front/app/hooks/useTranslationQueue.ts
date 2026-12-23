import { useCallback, useEffect, useRef, useState } from "react";
import { fetchQueue, type TranslationQueue } from "@/api/client";
import type { BackendState } from "@/utils/backend";

const POLL_MS = 2000;
const EMPTY: TranslationQueue = { held: false, jobs: [] };

/**
 * The engine's translation queue: every volume being translated or waiting,
 * whichever work it belongs to. The translation task only follows the volume
 * on screen; this covers the rest. Asked again every 2 s while there is any or
 * `busy` is set, and whenever `nudge` changes.
 */
export function useTranslationQueue(backend: BackendState, busy: boolean, nudge: string) {
  const [queue, setQueue] = useState<TranslationQueue>(EMPTY);
  const backendRef = useRef(backend);
  backendRef.current = backend;
  const latest = useRef(0);

  const accept = useCallback((next: TranslationQueue) => {
    setQueue((previous) => (JSON.stringify(previous) === JSON.stringify(next) ? previous : next));
  }, []);

  const refresh = useCallback(async () => {
    const request = ++latest.current;
    const current = backendRef.current;
    if (current.status !== "ready") return;
    try {
      const next = await fetchQueue(current);
      if (request === latest.current) accept(next);
    } catch {
      // Engine busy or restarting: keep what is known and ask again next time.
    }
  }, [accept]);

  /** Show the answer of a change at once; an older poll still under way is dropped. */
  const replace = useCallback(
    (next: TranslationQueue) => {
      latest.current++;
      accept(next);
    },
    [accept],
  );

  useEffect(() => {
    void refresh();
  }, [refresh, nudge, backend.status]);

  const poll = busy || queue.jobs.length > 0;
  useEffect(() => {
    if (!poll) return;
    const timer = window.setInterval(() => void refresh(), POLL_MS);
    return () => window.clearInterval(timer);
  }, [poll, refresh]);

  return { queue, refresh, replace };
}
