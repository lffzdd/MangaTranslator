import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react";
import type { TranslatorKey, TranslationSettings, PipelineMode, DictionaryEntry, VramProfile, InpaintPrecision } from "@/types";
import { loadSettings, saveSettings } from "@/utils/localStorage";
import { loadKeyProfile } from "@/utils/backend";
import { DEFAULT_PRE_DICT_EXAMPLES, DEFAULT_POST_DICT_EXAMPLES } from "@/components/RulesManagerModal/types";

const MANAGED_KEY_TRANSLATORS = new Set<TranslatorKey>([
  "deepseek",
  "gemini",
  "custom_openai",
]);

export interface TranslationReadiness {
  canStart: boolean;
  blockedReason: string | null;
}

export function getTranslationReadiness(
  pipelineMode: PipelineMode,
  translator: TranslatorKey,
  apiKey: string,
  model = ""
): TranslationReadiness {
  // Non-translation pipeline tasks do not require translation API keys
  if (pipelineMode !== "translate") {
    return { canStart: true, blockedReason: null };
  }
  if (!MANAGED_KEY_TRANSLATORS.has(translator)) {
    return { canStart: true, blockedReason: null };
  }
  if (!apiKey.trim()) {
    return {
      canStart: false,
      blockedReason: "请先在右侧参数中选择一个 API Key",
    };
  }
  if (!model.trim()) {
    return {
      canStart: false,
      blockedReason: "请先从云端获取并选择一个可用模型",
    };
  }
  return { canStart: true, blockedReason: null };
}

export interface SettingsContextType {
  // Mode
  pipelineMode: PipelineMode;
  setPipelineMode: (val: PipelineMode) => void;

  // Vision: Detection & OCR
  detectionResolution: string;
  setDetectionResolution: (val: string) => void;
  textDetector: string;
  setTextDetector: (val: string) => void;
  ocrModel: string;
  setOcrModel: (val: string) => void;
  customUnclipRatio: number;
  setCustomUnclipRatio: (val: number) => void;
  customBoxThreshold: number;
  setCustomBoxThreshold: (val: number) => void;
  detInvert: boolean;
  setDetInvert: (val: boolean) => void;
  ignoreBubble: number;
  setIgnoreBubble: (val: number) => void;

  // Vision: Inpainting
  inpainter: string;
  setInpainter: (val: string) => void;
  inpaintingSize: string;
  setInpaintingSize: (val: string) => void;
  maskDilationOffset: number;
  setMaskDilationOffset: (val: number) => void;

  // Translation
  translator: TranslatorKey;
  setTranslator: (val: TranslatorKey) => void;
  targetLanguage: string;
  setTargetLanguage: (val: string) => void;
  llmApiKey: string;
  setLlmApiKey: (val: string) => void;
  activeKeyProfileId: string | null;
  setActiveKeyProfileId: (val: string | null) => void;
  llmModel: string;
  setLlmModel: React.Dispatch<React.SetStateAction<string>>;

  // Typography
  renderTextDirection: string;
  setRenderTextDirection: (val: string) => void;
  fontPath: string;
  setFontPath: (val: string) => void;
  fontSizeOffset: number;
  setFontSizeOffset: (val: number) => void;
  fontSizeMinimum: number;
  setFontSizeMinimum: (val: number) => void;
  disableFontBorder: boolean;
  setDisableFontBorder: (val: boolean) => void;
  alignment: "auto" | "left" | "center" | "right";
  setAlignment: (val: "auto" | "left" | "center" | "right") => void;
  lineSpacing: number;
  setLineSpacing: (val: number) => void;
  uppercase: boolean;
  setUppercase: (val: boolean) => void;
  fontColor: string;
  setFontColor: (val: string) => void;

  // Rules & Dictionaries
  preDict: DictionaryEntry[];
  setPreDict: (val: DictionaryEntry[]) => void;
  postDict: DictionaryEntry[];
  setPostDict: (val: DictionaryEntry[]) => void;
  filterText: string;
  setFilterText: (val: string) => void;
  skipLang: string;
  setSkipLang: (val: string) => void;

  // Prompt Engineering
  temperature: number;
  setTemperature: (val: number) => void;
  systemPrompt: string;
  setSystemPrompt: (val: string) => void;

  // Preset Management
  applyPreset: (settings: Partial<TranslationSettings>) => void;
  currentSettings: TranslationSettings;

  // Enhance: Upscaling (RealESRGAN)
  enableUpscale: boolean;
  setEnableUpscale: (val: boolean) => void;
  upscaler: string;
  setUpscaler: (val: string) => void;
  upscaleRatio: number;
  setUpscaleRatio: (val: number) => void;
  revertUpscaling: boolean;
  setRevertUpscaling: (val: boolean) => void;

  // Enhance: Colorization (MC2)
  enableColorize: boolean;
  setEnableColorize: (val: boolean) => void;
  colorizer: string;
  setColorizer: (val: string) => void;
  colorizationSize: number;
  setColorizationSize: (val: number) => void;
  denoiseSigma: number;
  setDenoiseSigma: (val: number) => void;

  // Concurrency & Actions
  maxConcurrency: number;
  setMaxConcurrency: (val: number) => void;
  vramProfile: VramProfile;
  setVramProfile: (val: VramProfile) => void;
  batchSize: number;
  setBatchSize: (val: number) => void;
  inpaintingPrecision: InpaintPrecision;
  setInpaintingPrecision: (val: InpaintPrecision) => void;
  onUseKey: (secret: string, profileId: string | null) => void;
  buildTranslationConfig: () => string;
  translationReadiness: TranslationReadiness;
}

const SettingsContext = createContext<SettingsContextType | null>(null);

export const SettingsProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [initialSettings] = useState<Partial<TranslationSettings>>(() => loadSettings());

  // Pipeline Mode
  const [pipelineMode, setPipelineMode] = useState<PipelineMode>(initialSettings.pipelineMode || "translate");

  // Vision
  const [detectionResolution, setDetectionResolution] = useState(initialSettings.detectionResolution || "1536");
  const [textDetector, setTextDetector] = useState(initialSettings.textDetector || "default");
  const [ocrModel, setOcrModel] = useState(initialSettings.ocrModel || "48px");
  const [customUnclipRatio, setCustomUnclipRatio] = useState<number>(initialSettings.customUnclipRatio ?? 2.3);
  const [customBoxThreshold, setCustomBoxThreshold] = useState<number>(initialSettings.customBoxThreshold ?? 0.7);
  const [detInvert, setDetInvert] = useState<boolean>(initialSettings.detInvert ?? false);
  const [ignoreBubble, setIgnoreBubble] = useState<number>(initialSettings.ignoreBubble ?? 0);

  // Inpainting
  const [inpainter, setInpainter] = useState(initialSettings.inpainter === "default" ? "lama_large" : initialSettings.inpainter || "lama_large");
  const [inpaintingSize, setInpaintingSize] = useState(initialSettings.inpaintingSize || "2048");
  const [maskDilationOffset, setMaskDilationOffset] = useState<number>(initialSettings.maskDilationOffset ?? 30);

  // Translation
  const [translator, setTranslator] = useState<TranslatorKey>(initialSettings.translator || "deepseek");
  const [targetLanguage, setTargetLanguage] = useState(initialSettings.targetLanguage || "CHS");
  const [llmApiKey, setLlmApiKey] = useState("");
  const [activeKeyProfileId, setActiveKeyProfileId] = useState<string | null>(initialSettings.activeKeyProfileId || null);
  const [llmModel, setLlmModel] = useState(initialSettings.llmModel || "");

  // Typography
  const [renderTextDirection, setRenderTextDirection] = useState(initialSettings.renderTextDirection || "auto");
  const [fontPath, setFontPath] = useState(initialSettings.fontPath || "fonts/hanhua/ChillRoundF-v3.0.ttf");
  const [fontSizeOffset, setFontSizeOffset] = useState<number>(initialSettings.fontSizeOffset ?? 0);
  const [fontSizeMinimum, setFontSizeMinimum] = useState<number>(initialSettings.fontSizeMinimum ?? -1);
  const [disableFontBorder, setDisableFontBorder] = useState<boolean>(initialSettings.disableFontBorder ?? false);

  // Enhance: Upscaling
  const [enableUpscale, setEnableUpscale] = useState<boolean>(initialSettings.enableUpscale ?? false);
  const [upscaler, setUpscaler] = useState<string>(initialSettings.upscaler || "esrgan");
  const [upscaleRatio, setUpscaleRatio] = useState<number>(initialSettings.upscaleRatio ?? 2);
  const [revertUpscaling, setRevertUpscaling] = useState<boolean>(initialSettings.revertUpscaling ?? true);

  // Enhance: Colorization
  const [enableColorize, setEnableColorize] = useState<boolean>(initialSettings.enableColorize ?? false);
  const [colorizer, setColorizer] = useState<string>(initialSettings.colorizer || "mc2");
  const [colorizationSize, setColorizationSize] = useState<number>(initialSettings.colorizationSize ?? 576);
  const [denoiseSigma, setDenoiseSigma] = useState<number>(initialSettings.denoiseSigma ?? 30);

  // Typography Advanced
  const [alignment, setAlignment] = useState<"auto" | "left" | "center" | "right">(initialSettings.alignment || "auto");
  const [lineSpacing, setLineSpacing] = useState<number>(initialSettings.lineSpacing ?? 0);
  const [uppercase, setUppercase] = useState<boolean>(initialSettings.uppercase ?? false);
  const [fontColor, setFontColor] = useState<string>(initialSettings.fontColor || "");

  // Rules & Dictionaries
  const [preDict, setPreDict] = useState<DictionaryEntry[]>(initialSettings.preDict || DEFAULT_PRE_DICT_EXAMPLES);
  const [postDict, setPostDict] = useState<DictionaryEntry[]>(initialSettings.postDict || DEFAULT_POST_DICT_EXAMPLES);
  const [filterText, setFilterText] = useState<string>(initialSettings.filterText ?? "SFX, 招募, 禁转");
  const [skipLang, setSkipLang] = useState<string>(initialSettings.skipLang || "");

  // Prompt Engineering
  const [temperature, setTemperature] = useState<number>(initialSettings.temperature ?? 0.3);
  const [systemPrompt, setSystemPrompt] = useState<string>(initialSettings.systemPrompt || "");

  // Performance & VRAM Protection
  const [maxConcurrency, setMaxConcurrency] = useState<number>(initialSettings.maxConcurrency ?? 1);
  const [vramProfile, setVramProfile] = useState<VramProfile>(initialSettings.vramProfile || "auto");
  const [batchSize, setBatchSize] = useState<number>(initialSettings.batchSize ?? 5);
  const [inpaintingPrecision, setInpaintingPrecision] = useState<InpaintPrecision>(initialSettings.inpaintingPrecision || "bf16");
  const lastTranslatorRef = useRef(translator);

  // Persist settings
  useEffect(() => {
    const settings: TranslationSettings = {
      pipelineMode,
      detectionResolution,
      textDetector,
      ocrModel,
      renderTextDirection,
      translator,
      targetLanguage,
      llmModel,
      activeKeyProfileId,
      inpaintingSize,
      customUnclipRatio,
      customBoxThreshold,
      maskDilationOffset,
      inpainter,
      fontPath,
      fontSizeOffset,
      fontSizeMinimum,
      disableFontBorder,
      enableUpscale,
      upscaler,
      upscaleRatio,
      revertUpscaling,
      enableColorize,
      colorizer,
      colorizationSize,
      denoiseSigma,
      detInvert,
      ignoreBubble,
      alignment,
      lineSpacing,
      uppercase,
      fontColor,
      preDict,
      postDict,
      filterText,
      skipLang,
      temperature,
      systemPrompt,
      maxConcurrency,
      vramProfile,
      batchSize,
      inpaintingPrecision,
    };
    saveSettings(settings);
  }, [
    pipelineMode,
    detectionResolution,
    textDetector,
    ocrModel,
    renderTextDirection,
    translator,
    targetLanguage,
    llmModel,
    activeKeyProfileId,
    inpaintingSize,
    customUnclipRatio,
    customBoxThreshold,
    maskDilationOffset,
    inpainter,
    fontPath,
    fontSizeOffset,
    fontSizeMinimum,
    disableFontBorder,
    enableUpscale,
    upscaler,
    upscaleRatio,
    revertUpscaling,
    enableColorize,
    colorizer,
    colorizationSize,
    denoiseSigma,
    detInvert,
    ignoreBubble,
    alignment,
    lineSpacing,
    uppercase,
    fontColor,
    preDict,
    postDict,
    filterText,
    skipLang,
    temperature,
    systemPrompt,
    maxConcurrency,
    vramProfile,
    batchSize,
    inpaintingPrecision,
  ]);

  // Handle API Key Profile Hydration
  useEffect(() => {
    if (activeKeyProfileId) {
      let active = true;
      void loadKeyProfile(activeKeyProfileId)
        .then((secret) => {
          if (active) setLlmApiKey(secret);
        })
        .catch(() => {
          if (!active) return;
          setLlmApiKey("");
          setActiveKeyProfileId(null);
        });
      return () => {
        active = false;
      };
    }
    setLlmApiKey("");
  }, [activeKeyProfileId]);

  // Provider reset on change
  useEffect(() => {
    if (lastTranslatorRef.current === translator) return;
    lastTranslatorRef.current = translator;
    setLlmModel("");
    setLlmApiKey("");
    setActiveKeyProfileId(null);
  }, [translator]);

  const onUseKey = useCallback((secret: string, profileId: string | null) => {
    setLlmApiKey(secret);
    setActiveKeyProfileId(profileId);
  }, []);

  // Build JSON configuration payload for manga_translator backend
  const buildTranslationConfig = useCallback((): string => {
    if (pipelineMode === "raw") {
      // RAW Output: Detect & Inpaint only, no translation, no render
      return JSON.stringify({
        detector: {
          detector: textDetector,
          detection_size: Number(detectionResolution),
          box_threshold: customBoxThreshold,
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
          inpainting_precision: vramProfile === "low" ? "fp16" : inpaintingPrecision,
        },
        mask_dilation_offset: maskDilationOffset,
        filter_text: filterText.trim() ? filterText : undefined,
      });
    }

    if (pipelineMode === "upscale") {
      // Upscale Only: Bypass detection, inpainting, translation, and rendering
      return JSON.stringify({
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
      });
    }

    if (pipelineMode === "colorize") {
      // Colorize Only: Bypass translation and text rendering
      return JSON.stringify({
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
      });
    }

    // Default "translate" mode: Full Pipeline with optional Upscale & Colorize
    const configPayload: Record<string, unknown> = {
      detector: {
        detector: textDetector,
        detection_size: Number(detectionResolution),
        box_threshold: customBoxThreshold,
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
        api_key: llmApiKey || undefined,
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
        inpainting_precision: vramProfile === "low" ? "fp16" : inpaintingPrecision,
      },
      mask_dilation_offset: maskDilationOffset,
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

    return JSON.stringify(configPayload);
  }, [
    pipelineMode,
    textDetector,
    detectionResolution,
    customBoxThreshold,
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
    llmApiKey,
    llmModel,
    temperature,
    systemPrompt,
    skipLang,
    preDict,
    postDict,
    inpainter,
    inpaintingSize,
    maskDilationOffset,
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
  ]);

  const applyPreset = useCallback((settings: Partial<TranslationSettings>) => {
    if (settings.pipelineMode !== undefined) setPipelineMode(settings.pipelineMode);
    if (settings.detectionResolution !== undefined) setDetectionResolution(settings.detectionResolution);
    if (settings.textDetector !== undefined) setTextDetector(settings.textDetector);
    if (settings.ocrModel !== undefined) setOcrModel(settings.ocrModel);
    if (settings.renderTextDirection !== undefined) setRenderTextDirection(settings.renderTextDirection);
    if (settings.translator !== undefined) setTranslator(settings.translator);
    if (settings.targetLanguage !== undefined) setTargetLanguage(settings.targetLanguage);
    if (settings.llmModel !== undefined) setLlmModel(settings.llmModel);
    if (settings.inpaintingSize !== undefined) setInpaintingSize(settings.inpaintingSize);
    if (settings.customUnclipRatio !== undefined) setCustomUnclipRatio(settings.customUnclipRatio);
    if (settings.customBoxThreshold !== undefined) setCustomBoxThreshold(settings.customBoxThreshold);
    if (settings.maskDilationOffset !== undefined) setMaskDilationOffset(settings.maskDilationOffset);
    if (settings.inpainter !== undefined) setInpainter(settings.inpainter);
    if (settings.fontPath !== undefined) setFontPath(settings.fontPath);
    if (settings.fontSizeOffset !== undefined) setFontSizeOffset(settings.fontSizeOffset);
    if (settings.fontSizeMinimum !== undefined) setFontSizeMinimum(settings.fontSizeMinimum);
    if (settings.disableFontBorder !== undefined) setDisableFontBorder(settings.disableFontBorder);
    if (settings.enableUpscale !== undefined) setEnableUpscale(settings.enableUpscale);
    if (settings.upscaler !== undefined) setUpscaler(settings.upscaler);
    if (settings.upscaleRatio !== undefined) setUpscaleRatio(settings.upscaleRatio);
    if (settings.revertUpscaling !== undefined) setRevertUpscaling(settings.revertUpscaling);
    if (settings.enableColorize !== undefined) setEnableColorize(settings.enableColorize);
    if (settings.colorizer !== undefined) setColorizer(settings.colorizer);
    if (settings.colorizationSize !== undefined) setColorizationSize(settings.colorizationSize);
    if (settings.denoiseSigma !== undefined) setDenoiseSigma(settings.denoiseSigma);
    if (settings.detInvert !== undefined) setDetInvert(settings.detInvert);
    if (settings.ignoreBubble !== undefined) setIgnoreBubble(settings.ignoreBubble);
    if (settings.alignment !== undefined) setAlignment(settings.alignment);
    if (settings.lineSpacing !== undefined) setLineSpacing(settings.lineSpacing);
    if (settings.uppercase !== undefined) setUppercase(settings.uppercase);
    if (settings.fontColor !== undefined) setFontColor(settings.fontColor);
    if (settings.preDict !== undefined) setPreDict(settings.preDict);
    if (settings.postDict !== undefined) setPostDict(settings.postDict);
    if (settings.filterText !== undefined) setFilterText(settings.filterText);
    if (settings.skipLang !== undefined) setSkipLang(settings.skipLang);
    if (settings.temperature !== undefined) setTemperature(settings.temperature);
    if (settings.systemPrompt !== undefined) setSystemPrompt(settings.systemPrompt);
    if (settings.vramProfile !== undefined) setVramProfile(settings.vramProfile);
    if (settings.batchSize !== undefined) setBatchSize(settings.batchSize);
    if (settings.inpaintingPrecision !== undefined) setInpaintingPrecision(settings.inpaintingPrecision);
  }, []);

  const currentSettings = useMemo<TranslationSettings>(
    () => ({
      pipelineMode,
      detectionResolution,
      textDetector,
      ocrModel,
      renderTextDirection,
      translator,
      targetLanguage,
      llmModel,
      activeKeyProfileId,
      inpaintingSize,
      customUnclipRatio,
      customBoxThreshold,
      maskDilationOffset,
      inpainter,
      fontPath,
      fontSizeOffset,
      fontSizeMinimum,
      disableFontBorder,
      enableUpscale,
      upscaler,
      upscaleRatio,
      revertUpscaling,
      enableColorize,
      colorizer,
      colorizationSize,
      denoiseSigma,
      detInvert,
      ignoreBubble,
      alignment,
      lineSpacing,
      uppercase,
      fontColor,
      preDict,
      postDict,
      filterText,
      skipLang,
      temperature,
      systemPrompt,
      vramProfile,
      batchSize,
      inpaintingPrecision,
    }),
    [
      pipelineMode,
      detectionResolution,
      textDetector,
      ocrModel,
      renderTextDirection,
      translator,
      targetLanguage,
      llmModel,
      activeKeyProfileId,
      inpaintingSize,
      customUnclipRatio,
      customBoxThreshold,
      maskDilationOffset,
      inpainter,
      fontPath,
      fontSizeOffset,
      fontSizeMinimum,
      disableFontBorder,
      enableUpscale,
      upscaler,
      upscaleRatio,
      revertUpscaling,
      enableColorize,
      colorizer,
      colorizationSize,
      denoiseSigma,
      detInvert,
      ignoreBubble,
      alignment,
      lineSpacing,
      uppercase,
      fontColor,
      preDict,
      postDict,
      filterText,
      skipLang,
      temperature,
      systemPrompt,
      vramProfile,
      batchSize,
      inpaintingPrecision,
    ]
  );

  const translationReadiness = useMemo(
    () => getTranslationReadiness(pipelineMode, translator, llmApiKey, llmModel),
    [pipelineMode, translator, llmApiKey, llmModel]
  );

  const value = useMemo<SettingsContextType>(
    () => ({
      pipelineMode,
      setPipelineMode,
      detectionResolution,
      setDetectionResolution,
      textDetector,
      setTextDetector,
      ocrModel,
      setOcrModel,
      customUnclipRatio,
      setCustomUnclipRatio,
      customBoxThreshold,
      setCustomBoxThreshold,
      detInvert,
      setDetInvert,
      ignoreBubble,
      setIgnoreBubble,
      inpainter,
      setInpainter,
      inpaintingSize,
      setInpaintingSize,
      maskDilationOffset,
      setMaskDilationOffset,
      translator,
      setTranslator,
      targetLanguage,
      setTargetLanguage,
      llmApiKey,
      setLlmApiKey,
      activeKeyProfileId,
      setActiveKeyProfileId,
      llmModel,
      setLlmModel,
      renderTextDirection,
      setRenderTextDirection,
      fontPath,
      setFontPath,
      fontSizeOffset,
      setFontSizeOffset,
      fontSizeMinimum,
      setFontSizeMinimum,
      disableFontBorder,
      setDisableFontBorder,
      alignment,
      setAlignment,
      lineSpacing,
      setLineSpacing,
      uppercase,
      setUppercase,
      fontColor,
      setFontColor,
      preDict,
      setPreDict,
      postDict,
      setPostDict,
      filterText,
      setFilterText,
      skipLang,
      setSkipLang,
      temperature,
      setTemperature,
      systemPrompt,
      setSystemPrompt,
      applyPreset,
      currentSettings,
      enableUpscale,
      setEnableUpscale,
      upscaler,
      setUpscaler,
      upscaleRatio,
      setUpscaleRatio,
      revertUpscaling,
      setRevertUpscaling,
      enableColorize,
      setEnableColorize,
      colorizer,
      setColorizer,
      colorizationSize,
      setColorizationSize,
      denoiseSigma,
      setDenoiseSigma,
      maxConcurrency,
      setMaxConcurrency,
      vramProfile,
      setVramProfile,
      batchSize,
      setBatchSize,
      inpaintingPrecision,
      setInpaintingPrecision,
      onUseKey,
      buildTranslationConfig,
      translationReadiness,
    }),
    [
      pipelineMode,
      detectionResolution,
      textDetector,
      ocrModel,
      customUnclipRatio,
      customBoxThreshold,
      detInvert,
      ignoreBubble,
      inpainter,
      inpaintingSize,
      maskDilationOffset,
      translator,
      targetLanguage,
      llmApiKey,
      activeKeyProfileId,
      llmModel,
      renderTextDirection,
      fontPath,
      fontSizeOffset,
      fontSizeMinimum,
      disableFontBorder,
      alignment,
      lineSpacing,
      uppercase,
      fontColor,
      preDict,
      postDict,
      filterText,
      skipLang,
      temperature,
      systemPrompt,
      applyPreset,
      currentSettings,
      enableUpscale,
      upscaler,
      upscaleRatio,
      revertUpscaling,
      enableColorize,
      colorizer,
      colorizationSize,
      denoiseSigma,
      maxConcurrency,
      vramProfile,
      batchSize,
      inpaintingPrecision,
      onUseKey,
      buildTranslationConfig,
      translationReadiness,
    ]
  );

  return <SettingsContext.Provider value={value}>{children}</SettingsContext.Provider>;
};

export const useSettings = (): SettingsContextType => {
  const ctx = useContext(SettingsContext);
  if (!ctx) {
    throw new Error("useSettings must be used within a SettingsProvider");
  }
  return ctx;
};

export default SettingsContext;
