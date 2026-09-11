import React, { useState } from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";

export const AdvancedDetectionDrawer: React.FC = () => {
  const [isOpen, setIsOpen] = useState(false);
  const {
    detInvert,
    setDetInvert,
    ignoreBubble,
    setIgnoreBubble,
    customBoxThreshold,
    setCustomBoxThreshold,
    customUnclipRatio,
    setCustomUnclipRatio,
  } = useSettings();

  const isModified = detInvert || ignoreBubble !== 0 || Math.abs(customBoxThreshold - 0.7) > 0.01 || Math.abs(customUnclipRatio - 2.3) > 0.01;

  const handleReset = () => {
    setDetInvert(false);
    setIgnoreBubble(0);
    setCustomBoxThreshold(0.7);
    setCustomUnclipRatio(2.3);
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
          高级视觉微调（阈值 / 膨胀率 / 反相）
        </span>
        {isModified && <span className="w-1.5 h-1.5 rounded-full bg-amber-500" />}
      </button>

      {isOpen && (
        <div className="mt-2 p-3 bg-slate-50 rounded-lg border border-slate-200/80 space-y-3.5">
          <div className="flex items-center justify-between pb-1 border-b border-slate-200/60">
            <span className="text-[11px] font-semibold text-slate-500">检测调优参数</span>
            {isModified && (
              <button
                type="button"
                onClick={handleReset}
                className="text-[10px] text-amber-700 hover:text-amber-900 font-semibold transition"
              >
                恢复高级默认
              </button>
            )}
          </div>

          {/* detInvert */}
          <label className="flex items-start gap-2 cursor-pointer">
            <input
              type="checkbox"
              checked={detInvert}
              onChange={(e) => setDetInvert(e.target.checked)}
              className="mt-0.5 rounded border-slate-300 text-amber-600 focus:ring-amber-500 w-4 h-4"
            />
            <div className="text-xs">
              <span className="font-semibold text-slate-800 block">黑白反转检测 (Invert Detection)</span>
              <span className="text-slate-500 text-[11px] leading-relaxed block mt-0.5">针对黑底白字、夜景对话框等特殊对白。</span>
            </div>
          </label>

          {/* ignoreBubble */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs text-slate-700 font-semibold">忽略极小杂音拟声词 (Ignore Bubbles)</label>
              <div className="flex items-center gap-1.5">
                {ignoreBubble !== 0 && (
                  <button type="button" onClick={() => setIgnoreBubble(0)} className="text-[10px] text-amber-700 hover:text-amber-900 font-medium">
                    恢复 0px
                  </button>
                )}
                <span className="text-xs font-mono text-slate-600">{ignoreBubble === 0 ? "0 (不忽略)" : `${ignoreBubble}px`}</span>
              </div>
            </div>
            <input
              type="range"
              min={0}
              max={50}
              step={5}
              value={ignoreBubble}
              onChange={(e) => setIgnoreBubble(Number(e.target.value))}
              className="w-full accent-amber-600"
            />
          </div>

          {/* customBoxThreshold */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs text-slate-700 font-semibold">文本框识别置信度 (Box Threshold)</label>
              <div className="flex items-center gap-1.5">
                {Math.abs(customBoxThreshold - 0.7) > 0.01 && (
                  <button type="button" onClick={() => setCustomBoxThreshold(0.7)} className="text-[10px] text-amber-700 hover:text-amber-900 font-medium">
                    恢复 0.70
                  </button>
                )}
                <span className="text-xs font-mono text-slate-600">{customBoxThreshold.toFixed(2)}</span>
              </div>
            </div>
            <input
              type="range"
              min={0.1}
              max={0.9}
              step={0.05}
              value={customBoxThreshold}
              onChange={(e) => setCustomBoxThreshold(Number(e.target.value))}
              className="w-full accent-amber-600"
            />
          </div>

          {/* customUnclipRatio */}
          <div>
            <div className="flex justify-between items-center mb-1">
              <label className="text-xs text-slate-700 font-semibold">文本框外扩比率 (Unclip Ratio)</label>
              <div className="flex items-center gap-1.5">
                {Math.abs(customUnclipRatio - 2.3) > 0.01 && (
                  <button type="button" onClick={() => setCustomUnclipRatio(2.3)} className="text-[10px] text-amber-700 hover:text-amber-900 font-medium">
                    恢复 2.30
                  </button>
                )}
                <span className="text-xs font-mono text-slate-600">{customUnclipRatio.toFixed(1)}</span>
              </div>
            </div>
            <input
              type="range"
              min={1.0}
              max={4.0}
              step={0.1}
              value={customUnclipRatio}
              onChange={(e) => setCustomUnclipRatio(Number(e.target.value))}
              className="w-full accent-amber-600"
            />
          </div>
        </div>
      )}
    </div>
  );
};

export default AdvancedDetectionDrawer;
