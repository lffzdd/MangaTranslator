import spec from "@resources/pipeline-limits.json";
import type { VramProfile } from "@/types";

export const PIPELINE_LIMITS = spec;

export const MIN_PIPELINE_VALUE = spec.minValue;
export const MAX_CONCURRENCY = spec.maxConcurrency;
export const DEFAULT_CONCURRENCY = spec.defaultConcurrency;
export const RECOMMENDED_CONCURRENCY = spec.recommendedConcurrency;
export const DEFAULT_BATCH_SIZE = spec.defaultBatchSize;
export const AUTO_BATCH_CAP = spec.autoBatchCap;
export const MAX_BATCH_SIZE = spec.maxBatchSize;
export const ADVANCED_BATCH_SLIDER_MAX = spec.advancedBatchSliderMax;
export const IN_FLIGHT_FACTOR = spec.inFlightFactor;
export const MAX_IN_FLIGHT = spec.maxInFlight;

export interface PipelineLimits {
  concurrency: number;
  batchSize: number;
  inFlight: number;
}

function clampPipelineInt(value: number | undefined, fallback: number, upper: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(MIN_PIPELINE_VALUE, Math.min(Math.trunc(value), upper));
}

/** Same admission math as `server.pipeline_limits.derive_pipeline_limits`. */
export function derivePipelineLimits(input: {
  vramProfile?: VramProfile | string;
  concurrency?: number;
  batchSize?: number;
  prefetchConcurrency?: number;
}): PipelineLimits {
  const profile = String(input.vramProfile || "auto").toLowerCase();
  if (profile === "low") {
    return { concurrency: MIN_PIPELINE_VALUE, batchSize: MIN_PIPELINE_VALUE, inFlight: MIN_PIPELINE_VALUE };
  }

  const concurrency = clampPipelineInt(input.concurrency ?? DEFAULT_CONCURRENCY, MIN_PIPELINE_VALUE, MAX_CONCURRENCY);
  let batchSize = input.batchSize == null
    ? (profile === "high" ? Math.min(MAX_BATCH_SIZE, concurrency) : Math.min(AUTO_BATCH_CAP, concurrency))
    : clampPipelineInt(input.batchSize, MIN_PIPELINE_VALUE, MAX_BATCH_SIZE);
  if (profile === "auto") {
    batchSize = Math.min(batchSize, AUTO_BATCH_CAP);
  }

  const baseInFlight = concurrency <= MIN_PIPELINE_VALUE ? MIN_PIPELINE_VALUE : concurrency * IN_FLIGHT_FACTOR;
  let inFlight = Math.min(MAX_IN_FLIGHT, Math.max(baseInFlight, batchSize));
  if (input.prefetchConcurrency != null) {
    const prefetch = clampPipelineInt(input.prefetchConcurrency, MIN_PIPELINE_VALUE, MAX_IN_FLIGHT);
    inFlight = Math.min(MAX_IN_FLIGHT, Math.max(concurrency, prefetch));
  }
  return { concurrency, batchSize, inFlight };
}
