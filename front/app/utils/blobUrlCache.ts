/**
 * Stable in-memory Blob URL cache.
 * Avoids constant createObjectURL / revokeObjectURL churn during virtual grid scrolling
 * in WebKit / Safari, eliminating white/blank card flickering.
 */

const MAX_CACHE_SIZE = 1000;
const blobToUrl = new Map<Blob | File, string>();
const urlToBlob = new Map<string, Blob | File>();

export function getBlobUrl(blob: Blob | File | null | undefined): string | null {
  if (!blob || !(blob instanceof Blob) || blob.size === 0) return null;

  const existing = blobToUrl.get(blob);
  if (existing) {
    // Re-insert to refresh LRU recency
    blobToUrl.delete(blob);
    blobToUrl.set(blob, existing);
    return existing;
  }

  // Evict oldest entries if cache exceeds capacity
  if (blobToUrl.size >= MAX_CACHE_SIZE) {
    const oldest = blobToUrl.keys().next().value;
    if (oldest) {
      const oldUrl = blobToUrl.get(oldest);
      if (oldUrl) {
        URL.revokeObjectURL(oldUrl);
        urlToBlob.delete(oldUrl);
      }
      blobToUrl.delete(oldest);
    }
  }

  try {
    const url = URL.createObjectURL(blob);
    blobToUrl.set(blob, url);
    urlToBlob.set(url, blob);
    return url;
  } catch (err) {
    console.error("Failed to create object URL for blob:", err);
    return null;
  }
}

export function revokeBlobUrl(blob: Blob | File | null | undefined): void {
  if (!blob) return;
  const url = blobToUrl.get(blob);
  if (url) {
    URL.revokeObjectURL(url);
    urlToBlob.delete(url);
    blobToUrl.delete(blob);
  }
}

export function retryBlobUrl(blob: Blob | File | null | undefined): string | null {
  if (!blob) return null;
  revokeBlobUrl(blob);
  return getBlobUrl(blob);
}

export function clearBlobUrlCache(): void {
  for (const url of blobToUrl.values()) {
    URL.revokeObjectURL(url);
  }
  blobToUrl.clear();
  urlToBlob.clear();
}
