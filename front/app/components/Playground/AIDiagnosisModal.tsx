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
    <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-fade-in select-none">
      <div
        className="bg-panel rounded-2xl shadow-2xl border border-line/80 w-full max-w-2xl max-h-[85vh] flex flex-col overflow-hidden text-ink"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="px-6 py-4 border-b border-line/80 flex items-center justify-between bg-gradient-to-r from-sunk to-main-soft/40 shrink-0">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-xl bg-main text-on-main flex items-center justify-center shadow-xs">
              <Icon icon="carbon:ai-status-complete" className="w-4 h-4" />
            </div>
            <div>
              <h3 className="text-base font-bold text-ink flex items-center gap-2">
                AI 性能与调优诊断
                {result && (
                  <span
                    className={`text-xs font-mono px-2 py-0.5 rounded-full font-semibold border ${
                      result.provider === "ai"
                        ? "bg-main-soft text-main border-main/30"
                        : "bg-sunk text-ink border-line"
                    }`}
                  >
                    {result.provider === "ai" ? "云端大模型深度分析" : "⚡ 内置启发式专家分析"}
                  </span>
                )}
              </h3>
              <p className="text-[13px] text-ink">基于多阶段流水线耗时与硬件指标生成的优化策略</p>
              {result?.fallbackReason ? (
                <p className="text-xs text-warn mt-0.5">未使用云端模型：{result.fallbackReason}</p>
              ) : null}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="text-ink2 hover:text-ink transition p-1.5 rounded-lg hover:bg-line/60"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>

        {/* Content Body */}
        <div className="p-6 overflow-y-auto space-y-4 flex-1 text-sm leading-relaxed">
          {isLoading ? (
            <div className="py-16 flex flex-col items-center justify-center gap-3 text-ink2">
              <Icon icon="carbon:progress-bar-round" className="w-8 h-8 animate-spin text-main" />
              <p className="text-sm font-medium">正在汇总流水线指标并呼叫诊断专家…</p>
            </div>
          ) : !result ? (
            <div className="py-12 text-center text-ink2">暂无诊断报告数据</div>
          ) : (
            <>
              {/* Recommended Quick Patch Callout */}
              {hasPatch && (
                <div className="p-3.5 bg-ok-soft/80 border border-ok/30 rounded-xl flex items-center justify-between">
                  <div className="flex items-center gap-2.5">
                    <Icon icon="carbon:checkmark-filled" className="w-5 h-5 text-ok shrink-0" />
                    <div>
                      <div className="text-[13px] font-bold text-ok">推荐调优参数项：</div>
                      <div className="text-[13px] text-ok font-mono mt-0.5">
                        {patch.maxConcurrency !== undefined && `• 并发数: ${patch.maxConcurrency} `}
                        {patch.vramProfile !== undefined && `• 显存配置: ${patch.vramProfile} `}
                      </div>
                    </div>
                  </div>
                  {onApplyPatch && (
                    <button
                      type="button"
                      onClick={() => onApplyPatch(patch)}
                      className="px-3 py-1.5 bg-ok hover:bg-ok/90 active:scale-95 text-white text-[13px] font-semibold rounded-lg shadow-xs transition flex items-center gap-1 shrink-0"
                    >
                      <Icon icon="carbon:flash" className="w-3.5 h-3.5" />
                      一键采纳建议
                    </button>
                  )}
                </div>
              )}

              {/* Formatted Report */}
              <div className="prose prose-sm max-w-none text-ink space-y-3 font-sans select-text whitespace-pre-line leading-relaxed">
                {result.report}
              </div>
            </>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-3 border-t border-line/80 bg-sunk flex items-center justify-between shrink-0">
          <span className="text-xs text-ink font-mono">
            提示：并发与显存模式是本机全局设置，应用后对所有项目生效
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-1.5 rounded-lg border border-line text-ink hover:bg-sunk font-medium text-[13px] transition"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
};
