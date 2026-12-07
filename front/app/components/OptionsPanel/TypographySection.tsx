import React, { useState, useEffect } from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import type { BackendState } from "@/utils/backend";
import { AdvancedTypographyDrawer } from "./AdvancedTypographyDrawer";
import { FALLBACK_FONTS, type FontItem } from "@/config";

interface TypographySectionProps {
  isOpen: boolean;
  onToggle: () => void;
  backend: BackendState | null;
}

export const TypographySection: React.FC<TypographySectionProps> = ({
  isOpen,
  onToggle,
  backend,
}) => {
  const {
    renderTextDirection,
    setRenderTextDirection,
    fontPath,
    setFontPath,
    fontSizeOffset,
    setFontSizeOffset,
  } = useSettings();

  const [fonts, setFonts] = useState<FontItem[]>(FALLBACK_FONTS);

  useEffect(() => {
    if (!backend || backend.status !== "ready") return;
    const fetchFonts = async () => {
      try {
        const headers: Record<string, string> = {};
        if (backend.nonce) headers["X-Manga-Translator-Nonce"] = backend.nonce;
        const res = await fetch(`${backend.baseUrl}/v1/fonts`, { headers });
        if (res.ok) {
          const data = await res.json();
          if (Array.isArray(data.fonts) && data.fonts.length > 0) setFonts(data.fonts);
        }
      } catch {
        // Fall back to predefined list safely
      }
    };
    void fetchFonts();
  }, [backend]);

  const isFontModified = renderTextDirection !== "auto" || fontSizeOffset !== 0 || fontPath !== "fonts/hanhua/ChillRoundF-v3.0.ttf";

  const handleResetFont = () => {
    setRenderTextDirection("auto");
    setFontSizeOffset(0);
    setFontPath("fonts/hanhua/ChillRoundF-v3.0.ttf");
  };

  return (
    <div className="border border-slate-200 rounded-xl overflow-hidden bg-white shadow-2xs">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full px-3.5 py-2.5 bg-slate-50/80 hover:bg-slate-100 flex items-center justify-between font-semibold text-sm text-slate-800 transition"
      >
        <span className="flex items-center gap-2">
          <Icon icon="carbon:text-font" className="w-4 h-4 text-emerald-600" />
          字体选择与排版优化
        </span>
        <Icon icon="carbon:chevron-down" className={`w-3.5 h-3.5 text-slate-500 transition-transform ${isOpen ? "rotate-180" : ""}`} />
      </button>

      {isOpen && (
        <div className="p-3.5 space-y-3.5">
          {isFontModified && (
            <div className="flex items-center justify-between pb-1 border-b border-slate-100">
              <span className="text-[11px] text-slate-500">字体或方向已自定义</span>
              <button
                type="button"
                onClick={handleResetFont}
                className="text-[10px] text-emerald-700 hover:text-emerald-900 font-semibold transition"
              >
                恢复推荐字体与方向
              </button>
            </div>
          )}

          {/* Direction */}
          <div>
            <label className="block text-slate-700 mb-1.5 font-semibold text-[13px]">排版排字方向</label>
            <select
              value={renderTextDirection}
              onChange={(e) => setRenderTextDirection(e.target.value)}
              aria-label="排版排字方向"
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-800 font-medium text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-500"
            >
              <option value="auto">智能自适应 (日漫优先竖排)</option>
              <option value="vertical">强制竖排 (适用于日漫对白框)</option>
              <option value="horizontal">强制横排 (适用于美漫/横幅气泡)</option>
            </select>
          </div>

          {/* Font Selection */}
          <div>
            <div className="flex items-center justify-between mb-1.5">
              <label className="text-slate-700 font-semibold text-[13px]">嵌字字体</label>
              <span className="text-slate-500 text-xs">{fonts.length} 款可用</span>
            </div>
            <select
              value={fontPath}
              onChange={(e) => setFontPath(e.target.value)}
              aria-label="嵌字字体"
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-800 font-medium text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-500"
            >
              {fontPath && !fonts.some((f) => f.path === fontPath) && (
                <option value={fontPath}>已配置字体（本地缺失：{fontPath}）</option>
              )}
              {fonts.map((f) => (
                <option key={f.path} value={f.path}>
                  {f.name} {f.is_default ? "(推荐)" : ""}
                </option>
              ))}
            </select>
            {fontPath && !fonts.some((f) => f.path === fontPath) && (
              <p className="mt-1 text-[11px] text-amber-700">
                当前配置的字体文件不存在，建议切换为上方可用字体。
              </p>
            )}
          </div>

          {/* Font Size Offset Slider */}
          <div>
            <div className="flex justify-between items-center mb-1.5">
              <label className="text-slate-700 font-semibold text-[13px] flex items-center gap-1.5">
                字号微调偏移
                <span className="text-slate-400 font-normal text-xs">(Offset)</span>
              </label>
              <div className="flex items-center gap-2">
                <span
                  className={`font-mono text-xs font-semibold px-1.5 py-0.5 rounded ${
                    fontSizeOffset > 0 ? "text-indigo-700 bg-indigo-50" : fontSizeOffset < 0 ? "text-amber-700 bg-amber-50" : "text-slate-600 bg-slate-100"
                  }`}
                >
                  {fontSizeOffset > 0 ? `+${fontSizeOffset}` : fontSizeOffset} px
                </span>
                {fontSizeOffset !== 0 && (
                  <button
                    type="button"
                    onClick={() => setFontSizeOffset(0)}
                    className="text-[10px] text-emerald-700 hover:text-emerald-900 font-medium transition"
                  >
                    恢复 0px
                  </button>
                )}
              </div>
            </div>
            <input
              type="range"
              min={-10}
              max={10}
              step={1}
              value={fontSizeOffset}
              onChange={(e) => setFontSizeOffset(Number(e.target.value))}
              aria-label="字号微调偏移"
              className="w-full accent-emerald-600 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-500"
            />
            <div className="flex justify-between text-[10px] text-slate-400 mt-0.5">
              <span>缩小 -10px</span>
              <span>默认自适应</span>
              <span>放大 +10px</span>
            </div>
          </div>

          {/* Advanced Typography Drawer */}
          <AdvancedTypographyDrawer />
        </div>
      )}
    </div>
  );
};

export default TypographySection;
