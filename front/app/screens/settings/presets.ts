import { getLocale, type Locale } from "@/i18n";
import type { PresetProfile, TranslationSettings } from "@/types";

export interface BuiltinPresetProfile extends PresetProfile {
  nameEn: string;
  descriptionEn: string;
}

export const BUILTIN_PRESETS: BuiltinPresetProfile[] = [
  {
    id: "preset-jp-manga",
    name: "日漫 · 竖排（推荐）",
    nameEn: "Japanese Manga · Vertical (Recommended)",
    description: "DeepSeek + 寒蝉圆体 + Lama Large + 48px OCR",
    descriptionEn: "DeepSeek + ChillRound + Lama Large + 48px OCR",
    settings: {
      pipelineMode: "translate",
      translator: "deepseek",
      targetLanguage: "CHS",
      textDetector: "default",
      ocrModel: "48px",
      inpainter: "lama_large",
      fontPath: "fonts/hanhua/ChillRoundF-v3.0.ttf",
      renderTextDirection: "auto",
      fontSizeOffset: 0,
      enableUpscale: false,
      enableColorize: false,
      temperature: 0.3,
    },
  },
  {
    id: "preset-us-comic",
    name: "英文美漫",
    nameEn: "English Comics",
    description: "寒蝉圆体 + 全大写 + 横排居中 + 2x 超分",
    descriptionEn: "ChillRound + All Caps + Centered Horizontal + 2x Upscale",
    settings: {
      pipelineMode: "translate",
      targetLanguage: "ENG",
      fontPath: "fonts/hanhua/ChillRoundF-v3.0.ttf",
      renderTextDirection: "horizontal",
      uppercase: true,
      alignment: "center",
      enableUpscale: true,
      upscaler: "waifu2x",
      upscaleRatio: 2,
      revertUpscaling: true,
    },
  },
  {
    id: "preset-raw-clean",
    name: "只去字留白",
    nameEn: "Clean Text Only",
    description: "Lama Large + 选区向外微扩 15px",
    descriptionEn: "Lama Large + 15px mask dilation",
    settings: {
      pipelineMode: "raw",
      inpainter: "lama_large",
      maskDilationOffset: 15,
      detectionResolution: "2048",
    },
  },
  {
    id: "preset-colorize-bw",
    name: "黑白上色",
    nameEn: "Colorize B&W",
    description: "MC2 神经网络上色 + 降噪 30 + RealESRGAN 2x",
    descriptionEn: "MC2 neural colorizer + denoise 30 + RealESRGAN 2x",
    settings: {
      pipelineMode: "colorize",
      colorizer: "mc2",
      colorizationSize: 576,
      denoiseSigma: 30,
      enableUpscale: true,
      upscaler: "esrgan",
      upscaleRatio: 2,
    },
  },
];

export function localizedPresetName(preset: PresetProfile, locale: Locale = getLocale()): string {
  const builtin = preset as Partial<BuiltinPresetProfile>;
  if (locale === "en" && builtin.nameEn) return builtin.nameEn;
  return preset.name;
}

export function localizedPresetDescription(preset: PresetProfile, locale: Locale = getLocale()): string | undefined {
  const builtin = preset as Partial<BuiltinPresetProfile>;
  if (locale === "en" && builtin.descriptionEn) return builtin.descriptionEn;
  if (locale === "en" && preset.description === "用户自定义方案") return "Custom preset";
  return preset.description;
}

/** Whether every field a preset declares has the same value in `settings`. */
export function presetMatchesSettings(
  preset: PresetProfile,
  settings: TranslationSettings
): boolean {
  const entries = Object.entries(preset.settings) as Array<
    [keyof TranslationSettings, TranslationSettings[keyof TranslationSettings]]
  >;
  if (entries.length === 0) return false;
  for (const [key, expected] of entries) {
    if (key === "activeKeyProfileId" || key === "llmModel") continue;
    const actual = settings[key];
    if (Array.isArray(expected) || Array.isArray(actual)) {
      if (JSON.stringify(expected) !== JSON.stringify(actual)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}
