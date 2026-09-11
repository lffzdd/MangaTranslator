import React from "react";
import { Icon } from "@iconify/react";
import type { PipelineMode } from "@/types";

interface PipelineModeSelectorProps {
  mode: PipelineMode;
  onChange: (mode: PipelineMode) => void;
}

const MODES: {
  id: PipelineMode;
  label: string;
  shortLabel: string;
  icon: string;
  desc: string;
  badge?: string;
}[] = [
  {
    id: "translate",
    label: "完整汉化",
    shortLabel: "汉化",
    icon: "carbon:translate",
    desc: "文本检测·背景擦除·智能翻译·汉化排版",
  },
  {
    id: "raw",
    label: "纯去字留白",
    shortLabel: "去字",
    icon: "carbon:erase",
    desc: "仅去除原文字生成空白对白框，专供二次嵌字",
    badge: "嵌字专用",
  },
  {
    id: "upscale",
    label: "画质超分",
    shortLabel: "超分",
    icon: "carbon:fit-to-screen",
    desc: "RealESRGAN / Waifu2x 动漫超分辨率高清放大",
    badge: "画质增强",
  },
  {
    id: "colorize",
    label: "黑白上色",
    shortLabel: "上色",
    icon: "carbon:color-palette",
    desc: "MangaColorization 深度学习黑白线稿全彩化",
    badge: "AI上色",
  },
];

export const PipelineModeSelector: React.FC<PipelineModeSelectorProps> = ({
  mode,
  onChange,
}) => {
  const current = MODES.find((m) => m.id === mode) || MODES[0];

  return (
    <div className="bg-white rounded-xl border border-slate-200 p-3 shadow-2xs space-y-2.5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-semibold text-slate-700 flex items-center gap-1.5">
          <Icon icon="carbon:task-tools" className="w-3.5 h-3.5 text-indigo-600" />
          工作流任务模式
        </span>
        {current.badge && (
          <span className="text-[10px] font-semibold text-indigo-700 bg-indigo-50 border border-indigo-200/80 px-1.5 py-0.5 rounded">
            {current.badge}
          </span>
        )}
      </div>

      {/* Grid of 4 modes */}
      <div className="grid grid-cols-4 gap-1.5">
        {MODES.map((item) => {
          const active = mode === item.id;
          return (
            <button
              key={item.id}
              type="button"
              onClick={() => onChange(item.id)}
              aria-label={`切换为${item.label}模式`}
              className={`relative flex flex-col items-center justify-center py-2 px-1 rounded-lg border text-center transition-all ${
                active
                  ? "bg-indigo-600 text-white border-indigo-600 shadow-xs font-semibold"
                  : "bg-slate-50 text-slate-700 border-slate-200 hover:bg-slate-100 hover:border-slate-300 font-medium"
              }`}
            >
              <Icon icon={item.icon} className="w-4 h-4 mb-1" />
              <span className="text-[11px] leading-tight truncate w-full px-0.5">
                {item.shortLabel}
              </span>
            </button>
          );
        })}
      </div>

      {/* Mode helper description */}
      <p className="text-[11px] text-slate-500 bg-slate-50/90 border border-slate-200/80 rounded-lg px-2.5 py-1.5 leading-relaxed">
        <span className="font-semibold text-slate-700">{current.label}：</span>
        {current.desc}
      </p>
    </div>
  );
};

export default PipelineModeSelector;
