export const languageOptions = [  
  { value: "CHS", label: "简体中文" },  
  { value: "CHT", label: "繁體中文" },  
  { value: "CSY", label: "čeština" },  
  { value: "NLD", label: "Nederlands" },  
  { value: "ENG", label: "English" },  
  { value: "FRA", label: "français" },  
  { value: "DEU", label: "Deutsch" },  
  { value: "HUN", label: "magyar nyelv" },  
  { value: "ITA", label: "italiano" },  
  { value: "JPN", label: "日本語" },  
  { value: "KOR", label: "한국어" },  
  { value: "POL", label: "polski" },  
  { value: "PTB", label: "português" },  
  { value: "ROM", label: "limba română" },  
  { value: "RUS", label: "русский язык" },  
  { value: "ESP", label: "español" },  
  { value: "TRK", label: "Türk dili" },  
  { value: "UKR", label: "українська мова" },  
  { value: "VIN", label: "Tiếng Việt" },  
  { value: "ARA", label: "العربية" },  
  { value: "CNR", label: "crnogorski jezik" },  
  { value: "SRP", label: "српски језик" },  
  { value: "HRV", label: "hrvatski jezik" },  
  { value: "THA", label: "ภาษาไทย" },  
  { value: "IND", label: "Indonesia" },  
  { value: "FIL", label: "Wikang Filipino" }  
];  

export const detectionResolutions = [1024, 1536, 2048, 2560];

export const inpaintingSizes = [516, 1024, 2048, 2560];

export const textDetectorOptions = [
  { value: "default", label: "默认（DBNet，推荐）" },
  { value: "ctd", label: "CTD" },
  { value: "paddle", label: "Paddle" },
];

export const ocrModelOptions = [
  { value: "48px", label: "48px OCR（推荐）" },
  { value: "32px", label: "32px OCR（轻量）" },
  { value: "48px_ctc", label: "48px OCR CTC" },
  { value: "mocr", label: "Manga OCR（实验性）" },
];

export const inpainterOptions = [
  { value: "lama_large", label: "Lama Large（推荐）" },
  { value: "default", label: "AOT" },
  { value: "lama_mpe", label: "Lama MPE" },
  { value: "sd", label: "SD" },
  { value: "none", label: "None" },
  { value: "original", label: "Original" },
];

export const imageMimeTypes = [
  "image/png",
  "image/jpeg",
  "image/bmp",
  "image/webp",
];

export interface FontItem {
  name: string;
  filename: string;
  path: string;
  is_default?: boolean;
}

export const FALLBACK_FONTS: FontItem[] = [
  { name: "寒蝉圆体 (ChillRound) - 汉化推荐", filename: "ChillRoundF-v3.0.ttf", path: "fonts/hanhua/ChillRoundF-v3.0.ttf", is_default: true },
];

import type { TranslatorKey, TranslationSettings } from "./types";
import { DEFAULT_BATCH_SIZE, DEFAULT_CONCURRENCY } from "@/utils/pipelineLimits";

export const targetLanguages = languageOptions.map((l) => ({ id: l.value, name: l.label }));

/**
 * Providers whose API key the desktop host can actually store in the OS
 * keychain. `save_key_profile` accepts exactly these three, so any other
 * translator has no way to receive a credential in the desktop build.
 * Keep in sync with src-tauri/src/lib.rs and server/credentials.py.
 */
export const managedKeyProviders = ["gemini", "deepseek", "custom_openai"] as const;
export type ManagedKeyProvider = (typeof managedKeyProviders)[number];

/**
 * Providers authenticated through a user-installed external CLI runtime rather
 * than an API key stored in the desktop keychain.
 */
export const externalCliProviders = ["antigravity"] as const;
export type ExternalCliProvider = (typeof externalCliProviders)[number];

export type TranslatorAuthMode = "keychain" | "external_cli" | "none";

export function needsManagedKey(translator: string): translator is ManagedKeyProvider {
  return (managedKeyProviders as readonly string[]).includes(translator);
}

export function isExternalCliProvider(translator: string): translator is ExternalCliProvider {
  return (externalCliProviders as readonly string[]).includes(translator);
}

export function getTranslatorAuthMode(translator: string): TranslatorAuthMode {
  if (needsManagedKey(translator)) return "keychain";
  if (isExternalCliProvider(translator)) return "external_cli";
  return "none";
}

/**
 * Cloud engines that would need a key but have no keychain support: their
 * module-level keys are hardcoded empty (manga_translator/translators/keys.py)
 * and the desktop build never reads process environment variables, so a job
 * with these engines can never authenticate. Surfaced as an explicit block
 * instead of a late 401 from the provider.
 */
export const unsupportedCredentialTranslators: TranslatorKey[] = ["openai", "groq"];

export function unsupportedCredentialReason(translator: string): string | null {
  return unsupportedCredentialTranslators.includes(translator as TranslatorKey)
    ? "桌面版暂不支持为该引擎托管 API Key，请改用 DeepSeek / Gemini / 自定义 OpenAI 兼容接口"
    : null;
}

export const cloudTranslators: TranslatorKey[] = [
  "deepseek",
  "gemini",
  "antigravity",
  "openai",
  "custom_openai",
  "groq",
];

export const offlineTranslators: TranslatorKey[] = [
  "offline",
  "sakura",
  "qwen2",
  "qwen2_big",
  "nllb",
  "nllb_big",
  "sugoi",
  "jparacrawl",
  "jparacrawl_big",
  "m2m100",
  "m2m100_big",
  "mbart50",
];

export const freeCloudTranslators: TranslatorKey[] = [
  "youdao",
  "baidu",
  "deepl",
  "papago",
  "caiyun",
  "none",
];

export const translatorLabels: Record<TranslatorKey, string> = {
  deepseek: "DeepSeek (深度求索，推荐)",
  gemini: "Google Gemini",
  antigravity: "Antigravity CLI (本机订阅)",
  openai: "OpenAI (GPT-4o / GPT-4o-mini)",
  custom_openai: "自定义 OpenAI 兼容接口",
  groq: "Groq (超高速推理)",
  offline: "离线 Sugoi 模型 (Offline)",
  sakura: "Sakura (轻小说/漫画特化)",
  qwen2: "阿里千问 Qwen2 7B",
  qwen2_big: "阿里千问 Qwen2 72B",
  nllb: "Meta NLLB (轻量)",
  nllb_big: "Meta NLLB 3.3B",
  sugoi: "Sugoi V4 (日语漫画特化)",
  jparacrawl: "JParaCrawl",
  jparacrawl_big: "JParaCrawl Big",
  m2m100: "M2M-100 (418M)",
  m2m100_big: "M2M-100 Big (1.2B)",
  mbart50: "mBART-50",
  youdao: "有道在线翻译",
  baidu: "百度翻译",
  deepl: "DeepL 在线翻译",
  papago: "Naver Papago",
  caiyun: "彩云小译",
  none: "仅涂白 (不翻译填字)",
};

export function getTranslatorLabel(key: TranslatorKey | string): string {
  return (translatorLabels as Record<string, string>)[key] || key;
}

export const DEFAULT_RECOMMENDED_SETTINGS: Partial<TranslationSettings> = {
  pipelineMode: "translate",
  translator: "deepseek",
  targetLanguage: "CHS",
  textDetector: "default",
  detectionResolution: "1536",
  ocrModel: "48px",
  inpainter: "lama_large",
  inpaintingSize: "2048",
  maskDilationOffset: 30,
  maskMethod: "fit_text",
  fontPath: "fonts/hanhua/ChillRoundF-v3.0.ttf",
  renderTextDirection: "auto",
  fontSizeOffset: 0,
  fontSizeMinimum: -1,
  disableFontBorder: false,
  enableUpscale: false,
  upscaler: "esrgan",
  upscaleRatio: 2,
  revertUpscaling: true,
  enableColorize: false,
  colorizer: "mc2",
  colorizationSize: 576,
  denoiseSigma: 30,
  alignment: "auto",
  lineSpacing: 0,
  uppercase: false,
  fontColor: "",
  temperature: 0.3,
  systemPrompt: "",
  vramProfile: "auto",
  maxConcurrency: DEFAULT_CONCURRENCY,
  batchSize: DEFAULT_BATCH_SIZE,
  inpaintingPrecision: "fp16",
};
