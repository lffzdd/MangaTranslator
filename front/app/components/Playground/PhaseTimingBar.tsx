import React from "react";
import { useI18n } from "@/i18n";

export interface PhaseTimingBarProps {
  phaseBreakdown?: Record<string, number> | null;
  totalDurationMs?: number | null;
  className?: string;
  showLegend?: boolean;
}

const PHASE_CONFIG: Record<string, { zh: string; en: string; color: string; bgClass: string; textClass: string }> = {
  decode: { zh: "读图、准备模型", en: "Load & Prepare", color: "#cbd5e1", bgClass: "bg-line", textClass: "text-ink2" },
  preprocessing: { zh: "预处理", en: "Preprocess", color: "#94a3b8", bgClass: "bg-ink2", textClass: "text-ink2" },
  detection: { zh: "文本检测", en: "Detection", color: "#f59e0b", bgClass: "bg-warn", textClass: "text-warn" },
  ocr: { zh: "文字识别", en: "OCR", color: "#3b82f6", bgClass: "bg-main", textClass: "text-main" },
  text_merge: { zh: "文本合并", en: "Text Merge", color: "#06b6d4", bgClass: "bg-main", textClass: "text-main" },
  translation: { zh: "翻译", en: "Translation", color: "#6366f1", bgClass: "bg-main", textClass: "text-main" },
  mask: { zh: "掩码生成", en: "Masking", color: "#a855f7", bgClass: "bg-main", textClass: "text-main" },
  inpainting: { zh: "图像消除", en: "Inpainting", color: "#10b981", bgClass: "bg-ok", textClass: "text-ok" },
  rendering: { zh: "排版嵌字", en: "Rendering", color: "#f43f5e", bgClass: "bg-accent", textClass: "text-accent-ink" },
};

export const PhaseTimingBar: React.FC<PhaseTimingBarProps> = ({
  phaseBreakdown,
  totalDurationMs,
  className = "",
  showLegend = true,
}) => {
  const { l } = useI18n();

  if (!phaseBreakdown || Object.keys(phaseBreakdown).length === 0) {
    return (
      <div className={`text-[13px] text-ink2 italic ${className}`}>
        {l("暂无分阶段耗时数据", "No stage timing breakdown available")}
      </div>
    );
  }

  const sumMs = Object.values(phaseBreakdown).reduce((acc, val) => acc + (val || 0), 0) || 1;
  const effectiveTotal = totalDurationMs && totalDurationMs > sumMs ? totalDurationMs : sumMs;

  const segments = Object.entries(phaseBreakdown)
    .filter(([_, ms]) => ms > 0)
    .map(([key, ms]) => {
      const cfg = PHASE_CONFIG[key];
      const label = cfg ? l(cfg.zh, cfg.en) : key;
      const pct = Math.round((ms / effectiveTotal) * 1000) / 10;
      return {
        key,
        ms,
        pct,
        label,
        color: cfg?.color ?? "#64748b",
        bgClass: cfg?.bgClass ?? "bg-ink2",
        textClass: cfg?.textClass ?? "text-ink",
      };
    })
    .sort((a, b) => b.ms - a.ms);

  return (
    <div className={`space-y-2 ${className}`}>
      {/* Visual Stacked Progress Bar */}
      <div className="w-full h-3 bg-sunk rounded-full overflow-hidden flex border border-line/80 shadow-inner">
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
        <div className="flex flex-wrap gap-x-3 gap-y-1.5 text-xs font-mono">
          {segments.map((seg) => (
            <div key={seg.key} className="flex items-center gap-1.5">
              <span className={`w-2 h-2 rounded-full ${seg.bgClass} shrink-0`} />
              <span className="text-ink font-sans font-medium">{seg.label}:</span>
              <span className={`font-semibold ${seg.textClass}`}>{seg.ms}ms</span>
              <span className="text-ink font-mono">({seg.pct}%)</span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
