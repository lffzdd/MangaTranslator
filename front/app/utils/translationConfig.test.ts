import { describe, expect, it } from "vitest";
import { buildConfigPayload, SETTING_DEFAULTS } from "./translationConfig";
import type { TranslationSettings } from "@/types";

const base = SETTING_DEFAULTS as unknown as TranslationSettings;

describe("buildConfigPayload", () => {
  it("maps every step's settings into the engine config", () => {
    const config = buildConfigPayload({
      ...base,
      customBoxThreshold: 0.5,
      customTextThreshold: 0.4,
      ignoreBubble: 8,
      maskDilationOffset: 45,
      maskMethod: "fill",
      inpainter: "lama_mpe",
    });
    expect(config.detector).toMatchObject({ detector: "default", detection_size: 1536, box_threshold: 0.5, text_threshold: 0.4 });
    expect(config.mask_method).toBe("fill");
    expect(config.ocr).toMatchObject({ ocr: "48px", ignore_bubble: 8 });
    expect(config.mask_dilation_offset).toBe(45);
    expect(config.inpainter).toMatchObject({ inpainter: "lama_mpe", inpainting_size: 2048 });
    expect(config.colorizer).toBeUndefined();
    expect(config.upscale).toBeUndefined();
  });

  it("adds preprocessing only when it is switched on", () => {
    const config = buildConfigPayload({ ...base, enableColorize: true, enableUpscale: true, upscaleRatio: 3 });
    expect(config.colorizer).toMatchObject({ colorizer: "mc2", colorization_size: 576 });
    expect(config.upscale).toMatchObject({ upscaler: "esrgan", upscale_ratio: 3 });
  });

  it("fills settings a partial object leaves out", () => {
    const config = buildConfigPayload({ translator: "gemini" } as TranslationSettings);
    expect(config.translator).toMatchObject({ translator: "gemini", target_lang: "CHS" });
    expect(config.detector).toMatchObject({ box_threshold: 0.7, text_threshold: 0.5, unclip_ratio: 2.3 });
    expect(config.mask_method).toBe("fit_text");
  });
});
