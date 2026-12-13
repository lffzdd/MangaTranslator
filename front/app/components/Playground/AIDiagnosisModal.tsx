import React from "react";
import { Icon } from "@iconify/react";

export interface AIDiagnosisResult {
  status: "success" | "error";
  provider: "ai" | "heuristic";
  report: string;
  recommendedPatch: {
    maxConcurrency?: number;
    vramProfile?: string;
    [key: string]: unknown;
  };
  aiError?: string;
  /** Why the engine fell back to heuristics, so a silent downgrade stays visible. */
  fallbackReason?: string;
}

interface AIDiagnosisModalProps {
  isOpen: boolean;
  onClose: () => void;
  result: AIDiagnosisResult | null;
  isLoading: boolean;
  onApplyPatch?: (patch: Record<string, unknown>) => void;
}

export const AIDiagnosisModal: React.FC<AIDiagnosisModalProps> = ({
  isOpen,
  onClose,
  result,
  isLoading,
  onApplyPatch,
}) => {
  if (!isOpen) return null;

  const patch = result?.recommendedPatch || {};
  const hasPatch = Object.keys(patch).length > 0;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/60 backdrop-blur-xs animate-fade-in select-none">
      <div
        className="bg-white rounded-2xl shadow-2xl border border-slate-200/80 w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden text-slate-800"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-slate-200/80 flex items-center justify-between bg-gradient-to-r from-slate-50 to-indigo-50/40 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-indigo-600 text-white flex items-center justify-center shadow-xs">
              <Icon icon="carbon:ai-status-complete" className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 flex items-center gap-2">
                AI 性能与调优诊断
                {result && (
                  <span
                    className={`text-[11px] font-mono px-2 py-0.5 rounded-full font-semibold border ${
                      result.provider === "ai"
                        ? "bg-indigo-50 text-indigo-700 border-indigo-200"
                        : "bg-slate-100 text-slate-700 border-slate-200"
                    }`}
                  >
                    {result.provider === "ai" ? "🤖 云端大模型深度分析" : "⚡ 内置启发式专家分析"}
                  </span>
                )}
              </h3>
              <p className="text-xs text-slate-600">基于多阶段流水线耗时与硬件指标生成的优化策略</p>
              {result?.fallbackReason ? (
                <p className="text-[11px] text-amber-700 mt-0.5">未使用云端模型：{result.fallbackReason}</p>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-slate-400 hover:text-slate-700 transition p-1.5 rounded-lg hover:bg-slate-200/60"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-4 flex-1 text-sm leading-relaxed">
          {isLoading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-slate-500">
              <Icon icon="carbon:progress-bar-round" className="w-8 h-8 animate-spin text-indigo-600" />
              <p className="text-sm font-medium">正在汇总流水线指标并呼叫诊断专家…</p>
            </div>
          ) : !result ? (
            <div className="py-12 text-center text-slate-400">暂无诊断报告数据</div>
          ) : (
            <>
              {/* Recommended Quick Patch Callout */}
              {hasPatch && (
                <div className="p-3.5 bg-emerald-50/80 border border-emerald-200/80 rounded-xl flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <Icon icon="carbon:checkmark-filled" className="w-5 h-5 text-emerald-600 shrink-0" />
                    <div>
                      <div className="text-xs font-bold text-emerald-900">推荐调优参数项：</div>
                      <div className="text-xs text-emerald-700 font-mono mt-0.5">
                        {patch.maxConcurrency !== undefined && `• 并发数: ${patch.maxConcurrency} `}
                        {patch.vramProfile !== undefined && `• 显存配置: ${patch.vramProfile} `}
                      </div>
                    </div>
                  </div>
                  {onApplyPatch && (
                    <button
                      type="button"
                      onClick={() => onApplyPatch(patch)}
                      className="px-3 py-1.5 bg-emerald-600 hover:bg-emerald-700 active:scale-95 text-white text-xs font-semibold rounded-lg shadow-xs transition flex items-center gap-1 shrink-0"
                    >
                      <Icon icon="carbon:flash" className="w-3.5 h-3.5" />
                      一键采纳建议
                    </button>
                  )}
                </div>
              )}

              {/* Formatted Report */}
              <div className="prose prose-sm max-w-none text-slate-700 space-y-3 font-sans select-text whitespace-pre-line leading-relaxed">
                {result.report}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-slate-200/80 bg-slate-50 flex items-center justify-between shrink-0">
          <span className="text-[11px] text-slate-600 font-mono">
            提示：并发与显存模式是本机全局设置，应用后对所有项目生效
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg border border-slate-300 text-slate-700 hover:bg-slate-100 font-medium text-xs transition"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
