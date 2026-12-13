import React, { useState } from "react";
import { Icon } from "@iconify/react";

interface OptionsPanelHeaderProps {
  onOpenPipelineGuide: () => void;
  onResetDefaults: () => void;
  onClose?: () => void;
}

export const OptionsPanelHeader: React.FC<OptionsPanelHeaderProps> = ({
  onOpenPipelineGuide,
  onResetDefaults,
  onClose,
}) => {
  const [showConfirm, setShowConfirm] = useState(false);

  const handleReset = () => {
    if (showConfirm) {
      onResetDefaults();
      setShowConfirm(false);
    } else {
      setShowConfirm(true);
      setTimeout(() => setShowConfirm(false), 3000);
    }
  };

  return (
    <div className="h-11 px-3 border-b border-slate-200 flex items-center justify-between bg-slate-50/90 font-bold text-slate-800 shrink-0 select-none">
      <span className="flex items-center gap-1.5 text-xs tracking-tight text-slate-900 shrink-0">
        <Icon icon="carbon:parameters" className="w-4 h-4 text-indigo-600 shrink-0" />
        <span title="这些参数只属于当前打开的项目，切换项目会切换成该项目自己的参数">本项目参数</span>
      </span>

      <div className="flex items-center gap-1.5 font-normal shrink-0">
        {/* Reset to Recommended Defaults */}
        <button
          type="button"
          onClick={handleReset}
          className={`flex items-center gap-1 px-2 py-1 rounded-md text-xs transition border shadow-2xs ${
            showConfirm
              ? "bg-rose-50 border-rose-300 text-rose-700 font-semibold"
              : "bg-white border-slate-200 text-slate-600 hover:text-slate-900 hover:border-slate-300"
          }`}
          title={showConfirm ? "点击确认将所有参数重置为推荐值" : "将所有流水线参数恢复为官方推荐配置"}
        >
          <Icon icon={showConfirm ? "carbon:warning-alt" : "carbon:reset"} className="w-3.5 h-3.5" />
          <span>{showConfirm ? "确认重置?" : "恢复默认"}</span>
        </button>

        {/* Pipeline Guide Help Button with explicit text */}
        <button
          type="button"
          onClick={onOpenPipelineGuide}
          className="flex items-center gap-1 px-2 py-1 rounded-md bg-indigo-50 border border-indigo-200 text-xs font-semibold text-indigo-700 hover:bg-indigo-100 hover:border-indigo-300 shadow-2xs transition"
          title="查看流水线原理解读与全链路技术说明"
        >
          <Icon icon="carbon:help-filled" className="w-3.5 h-3.5 text-indigo-600 shrink-0" />
          <span>原理解读</span>
        </button>

        {onClose && (
          <button
            type="button"
            onClick={onClose}
            aria-label="收起参数面板"
            title="收起参数面板"
            className="p-1 rounded-md text-slate-500 hover:text-slate-900 hover:bg-slate-200/70 transition"
          >
            <Icon icon="carbon:close" className="w-4 h-4" />
          </button>
        )}
      </div>
    </div>
  );
};

export default OptionsPanelHeader;
