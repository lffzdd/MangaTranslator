/**
 * 多页跑分's runs, kept between sessions in a small IndexedDB database of their
 * own (the project database is not touched). A run keeps its settings, every
 * page's times and a smaller copy of every page's result. Only the newest
 * MAX_BENCH_RUNS runs are kept.
 */
import type { RunEnv } from "./machine";
import type { TranslationSettings } from "@/types";
import type { SettingChange } from "@/components/Playground/TrialSettings";

export const MAX_BENCH_RUNS = 12;

export interface BenchPage {
  /** Position in the run, from 0. */
  index: number;
  /** The work's own page (the run used a copy of it). */
  pageId: string;
  volumeId?: string;
  /** 第 N 页 in its volume, from 1. */
  pageNumber: number;
  name: string;
  /** From entering the pipeline to done, waits included. */
  durationMs: number | null;
  phaseBreakdown: Record<string, number> | null;
  queueBreakdown: Record<string, number> | null;
  error: string | null;
}

export interface BenchRun {
  id: string;
  /** 第 N 次. */
  number: number;
  createdAt: number;
  projectId: string;
  projectTitle: string;
  volumeId: string | null;
  /** Which pages, in words: 「前 20 页」, 「第 1–50 页」, 「全卷」. */
  scope: string;
  /** Where the settings came from, in words. */
  sourceName: string;
  settings: TranslationSettings;
  /** What the run changed from its source. */
  changes: SettingChange[];
  /** done: every page ran; stopped: stopped by hand; failed: the engine gave up. */
  state: "done" | "stopped" | "failed";
  error?: string;
  /** Wall-clock time from start to the last page. */
  wallMs: number;
  /** Pages the run set out to do. */
  total: number;
  pages: BenchPage[];
  /** The conditions it ran in; missing on runs from before they were recorded. */
  env?: RunEnv;
}

interface StoredPicture {
  key: string;
  runId: string;
  type: string;
  data: ArrayBuffer;
}

const DB_NAME = "manga_bench_runs";
const RUNS = "runs";
const PICTURES = "pictures";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(RUNS)) db.createObjectStore(RUNS, { keyPath: "id" });
      if (!db.objectStoreNames.contains(PICTURES)) {
        const pictures = db.createObjectStore(PICTURES, { keyPath: "key" });
        pictures.createIndex("runId", "runId");
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transact<T>(
  stores: string[],
  mode: IDBTransactionMode,
  body: (transaction: IDBTransaction) => IDBRequest<T> | void,
): Promise<T | undefined> {
  const db = await open();
  try {
    return await new Promise<T | undefined>((resolve, reject) => {
      const transaction = db.transaction(stores, mode);
      const request = body(transaction);
      transaction.oncomplete = () => resolve(request ? request.result : undefined);
      transaction.onerror = () => reject(transaction.error);
      transaction.onabort = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

const pictureKey = (runId: string, index: number) => `${runId}:${index}`;

/** Every kept run, newest first. */
export async function loadBenchRuns(): Promise<BenchRun[]> {
  const runs = (await transact<BenchRun[]>([RUNS], "readonly", (t) => t.objectStore(RUNS).getAll())) ?? [];
  return runs.sort((a, b) => b.createdAt - a.createdAt);
}

/** Keeps a run (its pictures are kept as they arrive), then drops the oldest beyond MAX_BENCH_RUNS. */
export async function saveBenchRun(run: BenchRun): Promise<void> {
  await transact([RUNS], "readwrite", (t) => {
    t.objectStore(RUNS).put(run);
  });
  const runs = await loadBenchRuns();
  const extra = runs.slice(MAX_BENCH_RUNS).map((r) => r.id);
  if (extra.length > 0) await deleteBenchRuns(extra);
}

export async function saveBenchPicture(runId: string, index: number, blob: Blob): Promise<void> {
  const data = await blob.arrayBuffer();
  await transact([PICTURES], "readwrite", (t) => {
    t.objectStore(PICTURES).put({ key: pictureKey(runId, index), runId, type: blob.type || "image/jpeg", data } satisfies StoredPicture);
  });
}

export async function loadBenchPicture(runId: string, index: number): Promise<Blob | null> {
  const stored = await transact<StoredPicture | undefined>([PICTURES], "readonly", (t) =>
    t.objectStore(PICTURES).get(pictureKey(runId, index)),
  );
  return stored ? new Blob([stored.data], { type: stored.type }) : null;
}

export async function deleteBenchRuns(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await transact([RUNS, PICTURES], "readwrite", (t) => {
    const runs = t.objectStore(RUNS);
    const byRun = t.objectStore(PICTURES).index("runId");
    for (const id of ids) {
      runs.delete(id);
      const cursor = byRun.openKeyCursor(IDBKeyRange.only(id));
      cursor.onsuccess = () => {
        const c = cursor.result;
        if (!c) return;
        t.objectStore(PICTURES).delete(c.primaryKey);
        c.continue();
      };
    }
  });
}

/** A smaller copy of a picture for keeping (longest side ``max``). */
export async function shrinkPicture(blob: Blob, max = 1400): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement("canvas");
  canvas.width = Math.round(bitmap.width * scale);
  canvas.height = Math.round(bitmap.height * scale);
  canvas.getContext("2d")!.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.86));
  return out ?? blob;
}

/** Average time of each step over the pages that finished. */
export function averageSteps(pages: BenchPage[]): Record<string, number> {
  const totals: Record<string, { ms: number; n: number }> = {};
  for (const page of pages) {
    for (const [phase, ms] of Object.entries(page.phaseBreakdown ?? {})) {
      const entry = (totals[phase] ??= { ms: 0, n: 0 });
      entry.ms += ms;
      entry.n += 1;
    }
  }
  return Object.fromEntries(Object.entries(totals).map(([phase, { ms, n }]) => [phase, Math.round(ms / n)]));
}

/** Wall time per finished page: how fast the run turned pages out. */
export function perPageMs(run: Pick<BenchRun, "wallMs" | "pages">): number | null {
  const done = run.pages.filter((p) => !p.error && p.durationMs != null).length;
  return done > 0 ? run.wallMs / done : null;
}
