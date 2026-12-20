import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSettings } from "@/context/SettingsContext";
import {
  DEFAULT_RECOMMENDED_SETTINGS,
  FALLBACK_FONTS,
  getTranslatorLabel,
  isExternalCliProvider,
  languageOptions,
  needsManagedKey,
  type FontItem,
} from "@/config";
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
import { BUILTIN_PRESETS, presetMatchesSettings } from "./presets";
import { SettingRowControl } from "./SettingRowControl";
import { SETTING_GROUPS, changedKeys, matchesQuery, sameValue, type SettingKey } from "./schema";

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

const TASKS: Array<{ mode: PipelineMode; name: string; note: string }> = [
  { mode: "translate", name: "完整翻译", note: "找字、翻译、去字、嵌字" },
  { mode: "raw", name: "只去字", note: "擦掉原文，留出空白" },
  { mode: "upscale", name: "放大画质", note: "提高清晰度，不翻译" },
  { mode: "colorize", name: "黑白上色", note: "给黑白页上色，不翻译" },
];

interface ProviderChoice {
  key: TranslatorKey;
  name: string;
  note: string;
}

const PROVIDERS: ProviderChoice[] = [
  { key: "deepseek", name: "DeepSeek", note: "中文质量好，价格低" },
  { key: "gemini", name: "Gemini", note: "Google 的模型，免费额度够试用" },
  { key: "antigravity", name: "Antigravity CLI", note: "复用本机 agy 订阅，不用填 Key" },
  { key: "custom_openai", name: "OpenAI 兼容", note: "自己填地址，例如本地模型或中转" },
  { key: "offline", name: "离线引擎", note: "不需要 Key，在本机翻译，质量较低" },
];

function loadView(): DrawerView {
  try {
    return localStorage.getItem(VIEW_KEY) === "advanced" ? "advanced" : "basic";
  } catch {
    return "basic";
  }
}

export const SettingsDrawer: React.FC<SettingsDrawerProps> = ({ backend, workTitle, intent, onExplainStage, onClose }) => {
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
        setModelList((prev) => ({ ...prev, error: "本地引擎尚未就绪，暂时无法检测本机 CLI" }));
        return;
      }
      setModelList((prev) => ({ ...prev, busy: true, error: null }));
      try {
        const status = await refreshCliRuntimeStatus(provider, true);
        if (!status) {
          setModelList((prev) => ({ ...prev, busy: false, error: "无法获取本机 CLI 状态" }));
          return;
        }
        if (!status.available || !status.loggedIn || status.models.length === 0) {
          setModelList({ provider, models: status.models, busy: false, error: status.hint ?? "本机 CLI 未就绪" });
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
      setModelList((prev) => ({ ...prev, provider, error: "先为这个服务连上一个 Key" }));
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
      setProviderCheck({ ok: false, text: "本地引擎还没连上。" });
      return;
    }
    const provider = draft.translator;
    const handle = isExternalCliProvider(provider) ? null : credentialFor(provider);
    if (needsManagedKey(provider) && !handle) {
      setProviderCheck({ ok: false, text: `请先为「${getTranslatorLabel(provider)}」连接一个 API Key。` });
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
          text: `连接成功 · ${data.latencyMs} ms · 试译「${data.sample.source}」→「${data.sample.translation}」`,
        });
      } else {
        setProviderCheck({ ok: false, text: friendlyTranslationError(String(data.error ?? "测试失败")) });
      }
    } catch (error) {
      setProviderCheck({ ok: false, text: error instanceof Error ? error.message : String(error) });
    } finally {
      setProviderChecking(false);
    }
  };

  const allPresets = useMemo(() => [...BUILTIN_PRESETS, ...userPresets], [userPresets]);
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
    setFlash(`已存为预设「${name}」`);
  };

  const keyStatus = (provider: TranslatorKey): { text: string; tone: "ok" | "warn" | "plain" } => {
    if (isExternalCliProvider(provider)) {
      if (cliProbing && !cliRuntimeStatus[provider]) return { text: "检测中…", tone: "plain" };
      const status = cliRuntimeStatus[provider];
      if (!status) return { text: ready ? "点此检测" : "等待引擎", tone: "plain" };
      if (!status.available) return { text: "未安装 agy", tone: "plain" };
      if (!status.loggedIn) return { text: "未登录 agy", tone: "warn" };
      return {
        text: status.models.length > 0 ? `本机就绪 · ${status.models.length} 模型` : "本机就绪",
        tone: "ok",
      };
    }
    if (!needsManagedKey(provider)) return { text: "不需要 Key", tone: "plain" };
    if (activeCredential && activeCredential.provider === provider) return { text: `已连接 · ${activeCredential.label}`, tone: "ok" };
    const count = keyCounts[provider] ?? 0;
    return count > 0 ? { text: `有 ${count} 个 Key`, tone: "plain" } : { text: "需要 Key", tone: "warn" };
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
        <ResizeEdge {...panel.edgeProps} label="调整翻译参数栏宽度" />
        <header className="flex items-center gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 flex-col">
            <h2 id="settings-title" className="text-lg font-bold">
              翻译参数
            </h2>
            <span className="truncate text-[13px] text-ink2">{workTitle ? `只对《${workTitle}》生效` : "新作品会用这套参数"}</span>
          </div>
          <div className="flex-1" />
          <div role="tablist" aria-label="视图" className="flex overflow-hidden rounded-[10px] border border-line">
            {(["basic", "advanced"] as const).map((v) => (
              <button
                key={v}
                role="tab"
                aria-selected={view === v}
                onClick={() => setView(v)}
                className={`h-9 px-4 text-sm font-bold ${view === v ? "bg-main text-on-main" : "text-ink2 hover:bg-sunk"}`}
              >
                {v === "basic" ? "新手" : "高级"}
              </button>
            ))}
          </div>
          <button
            onClick={requestClose}
            aria-label="关闭"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-sunk text-ink hover:bg-line"
          >
            ✕
          </button>
        </header>

        <div ref={bodyRef} className="flex min-h-0 flex-1 flex-col gap-6 overflow-auto px-6 py-5">
          {view === "basic" ? (
            <>
              <Section title="从预设开始">
                <div className="flex flex-wrap gap-2">
                  {allPresets.map((preset) => {
                    const active = matchingPreset?.id === preset.id;
                    const mine = !BUILTIN_PRESETS.includes(preset);
                    if (mine) {
                      return (
                        <UserPresetChip
                          key={preset.id}
                          preset={preset}
                          active={active}
                          onPick={() => pickPreset(preset)}
                          onRename={(name) => {
                            updateUserPreset(preset.id, { name });
                            setFlash(`已改名为「${name}」`);
                          }}
                          onOverwrite={() => {
                            updateUserPreset(preset.id, { settings: { ...draft } });
                            setBasePresetId(preset.id);
                            setFlash(`已用当前设置覆盖「${preset.name}」`);
                          }}
                          onDelete={() => {
                            deleteUserPreset(preset.id);
                            if (basePresetId === preset.id) setBasePresetId(BUILTIN_PRESETS[0].id);
                            setFlash(`已删除预设「${preset.name}」`);
                          }}
                        />
                      );
                    }
                    return (
                      <button
                        key={preset.id}
                        onClick={() => pickPreset(preset)}
                        title={preset.description}
                        className={`rounded-full px-3.5 py-2 text-sm ${
                          active
                            ? "bg-main font-bold text-on-main"
                            : `border text-ink hover:border-main ${mine ? "border-dashed border-line" : "border-line"}`
                        }`}
                      >
                        {mine ? `我的：${preset.name}` : preset.name}
                      </button>
                    );
                  })}
                </div>
              </Section>

              <Section title="1　要做什么">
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
                        <span className="text-[15px] font-bold">{task.name}</span>
                        <span className="text-[13px] text-ink2">{task.note}</span>
                      </button>
                    );
                  })}
                </div>
              </Section>

              {isTranslate && (
                <>
                  <Section title="2　翻成什么语言">
                    <div className="flex gap-2.5">
                      <label className="flex flex-1 flex-col gap-1.5">
                        <span className="text-[13px] text-ink2">原文</span>
                        <span className="flex h-[42px] items-center rounded-[10px] border border-line bg-sunk px-3 text-[15px] text-ink2">
                          自动识别
                        </span>
                      </label>
                      <label className="flex flex-1 flex-col gap-1.5">
                        <span className="text-[13px] text-ink2">译文</span>
                        <Select
                          aria-label="译文语言"
                          value={draft.targetLanguage}
                          onChange={(next) => update("targetLanguage", next)}
                          options={languageOptions.map((o) => ({ value: o.value, label: o.label }))}
                          className="bg-bg"
                        />
                      </label>
                    </div>
                  </Section>

                  <Section title="3　用哪个翻译服务">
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
                              <span className="w-[116px] shrink-0 text-[15px] font-bold">{p.name}</span>
                              <span className="min-w-0 flex-1 truncate text-[13px] text-ink2">{p.note}</span>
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
                                    if (next?.loggedIn) setFlash(`已检测到本机 Antigravity CLI（${next.models.length} 个模型）`);
                                    else if (next?.hint) setFlash(next.hint);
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
                                {cliProbing ? "检测中…" : status.text}
                              </button>
                            ) : (
                              <span className="shrink-0 rounded-full bg-sunk px-2.5 py-1 text-xs text-ink2">{status.text}</span>
                            )}
                          </div>
                        );
                      })}
                      {!PROVIDERS.some((p) => p.key === draft.translator) && (
                        <p className="text-[13px] text-ink2">现在用的是其它服务（{draft.translator}），在「高级」里可以改。</p>
                      )}
                      {(isExternalCliProvider(draft.translator) || needsManagedKey(draft.translator)) && (() => {
                        const provider = draft.translator;
                        const providerLabel = getTranslatorLabel(provider);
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
                              <span className="font-bold text-ink">{providerLabel} 模型</span>
                              <div className="min-w-[180px] flex-1">
                                <Select
                                  size="sm"
                                  aria-label={`${providerLabel} 模型`}
                                  value={currentModelValue}
                                  placeholder={isCli ? "点击刷新获取本机可用模型" : "选择或手动输入模型名"}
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
                                    ? "重新运行本机 CLI 检测可用模型列表并更新缓存"
                                    : draftBinding
                                      ? "从服务商拉取最新模型列表并缓存"
                                      : "请先连接一个 API Key"
                                }
                              >
                                {modelList.busy || (isCli && cliProbing) ? "刷新中…" : "刷新模型"}
                              </Button>
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => void runProviderCheck()}
                                disabled={checkDisabled}
                                title={
                                  !ready
                                    ? "等待本地引擎就绪"
                                    : !isCli && !draftBinding
                                      ? "请先连接一个 API Key"
                                      : !isCli && !currentModelValue.trim()
                                        ? "请先选择一个模型"
                                        : "发送一条极短试译请求，验证连通性与延迟"
                                }
                              >
                                {providerChecking ? "测试中…" : "测试连接"}
                              </Button>
                            </div>
                            {isCli ? (
                              cliStatus?.hint ? (
                                <p className="text-xs leading-relaxed text-accent-ink">{cliStatus.hint}</p>
                              ) : (
                                <p className="text-xs leading-relaxed text-ink2">
                                  使用本机已登录的 <code>agy</code> 订阅会话（自动启用极简无工具沙箱，单页低开销，并发上限 2；状态与模型已缓存，点「刷新模型」可重新检测）。
                                </p>
                              )
                            ) : !draftBinding ? (
                              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-ink2">
                                <span>尚未连接「{providerLabel}」的 API Key，请先配置 Key 后获取模型或测试连接。</span>
                                <Button
                                  variant="outline"
                                  size="sm"
                                  onClick={() => setKeyProvider(provider as KeyProvider)}
                                >
                                  选择 / 添加 Key
                                </Button>
                              </div>
                            ) : (
                              <p className="text-xs leading-relaxed text-ink2">
                                已连接「{draftBinding.label}」
                                {inlineModels.length > 0
                                  ? ` · 已缓存 ${inlineModels.length} 个模型，选好后可直接点「测试连接」验证。`
                                  : " · 还没有缓存模型列表，可点「刷新模型」获取，或直接手动输入模型名。"}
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
                aria-label="搜索参数"
                placeholder="搜索参数，例如「温度」「遮罩」"
                className="h-[42px] shrink-0 rounded-[10px] border border-line bg-bg px-3.5 text-sm text-ink placeholder:text-ink2"
              />
              <div className="-mt-2 flex flex-wrap items-center gap-x-2 text-[13px] text-ink2">
                <span>基于预设「{basePreset.name}」</span>
                {changed.size > 0 ? (
                  <>
                    <span className="font-bold text-accent-ink">● {changed.size} 项已改</span>
                    <button onClick={resetAll} className="font-bold text-main hover:underline">
                      全部还原
                    </button>
                  </>
                ) : (
                  <span>，没有改动</span>
                )}
                <span className="flex-1" />
                <button onClick={() => setRulesOpen(true)} className="font-bold text-main hover:underline">
                  术语表与过滤…
                </button>
              </div>
              {visibleGroups.length === 0 && <p className="text-sm text-ink2">没有找到「{query_}」相关的参数。</p>}
              {visibleGroups.map(({ group, rows }) => (
                <section key={group.id} data-group={group.id} className="flex scroll-mt-2 flex-col">
                  <div className="flex items-baseline gap-2 border-b border-line pb-1.5">
                    <h3 className="text-base font-bold">{group.name}</h3>
                    <span className="min-w-0 flex-1 truncate text-[13px] text-ink2">{group.note}</span>
                    {group.stage && onExplainStage && (
                      <button
                        type="button"
                        onClick={() => onExplainStage(group.stage!)}
                        className="shrink-0 text-[13px] text-main hover:underline"
                        title="看这一步在流程里做什么、各个模型和参数的区别"
                      >
                        这一步在做什么 ›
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
                aria-label="预设名称"
                placeholder="给这套参数起个名字"
                className="h-10 min-w-0 flex-1 rounded-[10px] border border-line bg-bg px-3 text-sm text-ink"
              />
              <Button variant="ghost" onClick={() => setNaming(null)}>
                取消
              </Button>
              <Button variant="outline" onClick={savePreset} disabled={!naming.trim()}>
                存为预设
              </Button>
            </>
          ) : (
            <>
              <span className="flex-1 text-[13px] leading-relaxed text-ink2" role="status">
                {flash ??
                  (dirty
                    ? "改动在保存后，从下次开始翻译时生效；已完成的页不会自动重翻。"
                    : "改动从下次开始翻译时生效，已完成的页不会自动重翻。")}
              </span>
              <Button variant="outline" onClick={() => setNaming("")}>
                存为预设…
              </Button>
              <Button onClick={save} disabled={!dirty}>
                保存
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
            title="放弃这些修改？"
            body="参数改了还没保存，关掉后这些改动不会生效。"
            confirmLabel="放弃修改"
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
        aria-label="预设新名字"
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
        <button type="button" onClick={onPick} title={preset.description} className="py-2 pl-3.5 pr-1.5">
          我的：{preset.name}
        </button>
        <button
          type="button"
          onClick={() => setMenu((open) => !open)}
          aria-label={`管理预设「${preset.name}」`}
          aria-expanded={menu}
          title="改名、覆盖或删除"
          className={`mr-1 flex h-6 w-6 items-center justify-center rounded-full ${active ? "hover:bg-white/15" : "text-ink2 hover:bg-sunk hover:text-ink"}`}
        >
          ⋯
        </button>
      </div>
      {menu && (
        <div role="menu" className="absolute left-0 top-full z-30 mt-1 w-56 rounded-xl border border-line bg-panel p-1 shadow-lg">
          {confirmDelete ? (
            <div className="flex flex-col gap-2 p-2">
              <span className="text-sm text-ink">删除预设「{preset.name}」？删除后不能恢复，已用它设置过的作品不受影响。</span>
              <div className="flex justify-end gap-2">
                <Button size="sm" onClick={() => setConfirmDelete(false)}>
                  取消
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
                  删除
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
                改名…
              </button>
              <button
                type="button"
                role="menuitem"
                className={item}
                title="把现在抽屉里的参数存进这个预设"
                onClick={() => {
                  setMenu(false);
                  onOverwrite();
                }}
              >
                用当前设置覆盖
              </button>
              <button type="button" role="menuitem" className={`${item} text-accent-ink`} onClick={() => setConfirmDelete(true)}>
                删除…
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
};
