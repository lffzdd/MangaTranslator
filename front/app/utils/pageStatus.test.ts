import { describe, expect, it } from "vitest";

import { normalizePageStatus, pageBucket } from "./pageStatus";

describe("normalizePageStatus", () => {
  it("maps engine phase names to UI statuses", () => {
    expect(normalizePageStatus("translation")).toBe("translating");
    expect(normalizePageStatus("mask")).toBe("mask-generation");
    expect(normalizePageStatus("text_merge")).toBe("textline_merge");
    expect(normalizePageStatus("queued")).toBe("pending");
  });

  it("keeps statuses the UI already knows", () => {
    expect(normalizePageStatus("finished")).toBe("finished");
    expect(normalizePageStatus("inpainting")).toBe("inpainting");
    expect(normalizePageStatus("interrupted")).toBe("interrupted");
    expect(normalizePageStatus(null)).toBeNull();
  });
});

describe("pageBucket", () => {
  it("groups pages consistently", () => {
    expect(pageBucket("finished")).toBe("finished");
    expect(pageBucket("error-disconnect")).toBe("error");
    expect(pageBucket(null)).toBe("waiting");
    expect(pageBucket("pending")).toBe("waiting");
    expect(pageBucket("interrupted")).toBe("waiting");
    expect(pageBucket("inpainting")).toBe("active");
  });
});
