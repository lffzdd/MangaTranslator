import { describe, expect, it } from "vitest";

import {
  AUTO_BATCH_CAP,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CONCURRENCY,
  IN_FLIGHT_FACTOR,
  MAX_IN_FLIGHT,
  MIN_PIPELINE_VALUE,
  PIPELINE_LIMITS,
  derivePipelineLimits,
} from "./pipelineLimits";

describe("derivePipelineLimits", () => {
  it("uses the shared JSON for defaults", () => {
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: DEFAULT_CONCURRENCY })).toEqual({
      concurrency: DEFAULT_CONCURRENCY,
      batchSize: DEFAULT_BATCH_SIZE,
      inFlight: DEFAULT_CONCURRENCY * IN_FLIGHT_FACTOR,
    });
  });

  it("clamps low-VRAM to the policy floor", () => {
    expect(derivePipelineLimits({ vramProfile: "low", concurrency: 8, batchSize: 5 })).toEqual({
      concurrency: MIN_PIPELINE_VALUE,
      batchSize: MIN_PIPELINE_VALUE,
      inFlight: MIN_PIPELINE_VALUE,
    });
  });

  it("caps auto batch and in-flight from the shared spec", () => {
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: 12, batchSize: 8 })).toEqual({
      concurrency: 12,
      batchSize: AUTO_BATCH_CAP,
      inFlight: MAX_IN_FLIGHT,
    });
  });

  it("treats missing batch as autoBatchCap against concurrency", () => {
    expect(derivePipelineLimits({ vramProfile: "high", concurrency: 2 })).toEqual({
      concurrency: 2,
      batchSize: 2,
      inFlight: 2 * IN_FLIGHT_FACTOR,
    });
    expect(DEFAULT_BATCH_SIZE).toBe(PIPELINE_LIMITS.defaultBatchSize);
  });

  it("honors an explicit prefetch override without dropping below concurrency", () => {
    expect(derivePipelineLimits({
      vramProfile: "auto",
      concurrency: 2,
      batchSize: 2,
      prefetchConcurrency: 3,
    }).inFlight).toBe(3);
  });

  it("keeps concurrency=1 genuinely serial and lets high profile scale default batch size", () => {
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: 1 })).toEqual({
      concurrency: 1,
      batchSize: 1,
      inFlight: 1,
    });
    expect(derivePipelineLimits({ vramProfile: "high", concurrency: 8 })).toEqual({
      concurrency: 8,
      batchSize: 8,
      inFlight: 16,
    });
  });
});
