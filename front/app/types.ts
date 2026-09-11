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

export interface FileStatus {
  status: StatusKey | null;
  progress: string | null;
  queuePos: string | null;
  result: Blob | null;
  error: string | null;
}

export interface QueuedFile {
  id: string;
  file: File;
  sourcePath: string;
  groupId: string;
  pageIndex: number;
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
  originalBlob: Blob;
  resultBlob?: Blob | null;
  status: StatusKey;
  progress?: string | null;
  queuePos?: string | null;
  error?: string | null;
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
  activeKeyProfileId?: string | null;
  inpaintingSize: string;
  customUnclipRatio: number;
  customBoxThreshold: number;
  maskDilationOffset: number;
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
  ignoreBubble?: number;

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
