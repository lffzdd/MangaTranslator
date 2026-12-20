import React, { useMemo, useState } from "react";
import type { JobDetail, JobDetailPage, QuotaWindowDelta } from "@/api/client";
import { PhaseTimingBar } from "@/components/Playground/PhaseTimingBar";
import { useSettings } from "@/context/SettingsContext";
import { getTranslatorLabel, isExternalCliProvider, needsManagedKey } from "@/config";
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
}

type PageTab = "all" | "failed" | "slowest";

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
}) => {
  const { currentSettings, applyPreset } = useSettings();
  const [pageTab, setPageTab] = useState<PageTab>("all");
  const [expandedPageIds, setExpandedPageIds] = useState<Set<string>>(() => new Set());
  const [showDiff, setShowDiff] = useState(false);
  const [applyNotice, setApplyNotice] = useState<string | null>(null);

  const summary = detail.summary;
  const usage = summary?.usage;
  const stateInfo = formatRunState(detail.state, summary?.failedPages ?? 0);
  const hitPct = cacheHitRate(usage);
  const cost = estimateUsageCost(summary?.translator, summary?.model, usage);
  const hasTokens = Boolean(usage && (usage.inputTokens > 0 || usage.outputTokens > 0));
  const completedCount = summary?.completedPages ?? detail.pages.filter((p) => p.state === "completed").length;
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
  const settingDiffs = useMemo(
    () => diffRunSettingsAgainstCurrent(parsedSettings, currentSettings),
    [parsedSettings, currentSettings],
  );
  const configChips = useMemo(
    () => describeConfigSnapshot(detail.config ?? {}, summary),
    [detail.config, summary],
  );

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
        setApplyNotice("已套用这次的参数设置（服务商已切换，如未连接对应 Key 请在「翻译参数」中检查）。");
        return;
      }
      if (isExternalCliProvider(nextProvider)) {
        setApplyNotice("已套用这次的参数设置（已切换为本机 Antigravity CLI）。");
        return;
      }
    }
    setApplyNotice("已套用这次的参数设置，将在下次翻译时生效。");
  };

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

  return (
    <div className="flex flex-col gap-5">
      {/* Header */}
      <div className="flex flex-wrap items-start gap-2.5 border-b border-line pb-4">
        {onBack && (
          <Button size="sm" variant="ghost" onClick={onBack}>
            ← 返回列表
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
            <span className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${stateBadgeClass}`}>
              {stateInfo.label}
            </span>
          </div>
          {summary?.volumeName && (
            <div className="break-words text-xs text-ink2">卷：{summary.volumeName}</div>
          )}
          <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink2">
            <span>开始于 {formatDateTime(detail.createdAt)}</span>
            {detail.finishedAt && <span>结束于 {formatDateTime(detail.finishedAt)}</span>}
            {pausedExcludedMs && <span>（已自动剔除暂停 {formatRunDuration(pausedExcludedMs)}）</span>}
          </div>
        </div>
        {onToggleExpand && (
          <Button size="sm" variant="outline" onClick={onToggleExpand}>
            {expanded ? "恢复分栏" : "全宽查看"}
          </Button>
        )}
      </div>

      {/* Top KPI grid — 2 cols in narrow pane, 4 cols when wide */}
      <div className={`grid gap-2.5 ${expanded ? "grid-cols-2 lg:grid-cols-4" : "grid-cols-2"}`}>
        <MetricCard
          label="完成页数"
          value={`${summary?.completedPages ?? completedCount} / ${summary?.totalPages ?? detail.pages.length}`}
          sub={
            failedPages.length > 0
              ? `${failedPages.length} 页失败`
              : (summary?.canceledPages ?? 0) > 0
                ? `${summary?.canceledPages} 页已取消`
                : "全部成功"
          }
          subTone={failedPages.length > 0 ? "accent" : "plain"}
        />
        <MetricCard
          label="有效耗时"
          value={formatRunDuration(activeDurationMs)}
          sub={
            throughputMs
              ? `真实吞吐 ${(throughputMs / 1000).toFixed(1)} 秒/页${execAvgMs ? ` · 纯执行 ${(execAvgMs / 1000).toFixed(1)} 秒/页` : ""}`
              : "—"
          }
        />
        <MetricCard
          label="服务与生效模型"
          value={summary?.model || getTranslatorLabel(summary?.translator || "none")}
          sub={[
            summary?.translator ? getTranslatorLabel(summary.translator) : null,
            usage && (usage.textBlocks > 0 || usage.sourceChars > 0)
              ? `${usage.textBlocks} 气泡 · ${usage.sourceChars.toLocaleString()} 字`
              : null,
          ]
            .filter(Boolean)
            .join(" · ")}
          compactValue
        />
        <MetricCard
          label={cost.kind === "estimated" ? "耗费（参考）" : "计费方式"}
          value={
            cost.kind === "estimated"
              ? hasTokens
                ? cost.formatted
                : "—"
              : cost.label
          }
          sub={
            hasTokens && usage
              ? `输入 ${formatTokens(usage.inputTokens)} · 输出 ${formatTokens(usage.outputTokens)}`
              : cost.note
          }
          title={cost.note}
        />
      </div>

      {/* Antigravity 5-hour & weekly subscription quota consumption */}
      {(quota || isAntigravityRun) && (
        <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-main-soft/30 p-3.5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 font-bold text-ink">Antigravity 订阅额度消耗（5 小时 & 周）</h4>
            {quota?.groupName && (
              <span className="whitespace-nowrap rounded-full bg-panel px-2.5 py-0.5 text-xs text-ink2">
                模型组：{quota.groupName}
              </span>
            )}
          </div>
          {quota?.pending ? (
            <div className="text-xs text-ink2">正在从本机 <code>agy usage</code> 同步跑后额度差值，几秒后自动更新…</div>
          ) : quota && (quota.fiveHour || quota.weekly) ? (
            <>
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <QuotaDeltaCard label="5 小时额度" windowDelta={quota.fiveHour} />
                <QuotaDeltaCard label="周额度" windowDelta={quota.weekly} />
              </div>
              <p className="m-0 text-xs text-ink2">
                按本机账号在本次任务前后的剩余比例差值计算（若同期有其他 Antigravity 对话或 IDE 会话也在运行，会一并计入）。
              </p>
            </>
          ) : (
            <div className="text-xs text-ink2">
              这条历史记录生成于额度追踪接入之前（或运行期间未能读取 <code>agy usage</code>）；之后的 Antigravity 运行会自动记录 5 小时与周额度前后消耗。
            </div>
          )}
        </section>
      )}

      {/* Token & retry breakdown */}
      {usage && (hasTokens || usage.retries > 0 || usage.splits > 0 || usage.requests > 0) && (
        <section className="flex flex-col gap-2 rounded-xl border border-line bg-sunk/40 p-3.5 text-[13px]">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="m-0 font-bold text-ink">Token 与调用明细</h4>
            {avgTokensPerPage && (
              <span className="text-xs text-ink2 tabular-nums">
                均每页：输入 {formatTokens(avgTokensPerPage.input)} · 输出 {formatTokens(avgTokensPerPage.output)}
              </span>
            )}
          </div>
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-4 tabular-nums">
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">总输入 / 新输入</div>
              <div className="mt-0.5 font-bold text-ink">
                {formatTokens(usage.inputTokens)}
                <span className="ml-1 text-xs font-normal text-ink2">
                  ({formatTokens(Math.max(0, usage.inputTokens - usage.cacheReadTokens))} 新)
                </span>
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">缓存复用</div>
              <div className="mt-0.5 font-bold text-ok">
                {formatTokens(usage.cacheReadTokens)}
                {hitPct != null && (
                  <span className="ml-1 text-xs font-normal text-ink2">({hitPct}%)</span>
                )}
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">输出{usage.thinkingTokens > 0 ? "（含思考）" : ""}</div>
              <div className="mt-0.5 font-bold text-ink">
                {formatTokens(usage.outputTokens)}
                {usage.thinkingTokens > 0 && (
                  <span className="ml-1 text-xs font-normal text-ink2">
                    (思考 {formatTokens(usage.thinkingTokens)})
                  </span>
                )}
              </div>
            </div>
            <div className="rounded-lg bg-panel px-3 py-2">
              <div className="text-xs text-ink2">请求 / 重试 / 拆批</div>
              <div className="mt-0.5 font-bold text-ink">
                {usage.requests} 次
                {(usage.retries > 0 || usage.splits > 0) && (
                  <span className="ml-1 text-xs font-bold text-accent-ink">
                    · 重试 {usage.retries}
                    {usage.splits > 0 ? ` / 拆批 ${usage.splits}` : ""}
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
            <h4 className="m-0 text-[13px] font-bold text-ink">各阶段平均耗时（纯执行）</h4>
            <span className="text-xs text-ink2 tabular-nums">
              {execAvgMs != null && <>单页纯执行均 {(execAvgMs / 1000).toFixed(1)} 秒</>}
              {showQueueNote && residencyAvgMs != null && (
                <span className="ml-1.5 text-ink2/80" title="多页并发进队时，单页从入队到完成包含等待并发槽的时间">
                  （含并发排队停留均 {(residencyAvgMs / 1000).toFixed(1)} 秒）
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
          <h4 className="m-0 font-bold text-ink">本次参数快照</h4>
          <div className="flex-1" />
          {settingDiffs.length > 0 ? (
            <>
              <button
                type="button"
                onClick={() => setShowDiff((v) => !v)}
                className="text-xs font-bold text-main hover:underline"
              >
                {showDiff ? "收起与当前差异 ▴" : `与当前设置差 ${settingDiffs.length} 项 ▸`}
              </button>
              <Button size="sm" variant="outline" onClick={handleApplySettings}>
                套用这次的设置
              </Button>
            </>
          ) : (
            <span className="text-xs text-ink2">与当前设置一致</span>
          )}
        </div>
        <div className="flex flex-wrap gap-1.5">
          {configChips.map((chip) => (
            <span
              key={chip.label}
              className="rounded-md border border-line bg-sunk/60 px-2 py-1 text-xs text-ink"
            >
              <span className="text-ink2">{chip.label}：</span>
              {chip.value}
            </span>
          ))}
        </div>
        {showDiff && settingDiffs.length > 0 && (
          <div className="flex flex-col gap-1 rounded-lg bg-sunk/60 px-3 py-2 text-xs">
            {settingDiffs.map((item) => (
              <div key={item.key} className="flex flex-wrap items-center gap-1.5">
                <span className="font-bold text-ink">{item.label}：</span>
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
            <span className="font-bold text-accent-ink">本次有 {failedPages.length} 页失败或中断</span>
            <div className="flex-1" />
            {onRetryFailed && (
              <Button
                size="sm"
                variant="danger"
                disabled={retrying || jobActive}
                onClick={() => void onRetryFailed(detail)}
              >
                {retrying ? "正在提交重试…" : "重试这批失败页"}
              </Button>
            )}
          </div>
          {detail.error && <p className="m-0 font-mono text-xs text-accent-ink">{detail.error}</p>}
        </section>
      )}

      {/* Per-page expandable table */}
      <section className="flex flex-col gap-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <h4 className="m-0 text-[13px] font-bold text-ink">逐页明细</h4>
          <span className="text-xs text-ink2">点击任意一行展开单页阶段耗时与 Token 详情</span>
          <div className="flex-1" />
          <div className="flex items-center gap-1">
            {(
              [
                { key: "all", label: `全部 (${detail.pages.length})` },
                ...(failedPages.length > 0 ? [{ key: "failed" as const, label: `失败 (${failedPages.length})` }] : []),
                ...(detail.pages.length > 1 && slowestPages.length > 0
                  ? [{ key: "slowest" as const, label: `最慢 Top ${slowestPages.length}` }]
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
            <div className="px-4 py-6 text-center text-xs text-ink2">这一分组下没有页面记录。</div>
          ) : (
            <div className="divide-y divide-line">
              {visiblePages.map((page) => {
                const pageNum = page.pageIndex != null ? `第 ${page.pageIndex + 1} 页` : `#${page.position + 1}`;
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
                            title="这一页在后续任务中被重新翻译过，工作台现在展示的是更新后的版本"
                          >
                            后续已重翻
                          </span>
                        )}
                        {!page.pageExists && (
                          <span className="whitespace-nowrap rounded-full bg-sunk px-2 py-0.5 text-[11px] text-ink2">已移除</span>
                        )}
                        <span className="flex-1" />
                        {pHasTokens && pUsage && (
                          <span className="whitespace-nowrap text-xs text-ink2 tabular-nums">
                            {formatTokens(pUsage.inputTokens)}
                            {pHit != null && pHit > 0 ? `(${pHit}%缓存)` : ""} / {formatTokens(pUsage.outputTokens)}
                            {pUsage.retries > 0 ? ` · 重试${pUsage.retries}` : ""}
                          </span>
                        )}
                        <span
                          className="min-w-[60px] whitespace-nowrap text-right font-medium text-ink tabular-nums"
                          title={
                            pExecMs != null && page.durationMs != null && page.durationMs > pExecMs * 1.4
                              ? `纯执行 ${formatRunDuration(pExecMs)}（含排队停留 ${formatRunDuration(page.durationMs)}）`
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
                          title="跳到工作台定位这一页"
                        >
                          定位 ↗
                        </button>
                      )}
                    </div>

                    {isOpen && (
                      <div className="flex flex-col gap-2.5 border-t border-line/60 bg-sunk/35 px-4 py-3 text-xs">
                        {page.phaseBreakdown && Object.keys(page.phaseBreakdown).length > 0 && (
                          <div className="flex flex-col gap-1.5">
                            <div className="flex flex-wrap items-center justify-between gap-2 text-ink2">
                              <span className="font-bold text-ink">单页阶段耗时（纯执行）</span>
                              <span className="tabular-nums">
                                纯执行 {formatRunDuration(pExecMs)}
                                {page.durationMs != null && pExecMs != null && page.durationMs > pExecMs * 1.3 && (
                                  <span> · 含并发排队停留 {formatRunDuration(page.durationMs)}</span>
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
                              <div className="text-[11px] text-ink2">总输入 / 新输入</div>
                              <div className="font-bold text-ink">
                                {pUsage.inputTokens.toLocaleString()}
                                <span className="ml-1 font-normal text-ink2">
                                  ({Math.max(0, pUsage.inputTokens - pUsage.cacheReadTokens).toLocaleString()} 新)
                                </span>
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">缓存复用</div>
                              <div className="font-bold text-ok">
                                {pUsage.cacheReadTokens.toLocaleString()}
                                {pHit != null && <span className="ml-1 font-normal text-ink2">({pHit}%)</span>}
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">输出 / 思考</div>
                              <div className="font-bold text-ink">
                                {pUsage.outputTokens.toLocaleString()}
                                {pUsage.thinkingTokens > 0 && (
                                  <span className="ml-1 font-normal text-ink2">
                                    (思考 {pUsage.thinkingTokens.toLocaleString()})
                                  </span>
                                )}
                              </div>
                            </div>
                            <div className="rounded-lg bg-panel px-2.5 py-1.5">
                              <div className="text-[11px] text-ink2">文本量 / 调用</div>
                              <div className="font-bold text-ink">
                                {pUsage.textBlocks} 气泡 · {pUsage.sourceChars} 字
                                {pUsage.retries > 0 || pUsage.splits > 0 ? (
                                  <span className="ml-1 text-accent-ink">
                                    · 重试{pUsage.retries}{pUsage.splits > 0 ? `/拆批${pUsage.splits}` : ""}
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

const QuotaDeltaCard: React.FC<{ label: string; windowDelta: QuotaWindowDelta | null | undefined }> = ({
  label,
  windowDelta,
}) => {
  if (!windowDelta) {
    return (
      <div className="flex flex-col gap-1 rounded-lg bg-panel px-3 py-2.5 text-xs text-ink2">
        <span className="font-bold text-ink">{label}</span>
        <span>暂无数据</span>
      </div>
    );
  }
  const afterPct = windowDelta.afterRemainingPct;
  const beforePct = windowDelta.beforeRemainingPct;
  const resetText = formatResetCountdown(windowDelta.resetTime);
  const deltaBadge = windowDelta.resetOccurred
    ? { text: "期间已重置", cls: "bg-warn-soft text-ink" }
    : windowDelta.usedPct != null
      ? {
          text: windowDelta.usedPct === 0 ? "消耗 ≈0%" : `本次消耗 -${formatQuotaPct(windowDelta.usedPct)}`,
          cls: windowDelta.usedPct > 0 ? "bg-main-soft text-main" : "bg-sunk text-ink2",
        }
      : { text: "仅记跑后剩余", cls: "bg-sunk text-ink2" };
  const barPct = afterPct != null ? Math.max(0, Math.min(100, afterPct)) : 0;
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
            ? `剩余 ${formatQuotaPct(beforePct)} → ${formatQuotaPct(afterPct)}`
            : afterPct != null
              ? `跑后剩余 ${formatQuotaPct(afterPct)}`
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
