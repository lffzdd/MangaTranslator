import { afterEach, describe, expect, it, vi } from "vitest";

import { createTranslationJob, streamJobEvents, type ReadyBackend } from "./client";

const backend: ReadyBackend = { status: "ready", baseUrl: "http://engine", nonce: "nonce" };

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
    await createTranslationJob(backend, { projectId: "p", pageIds: ["pg"], config: {}, credentialHandle: "opaque" });
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.credentialHandle).toBe("opaque");
    expect(JSON.stringify(body)).not.toContain("api_key");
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
});
