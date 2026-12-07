import React from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import { getTranslatorLabel } from "@/config";
import { PromptSettingsDrawer } from "./PromptSettingsDrawer";

interface LlmConfigGroupProps {
  onOpenKeyManager: () => void;
  availableModels: string[];
  isRefreshingModels: boolean;
  refreshModels: (announce?: boolean) => void;
  modelNotice: { type: "success" | "error"; text: string } | null;
}

export const LlmConfigGroup: React.FC<LlmConfigGroupProps> = ({
  onOpenKeyManager,
  availableModels,
  isRefreshingModels,
  refreshModels,
  modelNotice,
}) => {
  const { activeBinding, llmModel, setLlmModel, translator } = useSettings();
  const isMounted = activeBinding !== null;

  return (
    <div className="space-y-3 pt-2 border-t border-slate-100">
      {/* API Key Row */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-slate-700 font-semibold text-[13px]">
            API Key 授权凭据
          </label>
          <button
            type="button"
            onClick={onOpenKeyManager}
            className="text-xs font-semibold text-indigo-600 hover:text-indigo-800 flex items-center gap-1 focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500 rounded"
          >
            <Icon icon="carbon:password" className="w-3.5 h-3.5" />
            Key 密码箱
          </button>
        </div>

        <div className="flex items-center justify-between gap-2 p-2.5 bg-slate-50 border border-slate-200/80 rounded-lg">
          <div className="min-w-0 flex-1">
            {isMounted && activeBinding ? (
              <div className="flex items-center gap-1.5 text-xs text-emerald-700 font-medium">
                <Icon icon="carbon:checkmark-filled" className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  已挂载: {activeBinding.label}
                  <span className="text-emerald-600/70 font-normal">（{activeBinding.provider}）</span>
                </span>
              </div>
            ) : (
              <div className="flex items-center gap-1.5 text-xs text-amber-700 font-medium">
                <Icon icon="carbon:warning-filled" className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">
                  未挂载 Key，请先为 {getTranslatorLabel(translator)} 配置
                </span>
              </div>
            )}
          </div>
          <button
            type="button"
            onClick={onOpenKeyManager}
            className="shrink-0 text-xs px-2 py-1 rounded bg-white border border-slate-300 font-semibold text-slate-700 hover:bg-slate-50"
          >
            管理
          </button>
        </div>
      </div>

      {/* Model selection */}
      <div>
        <div className="flex items-center justify-between mb-1.5">
          <label className="text-slate-700 font-semibold text-[13px]">
            模型选择 (Model)
          </label>
          <button
            type="button"
            onClick={() => refreshModels(true)}
            disabled={isRefreshingModels || !isMounted}
            className="text-xs font-medium text-indigo-600 hover:text-indigo-800 flex items-center gap-1 disabled:opacity-40 disabled:cursor-not-allowed"
          >
            <Icon
              icon="carbon:renew"
              className={`w-3.5 h-3.5 ${isRefreshingModels ? "animate-spin" : ""}`}
            />
            云端刷新
          </button>
        </div>

        <select
          value={llmModel}
          onChange={(e) => setLlmModel(e.target.value)}
          aria-label="模型选择"
          className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-800 font-medium text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          {availableModels.length > 0 ? (
            <>
              {!llmModel && (
                <option value="" disabled>
                  请选择可用模型...
                </option>
              )}
              {llmModel && !availableModels.includes(llmModel) && (
                <option value={llmModel}>{llmModel}（当前配置）</option>
              )}
              {availableModels.map((m) => (
                <option key={m} value={m}>
                  {m}
                </option>
              ))}
            </>
          ) : llmModel ? (
            <option value={llmModel}>{llmModel}（已保存）</option>
          ) : (
            <option value="">暂无可选用模型</option>
          )}
        </select>

        {availableModels.length === 0 && !llmModel && isMounted && !isRefreshingModels && !modelNotice && (
          <p className="mt-1 text-[11px] text-amber-700">
            请点击右上角「云端刷新」获取该服务商的可用模型列表。
          </p>
        )}

        {modelNotice && (
          <p
            className={`mt-1 text-xs ${
              modelNotice.type === "success" ? "text-emerald-700" : "text-red-600"
            }`}
          >
            {modelNotice.text}
          </p>
        )}
      </div>

      {/* Prompt Engineering & Persona Drawer */}
      <PromptSettingsDrawer />
    </div>
  );
};
