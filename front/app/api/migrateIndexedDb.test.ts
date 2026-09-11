import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  status: vi.fn(),
  upload: vi.fn(),
  complete: vi.fn(),
  projects: vi.fn(),
  volumes: vi.fn(),
  pages: vi.fn(),
}));

vi.mock("./client", () => ({
  migrationStatus: mocks.status,
  uploadMigrationBatch: mocks.upload,
  completeMigration: mocks.complete,
}));
vi.mock("@/utils/indexedDb", () => ({
  loadAllProjectsDB: mocks.projects,
  loadVolumesByProjectDB: mocks.volumes,
  loadProjectPagesDB: mocks.pages,
}));

import { migrateIndexedDbV4 } from "./migrateIndexedDb";

describe("IndexedDB v4 migration", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.status.mockResolvedValue(false);
    mocks.projects.mockResolvedValue([{ id: "p", title: "Book" }]);
    mocks.volumes.mockResolvedValue([{ id: "v", projectId: "p" }]);
    mocks.pages.mockResolvedValue([{
      id: "pg", projectId: "p", volumeId: "v", name: "1.png",
      originalBlob: new Blob(["original"]), resultBlob: new Blob(["result"]),
    }]);
  });

  it("uploads blobs and completes only after checksum accounting", async () => {
    await migrateIndexedDbV4({ status: "ready", baseUrl: "http://engine", nonce: "nonce" });
    expect(mocks.upload).toHaveBeenCalledOnce();
    const completion = mocks.complete.mock.calls[0][1];
    expect(completion.pageCount).toBe(1);
    expect(completion.originalBytes).toBe(8);
    expect(completion.resultBytes).toBe(6);
    expect(completion.pages[0].originalSha256).toMatch(/^[a-f0-9]{64}$/);
  });

  it("does not touch an already migrated database", async () => {
    mocks.status.mockResolvedValue(true);
    await migrateIndexedDbV4({ status: "ready", baseUrl: "http://engine", nonce: "nonce" });
    expect(mocks.projects).not.toHaveBeenCalled();
    expect(mocks.upload).not.toHaveBeenCalled();
  });

  it("migrates project metadata when the legacy database has no pages", async () => {
    mocks.pages.mockResolvedValue([]);
    await migrateIndexedDbV4({ status: "ready", baseUrl: "http://engine", nonce: "nonce" });
    expect(mocks.upload).toHaveBeenCalledWith(
      { status: "ready", baseUrl: "http://engine", nonce: "nonce" },
      { projects: [{ id: "p", title: "Book" }], volumes: [{ id: "v", projectId: "p" }], pages: [] },
      [],
      [],
    );
    expect(mocks.complete.mock.calls[0][1].pageCount).toBe(0);
  });
});
