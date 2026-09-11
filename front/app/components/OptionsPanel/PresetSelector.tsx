import React, { useState, useEffect } from "react";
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
    name: "美漫英文排版精修",
    description: "Anime Ace 字体 + 全大写 + 横排对齐",
    settings: {
      pipelineMode: "translate",
      targetLanguage: "ENG",
      fontPath: "fonts/anime_ace.ttf",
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

  const [activePresetId, setActivePresetId] = useState<string>("preset-jp-manga");
  const [isNamingOpen, setIsNamingOpen] = useState(false);
  const [customName, setCustomName] = useState("");

  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(userPresets));
    } catch {
      // ignore
    }
  }, [userPresets]);

  const handleSelect = (id: string) => {
    setActivePresetId(id);
    const found =
      BUILTIN_PRESETS.find((p) => p.id === id) ||
      userPresets.find((p) => p.id === id);
    if (found) {
      onApplyPreset(found.settings);
    }
  };

  const handleSaveCurrentAsPreset = (e: React.FormEvent) => {
    e.preventDefault();
    if (!customName.trim()) return;
    const newPreset: PresetProfile = {
      id: `user-preset-${Date.now()}`,
      name: customName.trim(),
      description: "用户自定义方案",
      settings: { ...currentSettings },
    };
    setUserPresets((prev) => [newPreset, ...prev]);
    setActivePresetId(newPreset.id);
    setCustomName("");
    setIsNamingOpen(false);
  };

  const handleDeleteUserPreset = (id: string) => {
    setUserPresets((prev) => prev.filter((p) => p.id !== id));
    if (activePresetId === id) {
      setActivePresetId("preset-jp-manga");
    }
  };

  return (
    <div className="relative">
      <div className="flex items-center gap-1.5">
        <select
          value={activePresetId}
          onChange={(e) => handleSelect(e.target.value)}
          aria-label="预设方案"
          className="text-xs bg-slate-100 hover:bg-slate-200/80 border border-slate-300/80 rounded-lg px-2 py-1 font-semibold text-slate-700 max-w-[170px] truncate focus:outline-hidden focus:ring-1 focus:ring-indigo-500"
        >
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

        <button
          type="button"
          title="将当前参数另存为新方案"
          onClick={() => setIsNamingOpen(!isNamingOpen)}
          className="p-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 text-slate-600 hover:text-indigo-600 transition text-xs flex items-center"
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
