interface ImportMetaEnv {
  readonly VITE_API_BASE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}

declare module "@resources/pipeline-limits.json" {
  const spec: {
    minValue: number;
    maxConcurrency: number;
    defaultConcurrency: number;
    recommendedConcurrency: number;
    defaultBatchSize: number;
    autoBatchCap: number;
    maxBatchSize: number;
    advancedBatchSliderMax: number;
    inFlightFactor: number;
    maxInFlight: number;
    maxWorkerConcurrency: number;
    stageQueueSize: number;
    stageBatchCeiling: number;
    gpuStageWorkers: number;
    cpuStageWorkers: number;
    translationStageWorkers: number;
    batchWaitMs: number;
  };
  export default spec;
}

