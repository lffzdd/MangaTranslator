import { describe, expect, it } from "vitest";
import type { TranslationSettings } from "@/types";
import { STAGES } from "@/pipeline/stages";
import { firstAffectedStage, RUN_STEPS, STAGE_ORDER, STOP_STAGES, stageOfPhase } from "./trialStages";
import { duration, remainingMs } from "./benchmarkTiming";

describe("trial execution and benchmark display", () => {
  it("maps each engine phase to exactly one stage in UI order", () => {
    expect(STAGE_ORDER).toEqual(STAGES.map(({ id }) => id));
    expect(STOP_STAGES).toEqual(["detect", "ocr", "merge", "translate", "mask", "inpaint"]);
    for (const step of RUN_STEPS) {
      for (const phase of step.phases) expect(stageOfPhase(phase)).toBe(step.stage);
    }
    expect(stageOfPhase("unknown")).toBeNull();
  });

  it("reuses earlier stages and ignores concurrency changes", () => {
    const base = { maxConcurrency: 2, fontSizeOffset: 0, detectionResolution: "1024" } as TranslationSettings;
    expect(firstAffectedStage({ ...base, maxConcurrency: 3 }, base)).toBeNull();
    const larger = { ...base, fontSizeOffset: 2 };
    expect(firstAffectedStage(larger, base)).toBe("render");
    expect(firstAffectedStage({ ...larger, detectionResolution: "2048" }, base)).toBe("detect");
  });

  it("carries seconds into minutes and estimates only unfinished runs", () => {
    expect(duration(119900)).toBe("2 分 0 秒");
    expect(remainingMs(1000, 0, 4)).toBeNull();
    expect(remainingMs(1000, 2, 4)).toBe(1000);
    expect(remainingMs(1000, 4, 4)).toBeNull();
  });
});
