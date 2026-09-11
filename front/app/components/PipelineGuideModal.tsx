import React, { useEffect } from "react";
import { Icon } from "@iconify/react";

interface PipelineGuideModalProps {
  onClose: () => void;
}

const steps = [
  {
    icon: "carbon:search-locate",
    title: "文本检测",
    description: "定位页面中每一块文字的位置，生成后续识别要用的文字区域。",
    color: "text-indigo-600 bg-indigo-50",
  },
  {
    icon: "carbon:document-view",
    title: "OCR 文字识别",
    description: "读取检测区域里的原文内容，并判断文字方向和排列。",
    color: "text-violet-600 bg-violet-50",
  },
  {
    icon: "carbon:language",
    title: "翻译",
    description: "将识别到的原文交给当前选择的翻译器，生成目标语言。",
    color: "text-sky-600 bg-sky-50",
  },
  {
    icon: "carbon:erase",
    title: "背景擦除与修复",
    description: "清除原文，同时尽量保留漫画网点、线稿和背景纹理。",
    color: "text-amber-600 bg-amber-50",
  },
  {
    icon: "carbon:text-align-left",
    title: "排版与渲染",
    description: "根据文字方向、字体和气泡大小，把译文绘制回页面。",
    color: "text-emerald-600 bg-emerald-50",
  },
];

export const PipelineGuideModal: React.FC<PipelineGuideModalProps> = ({ onClose }) => {
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/35 p-5 backdrop-blur-sm"
      role="presentation"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div
        className="w-full max-w-lg overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-2xl"
        role="dialog"
        aria-modal="true"
        aria-labelledby="pipeline-guide-title"
      >
        <div className="flex items-start justify-between border-b border-slate-200 bg-slate-50/80 px-5 py-4">
          <div>
            <div className="flex items-center gap-2 text-slate-900">
              <Icon icon="carbon:flow" className="h-5 w-5 text-indigo-600" />
              <h2 id="pipeline-guide-title" className="text-base font-bold">
                漫画处理流程
              </h2>
            </div>
            <p className="mt-1 text-xs leading-relaxed text-slate-500">
              每一页会按下面的顺序处理；首次使用本地模型时会先下载模型文件。
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 transition hover:bg-slate-200 hover:text-slate-700"
            aria-label="关闭处理流程说明"
          >
            <Icon icon="carbon:close" className="h-5 w-5" />
          </button>
        </div>

        <div className="space-y-2.5 p-5">
          {steps.map((step, index) => (
            <div key={step.title} className="flex gap-3 rounded-xl border border-slate-200 bg-white p-3">
              <div className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${step.color}`}>
                <Icon icon={step.icon} className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <div className="flex items-center gap-2">
                  <span className="font-mono text-[11px] font-bold text-slate-400">0{index + 1}</span>
                  <h3 className="text-sm font-bold text-slate-800">{step.title}</h3>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-slate-600">{step.description}</p>
              </div>
            </div>
          ))}
        </div>

        <div className="border-t border-slate-200 bg-slate-50/70 px-5 py-3 text-xs leading-relaxed text-slate-600">
          <span className="font-semibold text-slate-800">提示：</span>
          下载模型时会显示具体模型、文件名、已下载大小和百分比；模型已存在时会直接进入处理阶段。
        </div>
      </div>
    </div>
  );
};

export default PipelineGuideModal;
