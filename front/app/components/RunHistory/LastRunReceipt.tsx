import React from "react";
import type { JobRunItem } from "@/api/client";
import { Button } from "@/ui/Button";
import {
  cacheHitRate,
  estimateUsageCost,
  formatKindLabel,
  formatQuotaDeltaChip,
  formatRelativeTime,
  formatRunDuration,
  formatRunState,
  formatTokens,
  formatTranslatorAndModel,
  throughputMsOf,
} from "@/utils/runMetrics";

export interface LastRunReceiptProps {
  run: JobRunItem;
  totalRuns: number;
  onInspect: (jobId: string) => void;
  onOpenHistory: () => void;
}

export const LastRunReceipt: React.FC<LastRunReceiptProps> = ({
  run,
  totalRuns,
  onInspect,
  onOpenHistory,
}) => {
  const s = run.summary;
  const state = formatRunState(run.state, s.failedPages);
  const dotClass =
    state.tone === "ok"
      ? "bg-ok"
      : state.tone === "accent"
        ? "bg-accent"
        : state.tone === "warn"
          ? "bg-warn"
          : "bg-ink2";
  const usage = s.usage;
  const hasTokens = usage.inputTokens > 0 || usage.outputTokens > 0;
  const hitPct = cacheHitRate(usage);
  const cost = estimateUsageCost(s.translator, s.model, usage);
  const throughputMs = throughputMsOf(s);
  const quota = s.quota;
  const fiveHourChip = quota && !quota.pending ? formatQuotaDeltaChip(quota.fiveHour, "5h") : null;
  const weeklyChip = quota && !quota.pending ? formatQuotaDeltaChip(quota.weekly, "周") : null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-[13px]">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
        <span className="whitespace-nowrap font-bold text-ink">
          上次{formatKindLabel(s.kind)}
        </span>
        {s.volumeName && <span className="max-w-[200px] truncate text-ink2" title={s.volumeName}>· {s.volumeName}</span>}
        <span className="whitespace-nowrap text-xs text-ink2">{formatRelativeTime(run.finishedAt ?? run.createdAt)}</span>
      </div>

      <span className="text-line">|</span>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ink2 tabular-nums">
        <span className="whitespace-nowrap">
          <strong className="text-ink">{s.completedPages}</strong>/{s.totalPages} 页
          {s.failedPages > 0 && <span className="ml-1 font-bold text-accent-ink">({s.failedPages} 失败)</span>}
        </span>

        {s.activeDurationMs != null && s.activeDurationMs > 0 && (
          <span className="whitespace-nowrap">
            耗时 <strong className="text-ink">{formatRunDuration(s.activeDurationMs)}</strong>
            {throughputMs != null && throughputMs > 0 && (
              <span className="ml-1 text-xs">（均 {(throughputMs / 1000).toFixed(1)} 秒/页）</span>
            )}
          </span>
        )}

        <span title={formatTranslatorAndModel(s.translator, s.model)}>
          {formatTranslatorAndModel(s.translator, s.model)}
        </span>

        {hasTokens && (
          <span
            className="whitespace-nowrap"
            title={`总输入 ${usage.inputTokens.toLocaleString()}（缓存复用 ${usage.cacheReadTokens.toLocaleString()}） · 输出 ${usage.outputTokens.toLocaleString()}${usage.thinkingTokens > 0 ? ` · 思考 ${usage.thinkingTokens.toLocaleString()}` : ""}`}
          >
            输入 {formatTokens(usage.inputTokens)}
            {hitPct != null && hitPct > 0 && <span className="text-ok">（缓存 {hitPct}%）</span>}
            {" · "}输出 {formatTokens(usage.outputTokens)}
          </span>
        )}

        {quota?.pending ? (
          <span className="whitespace-nowrap rounded-full bg-main-soft px-2 py-0.5 text-xs text-main">
            正在同步额度消耗…
          </span>
        ) : (fiveHourChip || weeklyChip) ? (
          <span
            title="按本机 Antigravity 账号运行前后额度差估算（含同期其他会话消耗）"
            className="whitespace-nowrap rounded-full bg-main-soft px-2 py-0.5 text-xs font-medium text-main"
          >
            {[fiveHourChip, weeklyChip].filter(Boolean).join(" · ")}
          </span>
        ) : cost.kind === "estimated" && hasTokens ? (
          <span
            title={cost.note}
            className="whitespace-nowrap rounded-full bg-sunk px-2 py-0.5 text-xs font-medium text-ink"
          >
            {cost.formatted}
          </span>
        ) : cost.kind === "subscription" && hasTokens ? (
          <span title={cost.note} className="whitespace-nowrap rounded-full bg-main-soft px-2 py-0.5 text-xs font-medium text-main">
            {cost.label}
          </span>
        ) : null}

        {usage.retries > 0 && (
          <span className="whitespace-nowrap rounded-full bg-warn-soft px-2 py-0.5 text-xs font-medium text-ink">
            重试 {usage.retries} 次
          </span>
        )}
      </div>

      <div className="flex-1" />

      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="ghost" onClick={() => onInspect(run.id)}>
          查看详情
        </Button>
        <Button size="sm" variant="outline" onClick={onOpenHistory}>
          运行记录{totalRuns > 1 ? ` (${totalRuns})` : ""}
        </Button>
      </div>
    </div>
  );
};
