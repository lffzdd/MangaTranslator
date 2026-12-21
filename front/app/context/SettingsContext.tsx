import React, { createContext, useContext, useState, useEffect, useCallback, useMemo, useRef } from "react";
import type {
  TranslatorKey,
  TranslationSettings,
  PipelineMode,
  DictionaryEntry,
  VramProfile,
  InpaintPrecision,
  CredentialBinding,
  CredentialHandle,
  KeyProfileId,
} from "@/types";
import { asKeyProfileId } from "@/types";
import { loadSettings, saveSettings } from "@/utils/localStorage";
import { DEFAULT_BATCH_SIZE, DEFAULT_CONCURRENCY } from "@/utils/pipelineLimits";
import { buildConfigPayload } from "@/utils/translationConfig";
import { activateKeyProfile, listKeyProfiles, type KeyProfile } from "@/utils/backend";
import { activeBindingFor, credentialFor, providerSearchOrder } from "@/utils/credentials";
import {
  getAvailableModels,
  getCachedCliRuntimeStatus,
  isCachedCliStatusReady,
  loadAllCachedCliRuntimeStatus,
  refreshExternalCliModels,
  refreshProviderModels,
  resolveModelForProvider,
} from "@/utils/modelService";
import { isExternalCliProvider, needsManagedKey, unsupportedCredentialReason } from "@/config";
import type { ReadyBackend, TranslatorRuntimeStatus } from "@/api/client";
import { getLocale, L, useI18n } from "@/i18n";
import { localizedTranslatorLabel } from "@/screens/settings/schema";
import {
  DEFAULT_PRE_DICT_EXAMPLES,
  getDefaultFilterText,
  getDefaultPostDictExamples,
} from "@/components/RulesManagerModal/types";

export interface TranslationReadiness {
  canStart: boolean;
  blockedReason: string | null;
}

export interface ReadinessOptions {
  /** The tuning lab may rely on the engine's own default model; the workspace may not. */
  requireModel?: boolean;
  /** Where the key selector sits in the current view (default: "「翻译参数」"). */
  locationLabel?: string;
  /** Latest runtime probe for external CLI providers (e.g. Antigravity `agy`). */
  cliStatus?: Pick<TranslatorRuntimeStatus, "available" | "loggedIn" | "hint"> | null;
}

/**
 * `credential` must already belong to `translator` (see utils/credentials.ts):
 * a handle minted for another provider is rejected by the engine, so it never
 * counts as configured here.
 */
export function getTranslationReadiness(
  pipelineMode: PipelineMode,
  translator: TranslatorKey,
  credential: CredentialHandle | null,
  model = "",
  options: ReadinessOptions = {}
): TranslationReadiness {
  // Non-translation pipeline tasks do not require translation API keys
  if (pipelineMode !== "translate") {
    return { canStart: true, blockedReason: null };
  }
  const unsupported = unsupportedCredentialReason(translator);
  if (unsupported) {
    const blockedReason =
      getLocale() === "en" && /[\u4e00-\u9fff]/.test(unsupported)
        ? "Managed API keys are not supported for this engine in the desktop app yet. Please use DeepSeek, Gemini, or a Custom OpenAI-compatible API."
        : unsupported;
    return { canStart: false, blockedReason };
  }
  if (isExternalCliProvider(translator)) {
    const cliStatus = options.cliStatus;
    if (cliStatus && !cliStatus.available) {
      return {
        canStart: false,
        blockedReason:
          cliStatus.hint ||
          L(
            "未在本机检测到 Antigravity CLI（agy），请先安装并运行 `agy login`",
            "Antigravity CLI (agy) was not found on this machine. Install it and run `agy login` first.",
          ),
      };
    }
    if (cliStatus && !cliStatus.loggedIn) {
      return {
        canStart: false,
        blockedReason:
          cliStatus.hint ||
          L(
            "本机 Antigravity CLI 尚未登录，请先在终端运行 `agy login`",
            "Local Antigravity CLI is not signed in. Run `agy login` in your terminal first.",
          ),
      };
    }
    if ((options.requireModel ?? true) && !model.trim()) {
      return {
        canStart: false,
        blockedReason: L(
          "请先在「翻译参数」检测本机 Antigravity CLI 并选择一个可用模型",
          "Open Settings to detect local Antigravity CLI and select an available model.",
        ),
      };
    }
    return { canStart: true, blockedReason: null };
  }
  if (!needsManagedKey(translator)) {
    return { canStart: true, blockedReason: null };
  }
  if (!credential) {
    const locationLabel = options.locationLabel ?? L("「翻译参数」", "Settings");
    return {
      canStart: false,
      blockedReason: L(
        "请先在{location}中为「{provider}」选择一个 API Key",
        "Select an API key for {provider} in {location} first.",
        { location: locationLabel, provider: localizedTranslatorLabel(translator) },
      ),
    };
  }
  if ((options.requireModel ?? true) && !model.trim()) {
    return {
      canStart: false,
      blockedReason: L(
        "请先从云端获取并选择一个可用模型",
        "Fetch and select an available model first.",
      ),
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
  customTextThreshold: number;
  setCustomTextThreshold: (val: number) => void;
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
  maskMethod: string;
  setMaskMethod: (val: string) => void;

  // Translation
  translator: TranslatorKey;
  setTranslator: (val: TranslatorKey) => void;
  targetLanguage: string;
  setTargetLanguage: (val: string) => void;
  /** The raw binding (may belong to a provider other than the current translator). */
  activeCredential: CredentialBinding | null;
  /** The binding only when it belongs to the current translator, ready for display. */
  activeBinding: CredentialBinding | null;
  /** Handle to send with a job for `provider`; null when the bound key is for another provider. */
  credentialFor: (provider: string) => CredentialHandle | null;
  /** Profile id bound to the current translator, or null. Persisted; never a credential handle. */
  activeKeyProfileId: KeyProfileId | null;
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
  onUseKey: (binding: CredentialBinding | null) => void;
  cliRuntimeStatus: Record<string, TranslatorRuntimeStatus | null>;
  refreshCliRuntimeStatus: (provider: string, force?: boolean) => Promise<TranslatorRuntimeStatus | null>;
  buildTranslationConfig: (overrides?: TranslationConfigOverrides) => string;
  translationReadiness: TranslationReadiness;
}

/** Per-run engine overrides, used by the tuning lab so a trial never rewrites global settings. */
export interface TranslationConfigOverrides {
  translator?: TranslatorKey;
  llmModel?: string;
  inpainter?: string;
  maskDilationOffset?: number;
  maskMethod?: string;
  renderTextDirection?: string;
}

const SettingsContext = createContext<SettingsContextType | null>(null);

function stripOverrides(overrides: TranslationConfigOverrides): Partial<TranslationSettings> {
  return Object.fromEntries(Object.entries(overrides).filter(([, v]) => v !== undefined)) as Partial<TranslationSettings>;
}

export const SettingsProvider: React.FC<{
  children: React.ReactNode;
  backendSessionKey?: string | null;
  backend?: ReadyBackend | null;
}> = ({ children, backendSessionKey = null, backend = null }) => {
  const { locale } = useI18n();
  const [initialSettings] = useState<Partial<TranslationSettings>>(() => loadSettings());

  // Pipeline Mode
  const [pipelineMode, setPipelineMode] = useState<PipelineMode>(initialSettings.pipelineMode || "translate");

  // Vision
  const [detectionResolution, setDetectionResolution] = useState(initialSettings.detectionResolution || "1536");
  const [textDetector, setTextDetector] = useState(initialSettings.textDetector || "default");
  const [ocrModel, setOcrModel] = useState(initialSettings.ocrModel || "48px");
  const [customUnclipRatio, setCustomUnclipRatio] = useState<number>(initialSettings.customUnclipRatio ?? 2.3);
  const [customBoxThreshold, setCustomBoxThreshold] = useState<number>(initialSettings.customBoxThreshold ?? 0.7);
  const [customTextThreshold, setCustomTextThreshold] = useState<number>(initialSettings.customTextThreshold ?? 0.5);
  const [detInvert, setDetInvert] = useState<boolean>(initialSettings.detInvert ?? false);
  const [ignoreBubble, setIgnoreBubble] = useState<number>(initialSettings.ignoreBubble ?? 0);

  // Inpainting
  const [inpainter, setInpainter] = useState(initialSettings.inpainter === "default" ? "lama_large" : initialSettings.inpainter || "lama_large");
  const [inpaintingSize, setInpaintingSize] = useState(initialSettings.inpaintingSize || "2048");
  const [maskDilationOffset, setMaskDilationOffset] = useState<number>(initialSettings.maskDilationOffset ?? 30);
  const [maskMethod, setMaskMethod] = useState<string>(initialSettings.maskMethod ?? "fit_text");

  // Translation
  const [translator, setTranslator] = useState<TranslatorKey>(initialSettings.translator || "deepseek");
  const [targetLanguage, setTargetLanguage] = useState(
    () => initialSettings.targetLanguage || (getLocale() === "en" ? "ENG" : "CHS"),
  );
  const [activeCredential, setActiveCredential] = useState<CredentialBinding | null>(null);
  const [cliRuntimeStatus, setCliRuntimeStatus] = useState<Record<string, TranslatorRuntimeStatus | null>>(() =>
    loadAllCachedCliRuntimeStatus()
  );
  const [llmModel, setLlmModel] = useState(() => {
    const initialProvider = initialSettings.translator || "deepseek";
    const cachedCli = isExternalCliProvider(initialProvider) ? getCachedCliRuntimeStatus(initialProvider) : null;
    return resolveModelForProvider(initialProvider, initialSettings.llmModel, cachedCli?.models, cachedCli?.defaultModel);
  });
  const translatorRef = useRef<TranslatorKey>(translator);
  translatorRef.current = translator;
  // When applyPreset sets both translator and an explicit valid model together,
  // skip the translator-switch reset effect so the chosen model is preserved.
  const presetModelAppliedRef = useRef(false);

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
  const [postDict, setPostDict] = useState<DictionaryEntry[]>(
    () => initialSettings.postDict || getDefaultPostDictExamples(),
  );
  const [filterText, setFilterText] = useState<string>(
    () => initialSettings.filterText ?? getDefaultFilterText(),
  );
  const [skipLang, setSkipLang] = useState<string>(initialSettings.skipLang || "");

  // Prompt Engineering
  const [temperature, setTemperature] = useState<number>(initialSettings.temperature ?? 0.3);
  const [systemPrompt, setSystemPrompt] = useState<string>(initialSettings.systemPrompt || "");

  // Performance & VRAM Protection
  const [maxConcurrency, setMaxConcurrency] = useState<number>(initialSettings.maxConcurrency ?? DEFAULT_CONCURRENCY);
  const [vramProfile, setVramProfile] = useState<VramProfile>(initialSettings.vramProfile || "auto");
  const [batchSize, setBatchSize] = useState<number>(initialSettings.batchSize ?? DEFAULT_BATCH_SIZE);
  const [inpaintingPrecision, setInpaintingPrecision] = useState<InpaintPrecision>(initialSettings.inpaintingPrecision || "fp16");
  const lastTranslatorRef = useRef(translator);

  // Durable key preference, kept apart from the live binding below: a re-mount
  // that fails (engine still starting) must never erase the user's choice the
  // way a derived value would when it is persisted.
  const [selectedProfileId, setSelectedProfileId] = useState<KeyProfileId | null>(() => {
    const stored = initialSettings.activeKeyProfileId;
    return stored ? asKeyProfileId(stored) : null;
  });
  const mountedProfileRef = useRef<KeyProfileId | null>(null);

  // Derived credential views. A binding only counts when its provider matches
  // the current translator, so a leftover key from another engine can never be
  // handed to a job or shown as "已挂载".
  const activeBinding = useMemo(
    () => activeBindingFor(activeCredential, translator),
    [activeCredential, translator]
  );
  const activeKeyProfileId: KeyProfileId | null = activeBinding?.profileId ?? null;
  const credentialForProvider = useCallback(
    (provider: string) => credentialFor(activeCredential, provider),
    [activeCredential]
  );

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
      activeKeyProfileId: selectedProfileId,
      inpaintingSize,
      customUnclipRatio,
      customBoxThreshold,
      customTextThreshold,
      maskDilationOffset,
      maskMethod,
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
    selectedProfileId,
    inpaintingSize,
    customUnclipRatio,
    customBoxThreshold,
    customTextThreshold,
    maskDilationOffset,
    maskMethod,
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
  //
  // The persisted value is a keychain profile id, so the engine handle has to be
  // re-minted on every cold start. The host also owns the provider of a profile,
  // so it is asked rather than inferred. Mounting needs the engine process, which
  // may still be starting, so a few short retries are attempted; a failure keeps
  // the stored selection intact and just leaves nothing mounted.
  const lastHydratedSessionRef = useRef<string | null>(null);

  useEffect(() => {
    if (!selectedProfileId) {
      setActiveCredential(null);
      mountedProfileRef.current = null;
      return;
    }
    const sessionChanged = backendSessionKey !== lastHydratedSessionRef.current;
    if (sessionChanged) {
      lastHydratedSessionRef.current = backendSessionKey;
      // Sidecar restarted or became ready after a slow cold start: the old
      // in-memory CredentialVault handle is gone and must be re-minted.
      mountedProfileRef.current = null;
      if (!backendSessionKey) {
        setActiveCredential(null);
      }
    }
    if (mountedProfileRef.current === selectedProfileId) return;
    mountedProfileRef.current = selectedProfileId;

    let cancelled = false;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    void (async () => {
      const providersToSearch = providerSearchOrder(translator);
      let profile: KeyProfile | undefined;
      for (const provider of providersToSearch) {
        const list = await listKeyProfiles(provider);
        profile = list.find((item) => item.id === selectedProfileId);
        if (profile) break;
        if (cancelled) return;
      }
      if (!profile) {
        // The saved profile is gone; stop pretending it is selected.
        if (!cancelled) setActiveCredential(null);
        return;
      }

      for (const delay of [0, 400, 900, 1600, 3000]) {
        if (delay) await sleep(delay);
        if (cancelled) return;
        try {
          const handle = await activateKeyProfile(profile.id);
          if (cancelled) return;
          setActiveCredential({
            profileId: profile.id,
            provider: profile.provider,
            label: profile.label,
            handle,
          });
          return;
        } catch {
          // The engine is probably still coming up; retry, then give up quietly
          // and let readiness explain what is missing (or re-run once backendSessionKey becomes ready).
        }
      }
      if (!cancelled) {
        mountedProfileRef.current = null;
        setActiveCredential(null);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [selectedProfileId, translator, backendSessionKey]);

  // Model names are provider-specific, so switching engine adopts the target
  // provider's cached default model if available, or clears it otherwise.
  useEffect(() => {
    if (lastTranslatorRef.current === translator) return;
    lastTranslatorRef.current = translator;
    if (presetModelAppliedRef.current) {
      presetModelAppliedRef.current = false;
      return;
    }
    const status = cliRuntimeStatus[translator];
    setLlmModel((current) =>
      resolveModelForProvider(translator, current, status?.models, status?.defaultModel)
    );
  }, [translator, cliRuntimeStatus]);

  // A cloud model name is required to start. When a key is connected and no
  // model list is cached for the provider yet, fetch it once so the user
  // never has to find a "refresh models" button before the first run.
  const autoFetchedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!activeKeyProfileId || !needsManagedKey(translator)) return;
    if (getAvailableModels(translator).models.length > 0) return;
    const fetchKey = `${translator}|${activeKeyProfileId}`;
    if (autoFetchedRef.current === fetchKey) return;
    autoFetchedRef.current = fetchKey;
    let cancelled = false;
    refreshProviderModels(translator, activeKeyProfileId)
      .then((models) => {
        if (!cancelled) setLlmModel((current) => (current && models.includes(current) ? current : models[0] || current));
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [translator, activeKeyProfileId]);

  const refreshCliRuntimeStatus = useCallback(
    async (provider: string, force = false): Promise<TranslatorRuntimeStatus | null> => {
      if (!backend || !isExternalCliProvider(provider)) return null;
      const { status, models } = await refreshExternalCliModels(backend, provider, force);
      setCliRuntimeStatus((prev) => ({ ...prev, [provider]: status }));
      // Always check the live ref after awaiting so switching to another provider
      // while the probe was in flight can never leak an Antigravity model name.
      if (provider === translatorRef.current && models.length > 0) {
        const preferred = status.defaultModel && models.includes(status.defaultModel) ? status.defaultModel : models[0];
        setLlmModel((current) => (current && models.includes(current) ? current : preferred || current));
      }
      return status;
    },
    [backend]
  );

  const cliProbedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!backend || !isExternalCliProvider(translator)) return;
    // Mirror cloud API providers: if a ready CLI status + model list is already
    // persisted in localStorage, do not re-run `agy models` on every startup.
    if (isCachedCliStatusReady(getCachedCliRuntimeStatus(translator))) return;
    const probeKey = `${translator}|${backendSessionKey ?? backend.baseUrl}`;
    if (cliProbedRef.current === probeKey) return;
    cliProbedRef.current = probeKey;
    void refreshCliRuntimeStatus(translator, false).catch(() => undefined);
  }, [backend, backendSessionKey, translator, refreshCliRuntimeStatus]);

  const onUseKey = useCallback((binding: CredentialBinding | null) => {
    mountedProfileRef.current = binding?.profileId ?? null;
    setSelectedProfileId(binding?.profileId ?? null);
    setActiveCredential(binding);
  }, []);


  const applyPreset = useCallback((settings: Partial<TranslationSettings>) => {
    if (settings.pipelineMode !== undefined) setPipelineMode(settings.pipelineMode);
    if (settings.detectionResolution !== undefined) setDetectionResolution(settings.detectionResolution);
    if (settings.textDetector !== undefined) setTextDetector(settings.textDetector);
    if (settings.ocrModel !== undefined) setOcrModel(settings.ocrModel);
    if (settings.renderTextDirection !== undefined) setRenderTextDirection(settings.renderTextDirection);
    const targetTranslator = settings.translator ?? translatorRef.current;
    const translatorChanged = settings.translator !== undefined && settings.translator !== translatorRef.current;
    if (settings.translator !== undefined) setTranslator(settings.translator);
    if (settings.targetLanguage !== undefined) setTargetLanguage(settings.targetLanguage);
    if (settings.llmModel !== undefined || settings.translator !== undefined) {
      const nextModel = resolveModelForProvider(targetTranslator, settings.llmModel);
      if (translatorChanged) presetModelAppliedRef.current = true;
      setLlmModel(nextModel);
    }
    if (settings.inpaintingSize !== undefined) setInpaintingSize(settings.inpaintingSize);
    if (settings.customUnclipRatio !== undefined) setCustomUnclipRatio(settings.customUnclipRatio);
    if (settings.customBoxThreshold !== undefined) setCustomBoxThreshold(settings.customBoxThreshold);
    if (settings.customTextThreshold !== undefined) setCustomTextThreshold(settings.customTextThreshold);
    if (settings.maskDilationOffset !== undefined) setMaskDilationOffset(settings.maskDilationOffset);
    if (settings.maskMethod !== undefined) setMaskMethod(settings.maskMethod);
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
    if (settings.maxConcurrency !== undefined) setMaxConcurrency(settings.maxConcurrency);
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
      customTextThreshold,
      maskDilationOffset,
      maskMethod,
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
      customTextThreshold,
      maskDilationOffset,
      maskMethod,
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
    ]
  );

  // Build JSON configuration payload for manga_translator backend
  const buildTranslationConfig = useCallback(
    (overrides: TranslationConfigOverrides = {}): string =>
      JSON.stringify(buildConfigPayload({ ...currentSettings, ...stripOverrides(overrides) })),
    [currentSettings]
  );

  const translationReadiness = useMemo(() => {
    void locale;
    return getTranslationReadiness(pipelineMode, translator, activeBinding?.handle ?? null, llmModel, {
      cliStatus: isExternalCliProvider(translator) ? cliRuntimeStatus[translator] ?? null : null,
    });
  }, [pipelineMode, translator, activeBinding, llmModel, cliRuntimeStatus, locale]);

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
      customTextThreshold,
      setCustomBoxThreshold,
      setCustomTextThreshold,
      detInvert,
      setDetInvert,
      ignoreBubble,
      setIgnoreBubble,
      inpainter,
      setInpainter,
      inpaintingSize,
      setInpaintingSize,
      maskDilationOffset,
      maskMethod,
      setMaskDilationOffset,
      setMaskMethod,
      translator,
      setTranslator,
      targetLanguage,
      setTargetLanguage,
      llmModel,
      setLlmModel,
      activeCredential,
      activeBinding,
      credentialFor: credentialForProvider,
      activeKeyProfileId,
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
      cliRuntimeStatus,
      refreshCliRuntimeStatus,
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
      customTextThreshold,
      detInvert,
      ignoreBubble,
      inpainter,
      inpaintingSize,
      maskDilationOffset,
      maskMethod,
      translator,
      targetLanguage,
      llmModel,
      activeCredential,
      activeBinding,
      credentialForProvider,
      activeKeyProfileId,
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
      cliRuntimeStatus,
      refreshCliRuntimeStatus,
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
