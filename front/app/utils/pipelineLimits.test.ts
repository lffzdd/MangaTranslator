import { describe, expect, it } from "vitest";

import {
  AUTO_BATCH_CAP,
  DEFAULT_BATCH_SIZE,
  DEFAULT_CONCURRENCY,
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
      inFlight: MAX_IN_FLIGHT,
    });
    expect(DEFAULT_BATCH_SIZE).toBe(PIPELINE_LIMITS.defaultBatchSize);
  });

  it("clamps low-VRAM to the policy floor", () => {
    expect(derivePipelineLimits({ vramProfile: "low", concurrency: 8, batchSize: 5 })).toEqual({
      concurrency: MIN_PIPELINE_VALUE,
      batchSize: MIN_PIPELINE_VALUE,
      inFlight: MIN_PIPELINE_VALUE,
    });
  });

  it("keeps translation requests, GPU batches and pages in flight apart", () => {
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: 1 })).toEqual({
      concurrency: 1,
      batchSize: AUTO_BATCH_CAP,
      inFlight: MAX_IN_FLIGHT,
    });
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: 12, batchSize: 8 }).batchSize).toBe(AUTO_BATCH_CAP);
    expect(derivePipelineLimits({ vramProfile: "high", concurrency: 2 }).batchSize).toBe(PIPELINE_LIMITS.maxBatchSize);
  });

  it("honors an explicit prefetch bound", () => {
    expect(derivePipelineLimits({ vramProfile: "auto", concurrency: 2, prefetchConcurrency: 3 }).inFlight).toBe(3);
  });
});
