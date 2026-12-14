import { describe, expect, it } from "vitest";
import { engineShare, estimateMemory, recommendSettings } from "./recommend";

const GB = 1024 ** 3;

describe("recommendSettings", () => {
  it("keeps the engine within its share of memory, best quality first", () => {
    for (const size of [16, 24, 32, 64]) {
      const rec = recommendSettings({ memoryTotal: size * GB });
      expect(rec.peak!).toBeLessThanOrEqual(rec.budget!);
    }
    expect(recommendSettings({ memoryTotal: 32 * GB })).toMatchObject({
      detectionResolution: "2048",
      inpaintingSize: "2048",
    });
  });

  it("matches what was measured on a simulated 16 GB machine", () => {
    // Inpainting 1024 peaked at 8.1–9.4 GB; 2048 at 9.6–10.4 GB, over the 9.6 GB share.
    const machine = { memoryTotal: 16 * GB };
    const small = estimateMemory(
      { detectionResolution: "1536", inpaintingSize: "1024" },
      machine,
    )!;
    const large = estimateMemory(
      { detectionResolution: "1536", inpaintingSize: "2048" },
      machine,
    )!;
    expect(small.peak).toBeGreaterThanOrEqual(9.4 * GB);
    expect(small.fits).toBe(true);
    expect(large.fits).toBe(false);
  });

  it("says so when even the smallest settings are over the share", () => {
    const rec = recommendSettings({ memoryTotal: 8 * GB });
    expect(rec).toMatchObject({
      detectionResolution: "1024",
      inpaintingSize: "1024",
    });
    expect(rec.why).toContain("关掉别的程序");
  });

  it("sizes a separate graphics card by its own memory", () => {
    expect(
      recommendSettings({ memoryTotal: 32 * GB, vramTotal: 6 * GB })
        .inpaintingSize,
    ).toBe("1024");
    expect(
      recommendSettings({ memoryTotal: 32 * GB, vramTotal: 12 * GB })
        .inpaintingSize,
    ).toBe("2048");
  });

  it("falls back to middling settings when memory is unknown", () => {
    expect(recommendSettings({ memoryTotal: null }).peak).toBeNull();
  });
});

describe("engineShare", () => {
  it("lets 全速 plan with more of the machine than 自动", () => {
    const machine = { memoryTotal: 16 * 1024 ** 3, vramTotal: null };
    const settings = { detectionResolution: "1536", inpaintingSize: "2048" };
    const auto = estimateMemory(
      settings,
      machine,
      "lama_large",
      engineShare("auto"),
    )!;
    const full = estimateMemory(
      settings,
      machine,
      "lama_large",
      engineShare("high"),
    )!;
    expect(full.budget).toBeGreaterThan(auto.budget);
    expect(engineShare("low")).toBe(engineShare("auto"));
    expect(engineShare(undefined)).toBe(engineShare("auto"));
  });
});
