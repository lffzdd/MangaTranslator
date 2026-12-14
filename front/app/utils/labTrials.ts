/**
 * The lab's records, kept between sessions in a small IndexedDB database of
 * their own (the project database is not touched). A record is one page; it
 * holds every version tried on it. Only the newest MAX_LAB_RECORDS pages are
 * kept, with all their versions.
 */

/** Files a version kept from its steps, by the engine's step name. */
export type StoredStepFile = "mask" | "base" | "prepared" | "db" | "fragments" | "crf" | "textmap";

export interface StoredLabTrial {
  /** The engine's trial id, which a later run resumes from. */
  id: string;
  /** The page it belongs to: its content fingerprint. */
  recordKey: string;
  createdAt: number;
  /** Everything else about the version (settings, timings, regions…), as plain data. */
  meta: Record<string, unknown>;
  source: Blob;
  result: Blob;
  files: Partial<Record<StoredStepFile, Blob>>;
}

export const MAX_LAB_RECORDS = 10;
const DB_NAME = "manga_lab_records";
const STORE = "versions";

// Trials kept before records existed are not carried over.
if (typeof indexedDB !== "undefined") {
  try {
    indexedDB.deleteDatabase("manga_lab_trials");
  } catch {
    // ignore
  }
}

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) db.createObjectStore(STORE, { keyPath: "id" });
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

/** Every kept version, newest first. */
export async function loadLabTrials(): Promise<StoredLabTrial[]> {
  const all = (await run<StoredLabTrial[]>("readonly", (store) => store.getAll())) ?? [];
  return all.sort((a, b) => b.createdAt - a.createdAt);
}

/**
 * Keeps a version (in place of ``replaces``, when it updates one), then drops
 * the pages beyond MAX_LAB_RECORDS, oldest first.
 */
export async function saveLabTrial(trial: StoredLabTrial, replaces?: string): Promise<void> {
  await run("readwrite", (store) => {
    if (replaces && replaces !== trial.id) store.delete(replaces);
    return store.put(trial);
  });
  const all = await loadLabTrials();
  const pages: string[] = [];
  for (const version of all) if (!pages.includes(version.recordKey)) pages.push(version.recordKey);
  const dropped = new Set(pages.slice(MAX_LAB_RECORDS));
  if (dropped.size > 0) {
    await run("readwrite", (store) => void all.filter((v) => dropped.has(v.recordKey)).forEach((v) => store.delete(v.id)));
  }
}

export async function deleteLabTrials(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await run("readwrite", (store) => void ids.forEach((id) => store.delete(id)));
}

/** A content fingerprint, to tell whether two pictures are the same page. */
export async function fingerprint(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest).slice(0, 12), (b) => b.toString(16).padStart(2, "0")).join("");
}
