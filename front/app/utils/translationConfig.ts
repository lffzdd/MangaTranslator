import type { TranslationSettings } from "@/types";
import {
  DEFAULT_BATCH_SIZE,
  DEFAULT_CONCURRENCY,
  derivePipelineLimits,
} from "@/utils/pipelineLimits";

/** Defaults for settings a stored or partial object may leave out; the same as the settings context's. */
export const SETTING_DEFAULTS = {
  pipelineMode: "translate",
  detectionResolution: "1536",
  textDetector: "default",
  ocrModel: "48px",
  customUnclipRatio: 2.3,
  customBoxThreshold: 0.7,
  customTextThreshold: 0.5,
  detInvert: false,
  ignoreBubble: 0,
  inpainter: "lama_large",
  inpaintingSize: "2048",
  maskDilationOffset: 30,
  maskMethod: "fit_text",
  translator: "deepseek",
  targetLanguage: "CHS",
  llmModel: "",
  renderTextDirection: "auto",
  fontPath: "fonts/hanhua/ChillRoundF-v3.0.ttf",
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
  preDict: [],
  postDict: [],
  filterText: "",
  skipLang: "",
  temperature: 0.3,
  systemPrompt: "",
  maxConcurrency: DEFAULT_CONCURRENCY,
  vramProfile: "auto",
  batchSize: DEFAULT_BATCH_SIZE,
  inpaintingPrecision: "fp16",
} satisfies Omit<TranslationSettings, "activeKeyProfileId">;

/** The engine job config for a full set of settings. Pure: the lab builds trials with it. */
export function buildConfigPayload(
  settings: TranslationSettings,
): Record<string, unknown> {
  const s = { ...SETTING_DEFAULTS, ...stripUndefined(settings) };
  const {
    pipelineMode,
    maxConcurrency,
    batchSize,
    textDetector,
    detectionResolution,
    customBoxThreshold,
    customTextThreshold,
    customUnclipRatio,
    detInvert,
    ocrModel,
    ignoreBubble,
    renderTextDirection,
    fontPath,
    fontSizeOffset,
    fontSizeMinimum,
    disableFontBorder,
    alignment,
    lineSpacing,
    uppercase,
    fontColor,
    translator,
    targetLanguage,
    llmModel,
    temperature,
    systemPrompt,
    skipLang,
    preDict,
    postDict,
    inpainter,
    inpaintingSize,
    maskDilationOffset,
    maskMethod,
    filterText,
    enableUpscale,
    upscaler,
    upscaleRatio,
    revertUpscaling,
    enableColorize,
    colorizer,
    colorizationSize,
    denoiseSigma,
    vramProfile,
    inpaintingPrecision,
  } = s;
  const limits = derivePipelineLimits({
    vramProfile,
    concurrency: maxConcurrency,
    batchSize: batchSize === DEFAULT_BATCH_SIZE ? undefined : batchSize,
  });
  if (pipelineMode === "raw") {
    // RAW Output: Detect & Inpaint only, no translation, no render
    return {
      detector: {
        detector: textDetector,
        detection_size: Number(detectionResolution),
        box_threshold: customBoxThreshold,
        text_threshold: customTextThreshold,
        unclip_ratio: customUnclipRatio,
        det_invert: detInvert,
      },
      ocr: {
        ocr: ocrModel,
        ignore_bubble: ignoreBubble,
      },
      translator: {
        translator: "none",
      },
      render: {
        renderer: "none",
      },
      inpainter: {
        inpainter: inpainter,
        inpainting_size: Number(inpaintingSize),
        inpainting_precision:
          vramProfile === "low" ? "fp16" : inpaintingPrecision,
      },
      mask_dilation_offset: maskDilationOffset,
      mask_method: maskMethod,
      filter_text: filterText.trim() ? filterText : undefined,
      concurrency: limits.concurrency,
      batch_size: limits.batchSize,
      vram_profile: vramProfile,
    };
  }

  if (pipelineMode === "upscale") {
    // Upscale Only: Bypass detection, inpainting, translation, and rendering
    return {
      detector: { detector: "none" },
      ocr: { ocr: "32px" },
      inpainter: { inpainter: "none" },
      translator: { translator: "none" },
      render: { renderer: "none" },
      upscale: {
        upscaler,
        upscale_ratio: upscaleRatio,
        revert_upscaling: false,
      },
      concurrency: limits.concurrency,
      batch_size: limits.batchSize,
      vram_profile: vramProfile,
    };
  }

  if (pipelineMode === "colorize") {
    // Colorize Only: Bypass translation and text rendering
    return {
      detector: {
        detector: textDetector,
        detection_size: Number(detectionResolution),
      },
      ocr: { ocr: "32px" },
      inpainter: { inpainter: "none" },
      translator: { translator: "none" },
      render: { renderer: "none" },
      colorizer: {
        colorizer,
        colorization_size: colorizationSize,
        denoise_sigma: denoiseSigma,
      },
      concurrency: limits.concurrency,
      batch_size: limits.batchSize,
      vram_profile: vramProfile,
    };
  }

  // Default "translate" mode: Full Pipeline with optional Upscale & Colorize
  const configPayload: Record<string, unknown> = {
    detector: {
      detector: textDetector,
      detection_size: Number(detectionResolution),
      box_threshold: customBoxThreshold,
      text_threshold: customTextThreshold,
      unclip_ratio: customUnclipRatio,
      det_invert: detInvert,
    },
    ocr: {
      ocr: ocrModel,
      ignore_bubble: ignoreBubble,
    },
    render: {
      direction: renderTextDirection,
      alignment: alignment,
      font_path: fontPath || undefined,
      font_size_offset: fontSizeOffset,
      font_size_minimum: fontSizeMinimum,
      disable_font_border: disableFontBorder,
      line_spacing: lineSpacing !== 0 ? lineSpacing : undefined,
      uppercase: uppercase,
      font_color: fontColor.trim() ? fontColor.replace(/^#/, "") : undefined,
    },
    translator: {
      translator: translator,
      target_lang: targetLanguage,
      model: llmModel || undefined,
      temperature: temperature,
      system_prompt: systemPrompt.trim() ? systemPrompt : undefined,
      skip_lang: skipLang.trim() ? skipLang : undefined,
      pre_dict: preDict.length > 0 ? preDict : undefined,
      post_dict: postDict.length > 0 ? postDict : undefined,
    },
    inpainter: {
      inpainter: inpainter,
      inpainting_size: Number(inpaintingSize),
      inpainting_precision:
        vramProfile === "low" ? "fp16" : inpaintingPrecision,
    },
    mask_dilation_offset: maskDilationOffset,
    mask_method: maskMethod,
    filter_text: filterText.trim() ? filterText : undefined,
  };

  if (enableUpscale) {
    configPayload.upscale = {
      upscaler,
      upscale_ratio: upscaleRatio,
      revert_upscaling: revertUpscaling,
    };
  }

  if (enableColorize) {
    configPayload.colorizer = {
      colorizer,
      colorization_size: colorizationSize,
      denoise_sigma: denoiseSigma,
    };
  }

  configPayload.concurrency = limits.concurrency;
  configPayload.batch_size = limits.batchSize;
  configPayload.vram_profile = vramProfile;

  return configPayload;
}

function stripUndefined<T extends object>(value: T): Partial<T> {
  return Object.fromEntries(
    Object.entries(value).filter(([, v]) => v !== undefined),
  ) as Partial<T>;
}
