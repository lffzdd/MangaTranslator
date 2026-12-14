/**
 * The lab's trial list, kept between sessions in a small IndexedDB database
 * of its own (the project database is not touched). Only the newest
 * MAX_LAB_TRIALS are kept, like the engine's kept steps (server/lab_trials.py).
 */

/** Files a trial kept from its steps, by the engine's step name. */
export type StoredStepFile = "mask" | "base" | "prepared" | "db" | "fragments" | "crf" | "textmap";

export interface StoredLabTrial {
  id: string;
  createdAt: number;
  /** Everything else about the trial (settings, timings, regions…), as plain data. */
  meta: Record<string, unknown>;
  source: Blob;
  result: Blob;
  files: Partial<Record<StoredStepFile, Blob>>;
}

export const MAX_LAB_TRIALS = 8;
const DB_NAME = "manga_lab_trials";
const STORE = "trials";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" }).createIndex("createdAt", "createdAt");
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function run<T>(mode: IDBTransactionMode, body: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = body(transaction.objectStore(STORE));
      transaction.oncomplete = () => resolve(request ? request.result : undefined);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

/** Newest first. */
export async function loadLabTrials(): Promise<StoredLabTrial[]> {
  const all = (await run<StoredLabTrial[]>("readonly", (store) => store.getAll())) ?? [];
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

/** Keeps a trial, then drops the oldest beyond MAX_LAB_TRIALS. */
export async function saveLabTrial(trial: StoredLabTrial): Promise<void> {
  await run("readwrite", (store) => store.put(trial));
  const all = await loadLabTrials();
  const stale = all.slice(MAX_LAB_TRIALS);
  if (stale.length > 0) await run("readwrite", (store) => void stale.forEach((t) => store.delete(t.id)));
}

export async function clearLabTrials(): Promise<void> {
  await run("readwrite", (store) => store.clear());
}

/** A content fingerprint, to tell whether two pictures are the same page. */
export async function fingerprint(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
