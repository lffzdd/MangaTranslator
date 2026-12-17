import { describe, expect, it } from "vitest";
import { normalizePageStatus } from "@/utils/pageStatus";
import { RUN_STEPS, stageOfPhase, stageOfStatus } from "./runSteps";

describe("RUN_STEPS", () => {
  it("names the same step whether read from a live event or a stored page status", () => {
    for (const step of RUN_STEPS) {
      for (const phase of step.phases) {
        if (phase === "decode") continue; // never stored as a page status
        expect(stageOfStatus(normalizePageStatus(phase)), phase).toBe(step.stage);
        expect(stageOfPhase(phase)).toBe(step.stage);
      }
    }
  });

  it("puts a page that is admitted or downloading a model in the first step", () => {
    expect(stageOfStatus(normalizePageStatus("running"))).toBe("prepare");
    expect(stageOfStatus("model_download")).toBe("prepare");
    expect(stageOfStatus("pending")).toBeNull();
  });
});
