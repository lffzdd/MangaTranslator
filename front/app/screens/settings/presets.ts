import type { PresetProfile, TranslationSettings } from "@/types";

export const BUILTIN_PRESETS: PresetProfile[] = [
  {
    id: "preset-jp-manga",
    name: "日漫 · 竖排（推荐）",
    description: "DeepSeek + 寒蝉圆体 + Lama Large + 48px OCR",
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
    description: "寒蝉圆体 + 全大写 + 横排居中 + 2x 超分",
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
    description: "Lama Large + 选区向外微扩 15px",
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
    description: "MC2 神经网络上色 + 降噪 30 + RealESRGAN 2x",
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
