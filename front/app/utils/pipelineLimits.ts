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

/**
 * Same math as `server.pipeline_limits.derive_pipeline_limits`. Each limit is
 * for one resource: `concurrency` is translation requests at once, `batchSize`
 * the most pages in one GPU batch, `inFlight` the most pages inside the
 * pipeline (pages are let in by memory within it).
 */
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
  let batchSize =
    input.batchSize == null
      ? profile === "high"
        ? MAX_BATCH_SIZE
        : AUTO_BATCH_CAP
      : clampPipelineInt(input.batchSize, MIN_PIPELINE_VALUE, MAX_BATCH_SIZE);
  if (profile === "auto") {
    batchSize = Math.min(batchSize, AUTO_BATCH_CAP);
  }

  const inFlight =
    input.prefetchConcurrency != null ? clampPipelineInt(input.prefetchConcurrency, MIN_PIPELINE_VALUE, MAX_IN_FLIGHT) : MAX_IN_FLIGHT;
  return { concurrency, batchSize, inFlight };
}
