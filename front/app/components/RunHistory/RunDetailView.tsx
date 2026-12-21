import React, { useMemo, useState } from "react";
import type { JobDetail, JobDetailPage, QuotaWindowDelta } from "@/api/client";
import { PhaseTimingBar } from "@/components/Playground/PhaseTimingBar";
import { useSettings } from "@/context/SettingsContext";
import { getTranslatorLabel, isExternalCliProvider, needsManagedKey } from "@/config";
import { intlLocale, useI18n } from "@/i18n";
import { Button } from "@/ui/Button";
import {
  cacheHitRate,
  describeConfigSnapshot,
  diffRunSettingsAgainstCurrent,
  estimateUsageCost,
  execDurationMsOf,
  formatDateTime,
  formatKindLabel,
  formatQuotaPct,
  formatResetCountdown,
  formatRunDuration,
  formatRunState,
  formatTokens,
  isActiveJobState,
  parseJobConfigToSettings,
  throughputMsOf,
} from "@/utils/runMetrics";

export interface RunDetailViewProps {
  detail: JobDetail;
  /** Optional jump handler into the work's grid or proof view. */
  onJumpToPage?: (page: JobDetailPage, projectId: string | null) => void;
  /** Optional jump to open the work in the workspace (used in global RunsScreen). */
  onOpenProject?: (projectId: string) => void;
  /** Optional retry handler for failed pages of this run. */
  onRetryFailed?: (detail: JobDetail) => void | Promise<void>;
  retrying?: boolean;
  /** Whether jobs are currently running so retry should be disabled. */
  jobActive?: boolean;
  /** Optional back button for single-column drawer mode. */
  onBack?: () => void;
  /** Optional expand/collapse toggle in split-pane RunsScreen. */
  expanded?: boolean;
  onToggleExpand?: () => void;
  /** Optional live quota refresh action (for active Antigravity runs). */
  onRefreshQuota?: () => void;
  refreshingQuota?: boolean;
}

type PageTab = "all" | "failed" | "slowest";
type ApplyNoticeKind = "applied" | "provider-key" | "provider-cli";

export const RunDetailView: React.FC<RunDetailViewProps> = ({
  detail,
  onJumpToPage,
  onOpenProject,
  onRetryFailed,
  retrying = false,
  jobActive = false,
  onBack,
  expanded,
  onToggleExpand,
  onRefreshQuota,
  refreshingQuota = false,
}) => {
  const { locale, l } = useI18n();
  const numLocale = intlLocale(locale);
  const { currentSettings, applyPreset } = useSettings();
  const [pageTab, setPageTab] = useState<PageTab>("all");
  const [expandedPageIds, setExpandedPageIds] = useState<Set<string>>(() => new Set());
  const [showDiff, setShowDiff] = useState(false);
  const [applyNoticeKind, setApplyNoticeKind] = useState<ApplyNoticeKind | null>(null);

  const summary = detail.summary;
  const usage = summary?.usage;
  const isActive = isActiveJobState(detail.state);
  const isPaused = detail.state === "paused" || detail.state === "pausing";
  const stateInfo = formatRunState(detail.state, summary?.failedPages ?? 0);
  const hitPct = cacheHitRate(usage);
  const cost = estimateUsageCost(summary?.translator, summary?.model, usage);
  const hasTokens = Boolean(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
  const completedCount = summary?.completedPages ?? detail.pages.filter((p) => p.state === "completed").length;
  const totalPagesCount = summary?.totalPages ?? detail.pages.length;
  const avgTokensPerPage =
    hasTokens && completedCount > 0 && usage
      ? {
          input: Math.round(usage.inputTokens / completedCount),
          output: Math.round(usage.outputTokens / completedCount),
        }
      : null;

  const wallDurationMs =
    detail.finishedAt && detail.createdAt ? Math.max(0, detail.finishedAt - detail.createdAt) : null;
  const activeDurationMs = summary?.activeDurationMs ?? detail.activeDurationMs ?? wallDurationMs;
  const throughputMs = throughputMsOf(summary);
  const execAvgMs = execDurationMsOf(summary?.phaseBreakdownAvg, summary?.avgExecDurationMs);
  const residencyAvgMs = summary?.avgPageDurationMs ?? null;
  const showQueueNote =
    execAvgMs != null && residencyAvgMs != null && residencyAvgMs > execAvgMs * 1.4 && residencyAvgMs - execAvgMs >= 1500;
  const pausedExcludedMs =
    wallDurationMs != null && activeDurationMs != null && wallDurationMs - activeDurationMs >= 3000
      ? wallDurationMs - activeDurationMs
      : null;

  const parsedSettings = useMemo(
    () => parseJobConfigToSettings(detail.config ?? {}, summary?.model),
    [detail.config, summary?.model],
  );
  const settingDiffs = useMemo(() => {
    void locale;
    return diffRunSettingsAgainstCurrent(parsedSettings, currentSettings);
  }, [parsedSettings, currentSettings, locale]);
  const configChips = useMemo(() => {
    void locale;
    return describeConfigSnapshot(detail.config ?? {}, summary);
  }, [detail.config, summary, locale]);

  const failedPages = useMemo(
    () => detail.pages.filter((p) => p.state === "failed" || p.state === "interrupted"),
    [detail.pages],
  );
  const slowestPages = useMemo(
    () =>
      [...detail.pages]
        .filter((p) => {
          const exec = execDurationMsOf(p.phaseBreakdown);
          return (exec ?? p.durationMs ?? 0) > 0;
        })
        .sort((a, b) => {
          const ae = execDurationMsOf(a.phaseBreakdown) ?? a.durationMs ?? 0;
          const be = execDurationMsOf(b.phaseBreakdown) ?? b.durationMs ?? 0;
          return be - ae;
        })
        .slice(0, 5),
    [detail.pages],
  );

  const visiblePages = useMemo(() => {
    if (pageTab === "failed") return failedPages;
    if (pageTab === "slowest") return slowestPages;
    return detail.pages;
  }, [pageTab, detail.pages, failedPages, slowestPages]);

  const togglePageExpand = (pageId: string) => {
    setExpandedPageIds((prev) => {
      const next = new Set(prev);
      if (next.has(pageId)) next.delete(pageId);
      else next.add(pageId);
      return next;
    });
  };

  const handleApplySettings = () => {
    applyPreset(parsedSettings);
    const nextProvider = parsedSettings.translator;
    if (nextProvider && nextProvider !== currentSettings.translator) {
      if (needsManagedKey(nextProvider)) {
        setApplyNoticeKind("provider-key");
        return;
      }
      if (isExternalCliProvider(nextProvider)) {
        setApplyNoticeKind("provider-cli");
        return;
      }
    }
    setApplyNoticeKind("applied");
  };

  const applyNotice =
    applyNoticeKind === "provider-key"
      ? l(
          "已套用这次的参数设置（服务商已切换，如未连接对应 Key 请在「翻译参数」中检查）。",
          "Settings applied (provider changed — check Settings if a matching API key is needed).",
        )
      : applyNoticeKind === "provider-cli"
        ? l(
            "已套用这次的参数设置（已切换为本机 Antigravity CLI）。",
            "Settings applied (switched to local Antigravity CLI).",
          )
        : applyNoticeKind === "applied"
          ? l(
              "已套用这次的参数设置，将在下次翻译时生效。",
              "Settings applied. They will take effect on the next translation.",
            )
          : null;

  const stateBadgeClass =
    stateInfo.tone === "ok"
      ? "bg-ok-soft text-ok"
      : stateInfo.tone === "accent"
        ? "bg-accent-soft text-accent-ink"
        : stateInfo.tone === "warn"
          ? "bg-warn-soft text-ink"
          : "bg-sunk text-ink2";

  const isAntigravityRun = isExternalCliProvider(summary?.translator ?? "");
  const quota = summary?.quota ?? null;
  const hasLiveQuotaDelta = Boolean(
    quota && (quota.fiveHour?.afterRemainingPct != null || quota.weekly?.afterRemainingPct != null),
  );
  const hasQuotaBaseline = Boolean(
    quota && (quota.fiveHour?.beforeRemainingPct != null || quota.weekly?.beforeRemainingPct != null),
  );
  const remainingPages = Math.max(0, totalPagesCount - completedCount - failedPages.length);
  const pagesSubLabel = isActive
    ? isPaused
      ? failedPages.length > 0
        ? l("已暂停 · 剩余 {rem} 页 · {f} 页失败", "Paused · {rem} left · {f} failed", {
            rem: remainingPages,
            f: failedPages.length,
          })
        : l("已暂停 · 剩余 {rem} 页", "Paused · {rem} left", { rem: remainingPages })
      : failedPages.length > 0
        ? l("进行中 · 剩余 {rem} 页 · {f} 页失败", "In progress · {rem} left · {f} failed", {
            rem: remainingPages,
            f: failedPages.length,
          })
        : l("进行中 · 剩余 {rem} 页", "In progress · {rem} left", { rem: remainingPages })
    : failedPages.length > 0
      ? l("{n} 页失败", "{n} failed", { n: failedPages.length })
      : (summary?.canceledPages ?? 0) > 0
        ? l("{n} 页已取消", "{n} canceled", { n: summary?.canceledPages ?? 0 })
        : l("全部成功", "All succeeded");

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-wrap items-start gap-2.5 border-b border-line pb-4">
        {onBack && (
          <Button size="sm" variant="ghost" onClick={onBack}>
            {l("← 返回列表", "← Back to list")}
          </Button>
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-1.5">
          <div className="flex flex-wrap items-center gap-2">
            {detail.projectTitle && (
              onOpenProject && detail.projectId ? (
                <button
                  type="button"
                  onClick={() => onOpenProject(detail.projectId!)}
                  className="font-serif text-lg font-bold text-ink hover:text-main hover:underline"
                >
                  {detail.projectTitle}
                </button>
              ) : (
                <span className="font-serif text-lg font-bold text-ink">{detail.projectTitle}</span>
              )
            )}
            <span className="whitespace-nowrap rounded-full bg-main-soft px-2.5 py-0.5 text-xs font-bold text-main">
              {formatKindLabel(summary?.kind ?? detail.kind)}
            </span>
            <span
              className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${stateBadgeClass}`}
            >
              {detail.state === "running" && (
                <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-main" aria-hidden="true" />
              )}
              {stateInfo.label}
            </span>
          </div>
          {summary?.volumeName && (
            <div className="break-words text-xs text-ink2">{l("卷：{name}", "Volume: {name}", { name: summary.volumeName })}</div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink2">
            <span>{l("开始于 {time}", "Started {time}", { time: formatDateTime(detail.createdAt) })}</span>
            {detail.finishedAt && <span>{l("结束于 {time}", "Finished {time}", { time: formatDateTime(detail.finishedAt) })}</span>}
            {isActive && (
              <span className="text-main">
                {isPaused ? l("已暂停，计时已冻结", "Paused · timer frozen") : l("实时更新中", "Updating live")}
              </span>
            )}
            {pausedExcludedMs && (
              <span>{l("（已自动剔除暂停 {dur}）", "(excluded {dur} paused)", { dur: formatRunDuration(pausedExcludedMs) })}</span>
            )}
          </div>
        </div>
        {onToggleExpand && (
          <Button size="sm" variant="outline" onClick={onToggleExpand}>
            {expanded ? l("恢复分栏", "Split View") : l("全宽查看", "Full Width")}
          </Button>
        )}
      </div>

      {/* Top KPI grid — 2 cols in narrow pane, 4 cols when wide */}
      <div className={`grid gap-2.5 ${expanded ? "grid-cols-2 lg:grid-cols-4" : "grid-cols-2"}`}>
        <MetricCard
          label={l("完成页数", "Pages Completed")}
          value={`${completedCount} / ${totalPagesCount}`}
          sub={pagesSubLabel}
          subTone={failedPages.length > 0 ? "accent" : "plain"}
        />
        <MetricCard
          label={isActive ? l("已用耗时", "Elapsed Time") : l("有效耗时", "Active Duration")}
          value={formatRunDuration(activeDurationMs)}
          sub={
            throughputMs
              ? l("真实吞吐 {t} 秒/页{exec}", "Throughput {t}s/page{exec}", {
                  t: (throughputMs / 1000).toFixed(1),
                  exec: execAvgMs
                    ? l(" · 纯执行 {e} 秒/页", " · Exec {e}s/page", { e: (execAvgMs / 1000).toFixed(1) })
                    : "",
                })
              : isActive
                ? l("等待首页完成…", "Waiting for first page…")
                : "—"
          }
        />
        <MetricCard
          label={l("服务与生效模型", "Provider & Model")}
          value={summary?.model || getTranslatorLabel(summary?.translator || "none")}
          sub={[
            summary?.translator ? getTranslatorLabel(summary.translator) : null,
            usage && (usage.textBlocks > 0 || usage.sourceChars > 0)
              ? l("{blocks} 气泡 · {chars} 字", "{blocks} bubbles · {chars} chars", {
                  blocks: usage.textBlocks,
                  chars: usage.sourceChars.toLocaleString(numLocale),
                })
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          compactValue
        />
        <MetricCard
          label={cost.kind === "estimated" ? l("耗费（参考）", "Est. Cost") : l("计费方式", "Billing")}
          value={
            cost.kind === "estimated"
              ? hasTokens
                ? cost.formatted
                : "—"
              : cost.label
          }
          sub={
            hasTokens && usage
              ? l("输入 {inp} · 输出 {out}", "In {inp} · Out {out}", {
                  inp: formatTokens(usage.inputTokens),
                  out: formatTokens(usage.outputTokens),
                })
              : cost.note
          }
          title={cost.note}
        />
      </div>

      {/* Antigravity 5-hour & weekly subscription quota consumption */}
      {(quota || isAntigravityRun) && (
        <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-main-soft/30 p-3.5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 font-bold text-ink">
              {l("Antigravity 订阅额度消耗（5 小时 & 周）", "Antigravity Subscription Quota Usage (5h & Weekly)")}
            </h4>
            <div className="flex flex-wrap items-center gap-1.5">
              {isActive && hasLiveQuotaDelta && (
                <span className="whitespace-nowrap rounded-full bg-main-soft px-2.5 py-0.5 text-xs font-bold text-main">
                  {l("运行中实时估算", "Live Estimate")}
                </span>
              )}
              {quota?.groupName && (
                <span className="whitespace-nowrap rounded-full bg-panel px-2.5 py-0.5 text-xs text-ink2">
                  {l("模型组：{name}", "Model Group: {name}", { name: quota.groupName })}
                </span>
              )}
              {isActive && onRefreshQuota && (
                <Button size="sm" variant="outline" onClick={onRefreshQuota} disabled={refreshingQuota}>
                  {refreshingQuota ? l("读取中…", "Loading…") : l("刷新额度", "Refresh Quota")}
                </Button>
              )}
            </div>
          </div>
          {isActive ? (
            quota && (hasLiveQuotaDelta || hasQuotaBaseline) ? (
              <>
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  <QuotaDeltaCard label={l("5 小时额度", "5-Hour Quota")} windowDelta={quota.fiveHour} live />
                  <QuotaDeltaCard label={l("周额度", "Weekly Quota")} windowDelta={quota.weekly} live />
                </div>
                <p className="m-0 text-xs text-ink2">
                  {hasLiveQuotaDelta
                    ? l(
                        "运行中按启动前基准与最近一次 agy usage 快照实时估算；任务结束后会自动再次校准并固化结果。",
                        "Live mid-run estimate from pre-run baseline and latest agy usage snapshot; finalized automatically on completion.",
                      )
                    : l(
                        "已记录启动前额度基准；点「刷新额度」或稍候将自动更新运行中实时消耗，任务结束后结算最终差值。",
                        "Pre-run baseline recorded. Click Refresh Quota or wait briefly for live usage; final delta settles on completion.",
                      )}
                </p>
              </>
            ) : (
              <div className="text-xs text-ink2">
                {locale === "en" ? (
                  <>
                    Run in progress — capturing pre-run quota baseline from local <code>agy usage</code>. Live usage
                    will appear shortly and finalize automatically when the run finishes.
                  </>
                ) : (
                  <>
                    任务进行中，正在读取本机 <code>agy usage</code> 启动前额度基准；运行期间将显示实时估算，任务结束后自动结算本次消耗。
                  </>
                )}
              </div>
            )
          ) : quota?.pending ? (
            <div className="text-xs text-ink2">
              {locale === "en" ? (
                <>Syncing post-run quota delta from local <code>agy usage</code>; updates automatically in a few seconds…</>
              ) : (
                <>正在从本机 <code>agy usage</code> 同步跑后额度差值，几秒后自动更新…</>
              )}
            </div>
          ) : quota && (quota.fiveHour || quota.weekly) ? (
            <>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <QuotaDeltaCard label={l("5 小时额度", "5-Hour Quota")} windowDelta={quota.fiveHour} />
                <QuotaDeltaCard label={l("周额度", "Weekly Quota")} windowDelta={quota.weekly} />
              </div>
              <p className="m-0 text-xs text-ink2">
                {l(
                  "按本机账号在本次任务前后的剩余比例差值计算（若同期有其他 Antigravity 对话或 IDE 会话也在运行，会一并计入）。",
                  "Calculated from remaining quota before and after this job (concurrent Antigravity chats or IDE sessions are included).",
                )}
              </p>
            </>
          ) : (
            <div className="text-xs text-ink2">
              {locale === "en" ? (
                <>
                  This run predates quota tracking (or <code>agy usage</code> was unavailable during execution). Future
                  Antigravity runs will automatically track 5-hour and weekly quota deltas.
                </>
              ) : (
                <>
                  这条历史记录生成于额度追踪接入之前（或运行期间未能读取 <code>agy usage</code>）；之后的 Antigravity
                  运行会自动记录 5 小时与周额度前后消耗。
                </>
              )}
            </div>
          )}
        </section>
      )}

      {/* Token & retry breakdown */}
      {usage && (hasTokens || usage.retries > 0 || usage.splits > 0 || usage.requests > 0) && (
        <section className="flex flex-col gap-2 rounded-xl border border-line bg-sunk/40 p-3.5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 font-bold text-ink">{l("Token 与调用明细", "Tokens & API Calls")}</h4>
            {avgTokensPerPage && (
              <span className="text-xs text-ink2 tabular-nums">
                {l("均每页：输入 {inp} · 输出 {out}", "Avg/page: In {inp} · Out {out}", {
                  inp: formatTokens(avgTokensPerPage.input),
                  out: formatTokens(avgTokensPerPage.output),
                })}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 tabular-nums">
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">{l("总输入 / 新输入", "Total / New Input")}</div>
              <div className="mt-0.5 font-bold text-ink">
                {formatTokens(usage.inputTokens)}
                <span className="ml-1 text-xs font-normal text-ink2">
                  {l("({n} 新)", "({n} new)", { n: formatTokens(Math.max(0, usage.inputTokens - usage.cacheReadTokens)) })}
                </span>
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">{l("缓存复用", "Cache Hits")}</div>
              <div className="mt-0.5 font-bold text-ok">
                {formatTokens(usage.cacheReadTokens)}
                {hitPct != null && (
                  <span className="ml-1 text-xs font-normal text-ink2">({hitPct}%)</span>
                )}
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">
                {l("输出", "Output")}{usage.thinkingTokens > 0 ? l("（含思考）", " (incl. thinking)") : ""}
              </div>
              <div className="mt-0.5 font-bold text-ink">
                {formatTokens(usage.outputTokens)}
                {usage.thinkingTokens > 0 && (
                  <span className="ml-1 text-xs font-normal text-ink2">
                    {l("(思考 {n})", "(thinking {n})", { n: formatTokens(usage.thinkingTokens) })}
                  </span>
                )}
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">{l("请求 / 重试 / 拆批", "Calls / Retries / Splits")}</div>
              <div className="mt-0.5 font-bold text-ink">
                {l("{n} 次", "{n}", { n: usage.requests })}
                {(usage.retries > 0 || usage.splits > 0) && (
                  <span className="ml-1 text-xs font-bold text-accent-ink">
                    {l("· 重试 {r}{s}", "· {r} retries{s}", {
                      r: usage.retries,
                      s: usage.splits > 0 ? l(" / 拆批 {n}", " / {n} splits", { n: usage.splits }) : "",
                    })}
                  </span>
                )}
              </div>
            </div>
          </div>
          {cost.kind === "estimated" && (
            <p className="m-0 text-xs text-ink2">{cost.note}</p>
          )}
        </section>
      )}

      {/* Average phase breakdown — uses pure execution sum as denominator! */}
      {summary?.phaseBreakdownAvg && Object.keys(summary.phaseBreakdownAvg).length > 0 && (
        <section className="flex flex-col gap-2 rounded-xl border border-line bg-panel p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 text-[13px] font-bold text-ink">{l("各阶段平均耗时（纯执行）", "Average Stage Timing (Execution Only)")}</h4>
            <span className="text-xs text-ink2 tabular-nums">
              {execAvgMs != null && <>{l("单页纯执行均 {s} 秒", "Avg exec {s}s/page", { s: (execAvgMs / 1000).toFixed(1) })}</>}
              {showQueueNote && residencyAvgMs != null && (
                <span
                  className="ml-1.5 text-ink2/80"
                  title={l(
                    "多页并发进队时，单页从入队到完成包含等待并发槽的时间",
                    "Under concurrency, total page residency includes time spent waiting for a slot",
                  )}
                >
                  {l("（含并发排队停留均 {s} 秒）", " ({s}s incl. queue wait)", { s: (residencyAvgMs / 1000).toFixed(1) })}
                </span>
              )}
            </span>
          </div>
          <PhaseTimingBar
            phaseBreakdown={summary.phaseBreakdownAvg}
            totalDurationMs={execAvgMs}
            showLegend
          />
        </section>
      )}

      {/* Config snapshot + Apply settings */}
      <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-panel p-3.5 text-[13px]">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="m-0 font-bold text-ink">{l("本次参数快照", "Run Settings Snapshot")}</h4>
          <div className="flex-1" />
          {settingDiffs.length > 0 ? (
            <>
              <button
                type="button"
                onClick={() => setShowDiff((v) => !v)}
                className="text-xs font-bold text-main hover:underline"
              >
                {showDiff
                  ? l("收起与当前差异 ▴", "Hide diff ▴")
                  : l("与当前设置差 {n} 项 ▸", "{n} diff from current ▸", { n: settingDiffs.length })}
              </button>
              <Button size="sm" variant="outline" onClick={handleApplySettings}>
                {l("套用这次的设置", "Apply These Settings")}
              </Button>
            </>
          ) : (
            <span className="text-xs text-ink2">{l("与当前设置一致", "Matches current settings")}</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {configChips.map((chip) => (
            <span
              key={chip.label}
              className="rounded-md border border-line bg-sunk/60 px-2 py-1 text-xs text-ink"
            >
              <span className="text-ink2">{chip.label}{l("：", ": ")}</span>
              {chip.value}
            </span>
          ))}
        </div>
        {showDiff && settingDiffs.length > 0 && (
          <div className="flex flex-col gap-1 rounded-lg bg-sunk/60 px-3 py-2 text-xs">
            {settingDiffs.map((item) => (
              <div key={item.key} className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-ink">{item.label}{l("：", ": ")}</span>
                <span className="text-ink2 line-through">{item.currentText}</span>
                <span className="text-ink2">→</span>
                <span className="font-bold text-main">{item.runText}</span>
              </div>
            ))}
          </div>
        )}
        {applyNotice && (
          <div role="status" className="rounded-lg bg-ok-soft px-3 py-2 text-xs text-ok">
            {applyNotice}
          </div>
        )}
      </section>

      {/* Failed pages action banner */}
      {failedPages.length > 0 && (
        <section className="flex flex-col gap-2 rounded-xl border border-accent/30 bg-accent-soft/60 p-3.5 text-[13px]">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-bold text-accent-ink">
              {l("本次有 {n} 页失败或中断", failedPages.length === 1 ? "1 page failed or interrupted" : "{n} pages failed or interrupted", {
                n: failedPages.length,
              })}
            </span>
            <div className="flex-1" />
            {onRetryFailed && (
              <Button
                size="sm"
                variant="danger"
                disabled={retrying || jobActive}
                onClick={() => void onRetryFailed(detail)}
              >
                {retrying ? l("正在提交重试…", "Submitting retry…") : l("重试这批失败页", "Retry Failed Pages")}
              </Button>
            )}
          </div>
          {detail.error && <p className="m-0 font-mono text-xs text-accent-ink">{detail.error}</p>}
        </section>
      )}

      {/* Per-page expandable table */}
      <section className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="m-0 text-[13px] font-bold text-ink">{l("逐页明细", "Per-Page Details")}</h4>
          <span className="text-xs text-ink2">
            {l("点击任意一行展开单页阶段耗时与 Token 详情", "Click any row to inspect per-page stage timing and tokens")}
          </span>
          <div className="flex-1" />
          <div className="flex items-center gap-1">
            {(
              [
                { key: "all", label: l("全部 ({n})", "All ({n})", { n: detail.pages.length }) },
                ...(failedPages.length > 0
                  ? [{ key: "failed" as const, label: l("失败 ({n})", "Failed ({n})", { n: failedPages.length }) }]
                  : []),
                ...(detail.pages.length > 1 && slowestPages.length > 0
                  ? [{ key: "slowest" as const, label: l("最慢 Top {n}", "Slowest Top {n}", { n: slowestPages.length }) }]
                  : []),
              ] as Array<{ key: PageTab; label: string }>
            ).map((tab) => (
              <button
                key={tab.key}
                type="button"
                onClick={() => setPageTab(tab.key)}
                className={`whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-bold ${
                  pageTab === tab.key
                    ? "bg-main text-on-main"
                    : "border border-line text-ink2 hover:border-main hover:text-ink"
                }`}
              >
                {tab.label}
              </button>
            ))}
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-line bg-panel">
          {visiblePages.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-ink2">{l("这一分组下没有页面记录。", "No pages in this filter.")}</div>
          ) : (
            <div className="divide-y divide-line">
              {visiblePages.map((page) => {
                const pageNum =
                  page.pageIndex != null ? l("第 {n} 页", "Page {n}", { n: page.pageIndex + 1 }) : `#${page.position + 1}`;
                const pState = formatRunState(page.state);
                const pUsage = page.usage;
                const pHasTokens = Boolean(pUsage && (pUsage.inputTokens > 0 || pUsage.outputTokens > 0));
                const pHit = cacheHitRate(pUsage);
                const pExecMs = execDurationMsOf(page.phaseBreakdown);
                const isOpen = expandedPageIds.has(page.pageId) || pageTab === "slowest";
                const canJump = Boolean(onJumpToPage && page.pageExists);
                return (
                  <div key={page.pageId} className="flex flex-col">
                    <div className="flex flex-wrap items-center gap-2 px-3.5 py-2.5 text-[13px] hover:bg-sunk/40">
                      <button
                        type="button"
                        onClick={() => togglePageExpand(page.pageId)}
                        aria-expanded={isOpen}
                        className="flex min-w-0 flex-1 flex-wrap items-center gap-2 text-left"
                      >
                        <span className="w-3 shrink-0 text-xs text-ink2">{isOpen ? "▾" : "▸"}</span>
                        <span className="whitespace-nowrap font-bold text-ink">{pageNum}</span>
                        {page.pageName && (
                          <span className="max-w-[180px] truncate text-xs text-ink2" title={page.pageName}>
                            {page.pageName}
                          </span>
                        )}
                        <span
                          className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold ${
                            pState.tone === "ok"
                              ? "bg-ok-soft text-ok"
                              : pState.tone === "accent"
                                ? "bg-accent-soft text-accent-ink"
                                : "bg-sunk text-ink2"
                          }`}
                        >
                          {pState.label}
                        </span>
                        {page.superseded && (
                          <span
                            className="whitespace-nowrap rounded-full border border-line bg-sunk px-2 py-0.5 text-[11px] text-ink2"
                            title={l(
                              "这一页在后续任务中被重新翻译过，工作台现在展示的是更新后的版本",
                              "This page was re-translated in a later run; the workspace shows the newer version",
                            )}
                          >
                            {l("后续已重翻", "Superseded")}
                          </span>
                        )}
                        {!page.pageExists && (
                          <span className="whitespace-nowrap rounded-full bg-sunk px-2 py-0.5 text-[11px] text-ink2">
                            {l("已移除", "Removed")}
                          </span>
                        )}
                        <span className="flex-1" />
                        {pHasTokens && pUsage && (
                          <span className="whitespace-nowrap text-xs text-ink2 tabular-nums">
                            {formatTokens(pUsage.inputTokens)}
                            {pHit != null && pHit > 0 ? l("({pct}%缓存)", " ({pct}% cached)", { pct: pHit }) : ""} /{" "}
                            {formatTokens(pUsage.outputTokens)}
                            {pUsage.retries > 0 ? l(" · 重试{n}", " · {n} retries", { n: pUsage.retries }) : ""}
                          </span>
                        )}
                        <span
                          className="min-w-[60px] whitespace-nowrap text-right font-medium text-ink tabular-nums"
                          title={
                            pExecMs != null && page.durationMs != null && page.durationMs > pExecMs * 1.4
                              ? l("纯执行 {exec}（含排队停留 {total}）", "Exec {exec} ({total} incl. queue wait)", {
                                  exec: formatRunDuration(pExecMs),
                                  total: formatRunDuration(page.durationMs),
                                })
                              : undefined
                          }
                        >
                          {formatRunDuration(pExecMs ?? page.durationMs)}
                        </span>
                      </button>
                      {canJump && (
                        <button
                          type="button"
                          onClick={() => onJumpToPage?.(page, detail.projectId)}
                          className="shrink-0 whitespace-nowrap rounded-md border border-line px-2 py-0.5 text-xs text-main hover:border-main hover:bg-main-soft"
                          title={l("跳到工作台定位这一页", "Jump to this page in workspace")}
                        >
                          {l("定位 ↗", "Locate ↗")}
                        </button>
                      )}
                    </div>

                    {isOpen && (
                      <div className="flex flex-col gap-2.5 border-t border-line/60 bg-sunk/35 px-4 py-3 text-xs">
                        {page.phaseBreakdown && Object.keys(page.phaseBreakdown).length > 0 && (
                          <div className="flex flex-col gap-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-ink2">
                              <span className="font-bold text-ink">{l("单页阶段耗时（纯执行）", "Page Stage Timing (Execution Only)")}</span>
                              <span className="tabular-nums">
                                {l("纯执行 {dur}", "Exec {dur}", { dur: formatRunDuration(pExecMs) })}
                                {page.durationMs != null && pExecMs != null && page.durationMs > pExecMs * 1.3 && (
                                  <span>
                                    {l(" · 含并发排队停留 {dur}", " · {dur} incl. queue wait", {
                                      dur: formatRunDuration(page.durationMs),
                                    })}
                                  </span>
                                )}
                              </span>
                            </div>
                            <PhaseTimingBar
                              phaseBreakdown={page.phaseBreakdown}
                              totalDurationMs={pExecMs}
                              showLegend
                            />
                          </div>
                        )}

                        {pUsage && (
                          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 tabular-nums">
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">{l("总输入 / 新输入", "Total / New Input")}</div>
                              <div className="font-bold text-ink">
                                {pUsage.inputTokens.toLocaleString(numLocale)}
                                <span className="ml-1 font-normal text-ink2">
                                  {l("({n} 新)", "({n} new)", {
                                    n: Math.max(0, pUsage.inputTokens - pUsage.cacheReadTokens).toLocaleString(numLocale),
                                  })}
                                </span>
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">{l("缓存复用", "Cache Hits")}</div>
                              <div className="font-bold text-ok">
                                {pUsage.cacheReadTokens.toLocaleString(numLocale)}
                                {pHit != null && <span className="ml-1 font-normal text-ink2">({pHit}%)</span>}
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">{l("输出 / 思考", "Output / Thinking")}</div>
                              <div className="font-bold text-ink">
                                {pUsage.outputTokens.toLocaleString(numLocale)}
                                {pUsage.thinkingTokens > 0 && (
                                  <span className="ml-1 font-normal text-ink2">
                                    {l("(思考 {n})", "(thinking {n})", {
                                      n: pUsage.thinkingTokens.toLocaleString(numLocale),
                                    })}
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">{l("文本量 / 调用", "Text / Calls")}</div>
                              <div className="font-bold text-ink">
                                {l("{b} 气泡 · {c} 字", "{b} bubbles · {c} chars", {
                                  b: pUsage.textBlocks,
                                  c: pUsage.sourceChars,
                                })}
                                {pUsage.retries > 0 || pUsage.splits > 0 ? (
                                  <span className="ml-1 text-accent-ink">
                                    {l("· 重试{r}{s}", "· {r} retries{s}", {
                                      r: pUsage.retries,
                                      s: pUsage.splits > 0 ? l("/拆批{n}", "/{n} splits", { n: pUsage.splits }) : "",
                                    })}
                                  </span>
                                ) : null}
                              </div>
                            </div>
                          </div>
                        )}

                        {page.error && (
                          <div className="select-text whitespace-pre-wrap break-all rounded-lg bg-accent-soft px-3 py-2 font-mono text-xs text-accent-ink">
                            {page.error}
                          </div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </section>
    </div>
  );
};

const QuotaDeltaCard: React.FC<{
  label: string;
  windowDelta: QuotaWindowDelta | null | undefined;
  live?: boolean;
}> = ({ label, windowDelta, live = false }) => {
  const { l } = useI18n();
  if (!windowDelta) {
    return (
      <div className="flex flex-col gap-1 rounded-lg bg-panel px-3 py-2.5 text-xs text-ink2">
        <span className="font-bold text-ink">{label}</span>
        <span>{l("暂无数据", "No data")}</span>
      </div>
    );
  }
  const afterPct = windowDelta.afterRemainingPct;
  const beforePct = windowDelta.beforeRemainingPct;
  const resetText = formatResetCountdown(windowDelta.resetTime);
  const deltaBadge = windowDelta.resetOccurred
    ? { text: l("期间已重置", "Reset during run"), cls: "bg-warn-soft text-ink" }
    : windowDelta.usedPct != null
      ? {
          text:
            windowDelta.usedPct === 0
              ? live
                ? l("目前消耗 ≈0%", "Used so far ≈0%")
                : l("消耗 ≈0%", "Used ≈0%")
              : live
                ? l("已消耗 -{pct}", "Used -{pct}", { pct: formatQuotaPct(windowDelta.usedPct) })
                : l("本次消耗 -{pct}", "Used -{pct}", { pct: formatQuotaPct(windowDelta.usedPct) }),
          cls: windowDelta.usedPct > 0 ? "bg-main-soft text-main" : "bg-sunk text-ink2",
        }
      : beforePct != null && afterPct == null
        ? { text: l("追踪中", "Tracking"), cls: "bg-main-soft text-main" }
        : { text: l("仅记跑后剩余", "Post-run only"), cls: "bg-sunk text-ink2" };
  const displayPct = afterPct ?? beforePct;
  const barPct = displayPct != null ? Math.max(0, Math.min(100, displayPct)) : 0;
  const barColor = barPct <= 15 ? "bg-accent" : barPct <= 35 ? "bg-warn" : "bg-ok";

  return (
    <div className="flex flex-col gap-1.5 rounded-lg bg-panel px-3 py-2.5 text-xs tabular-nums">
      <div className="flex flex-wrap items-center justify-between gap-1.5">
        <span className="font-bold text-ink">{label}</span>
        <span className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold ${deltaBadge.cls}`}>
          {deltaBadge.text}
        </span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-sunk">
        <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${barPct}%` }} />
      </div>
      <div className="flex flex-wrap items-center justify-between gap-1 text-ink2">
        <span>
          {beforePct != null && afterPct != null
            ? l("剩余 {b} → {a}", "Left {b} → {a}", { b: formatQuotaPct(beforePct), a: formatQuotaPct(afterPct) })
            : afterPct != null
              ? l("跑后剩余 {a}", "{a} left after run", { a: formatQuotaPct(afterPct) })
              : beforePct != null
                ? l("启动前剩余 {b}", "{b} left at start", { b: formatQuotaPct(beforePct) })
                : "—"}
        </span>
        {resetText && <span>{resetText}</span>}
      </div>
    </div>
  );
};

const MetricCard: React.FC<{
  label: string;
  value: string;
  sub?: string;
  subTone?: "plain" | "accent";
  compactValue?: boolean;
  title?: string;
}> = ({ label, value, sub, subTone = "plain", compactValue = false, title }) => (
  <div title={title} className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-line bg-panel px-3 py-2.5">
    <span className="text-xs text-ink2">{label}</span>
    <span
      className={`break-words font-bold text-ink tabular-nums ${compactValue ? "text-sm leading-snug" : "text-base"}`}
    >
      {value}
    </span>
    {sub && (
      <span
        className={`break-words text-xs leading-snug ${subTone === "accent" ? "font-bold text-accent-ink" : "text-ink2"}`}
      >
        {sub}
      </span>
    )}
  </div>
);
