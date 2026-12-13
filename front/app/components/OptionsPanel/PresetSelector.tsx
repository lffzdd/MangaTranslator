import React, { useState, useEffect, useMemo } from "react";
import { Icon } from "@iconify/react";
import type { PresetProfile, TranslationSettings } from "@/types";

interface PresetSelectorProps {
  currentSettings: TranslationSettings;
  onApplyPreset: (settings: Partial<TranslationSettings>) => void;
}

const BUILTIN_PRESETS: PresetProfile[] = [
  {
    id: "preset-jp-manga",
    name: "标准日漫汉化 (推荐)",
    description: "寒蝉圆体 + Lama Large + 48px OCR",
    settings: {
      pipelineMode: "translate",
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
    name: "美漫英文排版精修",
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
    name: "生肉去字留白修图",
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
    name: "黑白漫智能全彩上色",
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

const STORAGE_KEY = "manga_translator_user_presets";
const SELECTED_STORAGE_KEY = "manga_translator_selected_preset";
const CUSTOM_PRESET_VALUE = "__custom__";
const MODIFIED_PRESET_VALUE = "__modified__";

/**
 * The provider connection is chosen per account, not per preset, so these
 * fields are never saved into, applied from, or compared against a preset.
 */
export const PROVIDER_SETTING_KEYS: ReadonlyArray<keyof TranslationSettings> = [
  "translator",
  "llmModel",
  "activeKeyProfileId",
  "modelByProvider",
  "keyProfileByProvider",
];

export function presetProcessingSettings(
  settings: Partial<TranslationSettings>
): Partial<TranslationSettings> {
  const result: Partial<TranslationSettings> = { ...settings };
  for (const key of PROVIDER_SETTING_KEYS) delete result[key];
  return result;
}

/** Whether every processing field declared in `preset` matches `settings`. */
export function presetMatchesSettings(
  preset: PresetProfile,
  settings: TranslationSettings
): boolean {
  const entries = Object.entries(presetProcessingSettings(preset.settings)) as Array<
    [keyof TranslationSettings, TranslationSettings[keyof TranslationSettings]]
  >;
  if (entries.length === 0) return false;
  for (const [key, expected] of entries) {
    const actual = settings[key];
    if (Array.isArray(expected) || Array.isArray(actual)) {
      if (JSON.stringify(expected) !== JSON.stringify(actual)) return false;
    } else if (actual !== expected) {
      return false;
    }
  }
  return true;
}

export const PresetSelector: React.FC<PresetSelectorProps> = ({
  currentSettings,
  onApplyPreset,
}) => {
  const [userPresets, setUserPresets] = useState<PresetProfile[]>(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      return raw ? JSON.parse(raw) : [];
    } catch {
      return [];
    }
  });

  // The chosen preset is remembered explicitly; edits after choosing it show
  // as "已修改" instead of silently turning into an unrelated "自定义配置".
  const [lastSelectedId, setLastSelectedId] = useState<string | null>(() => {
    try {
      return localStorage.getItem(SELECTED_STORAGE_KEY);
    } catch {
      return null;
    }
  });
  const [isNamingOpen, setIsNamingOpen] = useState(false);
  const [customName, setCustomName] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userPresets));
    } catch {
      // ignore
    }
  }, [userPresets]);

  useEffect(() => {
    try {
      if (lastSelectedId) localStorage.setItem(SELECTED_STORAGE_KEY, lastSelectedId);
      else localStorage.removeItem(SELECTED_STORAGE_KEY);
    } catch {
      // ignore
    }
  }, [lastSelectedId]);

  const selectedPreset = useMemo(
    () => [...userPresets, ...BUILTIN_PRESETS].find((p) => p.id === lastSelectedId) ?? null,
    [userPresets, lastSelectedId]
  );

  const activePresetId = useMemo(() => {
    const allPresets = [...userPresets, ...BUILTIN_PRESETS];
    if (selectedPreset) {
      return presetMatchesSettings(selectedPreset, currentSettings)
        ? selectedPreset.id
        : MODIFIED_PRESET_VALUE;
    }
    const matched = allPresets.find((p) => presetMatchesSettings(p, currentSettings));
    return matched ? matched.id : CUSTOM_PRESET_VALUE;
  }, [currentSettings, userPresets, selectedPreset]);

  const activeUserPreset = useMemo(
    () => userPresets.find((p) => p.id === activePresetId) ?? null,
    [userPresets, activePresetId]
  );

  const handleSelect = (id: string) => {
    if (id === CUSTOM_PRESET_VALUE || id === MODIFIED_PRESET_VALUE) return;
    setLastSelectedId(id);
    const found =
      BUILTIN_PRESETS.find((p) => p.id === id) ||
      userPresets.find((p) => p.id === id);
    if (found) {
      onApplyPreset(presetProcessingSettings(found.settings));
    }
  };

  const handleSaveCurrentAsPreset = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customName.trim()) return;
    const newPreset: PresetProfile = {
      id: `user-preset-${Date.now()}`,
      name: customName.trim(),
      description: "用户自定义方案",
      settings: presetProcessingSettings(currentSettings),
    };
    setUserPresets((prev) => [newPreset, ...prev]);
    setLastSelectedId(newPreset.id);
    setCustomName("");
    setIsNamingOpen(false);
  };

  const handleDeleteUserPreset = (preset: PresetProfile) => {
    if (!confirm(`确定要删除自定义预设“${preset.name}”吗？`)) return;
    setUserPresets((prev) => prev.filter((p) => p.id !== preset.id));
    if (lastSelectedId === preset.id) {
      setLastSelectedId(null);
    }
  };

  return (
    <div className="relative">
      <div className="flex items-center gap-1.5">
        <select
          value={activePresetId}
          onChange={(e) => handleSelect(e.target.value)}
          aria-label="预设方案"
          className="flex-1 min-w-0 text-xs bg-slate-100 hover:bg-slate-200/80 border border-slate-300/80 rounded-lg px-2 py-1 font-semibold text-slate-700 truncate focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
        >
          {activePresetId === CUSTOM_PRESET_VALUE && (
            <option value={CUSTOM_PRESET_VALUE}>自定义配置（未保存）</option>
          )}
          {activePresetId === MODIFIED_PRESET_VALUE && selectedPreset && (
            <option value={MODIFIED_PRESET_VALUE}>{selectedPreset.name}（已修改）</option>
          )}
          <optgroup label="官方精选方案">
            {BUILTIN_PRESETS.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </optgroup>
          {userPresets.length > 0 && (
            <optgroup label="我的自定义预设">
              {userPresets.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </optgroup>
          )}
        </select>

        {activeUserPreset && (
          <button
            type="button"
            title={`删除自定义方案“${activeUserPreset.name}”`}
            aria-label={`删除自定义方案 ${activeUserPreset.name}`}
            onClick={() => handleDeleteUserPreset(activeUserPreset)}
            className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-rose-50 hover:border-rose-300 text-slate-500 hover:text-rose-600 transition text-xs flex items-center shrink-0"
          >
            <Icon icon="carbon:trash-can" className="w-3.5 h-3.5" />
          </button>
        )}

        <button
          type="button"
          title="将当前参数另存为新方案"
          onClick={() => setIsNamingOpen(!isNamingOpen)}
          className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-600 hover:text-indigo-600 transition text-xs flex items-center shrink-0"
        >
          <Icon icon="carbon:bookmark-add" className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* Popover to save custom preset name */}
      {isNamingOpen && (
        <form
          onSubmit={handleSaveCurrentAsPreset}
          className="absolute right-0 top-9 z-30 w-64 p-3 bg-white rounded-xl shadow-xl border border-slate-200 space-y-2 animate-in fade-in zoom-in-95"
        >
          <div className="text-xs font-bold text-slate-800">另存为预设方案</div>
          <input
            type="text"
            autoFocus
            placeholder="方案名称 (如: 我的热血漫特调)"
            value={customName}
            onChange={(e) => setCustomName(e.target.value)}
            className="w-full bg-slate-50 border border-slate-300 rounded-lg px-2.5 py-1.5 text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
          />
          <div className="flex justify-end gap-1.5 pt-1">
            <button
              type="button"
              onClick={() => setIsNamingOpen(false)}
              className="px-2.5 py-1 rounded-md text-xs text-slate-500 hover:bg-slate-100"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!customName.trim()}
              className="px-3 py-1 rounded-md bg-indigo-600 text-white text-xs font-semibold hover:bg-indigo-700 disabled:opacity-50"
            >
              保存方案
            </button>
          </div>
        </form>
      )}
    </div>
  );
};

export default PresetSelector;
