import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "@/context/SettingsContext";
import {
  DEFAULT_RECOMMENDED_SETTINGS,
  FALLBACK_FONTS,
  isExternalCliProvider,
  languageOptions,
  needsManagedKey,
  type FontItem,
} from "@/config";
import { useI18n, type LocalizedText } from "@/i18n";
import { KeyManagerModal } from "@/components/KeyManagerModal";
import { RulesManagerModal } from "@/components/RulesManagerModal";
import type { KeyProvider } from "@/components/KeyManagerModal/types";
import type { PipelineMode, PresetProfile, TranslationSettings, TranslatorKey } from "@/types";
import { backendHeaders, listKeyProfiles, type BackendState } from "@/utils/backend";
import { MachineAdvice } from "./MachineAdvice";
import { addUserPreset, deleteUserPreset, loadUserPresets, updateUserPreset, USER_PRESETS_CHANGED_EVENT } from "@/utils/userPresets";
import {
  getAvailableModels,
  isCachedCliStatusReady,
  refreshProviderModels,
  resolveModelForProvider,
} from "@/utils/modelService";
import { friendlyTranslationError } from "@/utils/errorMessages";
import { buildConfigPayload } from "@/utils/translationConfig";
import { Button } from "@/ui/Button";
import { Select } from "@/ui/Select";
import type { StageId } from "@/pipeline/stages";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { ConfirmDialog } from "@/ui/ConfirmDialog";
import {
  BUILTIN_PRESETS,
  localizedPresetDescription,
  localizedPresetName,
  presetMatchesSettings,
} from "./presets";
import { SettingRowControl } from "./SettingRowControl";
import {
  SETTING_GROUPS,
  changedKeys,
  localizedGroupName,
  localizedGroupNote,
  localizedTranslatorLabel,
  matchesQuery,
  sameValue,
  type SettingKey,
} from "./schema";

export type DrawerView = "basic" | "advanced";

export interface SettingsIntent {
  nonce: number;
  view?: DrawerView;
  /** Scroll the advanced view to this group. */
  group?: string;
  /** Open the key manager for the current translator. */
  openKeys?: boolean;
}

export interface SettingsDrawerProps {
  backend: BackendState;
  /** The work these settings belong to; null when no work is open. */
  workTitle: string | null;
  intent: SettingsIntent | null;
  onClose: () => void;
  /** Opens the explainer at a pipeline step (「这一步在做什么」). */
  onExplainStage?: (stage: StageId) => void;
}

const VIEW_KEY = "manga_studio_settings_view";
const BASE_PRESET_KEY = "manga_studio_base_preset";

const TASKS: Array<{ mode: PipelineMode; name: LocalizedText; note: LocalizedText }> = [
  {
    mode: "translate",
    name: { "zh-CN": "完整翻译", en: "Full Translation" },
    note: { "zh-CN": "找字、翻译、去字、嵌字", en: "Detect, translate, inpaint, and typeset" },
  },
  {
    mode: "raw",
    name: { "zh-CN": "只去字", en: "Clean Text Only" },
    note: { "zh-CN": "擦掉原文，留出空白", en: "Erase original text and leave clean art" },
  },
  {
    mode: "upscale",
    name: { "zh-CN": "放大画质", en: "Upscale Image" },
    note: { "zh-CN": "提高清晰度，不翻译", en: "Enhance resolution without translating" },
  },
  {
    mode: "colorize",
    name: { "zh-CN": "黑白上色", en: "Colorize B&W" },
    note: { "zh-CN": "给黑白页上色，不翻译", en: "Colorize black-and-white pages only" },
  },
];

interface ProviderChoice {
  key: TranslatorKey;
  name: LocalizedText;
  note: LocalizedText;
}

const PROVIDERS: ProviderChoice[] = [
  {
    key: "deepseek",
    name: { "zh-CN": "DeepSeek", en: "DeepSeek" },
    note: { "zh-CN": "中文质量好，价格低", en: "High quality, very affordable" },
  },
  {
    key: "gemini",
    name: { "zh-CN": "Gemini", en: "Gemini" },
    note: { "zh-CN": "Google 的模型，免费额度够试用", en: "Google's models with a generous free tier" },
  },
  {
    key: "antigravity",
    name: { "zh-CN": "Antigravity CLI", en: "Antigravity CLI" },
    note: { "zh-CN": "复用本机 agy 订阅，不用填 Key", en: "Uses local agy subscription, no API key needed" },
  },
  {
    key: "custom_openai",
    name: { "zh-CN": "OpenAI 兼容", en: "OpenAI-Compatible" },
    note: { "zh-CN": "自己填地址，例如本地模型或中转", en: "Custom endpoint for local models or proxies" },
  },
  {
    key: "offline",
    name: { "zh-CN": "离线引擎", en: "Offline Engine" },
    note: { "zh-CN": "不需要 Key，在本机翻译，质量较低", en: "Runs locally without a key; lower quality" },
  },
];

function loadView(): DrawerView {
  try {
    return localStorage.getItem(VIEW_KEY) === "advanced" ? "advanced" : "basic";
  } catch {
    return "basic";
  }
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({ backend, workTitle, intent, onExplainStage, onClose }) => {
  const { locale, l, pick } = useI18n();
  const panel = useResizablePanel({ storageKey: "manga_studio_settings_width", defaultWidth: 560, min: 460, max: 900, edge: "left" });
  const {
    currentSettings,
    applyPreset,
    activeCredential,
    activeKeyProfileId,
    credentialFor,
    onUseKey,
    cliRuntimeStatus,
    refreshCliRuntimeStatus,
  } = useSettings();
  const ready = backend.status === "ready" ? backend : null;

  const [draft, setDraft] = useState<TranslationSettings>(currentSettings);
  const [view, setViewState] = useState<DrawerView>(loadView);
  const [query, setQuery] = useState("");
  const [userPresets, setUserPresets] = useState<PresetProfile[]>(loadUserPresets);
  const [basePresetId, setBasePresetId] = useState<string>(() => {
    try {
      return localStorage.getItem(BASE_PRESET_KEY) || BUILTIN_PRESETS[0].id;
    } catch {
      return BUILTIN_PRESETS[0].id;
    }
  });
  const [fonts, setFonts] = useState<FontItem[]>(FALLBACK_FONTS);
  const [keyProvider, setKeyProvider] = useState<KeyProvider | null>(null);
  const [keyCounts, setKeyCounts] = useState<Record<string, number>>({});
  const [rulesOpen, setRulesOpen] = useState(false);
  const [confirmDiscard, setConfirmDiscard] = useState(false);
  const [naming, setNaming] = useState<string | null>(null);
  const [flash, setFlash] = useState<string | null>(null);
  const [cliProbing, setCliProbing] = useState(false);
  const [providerCheck, setProviderCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [providerChecking, setProviderChecking] = useState(false);
  const [modelList, setModelList] = useState<{ provider: string; models: string[]; busy: boolean; error: string | null }>(() => ({
    provider: currentSettings.translator,
    models: getAvailableModels(currentSettings.translator).models,
    busy: false,
    error: null,
  }));
  const bodyRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const draftTranslatorRef = useRef<TranslatorKey>(draft.translator);
  draftTranslatorRef.current = draft.translator;

  const setView = (next: DrawerView) => {
    setViewState(next);
    try {
      localStorage.setItem(VIEW_KEY, next);
    } catch {
      // ignore
    }
  };

  useEffect(() => {
    const reload = () => setUserPresets(loadUserPresets());
    window.addEventListener(USER_PRESETS_CHANGED_EVENT, reload);
    return () => window.removeEventListener(USER_PRESETS_CHANGED_EVENT, reload);
  }, []);

  useEffect(() => {
    if (!ready) return;
    let alive = true;
    fetch(`${ready.baseUrl}/v1/fonts`, { headers: backendHeaders(ready) })
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (alive && data && Array.isArray(data.fonts) && data.fonts.length > 0) setFonts(data.fonts);
      })
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [ready]);

  const refreshKeyCounts = useCallback(async () => {
    const entries = await Promise.all(
      PROVIDERS.filter((p) => needsManagedKey(p.key)).map(async (p) => [p.key, (await listKeyProfiles(p.key)).length] as const),
    );
    setKeyCounts(Object.fromEntries(entries));
  }, []);

  useEffect(() => {
    void refreshKeyCounts();
  }, [refreshKeyCounts]);

  const probeCliProvider = useCallback(
    async (provider: string, force = false) => {
      if (!ready || !isExternalCliProvider(provider)) return null;
      setCliProbing(true);
      try {
        const status = await refreshCliRuntimeStatus(provider, force);
        if (status && status.models.length > 0 && draftTranslatorRef.current === provider) {
          setModelList({ provider, models: status.models, busy: false, error: null });
          const preferred =
            status.defaultModel && status.models.includes(status.defaultModel) ? status.defaultModel : status.models[0];
          setDraft((prev) =>
            prev.translator !== provider || (prev.llmModel && status.models.includes(prev.llmModel))
              ? prev
              : { ...prev, llmModel: preferred ?? "" },
          );
        }
        return status;
      } catch (error) {
        if (draftTranslatorRef.current === provider) {
          setModelList((prev) => ({ ...prev, busy: false, error: error instanceof Error ? error.message : String(error) }));
        }
        return null;
      } finally {
        setCliProbing(false);
      }
    },
    [ready, refreshCliRuntimeStatus],
  );

  useEffect(() => {
    if (!ready || !isExternalCliProvider(draft.translator)) return;
    if (isCachedCliStatusReady(cliRuntimeStatus[draft.translator])) return;
    void probeCliProvider(draft.translator, false);
    // Only auto-probe when an external CLI provider is active and has no cached ready status yet.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ready, draft.translator]);

  // Remediation links open the drawer at the right place.
  useEffect(() => {
    if (!intent) return;
    if (intent.view) setView(intent.view);
    if (intent.openKeys && needsManagedKey(currentSettings.translator)) setKeyProvider(currentSettings.translator);
    if (intent.group) {
      requestAnimationFrame(() => bodyRef.current?.querySelector(`[data-group="${intent.group}"]`)?.scrollIntoView({ block: "start" }));
    }
    // currentSettings is read once per intent on purpose.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [intent]);

  useEffect(() => {
    setModelList((prev) =>
      prev.provider === draft.translator
        ? prev
        : { provider: draft.translator, models: getAvailableModels(draft.translator).models, busy: false, error: null },
    );
  }, [draft.translator]);

  const refreshModels = async () => {
    const provider = draft.translator;
    if (isExternalCliProvider(provider)) {
      if (!ready) {
        setModelList((prev) => ({
          ...prev,
          error: l("本地引擎尚未就绪，暂时无法检测本机 CLI", "Local engine is not ready yet; cannot probe local CLI"),
        }));
        return;
      }
      setModelList((prev) => ({ ...prev, busy: true, error: null }));
      try {
        const status = await refreshCliRuntimeStatus(provider, true);
        if (!status) {
          setModelList((prev) => ({
            ...prev,
            busy: false,
            error: l("无法获取本机 CLI 状态", "Failed to read local CLI status"),
          }));
          return;
        }
        if (!status.available || !status.loggedIn || status.models.length === 0) {
          setModelList({
            provider,
            models: status.models,
            busy: false,
            error: status.hint ?? l("本机 CLI 未就绪", "Local CLI is not ready"),
          });
          return;
        }
        setModelList({ provider, models: status.models, busy: false, error: null });
        const preferred =
          status.defaultModel && status.models.includes(status.defaultModel) ? status.defaultModel : status.models[0];
        setDraft((prev) => (prev.llmModel && status.models.includes(prev.llmModel) ? prev : { ...prev, llmModel: preferred ?? "" }));
      } catch (error) {
        setModelList((prev) => ({ ...prev, busy: false, error: error instanceof Error ? error.message : String(error) }));
      }
      return;
    }
    const profileId = activeCredential?.provider === provider ? activeCredential.profileId : null;
    if (!profileId) {
      setModelList((prev) => ({
        ...prev,
        provider,
        error: l("先为这个服务连上一个 Key", "Connect an API key for this provider first"),
      }));
      return;
    }
    setModelList((prev) => ({ ...prev, provider, busy: true, error: null }));
    try {
      const models = await refreshProviderModels(provider, profileId);
      setModelList({ provider, models, busy: false, error: null });
      setDraft((prev) => (prev.llmModel && models.includes(prev.llmModel) ? prev : { ...prev, llmModel: models[0] ?? "" }));
    } catch (error) {
      setModelList((prev) => ({ ...prev, provider, busy: false, error: error instanceof Error ? error.message : String(error) }));
    }
  };

  const runProviderCheck = async () => {
    if (!ready) {
      setProviderCheck({ ok: false, text: l("本地引擎还没连上。", "Local engine is not connected yet.") });
      return;
    }
    const provider = draft.translator;
    const handle = isExternalCliProvider(provider) ? null : credentialFor(provider);
    if (needsManagedKey(provider) && !handle) {
      setProviderCheck({
        ok: false,
        text: l(
          "请先为「{provider}」连接一个 API Key。",
          "Connect an API key for {provider} first.",
          { provider: localizedTranslatorLabel(provider, locale) },
        ),
      });
      return;
    }
    setProviderChecking(true);
    setProviderCheck(null);
    try {
      const config = buildConfigPayload(draft);
      const res = await fetch(`${ready.baseUrl}/v1/translators/check`, {
        method: "POST",
        headers: { ...backendHeaders(ready), "Content-Type": "application/json" },
        body: JSON.stringify({ config, credentialHandle: handle }),
      });
      const data = await res.json();
      if (!res.ok) {
        setProviderCheck({ ok: false, text: String(data.detail ?? `HTTP ${res.status}`) });
      } else if (data.ok) {
        setProviderCheck({
          ok: true,
          text: l(
            "连接成功 · {ms} ms · 试译「{src}」→「{dst}」",
            'Connected · {ms} ms · Sample "{src}" -> "{dst}"',
            { ms: data.latencyMs, src: data.sample.source, dst: data.sample.translation },
          ),
        });
      } else {
        setProviderCheck({
          ok: false,
          text: friendlyTranslationError(String(data.error ?? l("测试失败", "Connection test failed"))),
        });
      }
    } catch (error) {
      setProviderCheck({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setProviderChecking(false);
    }
  };

  const allPresets = useMemo<PresetProfile[]>(() => [...BUILTIN_PRESETS, ...userPresets], [userPresets]);
  const basePreset = allPresets.find((p) => p.id === basePresetId) ?? BUILTIN_PRESETS[0];
  const baseline = useMemo<Partial<TranslationSettings>>(() => ({ ...DEFAULT_RECOMMENDED_SETTINGS, ...basePreset.settings }), [basePreset]);
  const changed = useMemo(() => changedKeys(draft, baseline), [draft, baseline]);
  const dirty = useMemo(
    () => (Object.keys(draft) as SettingKey[]).some((key) => !sameValue(draft[key], currentSettings[key])),
    [draft, currentSettings],
  );
  const matchingPreset = allPresets.find((p) => presetMatchesSettings(p, draft));

  const selectTranslator = (nextProvider: TranslatorKey) => {
    setProviderCheck(null);
    const cliStatus = isExternalCliProvider(nextProvider) ? cliRuntimeStatus[nextProvider] : null;
    const nextModel = resolveModelForProvider(nextProvider, undefined, cliStatus?.models, cliStatus?.defaultModel);
    setDraft((prev) => ({
      ...prev,
      translator: nextProvider,
      llmModel: nextModel,
    }));
    if (isExternalCliProvider(nextProvider) && !isCachedCliStatusReady(cliStatus)) {
      void probeCliProvider(nextProvider, false);
    }
  };

  const update = <K extends SettingKey>(key: K, value: TranslationSettings[K]) => {
    if (key === "translator") {
      selectTranslator(value as TranslatorKey);
      return;
    }
    if (key === "llmModel") {
      setProviderCheck(null);
    }
    setDraft((prev) => ({ ...prev, [key]: value }));
  };

  const pickPreset = (preset: PresetProfile) => {
    setDraft((prev) => {
      const next = { ...prev, ...preset.settings };
      if (preset.settings.translator && preset.settings.translator !== prev.translator) {
        const cliStatus = isExternalCliProvider(preset.settings.translator)
          ? cliRuntimeStatus[preset.settings.translator]
          : null;
        next.llmModel = resolveModelForProvider(
          preset.settings.translator,
          preset.settings.llmModel,
          cliStatus?.models,
          cliStatus?.defaultModel,
        );
      }
      return next;
    });
    setBasePresetId(preset.id);
  };

  const resetAll = () =>
    setDraft((prev) => {
      const next = { ...prev, ...baseline };
      next.llmModel = resolveModelForProvider(next.translator, next.llmModel);
      return next;
    });

  const save = () => {
    applyPreset(draft);
    try {
      localStorage.setItem(BASE_PRESET_KEY, basePresetId);
    } catch {
      // ignore
    }
    onClose();
  };

  const requestClose = useCallback(() => {
    if (dirty) setConfirmDiscard(true);
    else onClose();
  }, [dirty, onClose]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || confirmDiscard || keyProvider || rulesOpen || naming !== null) return;
      event.preventDefault();
      requestClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [requestClose, confirmDiscard, keyProvider, rulesOpen, naming]);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const savePreset = () => {
    const name = naming?.trim();
    if (!name) return;
    const preset = addUserPreset(name, draft);
    setBasePresetId(preset.id);
    setNaming(null);
    setFlash(l("已存为预设「{name}」", 'Saved as preset "{name}"', { name }));
  };

  const keyStatus = (provider: TranslatorKey): { text: string; tone: "ok" | "warn" | "plain" } => {
    if (isExternalCliProvider(provider)) {
      if (cliProbing && !cliRuntimeStatus[provider]) return { text: l("检测中…", "Checking…"), tone: "plain" };
      const status = cliRuntimeStatus[provider];
      if (!status) return { text: ready ? l("点此检测", "Check now") : l("等待引擎", "Waiting for engine"), tone: "plain" };
      if (!status.available) return { text: l("未安装 agy", "agy not found"), tone: "plain" };
      if (!status.loggedIn) return { text: l("未登录 agy", "agy signed out"), tone: "warn" };
      return {
        text:
          status.models.length > 0
            ? l("本机就绪 · {count} 模型", "Ready · {count} models", { count: status.models.length })
            : l("本机就绪", "Ready"),
        tone: "ok",
      };
    }
    if (!needsManagedKey(provider)) return { text: l("不需要 Key", "No key needed"), tone: "plain" };
    if (activeCredential && activeCredential.provider === provider) {
      return { text: l("已连接 · {label}", "Connected · {label}", { label: activeCredential.label }), tone: "ok" };
    }
    const count = keyCounts[provider] ?? 0;
    return count > 0
      ? { text: l("有 {count} 个 Key", "{count} saved", { count }), tone: "plain" }
      : { text: l("需要 Key", "Key required"), tone: "warn" };
  };

  const isTranslate = (draft.pipelineMode ?? "translate") === "translate";
  const query_ = query.trim();
  const visibleGroups = SETTING_GROUPS.map((group) => ({
    group,
    rows: group.rows.filter((row) => (!row.visible || row.visible(draft)) && matchesQuery(row, group, query_)),
  })).filter((g) => g.rows.length > 0);

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onMouseDown={requestClose}>
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="settings-title"
        onMouseDown={(e) => e.stopPropagation()}
        style={{ width: panel.width }}
        className="relative flex h-full max-w-full flex-col bg-panel text-ink shadow-[-10px_0_40px_rgba(0,0,0,.2)] outline-none"
      >
        <ResizeEdge {...panel.edgeProps} label={l("调整翻译参数栏宽度", "Resize settings panel")} />
        <header className="flex items-center gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 flex-col">
            <h2 id="settings-title" className="text-lg font-bold">
              {l("翻译参数", "Settings")}
            </h2>
            <span className="truncate text-[13px] text-ink2">
              {workTitle
                ? l("只对《{title}》生效", 'Applies only to "{title}"', { title: workTitle })
                : l("新作品会用这套参数", "Default settings for new works")}
            </span>
          </div>
          <div className="flex-1" />
          <div role="tablist" aria-label={l("视图", "View")} className="flex overflow-hidden rounded-[10px] border border-line">
            {(["basic", "advanced"] as const).map((v) => (
              <button
                key={v}
                role="tab"
                aria-selected={view === v}
                onClick={() => setView(v)}
                className={`h-9 px-4 text-sm font-bold ${view === v ? "bg-main text-on-main" : "text-ink2 hover:bg-sunk"}`}
              >
                {v === "basic" ? l("新手", "Basic") : l("高级", "Advanced")}
              </button>
            ))}
          </div>
          <button
            onClick={requestClose}
            aria-label={l("关闭", "Close")}
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-sunk text-ink hover:bg-line"
          >
            ✕
          </button>
        </header>

        <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto px-6 py-5">
          {view === "basic" ? (
            <>
              <Section title={l("从预设开始", "Start from a preset")}>
                <div className="flex flex-wrap gap-2">
                  {allPresets.map((preset) => {
                    const active = matchingPreset?.id === preset.id;
                    const mine = !BUILTIN_PRESETS.some((p) => p.id === preset.id);
                    if (mine) {
                      return (
                        <UserPresetChip
                          key={preset.id}
                          preset={preset}
                          active={active}
                          onPick={() => pickPreset(preset)}
                          onRename={(name) => {
                            updateUserPreset(preset.id, { name });
                            setFlash(l("已改名为「{name}」", 'Renamed to "{name}"', { name }));
                          }}
                          onOverwrite={() => {
                            updateUserPreset(preset.id, { settings: { ...draft } });
                            setBasePresetId(preset.id);
                            setFlash(
                              l("已用当前设置覆盖「{name}」", 'Updated "{name}" with current settings', { name: preset.name }),
                            );
                          }}
                          onDelete={() => {
                            deleteUserPreset(preset.id);
                            if (basePresetId === preset.id) setBasePresetId(BUILTIN_PRESETS[0].id);
                            setFlash(l("已删除预设「{name}」", 'Deleted preset "{name}"', { name: preset.name }));
                          }}
                        />
                      );
                    }
                    return (
                      <button
                        key={preset.id}
                        onClick={() => pickPreset(preset)}
                        title={localizedPresetDescription(preset, locale)}
                        className={`rounded-full px-3.5 py-2 text-sm ${
                          active
                            ? "bg-main font-bold text-on-main"
                            : "border border-line text-ink hover:border-main"
                        }`}
                      >
                        {localizedPresetName(preset, locale)}
                      </button>
                    );
                  })}
                </div>
              </Section>

              <Section title={l("1　要做什么", "1  Task")}>
                <div className="grid grid-cols-2 gap-2">
                  {TASKS.map((task) => {
                    const active = (draft.pipelineMode ?? "translate") === task.mode;
                    return (
                      <button
                        key={task.mode}
                        onClick={() => update("pipelineMode", task.mode)}
                        aria-pressed={active}
                        className={`flex flex-col items-start gap-1 rounded-xl border px-4 py-3 text-left ${
                          active ? "border-main bg-main-soft" : "border-line hover:border-main"
                        }`}
                      >
                        <span className="text-[15px] font-bold">{pick(task.name)}</span>
                        <span className="text-[13px] text-ink2">{pick(task.note)}</span>
                      </button>
                    );
                  })}
                </div>
              </Section>

              {isTranslate && (
                <>
                  <Section title={l("2　翻成什么语言", "2  Target language")}>
                    <div className="flex gap-2.5">
                      <label className="flex flex-1 flex-col gap-1.5">
                        <span className="text-[13px] text-ink2">{l("原文", "Source")}</span>
                        <span className="flex h-[42px] items-center rounded-[10px] border border-line bg-sunk px-3 text-[15px] text-ink2">
                          {l("自动识别", "Auto-detect")}
                        </span>
                      </label>
                      <label className="flex flex-1 flex-col gap-1.5">
                        <span className="text-[13px] text-ink2">{l("译文", "Target")}</span>
                        <Select
                          aria-label={l("译文语言", "Target language")}
                          value={draft.targetLanguage}
                          onChange={(next) => update("targetLanguage", next)}
                          options={languageOptions.map((o) => ({ value: o.value, label: o.label }))}
                          className="bg-bg"
                        />
                      </label>
                    </div>
                  </Section>

                  <Section title={l("3　用哪个翻译服务", "3  Translation provider")}>
                    <div className="flex flex-col gap-2">
                      {PROVIDERS.map((p) => {
                        const active = draft.translator === p.key;
                        const status = keyStatus(p.key);
                        return (
                          <div
                            key={p.key}
                            className={`flex items-center gap-3 rounded-xl border px-4 py-3 ${
                              active ? "border-main bg-main-soft" : "border-line"
                            }`}
                          >
                            <button
                              onClick={() => selectTranslator(p.key)}
                              aria-pressed={active}
                              className="flex min-w-0 flex-1 items-center gap-3 text-left"
                            >
                              <span
                                aria-hidden
                                className={`h-4 w-4 shrink-0 rounded-full border-2 ${active ? "border-main bg-main shadow-[inset_0_0_0_3px_var(--c-panel)]" : "border-line"}`}
                              />
                              <span className="w-[132px] shrink-0 text-[15px] font-bold">{pick(p.name)}</span>
                              <span className="min-w-0 flex-1 truncate text-[13px] text-ink2">{pick(p.note)}</span>
                            </button>
                            {needsManagedKey(p.key) ? (
                              <button
                                onClick={() => setKeyProvider(p.key as KeyProvider)}
                                className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${
                                  status.tone === "ok"
                                    ? "bg-ok-soft text-ok"
                                    : status.tone === "warn"
                                      ? "bg-accent-soft text-accent-ink"
                                      : "bg-sunk text-ink2"
                                } hover:underline`}
                              >
                                {status.text}
                              </button>
                            ) : isExternalCliProvider(p.key) ? (
                              <button
                                type="button"
                                onClick={() => {
                                  void probeCliProvider(p.key, true).then((next) => {
                                    if (next?.loggedIn) {
                                      setFlash(
                                        l(
                                          "已检测到本机 Antigravity CLI（{count} 个模型）",
                                          "Detected local Antigravity CLI ({count} models)",
                                          { count: next.models.length },
                                        ),
                                      );
                                    } else if (next?.hint) {
                                      setFlash(next.hint);
                                    }
                                  });
                                }}
                                disabled={cliProbing || !ready}
                                className={`shrink-0 rounded-full px-2.5 py-1 text-xs font-bold ${
                                  status.tone === "ok"
                                    ? "bg-ok-soft text-ok"
                                    : status.tone === "warn"
                                      ? "bg-accent-soft text-accent-ink"
                                      : "bg-sunk text-ink2"
                                } hover:underline disabled:opacity-60`}
                              >
                                {cliProbing ? l("检测中…", "Checking…") : status.text}
                              </button>
                            ) : (
                              <span className="shrink-0 rounded-full bg-sunk px-2.5 py-1 text-xs text-ink2">{status.text}</span>
                            )}
                          </div>
                        );
                      })}
                      {!PROVIDERS.some((p) => p.key === draft.translator) && (
                        <p className="text-[13px] text-ink2">
                          {l(
                            "现在用的是其它服务（{provider}），在「高级」里可以改。",
                            'Currently using another provider ({provider}). Switch it in "Advanced".',
                            { provider: draft.translator },
                          )}
                        </p>
                      )}
                      {(isExternalCliProvider(draft.translator) || needsManagedKey(draft.translator)) && (() => {
                        const provider = draft.translator;
                        const providerLabel = localizedTranslatorLabel(provider, locale);
                        const isCli = isExternalCliProvider(provider);
                        const cliStatus = isCli ? cliRuntimeStatus[provider] : null;
                        const draftBinding = !isCli && activeCredential?.provider === provider ? activeCredential : null;
                        const inlineModels = isCli
                          ? (cliStatus?.models.length ? cliStatus.models : modelList.provider === provider ? modelList.models : [])
                          : (modelList.provider === provider ? modelList.models : getAvailableModels(provider).models);
                        const currentModelValue = draft.llmModel || (isCli ? cliStatus?.defaultModel || "" : "");
                        const refreshDisabled =
                          modelList.busy ||
                          (isCli ? cliProbing || !ready : !draftBinding);
                        const checkDisabled =
                          providerChecking ||
                          !ready ||
                          (isCli ? (cliStatus ? !cliStatus.loggedIn : false) : !draftBinding || !currentModelValue.trim());
                        return (
                          <div className="mt-1 flex flex-col gap-2.5 rounded-xl border border-line bg-sunk/60 px-4 py-3 text-[13px]">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="font-bold text-ink">
                                {l("{provider} 模型", "{provider} model", { provider: providerLabel })}
                              </span>
                              <div className="min-w-[180px] flex-1">
                                <Select
                                  size="sm"
                                  aria-label={l("{provider} 模型", "{provider} model", { provider: providerLabel })}
                                  value={currentModelValue}
                                  placeholder={
                                    isCli
                                      ? l("点击刷新获取本机可用模型", "Click refresh to detect local models")
                                      : l("选择或手动输入模型名", "Select or type a model name")
                                  }
                                  allowCustom
                                  onChange={(next) => update("llmModel", next)}
                                  options={[
                                    ...(currentModelValue && !inlineModels.includes(currentModelValue)
                                      ? [{ value: currentModelValue, label: currentModelValue }]
                                      : []),
                                    ...inlineModels.map((m) => ({ value: m, label: m })),
                                  ]}
                                />
                              </div>
                              <Button
                                variant="ghost"
                                size="sm"
                                onClick={() => void refreshModels()}
                                disabled={refreshDisabled}
                                title={
                                  isCli
                                    ? l("重新运行本机 CLI 检测可用模型列表并更新缓存", "Re-probe local CLI for available models and update cache")
                                    : draftBinding
                                      ? l("从服务商拉取最新模型列表并缓存", "Fetch the latest model list from the provider and cache it")
                                      : l("请先连接一个 API Key", "Connect an API key first")
                                }
                              >
                                {modelList.busy || (isCli && cliProbing) ? l("刷新中…", "Refreshing…") : l("刷新模型", "Refresh models")}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => void runProviderCheck()}
                                disabled={checkDisabled}
                                title={
                                  !ready
                                    ? l("等待本地引擎就绪", "Waiting for local engine")
                                    : !isCli && !draftBinding
                                      ? l("请先连接一个 API Key", "Connect an API key first")
                                      : !isCli && !currentModelValue.trim()
                                        ? l("请先选择一个模型", "Select a model first")
                                        : l("发送一条极短试译请求，验证连通性与延迟", "Send a short sample translation to test connectivity and latency")
                                }
                              >
                                {providerChecking ? l("测试中…", "Testing…") : l("测试连接", "Test connection")}
                              </Button>
                            </div>
                            {isCli ? (
                              cliStatus?.hint ? (
                                <p className="text-xs leading-relaxed text-accent-ink">{cliStatus.hint}</p>
                              ) : (
                                <p className="text-xs leading-relaxed text-ink2">
                                  {l(
                                    "使用本机已登录的 agy 订阅会话（自动启用极简无工具沙箱，单页低开销，并发上限 2；状态与模型已缓存，点「刷新模型」可重新检测）。",
                                    'Uses your signed-in local agy session (minimal tool-free sandbox, low per-page overhead, max concurrency 2; status and models are cached — click "Refresh models" to re-check).',
                                  )}
                                </p>
                              )
                            ) : !draftBinding ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink2">
                                <span>
                                  {l(
                                    "尚未连接「{provider}」的 API Key，请先配置 Key 后获取模型或测试连接。",
                                    "No API key connected for {provider} yet. Add one to fetch models or test the connection.",
                                    { provider: providerLabel },
                                  )}
                                </span>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setKeyProvider(provider as KeyProvider)}
                                >
                                  {l("选择 / 添加 Key", "Select / Add key")}
                                </Button>
                              </div>
                            ) : (
                              <p className="text-xs leading-relaxed text-ink2">
                                {inlineModels.length > 0
                                  ? l(
                                      "已连接「{label}」 · 已缓存 {count} 个模型，选好后可直接点「测试连接」验证。",
                                      'Connected "{label}" · {count} models cached. Pick one and click "Test connection" to verify.',
                                      { label: draftBinding.label, count: inlineModels.length },
                                    )
                                  : l(
                                      "已连接「{label}」 · 还没有缓存模型列表，可点「刷新模型」获取，或直接手动输入模型名。",
                                      'Connected "{label}" · No cached models yet. Click "Refresh models" or enter a model name manually.',
                                      { label: draftBinding.label },
                                    )}
                              </p>
                            )}
                            {modelList.provider === provider && modelList.error && (
                              <div role="alert" className="select-text rounded-lg bg-accent-soft px-3 py-2 text-xs text-accent-ink">
                                {modelList.error}
                              </div>
                            )}
                            {providerCheck && (
                              <div
                                role={providerCheck.ok ? "status" : "alert"}
                                className={`select-text rounded-lg px-3 py-2 text-xs ${
                                  providerCheck.ok ? "bg-ok-soft text-ok" : "bg-accent-soft text-accent-ink"
                                }`}
                              >
                                {providerCheck.text}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  </Section>
                </>
              )}
            </>
          ) : (
            <>
              <input
                type="search"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                aria-label={l("搜索参数", "Search settings")}
                placeholder={l("搜索参数，例如「温度」「遮罩」", 'Search settings, e.g. "temperature", "mask"')}
                className="h-[42px] shrink-0 rounded-[10px] border border-line bg-bg px-3.5 text-sm text-ink placeholder:text-ink2"
              />
              <div className="-mt-2 flex flex-wrap items-center gap-x-2 text-[13px] text-ink2">
                <span>
                  {l("基于预设「{name}」", 'Based on "{name}"', { name: localizedPresetName(basePreset, locale) })}
                </span>
                {changed.size > 0 ? (
                  <>
                    <span className="font-bold text-accent-ink">
                      {l("● {count} 项已改", "● {count} modified", { count: changed.size })}
                    </span>
                    <button onClick={resetAll} className="font-bold text-main hover:underline">
                      {l("全部还原", "Reset all")}
                    </button>
                  </>
                ) : (
                  <span>{l("，没有改动", "— no changes")}</span>
                )}
                <span className="flex-1" />
                <button onClick={() => setRulesOpen(true)} className="font-bold text-main hover:underline">
                  {l("术语表与过滤…", "Glossary & filters…")}
                </button>
              </div>
              {visibleGroups.length === 0 && (
                <p className="text-sm text-ink2">
                  {l("没有找到「{query}」相关的参数。", 'No settings matched "{query}".', { query: query_ })}
                </p>
              )}
              {visibleGroups.map(({ group, rows }) => (
                <section key={group.id} data-group={group.id} className="flex scroll-mt-2 flex-col">
                  <div className="flex items-baseline gap-2 border-b border-line pb-1.5">
                    <h3 className="text-base font-bold">{localizedGroupName(group, locale)}</h3>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink2">{localizedGroupNote(group, locale)}</span>
                    {group.stage && onExplainStage && (
                      <button
                        type="button"
                        onClick={() => onExplainStage(group.stage!)}
                        className="shrink-0 text-[13px] text-main hover:underline"
                        title={l("看这一步在流程里做什么、各个模型和参数的区别", "See what this step does and how its models and options compare")}
                      >
                        {l("这一步在做什么 ›", "What does this step do? ›")}
                      </button>
                    )}
                  </div>
                  {group.id === "perf" && ready && !query_ && (
                    <MachineAdvice backend={ready} draft={draft} onApply={(patch) => setDraft((prev) => ({ ...prev, ...patch }))} />
                  )}
                  {rows.map((row) => (
                    <SettingRowControl
                      key={row.key}
                      row={row}
                      value={draft[row.key]}
                      changed={changed.has(row.key)}
                      fonts={fonts}
                      models={row.key === "llmModel" ? modelList : undefined}
                      onRefreshModels={row.key === "llmModel" ? () => void refreshModels() : undefined}
                      onChange={(value) => update(row.key, value as never)}
                      onReset={() => update(row.key, baseline[row.key] as never)}
                      onManageKeys={
                        row.key === "translator" && needsManagedKey(draft.translator)
                          ? () => setKeyProvider(draft.translator as KeyProvider)
                          : undefined
                      }
                    />
                  ))}
                </section>
              ))}
            </>
          )}
        </div>

        <footer className="flex items-center gap-2.5 border-t border-line px-6 py-3.5">
          {naming !== null ? (
            <>
              <input
                autoFocus
                value={naming}
                onChange={(e) => setNaming(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") savePreset();
                  if (e.key === "Escape") setNaming(null);
                }}
                aria-label={l("预设名称", "Preset name")}
                placeholder={l("给这套参数起个名字", "Name this preset")}
                className="h-10 min-w-0 flex-1 rounded-[10px] border border-line bg-bg px-3 text-sm text-ink"
              />
              <Button variant="ghost" onClick={() => setNaming(null)}>
                {l("取消", "Cancel")}
              </Button>
              <Button variant="outline" onClick={savePreset} disabled={!naming.trim()}>
                {l("存为预设", "Save preset")}
              </Button>
            </>
          ) : (
            <>
              <span className="flex-1 text-[13px] leading-relaxed text-ink2" role="status">
                {flash ??
                  (dirty
                    ? l(
                        "改动在保存后，从下次开始翻译时生效；已完成的页不会自动重翻。",
                        "Saved changes apply to future runs; completed pages won't be re-translated automatically.",
                      )
                    : l(
                        "改动从下次开始翻译时生效，已完成的页不会自动重翻。",
                        "Changes apply to future runs; completed pages won't be re-translated automatically.",
                      ))}
              </span>
              <Button variant="outline" onClick={() => setNaming("")}>
                {l("存为预设…", "Save preset…")}
              </Button>
              <Button onClick={save} disabled={!dirty}>
                {l("保存", "Save")}
              </Button>
            </>
          )}
        </footer>
      </div>

      {keyProvider && (
        <div onMouseDown={(e) => e.stopPropagation()}>
          <KeyManagerModal
            provider={keyProvider}
            backend={ready}
            activeProfileId={activeKeyProfileId}
            onUse={(binding) => {
              onUseKey(binding);
              if (binding) update("translator", keyProvider);
            }}
            onClose={() => {
              setKeyProvider(null);
              void refreshKeyCounts();
            }}
          />
        </div>
      )}
      {rulesOpen && (
        <div onMouseDown={(e) => e.stopPropagation()}>
          <RulesManagerModal
            isOpen
            onClose={() => setRulesOpen(false)}
            preDict={draft.preDict ?? []}
            onUpdatePreDict={(entries) => update("preDict", entries)}
            postDict={draft.postDict ?? []}
            onUpdatePostDict={(entries) => update("postDict", entries)}
            filterText={draft.filterText ?? ""}
            onUpdateFilterText={(text) => update("filterText", text)}
          />
        </div>
      )}
      {confirmDiscard && (
        <div onMouseDown={(e) => e.stopPropagation()}>
          <ConfirmDialog
            title={l("放弃这些修改？", "Discard unsaved changes?")}
            body={l("参数改了还没保存，关掉后这些改动不会生效。", "Your changes haven't been saved yet and will be lost if you close.")}
            confirmLabel={l("放弃修改", "Discard")}
            danger
            onConfirm={() => {
              setConfirmDiscard(false);
              onClose();
            }}
            onCancel={() => setConfirmDiscard(false)}
          />
        </div>
      )}
    </div>
  );
};

const Section: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <section className="flex flex-col gap-2.5">
    <h3 className="text-[15px] font-bold">{title}</h3>
    {children}
  </section>
);

/** A preset you saved: pick it, or use ⋯ to rename, overwrite with the current settings, or delete it. */
const UserPresetChip: React.FC<{
  preset: PresetProfile;
  active: boolean;
  onPick: () => void;
  onRename: (name: string) => void;
  onOverwrite: () => void;
  onDelete: () => void;
}> = ({ preset, active, onPick, onRename, onOverwrite, onDelete }) => {
  const { locale, l } = useI18n();
  const [menu, setMenu] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [renaming, setRenaming] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const close = (event: MouseEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) {
        setMenu(false);
        setConfirmDelete(false);
      }
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  if (renaming !== null) {
    const finish = () => {
      const name = renaming.trim();
      if (name && name !== preset.name) onRename(name);
      setRenaming(null);
    };
    return (
      <input
        autoFocus
        value={renaming}
        aria-label={l("预设新名字", "New preset name")}
        onChange={(e) => setRenaming(e.target.value)}
        onBlur={finish}
        onKeyDown={(e) => {
          if (e.key === "Enter") finish();
          if (e.key === "Escape") {
            e.stopPropagation();
            setRenaming(null);
          }
        }}
        className="h-9 w-40 rounded-full border border-main bg-bg px-3.5 text-sm text-ink outline-none"
      />
    );
  }

  const item = "flex w-full items-center rounded-md px-3 py-2 text-left text-sm hover:bg-sunk";
  return (
    <div
      ref={rootRef}
      className="relative"
      onKeyDown={(e) => {
        if (e.key === "Escape" && menu) {
          e.stopPropagation();
          setMenu(false);
          setConfirmDelete(false);
        }
      }}
    >
      <div
        className={`flex items-center rounded-full text-sm ${
          active ? "bg-main font-bold text-on-main" : "border border-dashed border-line text-ink hover:border-main"
        }`}
      >
        <button type="button" onClick={onPick} title={localizedPresetDescription(preset, locale)} className="py-2 pl-3.5 pr-1.5">
          {l("我的：{name}", "Mine: {name}", { name: preset.name })}
        </button>
        <button
          type="button"
          onClick={() => setMenu((open) => !open)}
          aria-label={l("管理预设「{name}」", 'Manage preset "{name}"', { name: preset.name })}
          aria-expanded={menu}
          title={l("改名、覆盖或删除", "Rename, overwrite, or delete")}
          className={`mr-1 flex h-6 w-6 items-center justify-center rounded-full ${active ? "hover:bg-white/15" : "text-ink2 hover:bg-sunk hover:text-ink"}`}
        >
          ⋯
        </button>
      </div>
      {menu && (
        <div role="menu" className="absolute left-0 top-full z-30 mt-1 w-56 rounded-xl border border-line bg-panel p-1 shadow-lg">
          {confirmDelete ? (
            <div className="flex flex-col gap-2 p-2">
              <span className="text-sm text-ink">
                {l(
                  "删除预设「{name}」？删除后不能恢复，已用它设置过的作品不受影响。",
                  'Delete preset "{name}"? This cannot be undone; works already using it will not be affected.',
                  { name: preset.name },
                )}
              </span>
              <div className="flex justify-end gap-2">
                <Button size="sm" onClick={() => setConfirmDelete(false)}>
                  {l("取消", "Cancel")}
                </Button>
                <Button
                  size="sm"
                  variant="danger"
                  autoFocus
                  onClick={() => {
                    setMenu(false);
                    setConfirmDelete(false);
                    onDelete();
                  }}
                >
                  {l("删除", "Delete")}
                </Button>
              </div>
            </div>
          ) : (
            <>
              <button
                type="button"
                role="menuitem"
                className={item}
                onClick={() => {
                  setMenu(false);
                  setRenaming(preset.name);
                }}
              >
                {l("改名…", "Rename…")}
              </button>
              <button
                type="button"
                role="menuitem"
                className={item}
                title={l("把现在抽屉里的参数存进这个预设", "Save current drawer settings into this preset")}
                onClick={() => {
                  setMenu(false);
                  onOverwrite();
                }}
              >
                {l("用当前设置覆盖", "Overwrite with current")}
              </button>
              <button type="button" role="menuitem" className={`${item} text-accent-ink`} onClick={() => setConfirmDelete(true)}>
                {l("删除…", "Delete…")}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
