import { afterEach, describe, expect, it, vi } from "vitest";

const save = vi.fn();
vi.mock("@tauri-apps/plugin-dialog", () => ({
  save: (...args: unknown[]) => save(...args),
}));

import { exportProjectDirectly } from "./exportUtils";

const backend = { status: "ready" as const, baseUrl: "http://engine", nonce: "n" };

afterEach(() => {
  save.mockReset();
  vi.unstubAllGlobals();
});

describe("exportProjectDirectly", () => {
  it("does not treat a missing save dialog as user cancel", async () => {
    save.mockRejectedValue(new Error("plugin missing"));
    const fetchMock = vi.fn().mockResolvedValue(new Response("archive", { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("URL", {
      createObjectURL: () => "blob:x",
      revokeObjectURL: () => undefined,
    });
    const click = vi.fn();
    vi.stubGlobal("document", {
      createElement: () => ({ href: "", download: "", click, style: {} }),
      body: { appendChild: () => undefined, removeChild: () => undefined },
    });

    const result = await exportProjectDirectly(backend, "p", undefined, "cbz", "book");

    expect(result.status).toBe("ok");
    expect(result.savedToDisk).toBe(false);
    expect(result.targetPath).toBeUndefined();
    expect(result.filename).toBe("book.cbz");
    expect(fetchMock).toHaveBeenCalled();
    const body = JSON.parse(fetchMock.mock.calls[0][1].body as string);
    expect(body.targetPath).toBeNull();
  });

  it("returns cancelled when the user dismisses the save dialog", async () => {
    save.mockResolvedValue(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);

    const result = await exportProjectDirectly(backend, "p", undefined, "cbz", "book");

    expect(result.status).toBe("cancelled");
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
