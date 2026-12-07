import type { ReadyBackend } from "./client";
import { completeMigration, migrationStatus, uploadMigrationBatch } from "./client";
import {
  loadAllProjectsDB,
  loadProjectPagesDB,
  loadVolumesByProjectDB,
} from "@/utils/indexedDb";

async function sha256(blob: Blob): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
  return Array.from(new Uint8Array(digest), (value) => value.toString(16).padStart(2, "0")).join("");
}

const inflightMigrations = new Map<string, Promise<void>>();

/**
 * One-way, idempotent copy from the legacy v4 database. The old IndexedDB is
 * intentionally left untouched for at least this product version.
 */
export async function migrateIndexedDbV4(backend: ReadyBackend): Promise<void> {
  const key = `${backend.baseUrl}|${backend.nonce ?? ""}`;
  const existing = inflightMigrations.get(key);
  if (existing) return existing;
  const run = runMigrateIndexedDbV4(backend).finally(() => {
    if (inflightMigrations.get(key) === run) {
      inflightMigrations.delete(key);
    }
  });
  inflightMigrations.set(key, run);
  return run;
}

async function runMigrateIndexedDbV4(backend: ReadyBackend): Promise<void> {
  if (await migrationStatus(backend)) return;
  const projects = await loadAllProjectsDB({ source: "indexeddb" });
  const volumeGroups = await Promise.all(projects.map((project) => loadVolumesByProjectDB(project.id, { source: "indexeddb" })));
  const pageGroups = await Promise.all(projects.map((project) => loadProjectPagesDB(project.id, undefined, { source: "indexeddb" })));
  const volumes = volumeGroups.flat();
  const pages = pageGroups.flat();
  const checksums: Array<{ id: string; originalSha256: string; resultSha256: string | null }> = [];
  let originalBytes = 0;
  let resultBytes = 0;

  // Projects without pages still need to move. Sending one metadata-only
  // batch also handles a completely empty legacy database deterministically.
  if (pages.length === 0) {
    await uploadMigrationBatch(backend, { projects, volumes, pages: [] }, [], []);
  }

  for (let offset = 0; offset < pages.length; offset += 16) {
    const chunk = pages.slice(offset, offset + 16);
    const originals: Blob[] = [];
    const results: Blob[] = [];
    const manifestPages = [];
    for (const page of chunk) {
      const original = page.originalBlob;
      if (!(original instanceof Blob)) throw new Error(`旧项目页面 ${page.id} 缺少原图`);
      const result = page.resultBlob instanceof Blob ? page.resultBlob : null;
      const originalSha256 = await sha256(original);
      const resultSha256 = result ? await sha256(result) : null;
      originalBytes += original.size;
      resultBytes += result?.size || 0;
      checksums.push({ id: page.id, originalSha256, resultSha256 });
      const { originalBlob: _originalBlob, resultBlob: _resultBlob, ...metadata } = page;
      const originalIndex = originals.push(original) - 1;
      const resultIndex = result ? results.push(result) - 1 : undefined;
      manifestPages.push({ ...metadata, originalIndex, resultIndex });
    }
    await uploadMigrationBatch(
      backend,
      { projects, volumes, pages: manifestPages },
      originals,
      results,
    );
  }

  await completeMigration(backend, {
    pageCount: pages.length,
    originalBytes,
    resultBytes,
    pages: checksums,
  });
}
