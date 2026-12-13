import { describe, expect, it } from "vitest";

import type { PresetProfile, TranslationSettings } from "@/types";
import { presetMatchesSettings, presetProcessingSettings } from "./PresetSelector";

const base = {
  pipelineMode: "translate",
  translator: "gemini",
  llmModel: "gemini-3.1-flash-lite",
  activeKeyProfileId: "gemini-1",
  targetLanguage: "CHS",
  textDetector: "default",
  detectionResolution: "1536",
  ocrModel: "48px",
  inpainter: "lama_large",
  inpaintingSize: "2048",
  customUnclipRatio: 2.3,
  customBoxThreshold: 0.7,
  maskDilationOffset: 30,
  renderTextDirection: "auto",
} as TranslationSettings;

describe("presets never touch the provider connection", () => {
  it("strips translator, model and key from preset settings", () => {
    const stripped = presetProcessingSettings({
      translator: "deepseek",
      llmModel: "deepseek-flash",
      activeKeyProfileId: "deepseek-1",
      modelByProvider: { deepseek: "deepseek-flash" },
      keyProfileByProvider: { deepseek: "deepseek-1" },
      inpainter: "lama_large",
    });
    expect(stripped).toEqual({ inpainter: "lama_large" });
  });

  it("still matches a preset after the user switches provider", () => {
    // Regression: choosing Gemini after a preset flipped it to "自定义配置",
    // because the preset declared translator=deepseek.
    const legacyUserPreset: PresetProfile = {
      id: "user-1",
      name: "旧预设",
      description: "",
      settings: { translator: "deepseek", llmModel: "deepseek-flash", inpainter: "lama_large", ocrModel: "48px" },
    };
    expect(presetMatchesSettings(legacyUserPreset, base)).toBe(true);
    expect(presetMatchesSettings(legacyUserPreset, { ...base, ocrModel: "32px" })).toBe(false);
  });
});
