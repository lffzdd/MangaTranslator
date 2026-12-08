import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { strToU8, unzipSync, zipSync } from "fflate";

const dbMocks = vi.hoisted(() => ({
  loadVolumesByProjectDB: vi.fn(),
  loadProjectPagesDB: vi.fn(),
  loadProjectPageResultThumbnailDB: vi.fn(),
}));

vi.mock("@/utils/indexedDb", () => ({
  loadVolumesByProjectDB: dbMocks.loadVolumesByProjectDB,
  loadProjectPagesDB: dbMocks.loadProjectPagesDB,
  loadProjectPageResultThumbnailDB: dbMocks.loadProjectPageResultThumbnailDB,
}));

import { buildArchive, importComicInputs } from "./comicArchive";
import { buildArchivedBooks } from "@/components/ResultGallery/types";
import {
  commandJob,
  createTranslationJob,
  listProjectJobs,
  streamJobEvents,
  type ReadyBackend,
} from "@/api/client";
import { DEFAULT_RECOMMENDED_SETTINGS, needsManagedKey, unsupportedCredentialReason } from "@/config";
import { getTranslationReadiness } from "@/context/SettingsContext";
import { classifyTranslationError, summarizeBatchErrors } from "./errorMessages";
import type { ComicProject, ComicProjectPage, CredentialHandle, ProjectVolume } from "@/types";

const backend: ReadyBackend = {
  status: "ready",
  baseUrl: "http://engine",
  nonce: "gp-nonce",
};

function sseStream(events: Array<Record<string, unknown>>): Response {
  const payload = events
    .map((ev) => `id: ${ev.seq}\nevent: job\ndata: ${JSON.stringify(ev)}\n\n`)
    .join("");
  return new Response(payload, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

describe("Frontend Golden Path regression harness", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("round-trips CBZ import -> buildArchive (CBZ & EPUB) preserving strict page order", async () => {
    // Deliberately create CBZ entries out of lexicographic order (page 10 before page 2)
    const rawCbz = zipSync({
      "ch1/page_10.png": strToU8("IMG-10"),
      "ch1/page_2.png": strToU8("IMG-02"),
      "ch1/page_1.png": strToU8("IMG-01"),
      "__MACOSX/ch1/._page_1.png": strToU8("IGNORE"),
    });
    const inputFile = new File([rawCbz], "manga_vol1.cbz", {
      type: "application/vnd.comicbook+zip",
    });

    const imported = await importComicInputs([inputFile]);
    expect(imported.errors).toEqual([]);
    expect(imported.groups).toHaveLength(1);
    expect(imported.files.map((f) => f.file.name)).toEqual([
      "page_1.png",
      "page_2.png",
      "page_10.png",
    ]);

    // Simulate translated blobs and export as CBZ
    const translatedPages = imported.files.map((f, idx) => ({
      name: f.file.name,
      blob: new Blob([`TRANS-${idx + 1}`], { type: "image/png" }),
      pageIndex: idx,
    }));
    const cbzOut = await buildArchive("cbz", "测试漫画", translatedPages);
    expect(cbzOut.filename).toBe("测试漫画.cbz");

    const unpackedCbz = unzipSync(new Uint8Array(await cbzOut.blob.arrayBuffer()));
    const cbzKeys = Object.keys(unpackedCbz).sort();
    expect(cbzKeys).toEqual([
      "images/0001.png",
      "images/0002.png",
      "images/0003.png",
    ]);
    expect(cbzKeys.map((k) => new TextDecoder().decode(unpackedCbz[k]))).toEqual([
      "TRANS-1",
      "TRANS-2",
      "TRANS-3",
    ]);

    // Export the same pages as EPUB and verify re-importing the generated EPUB preserves spine order
    const epubOut = await buildArchive("epub", "测试漫画", translatedPages);
    expect(epubOut.filename).toBe("测试漫画.epub");
    const epubFile = new File([await epubOut.blob.arrayBuffer()], epubOut.filename, {
      type: "application/epub+zip",
    });
    const reimported = await importComicInputs([epubFile]);
    expect(reimported.errors).toEqual([]);
    expect(reimported.files).toHaveLength(3);
    const reimportedTexts = await Promise.all(
      reimported.files.map((f) => f.file.text())
    );
    expect(reimportedTexts).toEqual(["TRANS-1", "TRANS-2", "TRANS-3"]);
  });

  it("compiles archive bookshelf strictly from finished projects and preserves volume order in engine mode", async () => {
    const emptyProj: ComicProject = {
      id: "p-empty",
      title: "未翻作品",
      sourceKind: "archive",
      createdAt: 1,
      updatedAt: 1,
      outputFormat: "cbz",
      volumeCount: 1,
      pageCount: 5,
      finishedCount: 0,
      status: "idle",
    };
    const activeProj: ComicProject = {
      id: "p-done",
      title: "已翻多卷作品",
      sourceKind: "archive",
      createdAt: 2,
      updatedAt: 20,
      outputFormat: "epub",
      volumeCount: 2,
      pageCount: 3,
      finishedCount: 2,
      status: "translating",
    };

    const volumes: ProjectVolume[] = [
      { id: "v2", projectId: "p-done", name: "第2卷", sourceKind: "archive", order: 1, createdAt: 2, updatedAt: 2, pageCount: 1, finishedCount: 1 },
      { id: "v1", projectId: "p-done", name: "第1卷", sourceKind: "archive", order: 0, createdAt: 1, updatedAt: 1, pageCount: 2, finishedCount: 1 },
    ];
    // Engine mode: resultBlob is undefined (stored on disk in SQLite/FS), only status === "finished"
    const pages: ComicProjectPage[] = [
      { id: "pg-v2-1", projectId: "p-done", volumeId: "v2", name: "v2_1.png", sourcePath: "v2/v2_1.png", pageIndex: 0, globalOrder: 2, status: "finished" },
      { id: "pg-v1-2", projectId: "p-done", volumeId: "v1", name: "v1_2.png", sourcePath: "v1/v1_2.png", pageIndex: 1, globalOrder: 1, status: "error" },
      { id: "pg-v1-1", projectId: "p-done", volumeId: "v1", name: "v1_1.png", sourcePath: "v1/v1_1.png", pageIndex: 0, globalOrder: 0, status: "finished" },
    ];

    dbMocks.loadVolumesByProjectDB.mockResolvedValue(volumes);
    dbMocks.loadProjectPagesDB.mockResolvedValue(pages);
    dbMocks.loadProjectPageResultThumbnailDB.mockResolvedValue(new Blob(["cover"], { type: "image/jpeg" }));

    const books = await buildArchivedBooks([emptyProj, activeProj], []);

    // Empty project with finishedCount === 0 must be excluded (matching Header archiveCount)
    expect(books).toHaveLength(1);
    expect(dbMocks.loadProjectPagesDB).toHaveBeenCalledWith("p-done", undefined, { includeThumbnails: false });
    expect(dbMocks.loadProjectPageResultThumbnailDB).toHaveBeenCalledTimes(1);
    expect(dbMocks.loadProjectPageResultThumbnailDB).toHaveBeenCalledWith("pg-v1-1");
    expect(books[0].id).toBe("p-done");
    expect(books[0].finishedPages).toBe(2);
    expect(books[0].volumes.map((v) => v.id)).toEqual(["v1", "v2"]);
    expect(books[0].volumes[0].pages.map((p) => p.id)).toEqual(["pg-v1-1"]);
    expect(books[0].volumes[1].pages.map((p) => p.id)).toEqual(["pg-v2-1"]);
  });

  it("executes job control lifecycle (create -> active query -> pause -> resume -> retry-failed with rotated handle -> SSE reconnect)", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      const href = String(url);
      if (href.endsWith("/v1/jobs") && init?.method === "POST") {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "job-1", state: "queued", pages: [] }), { status: 202 })
        );
      }
      if (href.includes("/v1/projects/p1/jobs?active=true")) {
        return Promise.resolve(
          new Response(JSON.stringify({ jobs: [{ id: "job-1", state: "paused", pages: [] }] }), { status: 200 })
        );
      }
      if (href.endsWith("/v1/jobs/job-1/pause")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "job-1", state: "paused", pages: [] }), { status: 200 })
        );
      }
      if (href.endsWith("/v1/jobs/job-1/resume")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "job-1", state: "running", pages: [] }), { status: 200 })
        );
      }
      if (href.endsWith("/v1/jobs/job-1/retry-failed")) {
        return Promise.resolve(
          new Response(JSON.stringify({ id: "job-2", state: "queued", pages: [] }), { status: 202 })
        );
      }
      if (href.endsWith("/v1/jobs/job-2/events")) {
        const hdrs = (init?.headers || {}) as Record<string, string>;
        if (!hdrs["Last-Event-ID"]) {
          return Promise.resolve(
            sseStream([
              { seq: 1, jobId: "job-2", pageId: "pg2", phase: "detection", progress: 0.25, error: null },
            ])
          );
        }
        return Promise.resolve(
          sseStream([
            { seq: 1, jobId: "job-2", pageId: "pg2", phase: "detection", progress: 0.25, error: null },
            { seq: 2, jobId: "job-2", pageId: "pg2", phase: "finished", progress: 1, error: null },
            { seq: 3, jobId: "job-2", pageId: null, phase: "completed", progress: 1, error: null },
          ])
        );
      }
      return Promise.reject(new Error(`Unexpected URL: ${href}`));
    });
    vi.stubGlobal("fetch", fetchMock);

    const job = await createTranslationJob(backend, {
      projectId: "p1",
      pageIds: ["pg1", "pg2"],
      config: { translator: { translator: "deepseek" } },
      credentialHandle: "handle-old" as CredentialHandle,
    });
    expect(job.id).toBe("job-1");

    const paused = await commandJob(backend, "job-1", "pause");
    expect(paused.state).toBe("paused");

    const active = await listProjectJobs(backend, "p1", true);
    expect(active.map((j) => j.id)).toEqual(["job-1"]);

    const resumed = await commandJob(backend, "job-1", "resume");
    expect(resumed.state).toBe("running");

    const retried = await commandJob(backend, "job-1", "retry-failed", "handle-fresh");
    expect(retried.id).toBe("job-2");
    const retryCall = fetchMock.mock.calls.find(([u]) => String(u).endsWith("/retry-failed"));
    expect(JSON.parse(String(retryCall?.[1]?.body))).toEqual({ credentialHandle: "handle-fresh" });

    const seen: number[] = [];
    await streamJobEvents(
      backend,
      "job-2",
      (event) => {
        seen.push(event.seq);
      },
      new AbortController().signal
    );
    expect(seen).toEqual([1, 2, 3]);
  });

  it("keeps defaults, readiness rules, and actionable error remediation aligned", () => {
    // Regression guard: inpaintingPrecision default must match PerformanceSection & DEFAULT_RECOMMENDED_SETTINGS
    expect(DEFAULT_RECOMMENDED_SETTINGS.inpaintingPrecision).toBe("fp16");

    // Managed vs unsupported cloud providers stay single-sourced
    expect(needsManagedKey("deepseek")).toBe(true);
    expect(needsManagedKey("gemini")).toBe(true);
    expect(needsManagedKey("custom_openai")).toBe(true);
    expect(needsManagedKey("openai")).toBe(false);
    expect(unsupportedCredentialReason("openai")).toBeTruthy();
    expect(unsupportedCredentialReason("groq")).toBeTruthy();

    // Missing model blocks readiness with a model-specific reason (not misleading API key message)
    const missingModel = getTranslationReadiness(
      "translate",
      "deepseek",
      "handle-1" as CredentialHandle,
      ""
    );
    expect(missingModel.canStart).toBe(false);
    expect(missingModel.blockedReason).toContain("模型");

    // Batch error summary guides user to the right one-click remediation
    const oomSummary = summarizeBatchErrors([
      "torch.cuda.OutOfMemoryError: CUDA out of memory",
      "Request timed out",
    ]);
    expect(oomSummary?.primary.action).toBe("low-vram");
    expect(classifyTranslationError("401 Incorrect API key").action).toBe("open-keys");
  });
});
