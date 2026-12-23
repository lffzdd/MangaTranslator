export type StatusKey =
  | "upload"
  | "pending"
  | "running_pre_translation_hooks"
  | "model_download"
  | "detection"
  | "ocr"
  | "textline_merge"
  | "mask-generation"
  | "inpainting"
  | "upscaling"
  | "translating"
  | "rendering"
  | "finished"
  | "interrupted"
  | "error"
  | "error-upload"
  | "error-lang"
  | "error-translating"
  | "error-too-large"
  | "error-disconnect"
  | null;

export interface ChunkProcessingResult {
  updatedBuffer: Uint8Array;
  terminalStatus: "finished" | "error" | null;
}

export const processingStatuses = [
  "upload",
  "pending",
  "running_pre_translation_hooks",
  "model_download",
  "detection",
  "ocr",
  "textline_merge",
  "mask-generation",
  "inpainting",
  "upscaling",
  "translating",
  "rendering",
];

/**
 * Two different identifiers travel as "an opaque string", which is exactly how
 * the tuning lab once sent a keychain profile id where the engine expected a
 * credential handle. Branding both turns that mix-up into a compile error.
 */
declare const credentialHandleBrand: unique symbol;
declare const keyProfileIdBrand: unique symbol;

/** Engine-side handle minted by the Tauri host from the process-memory credential vault. */
export type CredentialHandle = string & { readonly [credentialHandleBrand]: true };

/** Local keychain profile id (`{provider}-{timestamp}`). The secret itself never leaves the keychain. */
export type KeyProfileId = string & { readonly [keyProfileIdBrand]: true };

/** The single value a job may carry: which profile, which provider it belongs to, and its live handle. */
export interface CredentialBinding {
  profileId: KeyProfileId;
  /** Provider the profile was saved for, as reported by the desktop host. */
  provider: string;
  label: string;
  handle: CredentialHandle;
}

/** Narrow a persisted/serialized id into the profile-id namespace. Use only at storage or IPC boundaries. */
export const asKeyProfileId = (value: string): KeyProfileId => value as KeyProfileId;

export type TranslatorKey =  
  | "youdao"  
  | "baidu"  
  | "deepl"  
  | "papago"  
  | "caiyun"  
  | "sakura"  
  | "offline"  
  | "openai"  
  | "deepseek"  
  | "groq"  
  | "gemini"  
  | "antigravity"
  | "custom_openai"  
  | "nllb"  
  | "nllb_big"  
  | "sugoi"  
  | "jparacrawl"  
  | "jparacrawl_big"  
  | "m2m100"  
  | "m2m100_big"  
  | "mbart50"  
  | "qwen2"  
  | "qwen2_big"  
  | "none";  

export const validTranslators: TranslatorKey[] = [  
  "youdao",  
  "baidu",  
  "deepl",  
  "papago",  
  "caiyun",  
  "sakura",  
  "offline",  
  "openai",  
  "deepseek",  
  "groq",  
  "gemini",  
  "antigravity",
  "custom_openai",  
  "nllb",  
  "nllb_big",  
  "sugoi",  
  "jparacrawl",  
  "jparacrawl_big",  
  "m2m100",  
  "m2m100_big",  
  "mbart50",  
  "qwen2",  
  "qwen2_big",  
  "none",  
];  

export interface PageUsageSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  thinkingTokens: number;
  requests: number;
  retries: number;
  splits: number;
  textBlocks: number;
  sourceChars: number;
  translator?: string | null;
  model?: string | null;
}

export interface FileStatus {
  status: StatusKey | null;
  progress: string | null;
  queuePos: string | null;
  result: Blob | null;
  error: string | null;
  durationMs?: number | null;
  phaseBreakdown?: Record<string, number> | null;
  lastTranslator?: string | null;
  lastModel?: string | null;
  lastJobId?: string | null;
  lastUsage?: PageUsageSummary | null;
  /** Local receipt time of the most recent backend event. */
  updatedAt?: number | null;
  /** When the page entered its current step (ms since the epoch, engine time), while it runs. */
  stepSince?: number | null;
}

export interface QueuedFile {
  id: string;
  file: File;
  sourcePath: string;
  groupId: string;
  pageIndex: number;
  originalThumbnail?: Blob | null;
  resultThumbnail?: Blob | null;
  originalThumbnailUrl?: string | null;
  resultThumbnailUrl?: string | null;
}

export type SourceKind = "single" | "folder" | "archive" | "epub";
export type OutputFormat = "cbz" | "epub" | "zip";

export interface ImportGroup {
  id: string;
  name: string;
  kind: SourceKind;
}

export type TaskState =
  | "idle"
  /** Waiting behind this work's other volumes. */
  | "queued"
  | "running"
  | "paused"
  | "canceling"
  | "interrupted"
  | "finished";

export interface ComicProject {
  id: string;
  title: string;
  description?: string;
  sourceKind: SourceKind;
  createdAt: number;
  updatedAt: number;
  outputFormat: OutputFormat;
  volumeCount: number;
  pageCount: number;
  finishedCount: number;
  /** Pages whose translation failed; from the engine, absent in the browser-only store. */
  failedCount?: number;
  coverThumbnailUrl?: string;
  coverThumbnailVersion?: number;
  status: "idle" | "translating" | "paused" | "completed" | "error";
  volumeSortMode?: "auto" | "manual";
}

export interface ProjectVolume {
  id: string;
  projectId: string;
  name: string;
  sourceKind: SourceKind;
  coverThumbnailUrl?: string;
  coverThumbnailVersion?: number;
  order: number;
  pageCount: number;
  finishedCount: number;
  /** Pages whose translation failed; from the engine. */
  failedCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ComicProjectPage {
  id: string;
  projectId: string;
  volumeId: string;
  pageIndex: number;
  globalOrder: number;
  name: string;
  sourcePath: string;
  originalBlob?: Blob | null;
  resultBlob?: Blob | null;
  originalThumbnail?: Blob | null;
  resultThumbnail?: Blob | null;
  originalThumbnailUrl?: string | null;
  resultThumbnailUrl?: string | null;
  status: StatusKey;
  progress?: string | null;
  queuePos?: string | null;
  error?: string | null;
  durationMs?: number | null;
  phaseBreakdown?: Record<string, number> | null;
  lastTranslator?: string | null;
  lastModel?: string | null;
  lastJobId?: string | null;
  lastUsage?: PageUsageSummary | null;
  updatedAt?: number;
}

export type PipelineMode = "translate" | "raw" | "upscale" | "colorize";

export interface FontOption {
  name: string;
  filename: string;
  path: string;
  is_default?: boolean;
}

export interface DictionaryEntry {
  id: string;
  src: string;
  dst: string;
}

export interface PresetProfile {
  id: string;
  name: string;
  description?: string;
  settings: Partial<TranslationSettings>;
}

export interface TranslationSettings {
  pipelineMode?: PipelineMode;
  detectionResolution: string;
  textDetector: string;
  ocrModel: string;
  renderTextDirection: string;
  translator: TranslatorKey;
  targetLanguage: string;
  /** Persisted selection only; the secret itself stays in Keychain. */
  llmModel?: string;
  /**
   * Persisted selection only, surfaced from storage as a plain string. This is
   * a keychain profile id (never a credential handle): the engine handle is
   * re-minted from it on every cold start via `asKeyProfileId`.
   */
  activeKeyProfileId?: string | null;
  inpaintingSize: string;
  customUnclipRatio: number;
  customBoxThreshold: number;
  /** Probability a pixel needs to count as text in the detector's map. */
  customTextThreshold?: number;
  maskDilationOffset: number;
  /** "fit_text" erases the strokes, "fill" each text line's whole box. */
  maskMethod?: string;
  inpainter: string;

  // Typography
  fontPath?: string;
  fontSizeOffset?: number;
  fontSizeMinimum?: number;
  disableFontBorder?: boolean;
  alignment?: "auto" | "left" | "center" | "right";
  lineSpacing?: number;
  uppercase?: boolean;
  fontColor?: string;

  // Enhance: Upscaling (RealESRGAN / Waifu2x)
  enableUpscale?: boolean;
  upscaler?: string;
  upscaleRatio?: number;
  revertUpscaling?: boolean;

  // Enhance: Colorization (MC2)
  enableColorize?: boolean;
  colorizer?: string;
  colorizationSize?: number;
  denoiseSigma?: number;

  // Vision Advanced
  detInvert?: boolean;

  // Rules & Dictionaries
  preDict?: DictionaryEntry[];
  postDict?: DictionaryEntry[];
  filterText?: string;
  skipLang?: string;

  // Prompt Engineering
  temperature?: number;
  systemPrompt?: string;

  // Performance & VRAM Protection
  maxConcurrency?: number;
  vramProfile?: VramProfile;
  batchSize?: number;
  inpaintingPrecision?: InpaintPrecision;
}

export type VramProfile = "auto" | "high" | "low";
export type InpaintPrecision = "fp16" | "bf16" | "fp32";

export interface LogEntry {
  id: string;
  timestamp: number;
  time: string;
  level: string;
  logger: string;
  message: string;
}

export interface FinishedImage {
  id: string;
  originalName: string;
  result: Blob;
  finishedAt: Date;
  settings: TranslationSettings;
  groupId?: string;
  groupName?: string;
  groupKind?: SourceKind;
  pageIndex?: number;
}
