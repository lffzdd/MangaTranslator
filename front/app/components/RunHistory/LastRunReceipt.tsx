import React from "react";
import type { JobRunItem } from "@/api/client";
import { intlLocale, useI18n } from "@/i18n";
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
  const { locale, l } = useI18n();
  const numLocale = intlLocale(locale);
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
  const weeklyChip = quota && !quota.pending ? formatQuotaDeltaChip(quota.weekly, l("周", "Weekly")) : null;

  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-xl border border-line bg-panel px-4 py-2.5 text-[13px]">
      <div className="flex items-center gap-2">
        <span className={`h-2 w-2 shrink-0 rounded-full ${dotClass}`} />
        <span className="whitespace-nowrap font-bold text-ink">
          {l("上次{kind}", "Last {kind}", { kind: formatKindLabel(s.kind) })}
        </span>
        {s.volumeName && <span className="max-w-[200px] truncate text-ink2" title={s.volumeName}>· {s.volumeName}</span>}
        <span className="whitespace-nowrap text-xs text-ink2">{formatRelativeTime(run.finishedAt ?? run.createdAt)}</span>
      </div>

      <span className="text-line">|</span>

      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ink2 tabular-nums">
        <span className="whitespace-nowrap">
          <strong className="text-ink">{s.completedPages}</strong>/{s.totalPages} {l("页", "pages")}
          {s.failedPages > 0 && (
            <span className="ml-1 font-bold text-accent-ink">({l("{n} 失败", "{n} failed", { n: s.failedPages })})</span>
          )}
        </span>

        {s.activeDurationMs != null && s.activeDurationMs > 0 && (
          <span className="whitespace-nowrap">
            {l("耗时", "Time")} <strong className="text-ink">{formatRunDuration(s.activeDurationMs)}</strong>
            {throughputMs != null && throughputMs > 0 && (
              <span className="ml-1 text-xs">
                {l("（均 {s} 秒/页）", " (avg {s}s/page)", { s: (throughputMs / 1000).toFixed(1) })}
              </span>
            )}
          </span>
        )}

        <span title={formatTranslatorAndModel(s.translator, s.model)}>
          {formatTranslatorAndModel(s.translator, s.model)}
        </span>

        {hasTokens && (
          <span
            className="whitespace-nowrap"
            title={l(
              "总输入 {inp}（缓存复用 {cache}） · 输出 {out}{think}",
              "Input {inp} (cached {cache}) · Output {out}{think}",
              {
                inp: usage.inputTokens.toLocaleString(numLocale),
                cache: usage.cacheReadTokens.toLocaleString(numLocale),
                out: usage.outputTokens.toLocaleString(numLocale),
                think:
                  usage.thinkingTokens > 0
                    ? l(" · 思考 {n}", " · Thinking {n}", { n: usage.thinkingTokens.toLocaleString(numLocale) })
                    : "",
              },
            )}
          >
            {l("输入", "In")} {formatTokens(usage.inputTokens)}
            {hitPct != null && hitPct > 0 && (
              <span className="text-ok">{l("（缓存 {pct}%）", " ({pct}% cached)", { pct: hitPct })}</span>
            )}
            {" · "}{l("输出", "Out")} {formatTokens(usage.outputTokens)}
          </span>
        )}

        {quota?.pending ? (
          <span className="whitespace-nowrap rounded-full bg-main-soft px-2 py-0.5 text-xs text-main">
            {l("正在同步额度消耗…", "Syncing quota usage…")}
          </span>
        ) : (fiveHourChip || weeklyChip) ? (
          <span
            title={l(
              "按本机 Antigravity 账号运行前后额度差估算（含同期其他会话消耗）",
              "Estimated from local Antigravity quota before and after this run (includes concurrent sessions)",
            )}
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
            {l("重试 {n} 次", usage.retries === 1 ? "1 retry" : "{n} retries", { n: usage.retries })}
          </span>
        )}
      </div>

      <div className="flex-1" />

      <div className="flex shrink-0 items-center gap-1.5">
        <Button size="sm" variant="ghost" onClick={() => onInspect(run.id)}>
          {l("查看详情", "Details")}
        </Button>
        <Button size="sm" variant="outline" onClick={onOpenHistory}>
          {l("运行记录", "Run History")}{totalRuns > 1 ? ` (${totalRuns})` : ""}
        </Button>
      </div>
    </div>
  );
};
