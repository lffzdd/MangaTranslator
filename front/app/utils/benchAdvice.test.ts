import { describe, expect, it } from "vitest";
import type { TranslationSettings } from "@/types";
import { estimateMs, suggestFor } from "./benchAdvice";
import type { BenchRun } from "./benchRuns";
import { envDifferences, machineFit, memoryTight, type RunEnv, type SystemLoad } from "./machine";

const GB = 1024 ** 3;

const load = (over: Partial<SystemLoad> = {}): SystemLoad => ({
  memoryTotal: 16 * GB,
  memoryAvailable: 8 * GB,
  swapUsed: 2 * GB,
  swapTotal: 8 * GB,
  onPower: true,
  lowPower: false,
  engineVersion: "0.3.0+abc",
  ...over,
});
const env = (over: Partial<RunEnv> = {}, start: Partial<SystemLoad> = {}): RunEnv => ({
  start: load(start),
  minAvailable: 7 * GB,
  maxSwap: 2 * GB,
  warmup: true,
  ...over,
});

function run(steps: Record<string, number>, settings: Partial<TranslationSettings>, over: Partial<BenchRun> = {}): BenchRun {
  const pages = Array.from({ length: 4 }, (_, index) => ({
    index,
    pageId: `p${index}`,
    pageNumber: index + 1,
    name: `${index}.jpg`,
    durationMs: 10_000,
    phaseBreakdown: steps,
    queueBreakdown: null,
    error: null,
  }));
  return {
    id: "r",
    number: 1,
    createdAt: 0,
    projectId: "w",
    projectTitle: "W",
    volumeId: null,
    scope: "前 4 页",
    sourceName: "s",
    settings: { maxConcurrency: 2, inpaintingSize: "2048", detectionResolution: "2048", ...settings } as TranslationSettings,
    changes: [],
    state: "done",
    wallMs: 20_000,
    total: 4,
    pages,
    env: env(),
    ...over,
  };
}

describe("suggestFor", () => {
  it("points at a heavy inpainting step and offers a smaller size", () => {
    const advice = suggestFor(run({ inpainting: 6000, ocr: 1000, translation: 1000 }, {}));
    expect(advice[0].text).toContain("去字修复");
    expect(advice[0].action?.patch).toEqual({ inpaintingSize: "1024" });
  });

  it("puts short memory first and offers a smaller inpainting size", () => {
    const tight = run({ inpainting: 6000, ocr: 1000 }, {}, { env: env({ minAvailable: 1 * GB, maxSwap: 7.8 * GB }) });
    const advice = suggestFor(tight);
    expect(advice[0].tone).toBe("warn");
    // Pages in flight follow memory on their own; the size is what the user can change.
    expect(advice[0].action?.patch).toEqual({ inpaintingSize: "1024" });
  });

  it("offers more translation requests at once when translation waits dominate", () => {
    const advice = suggestFor(run({ translation: 6000, ocr: 1000 }, { inpaintingSize: "1024", maxConcurrency: 4 }));
    expect(advice.some((a) => a.action?.patch.maxConcurrency === 8)).toBe(true);
  });

  it("says there is nothing obvious to change when steps are balanced", () => {
    const advice = suggestFor(run({ inpainting: 2000, ocr: 2000, translation: 2000, detection: 1000 }, { detectionResolution: "1536" }));
    expect(advice).toHaveLength(1);
    expect(advice[0].tone).toBe("ok");
  });
});

describe("estimateMs", () => {
  it("prefers a run with the same settings", () => {
    const other = run({ ocr: 1 }, { maxConcurrency: 4 }, { id: "a", number: 2, wallMs: 80_000 });
    const same = run({ ocr: 1 }, {}, { id: "b", number: 1, wallMs: 20_000 });
    const estimate = estimateMs([other, same], same.settings, 10, ["maxConcurrency", "inpaintingSize"]);
    expect(estimate?.ms).toBe(50_000);
    expect(estimate?.basis).toContain("第 1 次");
  });
});

describe("machine", () => {
  it("sizes settings to the memory", () => {
    expect(machineFit(8 * GB).inpaintingSize).toBe("1024");
    expect(machineFit(16 * GB)).toMatchObject({ detectionResolution: "1536", inpaintingSize: "1024" });
    expect(machineFit(64 * GB)).toMatchObject({ detectionResolution: "2048", inpaintingSize: "2048" });
  });

  it("calls memory tight on little free memory or a nearly full swap", () => {
    expect(memoryTight(load({ memoryAvailable: 1 * GB }))).toBe(true);
    expect(memoryTight(load({ swapUsed: 7.5 * GB }))).toBe(true);
    expect(memoryTight(load())).toBe(false);
  });

  it("names what differed between two runs", () => {
    expect(envDifferences(env(), env())).toEqual([]);
    expect(envDifferences(env(), env({ minAvailable: 1 * GB }))).toEqual(["后一次跑的时候内存紧张"]);
    expect(envDifferences(env(), env({}, { engineVersion: "0.3.0+def" }))[0]).toContain("引擎版本不同");
    expect(envDifferences(undefined, env())[0]).toContain("旧版本");
  });

  it("explains the screenshot case: same start, engine peak and squeeze differ", () => {
    const tenth = env({ minAvailable: 1.9 * GB, maxSwap: 6.5 * GB, maxEngine: 7.7 * GB });
    const eleventh = env({ minAvailable: 0.5 * GB, maxSwap: 10.4 * GB, maxEngine: 14.8 * GB });
    const notes = envDifferences(tenth, eleventh);
    expect(notes[0]).toBe("跑的时候引擎最多占了 7.7 GB / 14.8 GB，后一次把内存挤满了");
    expect(notes.some((n) => n.includes("后一次更紧"))).toBe(true);
    expect(notes.some((n) => n.includes("交换空间差了"))).toBe(true);
  });
});
