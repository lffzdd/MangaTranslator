import React, { useState } from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";

export const AdvancedTypographyDrawer: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const {
    alignment,
    setAlignment,
    lineSpacing,
    setLineSpacing,
    uppercase,
    setUppercase,
    fontColor,
    setFontColor,
    fontSizeMinimum,
    setFontSizeMinimum,
    disableFontBorder,
    setDisableFontBorder,
  } = useSettings();

  const ALIGNMENT_OPTIONS: Array<{ value: "auto" | "left" | "center" | "right"; label: string; icon: string }> = [
    { value: "auto", label: "自适应", icon: "carbon:align-box-middle-center" },
    { value: "left", label: "左对齐", icon: "carbon:align-horizontal-left" },
    { value: "center", label: "居中", icon: "carbon:align-horizontal-center" },
    { value: "right", label: "右对齐", icon: "carbon:align-horizontal-right" },
  ];

  const isModified = alignment !== "auto" || lineSpacing !== 0 || uppercase || fontColor.trim() || fontSizeMinimum !== -1 || disableFontBorder;

  const handleReset = () => {
    setAlignment("auto");
    setLineSpacing(0);
    setUppercase(false);
    setFontColor("");
    setFontSizeMinimum(-1);
    setDisableFontBorder(false);
  };

  return (
    <div className="pt-2 border-t border-slate-100">
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="w-full flex items-center justify-between text-xs text-slate-600 hover:text-slate-900 font-medium py-1"
      >
        <span className="flex items-center gap-1.5">
          <Icon icon="carbon:chevron-right" className={`w-3.5 h-3.5 transition-transform ${isOpen ? "rotate-90" : ""}`} />
          高级排版（对齐 / 行距 / 大写 / 颜色）
        </span>
        {isModified && <span className="w-1.5 h-1.5 rounded-full bg-emerald-500" />}
      </button>

      {isOpen && (
        <div className="mt-2 p-3 bg-slate-50 rounded-lg border border-slate-200/80 space-y-3.5">
          {/* Header row with reset button */}
          <div className="flex items-center justify-between pb-1 border-b border-slate-200/60">
            <span className="text-[11px] font-semibold text-slate-500">高级微调选项</span>
            {isModified && (
              <button
                type="button"
                onClick={handleReset}
                className="text-[10px] text-emerald-700 hover:text-emerald-900 font-semibold transition"
              >
                恢复排版默认
              </button>
            )}
          </div>

          {/* Alignment Segment */}
          <div>
            <label className="block text-xs font-semibold text-slate-700 mb-1.5">文字对齐方式 (Alignment)</label>
            <div className="grid grid-cols-4 gap-1 bg-slate-200/60 p-1 rounded-lg">
              {ALIGNMENT_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  onClick={() => setAlignment(opt.value)}
                  className={`flex items-center justify-center gap-1 py-1 text-xs rounded-md transition ${
                    alignment === opt.value ? "bg-white text-emerald-700 font-semibold shadow-xs" : "text-slate-600 hover:text-slate-900"
                  }`}
                >
                  <Icon icon={opt.icon} className="w-3.5 h-3.5" />
                  <span>{opt.label}</span>
                </button>
              ))}
            </div>
          </div>

          {/* Line Spacing */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs font-semibold text-slate-700">行距微调 (Line Spacing)</label>
              <div className="flex items-center gap-1.5">
                {lineSpacing !== 0 && (
                  <button
                    type="button"
                    onClick={() => setLineSpacing(0)}
                    className="text-[10px] text-emerald-700 hover:text-emerald-900 font-medium transition"
                  >
                    恢复 0
                  </button>
                )}
                <span className="text-xs font-mono text-slate-600">{lineSpacing === 0 ? "0 (默认)" : `${lineSpacing > 0 ? `+${lineSpacing}` : lineSpacing}`}</span>
              </div>
            </div>
            <input
              type="range"
              min={-5}
              max={15}
              step={1}
              value={lineSpacing}
              onChange={(e) => setLineSpacing(parseInt(e.target.value, 10))}
              className="w-full accent-emerald-600 h-1.5 bg-slate-200 rounded-lg cursor-pointer"
            />
          </div>

          {/* Uppercase and Border Toggles */}
          <div className="space-y-2 pt-1 border-t border-slate-200/60">
            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={uppercase} onChange={(e) => setUppercase(e.target.checked)} className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5" />
              <span className="text-xs text-slate-700 font-medium">强制英文全大写 (美漫风格 / UPPERCASE)</span>
            </label>

            <label className="flex items-center gap-2 cursor-pointer">
              <input type="checkbox" checked={disableFontBorder} onChange={(e) => setDisableFontBorder(e.target.checked)} className="rounded border-slate-300 text-emerald-600 focus:ring-emerald-500 w-3.5 h-3.5" />
              <span className="text-xs text-slate-700 font-medium">禁用文字描边 (纯色填充)</span>
            </label>
          </div>

          {/* Font Color Override */}
          <div className="pt-1 border-t border-slate-200/60">
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs font-semibold text-slate-700">文字颜色强制覆盖</label>
              {fontColor && (
                <button type="button" onClick={() => setFontColor("")} className="text-[10px] text-slate-500 hover:text-rose-600 font-medium">
                  清除·恢复自动取色
                </button>
              )}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="color"
                value={fontColor.startsWith("#") ? fontColor : fontColor ? `#${fontColor}` : "#000000"}
                onChange={(e) => setFontColor(e.target.value)}
                className="w-8 h-8 rounded border border-slate-300 cursor-pointer bg-white p-0.5"
              />
              <input
                type="text"
                value={fontColor}
                onChange={(e) => setFontColor(e.target.value)}
                placeholder="留空自动提取原图前景色 (Hex: 如 000000)"
                className="flex-1 text-xs font-mono bg-white border border-slate-300 rounded px-2 py-1.5 text-slate-700 placeholder:text-slate-400"
              />
            </div>
          </div>

          {/* Min Font Size */}
          <div className="pt-1 border-t border-slate-200/60">
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs font-semibold text-slate-700">最小字号保底限制</label>
              {fontSizeMinimum !== -1 && (
                <button type="button" onClick={() => setFontSizeMinimum(-1)} className="text-[10px] text-emerald-700 hover:text-emerald-900 font-medium">
                  恢复自动
                </button>
              )}
            </div>
            <select
              value={fontSizeMinimum}
              onChange={(e) => setFontSizeMinimum(Number(e.target.value))}
              aria-label="最小字号保底"
              className="w-full bg-white border border-slate-300 rounded px-2.5 py-1.5 text-xs text-slate-700"
            >
              <option value={-1}>自动比例缩放 (推荐)</option>
              <option value={8}>保底 8px (防溢出)</option>
              <option value={10}>保底 10px</option>
              <option value={12}>保底 12px (清晰阅读)</option>
              <option value={14}>保底 14px (大字优先)</option>
            </select>
          </div>
        </div>
      )}
    </div>
  );
};

export default AdvancedTypographyDrawer;
