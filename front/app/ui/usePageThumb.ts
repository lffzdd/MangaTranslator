import { useEffect, useRef, useState } from "react";
import type { FileStatus, QueuedFile } from "@/types";
import { getBlobUrl } from "@/utils/blobUrlCache";
import {
  loadProjectPageOriginalThumbnailDB,
  loadProjectPageResultThumbnailDB,
} from "@/utils/indexedDb";

const CACHE_MAX = 600;
const cache = new Map<string, Blob>();

function cached(key: string): Blob | null {
  const hit = cache.get(key);
  if (!hit) return null;
  cache.delete(key);
  cache.set(key, hit);
  return hit;
}

function remember(key: string, blob: Blob): void {
  cache.delete(key);
  if (cache.size >= CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(key, blob);
}

/**
 * The thumbnail a page card should show: the result once the page is done,
 * otherwise the original. Thumbnails are fetched only when the card comes
 * near the viewport, and kept in a small LRU so scrolling back is free.
 */
export function usePageThumb(file: QueuedFile, status: FileStatus | undefined) {
  const finished = status?.status === "finished";
  const kind = finished ? "result" : "original";
  const key = `${file.id}:${kind}`;
  const ref = useRef<HTMLDivElement>(null);

  const directBlob: Blob | null = finished
    ? file.resultThumbnail || (status?.result instanceof Blob && status.result.size > 0 ? status.result : null)
    : file.originalThumbnail || (file.file instanceof Blob && file.file.size > 0 ? file.file : null);
  const directUrl = finished ? file.resultThumbnailUrl || null : file.originalThumbnailUrl || null;

  const [blob, setBlob] = useState<Blob | null>(() => directBlob || cached(key));

  useEffect(() => {
    if (directBlob) {
      remember(key, directBlob);
      setBlob(directBlob);
      return;
    }
    if (directUrl) {
      setBlob(null);
      return;
    }
    const hit = cached(key);
    if (hit) {
      setBlob(hit);
      return;
    }
    setBlob(null);
    const el = ref.current;
    if (!el) return;
    let cancelled = false;
    const load = async () => {
      let fetched = kind === "result" ? await loadProjectPageResultThumbnailDB(file.id) : null;
      if (!fetched || fetched.size === 0) fetched = await loadProjectPageOriginalThumbnailDB(file.id);
      if (cancelled || !fetched || fetched.size === 0) return;
      remember(key, fetched);
      setBlob(fetched);
    };
    if (typeof IntersectionObserver === "undefined") {
      void load();
      return () => {
        cancelled = true;
      };
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          observer.disconnect();
          void load();
        }
      },
      { rootMargin: "320px" },
    );
    observer.observe(el);
    return () => {
      cancelled = true;
      observer.disconnect();
    };
  }, [file.id, key, kind, directBlob, directUrl]);

  const url = blob ? getBlobUrl(blob) : directUrl;
  return { ref, url };
}
