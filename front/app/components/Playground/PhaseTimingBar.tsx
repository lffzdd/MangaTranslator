import React from "react";

export interface PhaseTimingBarProps {
  phaseBreakdown?: Record<string, number> | null;
  totalDurationMs?: number | null;
  className?: string;
  showLegend?: boolean;
}

const PHASE_CONFIG: Record<string, { label: string; color: string; bgClass: string; textClass: string }> = {
  preprocessing: { label: "预处理", color: "#94a3b8", bgClass: "bg-slate-400", textClass: "text-slate-600" },
  detection: { label: "文本检测", color: "#f59e0b", bgClass: "bg-amber-500", textClass: "text-amber-600" },
  ocr: { label: "文字识别", color: "#3b82f6", bgClass: "bg-blue-500", textClass: "text-blue-600" },
  text_merge: { label: "文本合并", color: "#06b6d4", bgClass: "bg-cyan-500", textClass: "text-cyan-600" },
  translation: { label: "翻译", color: "#6366f1", bgClass: "bg-indigo-500", textClass: "text-indigo-600" },
  mask: { label: "掩码生成", color: "#a855f7", bgClass: "bg-purple-500", textClass: "text-purple-600" },
  inpainting: { label: "图像消除", color: "#10b981", bgClass: "bg-emerald-500", textClass: "text-emerald-600" },
  rendering: { label: "排版嵌字", color: "#f43f5e", bgClass: "bg-rose-500", textClass: "text-rose-600" },
};

export const PhaseTimingBar: React.FC<PhaseTimingBarProps> = ({
  phaseBreakdown,
  totalDurationMs,
  className = "",
  showLegend = true,
}) => {
  if (!phaseBreakdown || Object.keys(phaseBreakdown).length === 0) {
    return (
      <div className={`text-xs text-slate-400 italic ${className}`}>
        暂无分阶段耗时数据
      </div>
    );
  }

  const sumMs = Object.values(phaseBreakdown).reduce((acc, val) => acc + (val || 0), 0) || 1;
  const effectiveTotal = totalDurationMs && totalDurationMs > sumMs ? totalDurationMs : sumMs;

  const segments = Object.entries(phaseBreakdown)
    .filter(([_, ms]) => ms > 0)
    .map(([key, ms]) => {
      const cfg = PHASE_CONFIG[key] || {
        label: key,
        color: "#64748b",
        bgClass: "bg-slate-500",
        textClass: "text-slate-600",
      };
      const pct = Math.round((ms / effectiveTotal) * 1000) / 10;
      return {
        key,
        ms,
        pct,
        ...cfg,
      };
    })
    .sort((a, b) => b.ms - a.ms);

  return (
    <div className={`space-y-2 ${className}`}>
      {/* Visual Stacked Progress Bar */}
      <div className="w-full h-3 bg-slate-100 rounded-full overflow-hidden flex border border-slate-200/80 shadow-inner">
        {segments.map((seg) => (
          <div
            key={seg.key}
            style={{ width: `${Math.max(seg.pct, 2)}%` }}
            className={`h-full ${seg.bgClass} transition-all duration-300 hover:opacity-90 relative group`}
            title={`${seg.label}: ${seg.ms}ms (${seg.pct}%)`}
          />
        ))}
      </div>

      {/* Optional Tag/Legend Breakdown */}
      {showLegend && (
        <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-[11px] font-mono">
          {segments.map((seg) => (
            <div key={seg.key} className="flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full ${seg.bgClass} shrink-0`} />
              <span className="text-slate-600 font-sans font-medium">{seg.label}:</span>
              <span className={`font-semibold ${seg.textClass}`}>{seg.ms}ms</span>
              <span className="text-slate-600 font-mono">({seg.pct}%)</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
