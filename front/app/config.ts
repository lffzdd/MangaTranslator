import type { TranslatorKey, TranslationSettings } from "./types";
import { DEFAULT_BATCH_SIZE, DEFAULT_CONCURRENCY } from "@/utils/pipelineLimits";
import { getLocale, L, type Locale } from "@/i18n";

export interface LanguageOption {
  value: string;
  label: string;
  labelEn: string;
}

export const languageOptions: LanguageOption[] = [
  { value: "CHS", label: "简体中文", labelEn: "Simplified Chinese (简体中文)" },
  { value: "CHT", label: "繁體中文", labelEn: "Traditional Chinese (繁體中文)" },
  { value: "CSY", label: "čeština", labelEn: "Czech (čeština)" },
  { value: "NLD", label: "Nederlands", labelEn: "Dutch (Nederlands)" },
  { value: "ENG", label: "English", labelEn: "English" },
  { value: "FRA", label: "français", labelEn: "French (français)" },
  { value: "DEU", label: "Deutsch", labelEn: "German (Deutsch)" },
  { value: "HUN", label: "magyar nyelv", labelEn: "Hungarian (magyar)" },
  { value: "ITA", label: "italiano", labelEn: "Italian (italiano)" },
  { value: "JPN", label: "日本語", labelEn: "Japanese (日本語)" },
  { value: "KOR", label: "한국어", labelEn: "Korean (한국어)" },
  { value: "POL", label: "polski", labelEn: "Polish (polski)" },
  { value: "PTB", label: "português", labelEn: "Portuguese (português)" },
  { value: "ROM", label: "limba română", labelEn: "Romanian (română)" },
  { value: "RUS", label: "русский язык", labelEn: "Russian (русский)" },
  { value: "ESP", label: "español", labelEn: "Spanish (español)" },
  { value: "TRK", label: "Türk dili", labelEn: "Turkish (Türkçe)" },
  { value: "UKR", label: "українська мова", labelEn: "Ukrainian (українська)" },
  { value: "VIN", label: "Tiếng Việt", labelEn: "Vietnamese (Tiếng Việt)" },
  { value: "ARA", label: "العربية", labelEn: "Arabic (العربية)" },
  { value: "CNR", label: "crnogorski jezik", labelEn: "Montenegrin (crnogorski)" },
  { value: "SRP", label: "српски језик", labelEn: "Serbian (српски)" },
  { value: "HRV", label: "hrvatski jezik", labelEn: "Croatian (hrvatski)" },
  { value: "THA", label: "ภาษาไทย", labelEn: "Thai (ภาษาไทย)" },
  { value: "IND", label: "Indonesia", labelEn: "Indonesian (Indonesia)" },
  { value: "FIL", label: "Wikang Filipino", labelEn: "Filipino (Wikang Filipino)" },
];

export function getLanguageOptions(locale: Locale = getLocale()): Array<{ value: string; label: string }> {
  return languageOptions.map((o) => ({
    value: o.value,
    label: locale === "en" ? o.labelEn : o.label,
  }));
}

export function getLanguageLabel(code: string | null | undefined, locale: Locale = getLocale()): string {
  if (!code) return "";
  const found = languageOptions.find((o) => o.value === code);
  if (!found) return code;
  return locale === "en" ? found.labelEn : found.label;
}

export const detectionResolutions = [1024, 1536, 2048, 2560];

export const inpaintingSizes = [516, 1024, 2048, 2560];

export const textDetectorOptions = [
  { value: "default", label: "默认（DBNet，推荐）", labelEn: "Default (DBNet, Recommended)" },
  { value: "ctd", label: "CTD", labelEn: "CTD" },
  { value: "paddle", label: "Paddle", labelEn: "Paddle" },
];

export function getTextDetectorOptions(locale: Locale = getLocale()): Array<{ value: string; label: string }> {
  return textDetectorOptions.map((o) => ({
    value: o.value,
    label: locale === "en" ? o.labelEn : o.label,
  }));
}

export const ocrModelOptions = [
  { value: "48px", label: "48px OCR（推荐）", labelEn: "48px OCR (Recommended)" },
  { value: "32px", label: "32px OCR（轻量）", labelEn: "32px OCR (Lightweight)" },
  { value: "48px_ctc", label: "48px OCR CTC", labelEn: "48px OCR CTC" },
  { value: "mocr", label: "Manga OCR（实验性）", labelEn: "Manga OCR (Experimental)" },
];

export function getOcrModelOptions(locale: Locale = getLocale()): Array<{ value: string; label: string }> {
  return ocrModelOptions.map((o) => ({
    value: o.value,
    label: locale === "en" ? o.labelEn : o.label,
  }));
}

export const inpainterOptions = [
  { value: "lama_large", label: "Lama Large（推荐）", labelEn: "Lama Large (Recommended)" },
  { value: "default", label: "AOT", labelEn: "AOT" },
  { value: "lama_mpe", label: "Lama MPE", labelEn: "Lama MPE" },
  { value: "sd", label: "SD", labelEn: "SD" },
  { value: "none", label: "None", labelEn: "None" },
  { value: "original", label: "Original", labelEn: "Original" },
];

export function getInpainterOptions(locale: Locale = getLocale()): Array<{ value: string; label: string }> {
  return inpainterOptions.map((o) => ({
    value: o.value,
    label: locale === "en" ? o.labelEn : o.label,
  }));
}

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

export function getFallbackFonts(locale: Locale = getLocale()): FontItem[] {
  return [
    {
      name: L("寒蝉圆体 (ChillRound) - 汉化推荐", "ChillRound (Recommended for CJK)", undefined, locale),
      filename: "ChillRoundF-v3.0.ttf",
      path: "fonts/hanhua/ChillRoundF-v3.0.ttf",
      is_default: true,
    },
  ];
}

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
    ? L(
        "桌面版暂不支持为该引擎托管 API Key，请改用 DeepSeek / Gemini / 自定义 OpenAI 兼容接口",
        "Managed API keys are not supported for this provider in the desktop app yet. Use DeepSeek, Gemini, or an OpenAI-Compatible endpoint instead.",
      )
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

export const translatorLabelsEn: Record<TranslatorKey, string> = {
  deepseek: "DeepSeek (Recommended)",
  gemini: "Google Gemini",
  antigravity: "Antigravity CLI (Local Subscription)",
  openai: "OpenAI (GPT-4o / GPT-4o-mini)",
  custom_openai: "OpenAI-Compatible",
  groq: "Groq (Ultra-Fast)",
  offline: "Offline Engine (Sugoi)",
  sakura: "Sakura (Light Novel / Manga)",
  qwen2: "Qwen2 7B",
  qwen2_big: "Qwen2 72B",
  nllb: "Meta NLLB (Lightweight)",
  nllb_big: "Meta NLLB 3.3B",
  sugoi: "Sugoi V4 (Japanese Manga)",
  jparacrawl: "JParaCrawl",
  jparacrawl_big: "JParaCrawl Big",
  m2m100: "M2M-100 (418M)",
  m2m100_big: "M2M-100 Big (1.2B)",
  mbart50: "mBART-50",
  youdao: "Youdao Translate",
  baidu: "Baidu Translate",
  deepl: "DeepL Translate",
  papago: "Naver Papago",
  caiyun: "Caiyun Translate",
  none: "Erase Only (No Translation)",
};

export function getTranslatorLabel(key: TranslatorKey | string, locale: Locale = getLocale()): string {
  const table = locale === "en" ? translatorLabelsEn : translatorLabels;
  return (table as Record<string, string>)[key] || key;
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
