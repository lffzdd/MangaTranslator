import { afterEach, describe, expect, it, vi } from "vitest";

import type { CredentialHandle } from "@/types";
import { createTranslationJob, fetchPageBlob, fetchPageThumbnail, listProjectPages, streamJobEvents, type ReadyBackend } from "./client";

const backend: ReadyBackend = { status: "ready", baseUrl: "http://engine", nonce: "nonce" };
// Tests fabricate the engine handle; the host mints the real ones.
const handle = "opaque" as CredentialHandle;

function sse(event: Record<string, unknown>): Response {
  return new Response(`id: ${event.seq}\nevent: job\ndata: ${JSON.stringify(event)}\n\n`, {
    status: 200,
    headers: { "Content-Type": "text/event-stream" },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("versioned engine client", () => {
  it("never adds an API key to a job payload", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: "j", state: "queued", pages: [] }), { status: 202 }));
    vi.stubGlobal("fetch", fetchMock);
    await createTranslationJob(backend, { projectId: "p", pageIds: ["pg"], config: {}, credentialHandle: handle });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.credentialHandle).toBe("opaque");
    expect(JSON.stringify(body)).not.toContain("api_key");
  });

  it("bypasses the browser cache when retrieving a replaced result image", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("new result", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchPageBlob(backend, "pg", "result");

    expect(fetchMock.mock.calls[0][1].cache).toBe("no-store");
  });

  it("requests page thumbnails from the dedicated preview route", async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response("thumb", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);

    await fetchPageThumbnail(backend, "pg", "original");

    expect(String(fetchMock.mock.calls[0][0])).toContain("/v1/pages/pg/thumbnail/original");
    expect(fetchMock.mock.calls[0][1].cache).toBe("no-store");
  });

  it("lists project pages with thumbnails instead of full images", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const href = String(url);
      if (href.includes("/projects/p/pages")) {
        return Promise.resolve(new Response(JSON.stringify({
          pages: [{ id: "pg", name: "1.png", resultPath: "r.png" }],
        }), { status: 200 }));
      }
      return Promise.resolve(new Response("thumb", { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await listProjectPages(backend, "p");

    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes("/thumbnail/original"))).toBe(true);
    expect(urls.some((url) => url.includes("/thumbnail/result"))).toBe(true);
    expect(urls.some((url) => /\/pages\/pg\/(original|result)$/.test(url))).toBe(false);
  });

  it("skips thumbnail fetches and passes warmThumbnails=false when includeThumbnails is false", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          pages: [
            { id: "pg1", name: "1.png", resultPath: "r1.png" },
            { id: "pg2", name: "2.png", resultPath: null },
          ],
        }),
        { status: 200 }
      )
    );
    vi.stubGlobal("fetch", fetchMock);

    const pages = await listProjectPages(backend, "p", undefined, { includeThumbnails: false });

    expect(pages).toHaveLength(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0][0])).toContain("warmThumbnails=false");
  });

  it("reconnects with Last-Event-ID and suppresses duplicate events", async () => {
    const first = { seq: 1, jobId: "j", pageId: "pg", phase: "detection", progress: 0.2, error: null };
    const done = { seq: 2, jobId: "j", pageId: null, phase: "completed", progress: 1, error: null };
    const fetchMock = vi.fn().mockResolvedValueOnce(sse(first)).mockResolvedValueOnce(sse(done));
    vi.stubGlobal("fetch", fetchMock);
    const received: number[] = [];
    await streamJobEvents(backend, "j", (event) => { received.push(event.seq); }, new AbortController().signal);
    expect(received).toEqual([1, 2]);
    expect((fetchMock.mock.calls[1][1].headers as Record<string, string>)["Last-Event-ID"]).toBe("1");
  });

  it("bounds concurrent thumbnail requests when listing many pages", async () => {
    let activeThumbnails = 0;
    let peakThumbnails = 0;
    const pages = Array.from({ length: 18 }, (_, index) => ({
      id: `pg-${index}`,
      name: `${index}.png`,
      resultPath: null,
    }));
    const fetchMock = vi.fn().mockImplementation(async (url: string) => {
      const href = String(url);
      if (href.includes("/projects/p/pages")) {
        return new Response(JSON.stringify({ pages }), { status: 200 });
      }
      activeThumbnails += 1;
      peakThumbnails = Math.max(peakThumbnails, activeThumbnails);
      await new Promise((resolve) => setTimeout(resolve, 10));
      activeThumbnails -= 1;
      return new Response("thumb", { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);

    const listed = await listProjectPages(backend, "p");

    expect(listed).toHaveLength(18);
    expect(listed.map((p) => p.id)).toEqual(pages.map((p) => p.id));
    expect(peakThumbnails).toBeLessThanOrEqual(6);
  });

  it("reconnects after transient network error and fails fast on 404", async () => {
    const first = { seq: 1, jobId: "j", pageId: "pg", phase: "detection", progress: 0.2, error: null };
    const done = { seq: 2, jobId: "j", pageId: null, phase: "completed", progress: 1, error: null };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(sse(first))
      .mockRejectedValueOnce(new TypeError("Load failed"))
      .mockResolvedValueOnce(sse(first)) // duplicate seq=1 must be suppressed
      .mockResolvedValueOnce(sse(done));
    vi.stubGlobal("fetch", fetchMock);
    const received: number[] = [];
    await streamJobEvents(backend, "j", (event) => { received.push(event.seq); }, new AbortController().signal);
    expect(received).toEqual([1, 2]);
    expect(fetchMock).toHaveBeenCalledTimes(4);

    const notFoundMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ detail: "job not found" }), { status: 404 }));
    vi.stubGlobal("fetch", notFoundMock);
    await expect(
      streamJobEvents(backend, "missing", () => {}, new AbortController().signal),
    ).rejects.toThrow("job not found");
    expect(notFoundMock).toHaveBeenCalledTimes(1);
  });
});
