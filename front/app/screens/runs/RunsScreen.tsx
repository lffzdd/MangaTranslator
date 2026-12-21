import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  fetchJobDetail,
  fetchRunStats,
  fetchTranslatorQuota,
  listRuns,
  type JobDetail,
  type JobDetailPage,
  type JobKind,
  type JobRunItem,
  type QuotaGroup,
  type ReadyBackend,
  type RunStats,
  type TranslatorQuota,
} from "@/api/client";
import { getTranslatorLabel } from "@/config";
import { useSettings } from "@/context/SettingsContext";
import { useI18n } from "@/i18n";
import { Button } from "@/ui/Button";
import {
  cacheHitRate,
  estimateUsageCost,
  formatDateTime,
  formatKindLabel,
  formatMoney,
  formatQuotaDeltaChip,
  formatQuotaPct,
  formatResetCountdown,
  formatRunDuration,
  formatRunState,
  formatTokens,
  formatTranslatorAndModel,
  isActiveJobState,
  summarizeModelBucketsCost,
  throughputMsOf,
} from "@/utils/runMetrics";
import { RunDetailView } from "@/components/RunHistory/RunDetailView";

export interface RunsScreenProps {
  backend: ReadyBackend | null;
  runsVersion?: number;
  jobActive?: boolean;
  onOpenProject: (projectId: string, volumeId?: string | null, pageId?: string | null) => void;
}

type TimeRange = "today" | "7d" | "30d" | "all";
type KindFilter = "all" | JobKind;

function timeRangeParams(range: TimeRange): { sinceMs?: number; days?: number } {
  if (range === "today") {
    const now = new Date();
    const startOfDay = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    return { sinceMs: startOfDay };
  }
  if (range === "7d") return { days: 7 };
  if (range === "30d") return { days: 30 };
  return {};
}

export const RunsScreen: React.FC<RunsScreenProps> = ({
  backend,
  runsVersion = 0,
  jobActive = false,
  onOpenProject,
}) => {
  const { locale, l } = useI18n();
  const { translator } = useSettings();
  const [range, setRange] = useState<TimeRange>("7d");
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [hideSingles, setHideSingles] = useState(false);

  const [stats, setStats] = useState<RunStats | null>(null);
  const [runs, setRuns] = useState<JobRunItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [detailExpanded, setDetailExpanded] = useState(false);
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const [agyQuota, setAgyQuota] = useState<TranslatorQuota | null>(null);
  const [loadingQuota, setLoadingQuota] = useState(false);
  const selectedJobIdRef = useRef<string | null>(selectedJobId);
  selectedJobIdRef.current = selectedJobId;

  const loadQuota = useCallback(
    async (refresh = false, silent = false): Promise<TranslatorQuota | null> => {
      if (!backend) return null;
      if (!silent) setLoadingQuota(true);
      try {
        const snap = await fetchTranslatorQuota(backend, "antigravity", refresh);
        setAgyQuota(snap);
        return snap;
      } catch (err) {
        if (!silent) {
          setAgyQuota({
            provider: "antigravity",
            available: false,
            fetchedAt: Date.now(),
            groups: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
        return null;
      } finally {
        if (!silent) setLoadingQuota(false);
      }
    },
    [backend],
  );

  const reload = useCallback(
    async (silent = false) => {
      if (!backend) return;
      if (!silent) {
        setLoading(true);
        setError(null);
      }
      const rangeParams = timeRangeParams(range);
      try {
        const [statsRes, runsRes] = await Promise.all([
          fetchRunStats(backend, rangeParams),
          listRuns(backend, { ...rangeParams, limit: 100 }),
        ]);
        setStats(statsRes);
        setRuns(runsRes.runs);
        setTotal(runsRes.total);
      } catch (err) {
        if (!silent) setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (!silent) setLoading(false);
      }
    },
    [backend, range],
  );

  useEffect(() => {
    void reload(false);
  }, [reload, runsVersion]);

  const reloadDetail = useCallback(
    async (jobId: string, silent = false) => {
      if (!backend) return;
      if (!silent) {
        setLoadingDetail(true);
        setDetailError(null);
      }
      try {
        const res = await fetchJobDetail(backend, jobId);
        if (selectedJobIdRef.current === jobId) {
          setDetail(res);
        }
      } catch (err) {
        if (!silent && selectedJobIdRef.current === jobId) {
          setDetailError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (!silent && selectedJobIdRef.current === jobId) {
          setLoadingDetail(false);
        }
      }
    },
    [backend],
  );

  const hasAntigravityUsage = useMemo(
    () =>
      translator === "antigravity" ||
      Boolean(stats?.byProvider.some((b) => b.translator === "antigravity")) ||
      runs.some((r) => r.summary.translator === "antigravity"),
    [translator, stats, runs],
  );

  const hasActiveRuns = useMemo(
    () =>
      jobActive ||
      runs.some((r) => isActiveJobState(r.state)) ||
      Boolean(detail && isActiveJobState(detail.state)),
    [jobActive, runs, detail],
  );

  const hasActiveAntigravityRun = useMemo(
    () =>
      runs.some((r) => isActiveJobState(r.state) && r.summary.translator === "antigravity") ||
      Boolean(detail && isActiveJobState(detail.state) && detail.summary?.translator === "antigravity"),
    [runs, detail],
  );

  const refreshQuotaAndSyncActive = useCallback(
    async (refresh = true, silent = false) => {
      await loadQuota(refresh, silent);
      void reload(true);
      const currentSelected = selectedJobIdRef.current;
      if (currentSelected) void reloadDetail(currentSelected, true);
    },
    [loadQuota, reload, reloadDetail],
  );

  useEffect(() => {
    if (!backend || !hasAntigravityUsage || agyQuota !== null) return;
    void loadQuota(false, false).then(() => {
      const currentSelected = selectedJobIdRef.current;
      if (currentSelected) void reloadDetail(currentSelected, true);
    });
  }, [backend, hasAntigravityUsage, agyQuota, loadQuota, reloadDetail]);

  useEffect(() => {
    if (!backend || !selectedJobId) {
      setDetail(null);
      setDetailError(null);
      setDetailExpanded(false);
      return;
    }
    void reloadDetail(selectedJobId, false);
  }, [backend, selectedJobId, runsVersion, reloadDetail]);

  // Live silent polling while any run is active so completed pages, elapsed time,
  // tokens, stage timings, and live quota stay fresh without spinner flicker.
  useEffect(() => {
    if (!backend || !hasActiveRuns) return;
    let inFlight = false;
    const timer = window.setInterval(() => {
      if (inFlight) return;
      inFlight = true;
      const tasks: Promise<unknown>[] = [reload(true)];
      const currentSelected = selectedJobIdRef.current;
      if (currentSelected) tasks.push(reloadDetail(currentSelected, true));
      void Promise.all(tasks).finally(() => {
        inFlight = false;
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [backend, hasActiveRuns, reload, reloadDetail]);

  // Periodically refresh Antigravity subscription quota (~35s, matching the 30s backend cache)
  // while an Antigravity run is active so the mid-run quota delta updates automatically.
  useEffect(() => {
    if (!backend || !hasActiveAntigravityRun) return;
    const timer = window.setInterval(() => {
      void refreshQuotaAndSyncActive(false, true);
    }, 35_000);
    return () => window.clearInterval(timer);
  }, [backend, hasActiveAntigravityRun, refreshQuotaAndSyncActive]);

  // If a finished run is still syncing its post-run quota delta, re-fetch quietly
  // after ~4.5s so the finalized 5h/weekly delta pops in automatically.
  const hasTerminalPendingQuota = Boolean(
    (detail && !isActiveJobState(detail.state) && detail.summary?.quota?.pending) ||
      runs.some((r) => !isActiveJobState(r.state) && r.summary.quota?.pending),
  );
  useEffect(() => {
    if (!backend || !hasTerminalPendingQuota) return;
    const timer = window.setTimeout(() => {
      void reload(true);
      const currentSelected = selectedJobIdRef.current;
      if (currentSelected) void reloadDetail(currentSelected, true);
      if (hasAntigravityUsage) void loadQuota(true, true);
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [backend, hasTerminalPendingQuota, reload, reloadDetail, hasAntigravityUsage, loadQuota]);

  const singleCount = useMemo(() => runs.filter((r) => (r.summary?.kind ?? r.kind) === "single").length, [runs]);

  const visibleRuns = useMemo(() => {
    return runs.filter((run) => {
      const kind = run.summary?.kind ?? run.kind;
      if (kindFilter !== "all" && kind !== kindFilter) return false;
      if (kindFilter === "all" && hideSingles && kind === "single") return false;
      return true;
    });
  }, [runs, kindFilter, hideSingles]);

  const costTotals = useMemo(
    () => summarizeModelBucketsCost(stats?.byModel ?? []),
    [stats],
  );
  const totalHitPct = cacheHitRate(stats?.usage);

  const costHeadline = useMemo(() => {
    const parts: string[] = [];
    if (costTotals.cny > 0) parts.push(formatMoney("¥", costTotals.cny));
    if (costTotals.usd > 0) parts.push(formatMoney("$", costTotals.usd));
    if (parts.length > 0) return l("参考约 {parts}", "est. {parts}", { parts: parts.join(" + ") });
    if (costTotals.subscriptionPages > 0) return l("订阅额度为主", "Mostly Subscription");
    if (costTotals.localPages > 0) return l("本地运行", "Local");
    return "—";
  }, [costTotals, l]);

  const costSubline = useMemo(() => {
    const parts: string[] = [];
    if (costTotals.subscriptionPages > 0) {
      parts.push(l("订阅 {n} 页", "Subscription: {n} pages", { n: costTotals.subscriptionPages }));
    }
    if (costTotals.localPages > 0) {
      parts.push(l("本地 {n} 页", "Local: {n} pages", { n: costTotals.localPages }));
    }
    if (costTotals.unknownPages > 0) {
      parts.push(l("自定义接口 {n} 页", "Custom API: {n} pages", { n: costTotals.unknownPages }));
    }
    return parts.length > 0 ? parts.join(" · ") : l("按量 API 按公开参考价估算", "Metered APIs estimated from public list pricing");
  }, [costTotals, l]);

  const handleJumpToPage = (page: JobDetailPage, projectId: string | null) => {
    if (!projectId) return;
    onOpenProject(projectId, page.volumeId, page.pageId);
  };

  if (!backend) {
    return (
      <div className="flex flex-1 items-center justify-center text-sm text-ink2">
        {l("等待本地引擎就绪后读取运行记录…", "Waiting for local engine to load run history…")}
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg text-ink">
      {/* Header */}
      <header className="flex flex-none flex-wrap items-center gap-3 border-b border-line bg-panel px-6 py-4">
        <div className="flex flex-col">
          <h1 className="m-0 font-serif text-[24px] font-bold">{l("运行记录与用量", "Run History & Usage")}</h1>
          <span className="text-xs text-ink2">
            {l(
              "跨作品自动记录每次翻译的耗时、生效模型、Token 与订阅额度消耗",
              "Automatically tracks duration, active model, tokens, and subscription quota across all works",
            )}
          </span>
        </div>
        <div className="flex-1" />
        <div className="flex overflow-hidden rounded-[10px] border border-line bg-bg">
          {(
            [
              { key: "today", label: l("今天", "Today") },
              { key: "7d", label: l("近 7 天", "Last 7 Days") },
              { key: "30d", label: l("近 30 天", "Last 30 Days") },
              { key: "all", label: l("全部", "All Time") },
            ] as Array<{ key: TimeRange; label: string }>
          ).map((item) => (
            <button
              key={item.key}
              type="button"
              onClick={() => setRange(item.key)}
              className={`h-9 whitespace-nowrap px-3.5 text-sm font-bold ${
                range === item.key ? "bg-main text-on-main" : "text-ink2 hover:bg-sunk hover:text-ink"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => {
            void reload(false);
            if (selectedJobId) void reloadDetail(selectedJobId, false);
            if (hasAntigravityUsage) void refreshQuotaAndSyncActive(true, false);
          }}
          disabled={loading}
        >
          {loading ? l("刷新中…", "Refreshing…") : l("刷新", "Refresh")}
        </Button>
      </header>

      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Left column: stats + live quota + run list (hidden when detail is full-width) */}
        {!detailExpanded && (
          <div
            className={`flex min-h-0 flex-col gap-4 overflow-auto px-6 py-5 ${
              selectedJobId ? "w-[44%] min-w-[380px] border-r border-line" : "flex-1"
            }`}
          >
            {error && (
              <div role="alert" className="rounded-xl bg-accent-soft px-4 py-3 text-sm text-accent-ink">
                {l("读取运行记录失败：{error}", "Failed to load run history: {error}", { error })}
              </div>
            )}

            {/* Overview summary cards */}
            {stats && (
              <div className={`grid gap-2.5 ${selectedJobId ? "grid-cols-2" : "grid-cols-2 lg:grid-cols-4"}`}>
                <OverviewCard
                  label={l("已完成页数", "Pages Completed")}
                  value={l("{n} 页", "{n} pages", { n: stats.completedPages })}
                  sub={l(
                    "共 {total} 次（批量 {batch} · 重试 {retry} · 单页 {single}）",
                    "{total} runs ({batch} batch · {retry} retry · {single} single)",
                    {
                      total: stats.totalRuns,
                      batch: stats.batchRuns,
                      retry: stats.retryRuns,
                      single: stats.singleRuns,
                    },
                  )}
                />
                <OverviewCard
                  label={l("累计有效耗时", "Total Active Time")}
                  value={formatRunDuration(stats.activeDurationMs)}
                  sub={
                    stats.completedPages > 0 && stats.activeDurationMs > 0
                      ? l("综合吞吐 {s} 秒/页", "Avg throughput {s}s/page", {
                          s: (stats.activeDurationMs / stats.completedPages / 1000).toFixed(1),
                        })
                      : "—"
                  }
                />
                <OverviewCard
                  label={l("累计 Token", "Total Tokens")}
                  value={
                    stats.usage.inputTokens + stats.usage.outputTokens > 0
                      ? l("{inp} 入 / {out} 出", "{inp} in / {out} out", {
                          inp: formatTokens(stats.usage.inputTokens),
                          out: formatTokens(stats.usage.outputTokens),
                        })
                      : "—"
                  }
                  sub={
                    totalHitPct != null
                      ? l("缓存复用 {cache} ({pct}%){retries}", "Cache hits {cache} ({pct}%){retries}", {
                          cache: formatTokens(stats.usage.cacheReadTokens),
                          pct: totalHitPct,
                          retries:
                            stats.usage.retries > 0 ? l(" · 重试 {n}", " · {n} retries", { n: stats.usage.retries }) : "",
                        })
                      : l("暂无云端 Token 记录", "No cloud token usage recorded")
                  }
                />
                <OverviewCard label={l("耗费概览", "Cost Overview")} value={costHeadline} sub={costSubline} />
              </div>
            )}

            {/* Live Antigravity 5h & weekly quota section */}
            {hasAntigravityUsage && (
              <section className="flex flex-col gap-2.5 rounded-xl border border-line bg-panel p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <h2 className="m-0 text-sm font-bold text-ink">
                      {l("Antigravity 本机订阅实时额度", "Live Antigravity Subscription Quota")}
                    </h2>
                    {agyQuota?.fetchedAt && agyQuota.available && (
                      <span className="text-xs text-ink2">
                        {l("更新于 {time}", "Updated {time}", { time: formatDateTime(agyQuota.fetchedAt) })}
                      </span>
                    )}
                  </div>
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => void refreshQuotaAndSyncActive(true, false)}
                    disabled={loadingQuota}
                  >
                    {loadingQuota ? l("读取中…", "Loading…") : l("刷新额度", "Refresh Quota")}
                  </Button>
                </div>
                {loadingQuota && !agyQuota ? (
                  <div className="text-xs text-ink2">
                    {locale === "en" ? (
                      <>Reading 5-hour &amp; weekly quota from local <code>agy usage</code>…</>
                    ) : (
                      <>正在读取本机 <code>agy usage</code> 5 小时与周额度…</>
                    )}
                  </div>
                ) : agyQuota && agyQuota.available && agyQuota.groups.length > 0 ? (
                  <div className={`grid gap-2.5 ${selectedJobId ? "grid-cols-1" : "grid-cols-1 md:grid-cols-2"}`}>
                    {agyQuota.groups.map((group) => (
                      <LiveQuotaGroupCard key={group.id} group={group} />
                    ))}
                  </div>
                ) : (
                  <div className="text-xs text-ink2">
                    {agyQuota?.error ||
                      l(
                        "暂时无法读取本机 Antigravity 额度，请确认已在终端登录 agy 后点「刷新额度」。",
                        "Unable to read local Antigravity quota. Make sure you are signed in to agy in your terminal, then click Refresh Quota.",
                      )}
                  </div>
                )}
              </section>
            )}

            {/* Provider comparison cards */}
            {stats && stats.byProvider.length > 0 && (
              <section className="flex flex-col gap-2">
                <h2 className="m-0 text-sm font-bold text-ink">{l("按翻译服务对比", "Comparison by Provider")}</h2>
                <div className={`grid gap-2 ${selectedJobId ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"}`}>
                  {stats.byProvider.map((bucket) => {
                    const pHit = cacheHitRate(bucket.usage);
                    const modelBuckets = stats.byModel.filter((m) => m.translator === bucket.translator);
                    const bucketCosts = summarizeModelBucketsCost(modelBuckets);
                    const sampleEst = estimateUsageCost(bucket.translator, bucket.models[0], bucket.usage);
                    const costTag =
                      bucketCosts.cny > 0
                        ? l("参考约 {m}", "est. {m}", { m: formatMoney("¥", bucketCosts.cny) })
                        : bucketCosts.usd > 0
                          ? l("参考约 {m}", "est. {m}", { m: formatMoney("$", bucketCosts.usd) })
                          : sampleEst.kind === "estimated"
                            ? "—"
                            : sampleEst.label;
                    return (
                      <div
                        key={bucket.translator}
                        className="flex flex-col gap-1.5 rounded-xl border border-line bg-panel px-4 py-3 text-[13px]"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-ink">{getTranslatorLabel(bucket.translator)}</span>
                          <span className="shrink-0 whitespace-nowrap rounded-full bg-sunk px-2.5 py-0.5 text-xs font-medium text-ink">
                            {costTag}
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-x-3 gap-y-0.5 text-xs text-ink2 tabular-nums">
                          <span>{l("{n} 页完成", "{n} pages", { n: bucket.completedPages })}</span>
                          <span>{l("{n} 次", bucket.runs === 1 ? "1 run" : "{n} runs", { n: bucket.runs })}</span>
                          {bucket.avgPageDurationMs != null && (
                            <span>{l("均 {s} 秒/页", "avg {s}s/page", { s: (bucket.avgPageDurationMs / 1000).toFixed(1) })}</span>
                          )}
                        </div>
                        {(bucket.usage.inputTokens > 0 || bucket.usage.outputTokens > 0) && (
                          <div className="text-xs text-ink2 tabular-nums">
                            {l("输入", "In")} {formatTokens(bucket.usage.inputTokens)}
                            {pHit != null && pHit > 0 && (
                              <span className="text-ok">{l("（缓存 {pct}%）", " ({pct}% cached)", { pct: pHit })}</span>
                            )}
                            {" · "}{l("输出", "Out")} {formatTokens(bucket.usage.outputTokens)}
                          </div>
                        )}
                        {bucket.models.length > 0 && (
                          <div className="break-words text-[11px] leading-relaxed text-ink2/80">
                            {l("模型：{models}", "Models: {models}", { models: bucket.models.join(l("、", ", ")) })}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            {/* Run stream */}
            <section className="flex flex-col gap-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="m-0 text-sm font-bold text-ink">{l("运行流水（{total}）", "Runs ({total})", { total })}</h2>
                <div className="flex flex-wrap items-center gap-1">
                  {(
                    [
                      { key: "all", label: l("全部", "All") },
                      { key: "batch", label: l("批量翻译", "Batch") },
                      { key: "retry", label: l("重试失败页", "Retry Failed") },
                      { key: "single", label: l("单页重翻", "Single Page") },
                    ] as Array<{ key: KindFilter; label: string }>
                  ).map((item) => (
                    <button
                      key={item.key}
                      type="button"
                      onClick={() => setKindFilter(item.key)}
                      className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-xs font-bold ${
                        kindFilter === item.key
                          ? "bg-main text-on-main"
                          : "border border-line text-ink2 hover:border-main hover:text-ink"
                      }`}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
                {kindFilter === "all" && singleCount > 0 && (
                  <>
                    <div className="flex-1" />
                    <label className="flex cursor-pointer items-center gap-1.5 whitespace-nowrap text-xs text-ink2">
                      <input
                        type="checkbox"
                        checked={hideSingles}
                        onChange={(e) => setHideSingles(e.target.checked)}
                        className="accent-main"
                      />
                      {l("隐藏单页重翻 ({n})", "Hide single-page runs ({n})", { n: singleCount })}
                    </label>
                  </>
                )}
              </div>

              {loading && runs.length === 0 ? (
                <div className="py-12 text-center text-sm text-ink2">{l("正在读取运行记录…", "Loading run history…")}</div>
              ) : visibleRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line py-12 text-center text-sm text-ink2">
                  {l("该时间范围内还没有运行记录。", "No runs recorded in this time range.")}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {visibleRuns.map((run) => {
                    const s = run.summary;
                    const isRunActive = isActiveJobState(run.state);
                    const state = formatRunState(run.state, s.failedPages);
                    const active = selectedJobId === run.id;
                    const hasTokens = s.usage.inputTokens > 0 || s.usage.outputTokens > 0;
                    const hitPct = cacheHitRate(s.usage);
                    const cost = estimateUsageCost(s.translator, s.model, s.usage);
                    const throughputMs = throughputMsOf(s);
                    const q = s.quota;
                    const qChips =
                      q && (q.fiveHour?.afterRemainingPct != null || q.weekly?.afterRemainingPct != null)
                        ? [formatQuotaDeltaChip(q.fiveHour, "5h"), formatQuotaDeltaChip(q.weekly, l("周", "Weekly"))].filter(Boolean)
                        : [];
                    return (
                      <button
                        key={run.id}
                        type="button"
                        onClick={() => setSelectedJobId(run.id)}
                        className={`flex flex-col gap-1.5 rounded-xl border px-4 py-3 text-left transition ${
                          active
                            ? "border-main bg-main-soft/60"
                            : "border-line bg-panel hover:border-main/60 hover:bg-sunk/40"
                        }`}
                      >
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-bold text-ink">{run.projectTitle || l("未命名作品", "Untitled Work")}</span>
                          <span className="whitespace-nowrap rounded-full bg-main-soft px-2 py-0.5 text-[11px] font-bold text-main">
                            {formatKindLabel(s.kind)}
                          </span>
                          <span
                            className={`whitespace-nowrap rounded-full px-2 py-0.5 text-[11px] font-bold ${
                              state.tone === "ok"
                                ? "bg-ok-soft text-ok"
                                : state.tone === "accent"
                                  ? "bg-accent-soft text-accent-ink"
                                  : state.tone === "warn"
                                    ? "bg-warn-soft text-ink"
                                    : "bg-sunk text-ink2"
                            }`}
                          >
                            {state.label}
                          </span>
                          <span className="flex-1" />
                          <span className="whitespace-nowrap text-xs text-ink2 tabular-nums">{formatDateTime(run.createdAt)}</span>
                        </div>

                        {s.volumeName && (
                          <div className="truncate text-xs text-ink2" title={s.volumeName}>
                            {s.volumeName}
                          </div>
                        )}

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink2 tabular-nums">
                          <span className="whitespace-nowrap">
                            <strong className="text-ink">{s.completedPages}</strong>/{s.totalPages} {l("页", "pages")}
                            {s.failedPages > 0 && (
                              <span className="ml-1 font-bold text-accent-ink">({l("{n} 失败", "{n} failed", { n: s.failedPages })})</span>
                            )}
                          </span>
                          <span className="whitespace-nowrap">
                            {formatRunDuration(s.activeDurationMs)}
                            {throughputMs ? l(" · 均 {s} 秒/页", " · avg {s}s/page", { s: (throughputMs / 1000).toFixed(1) }) : ""}
                          </span>
                          <span>{formatTranslatorAndModel(s.translator, s.model)}</span>
                        </div>

                        {(hasTokens || q?.pending || qChips.length > 0) && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink2 tabular-nums">
                            {hasTokens && (
                              <span>
                                {formatTokens(s.usage.inputTokens)}
                                {hitPct != null && hitPct > 0 ? l(" ({pct}%缓存)", " ({pct}% cached)", { pct: hitPct }) : ""} /{" "}
                                {formatTokens(s.usage.outputTokens)}
                              </span>
                            )}
                            {qChips.length > 0 ? (
                              <span className="whitespace-nowrap font-medium text-main">
                                {qChips.join(" · ")}
                                {isRunActive ? l("（实时）", " (live)") : ""}
                              </span>
                            ) : q?.pending ? (
                              <span className="whitespace-nowrap text-main">
                                {isRunActive ? l("额度追踪中", "Tracking quota") : l("同步额度中…", "Syncing quota…")}
                              </span>
                            ) : cost.kind === "estimated" && hasTokens ? (
                              <span className="whitespace-nowrap font-medium text-ink">{cost.formatted}</span>
                            ) : cost.kind === "subscription" && hasTokens ? (
                              <span className="whitespace-nowrap text-main">{cost.label}</span>
                            ) : null}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </section>
          </div>
        )}

        {/* Right detail pane */}
        {selectedJobId && (
          <div className="flex min-h-0 flex-1 flex-col overflow-auto bg-panel px-6 py-5">
            {loadingDetail ? (
              <div className="py-12 text-center text-sm text-ink2">{l("正在读取本次运行详情…", "Loading run details…")}</div>
            ) : detailError ? (
              <div role="alert" className="rounded-xl bg-accent-soft px-4 py-3 text-sm text-accent-ink">
                {l("读取运行详情失败：{error}", "Failed to load run details: {error}", { error: detailError })}
              </div>
            ) : detail ? (
              <RunDetailView
                detail={detail}
                onBack={() => {
                  setDetailExpanded(false);
                  setSelectedJobId(null);
                }}
                expanded={detailExpanded}
                onToggleExpand={() => setDetailExpanded((v) => !v)}
                onOpenProject={(pid) => onOpenProject(pid)}
                onJumpToPage={handleJumpToPage}
                jobActive={jobActive}
                onRefreshQuota={() => void refreshQuotaAndSyncActive(true, false)}
                refreshingQuota={loadingQuota}
              />
            ) : null}
          </div>
        )}
      </div>
    </div>
  );
};

const LiveQuotaGroupCard: React.FC<{ group: QuotaGroup }> = ({ group }) => {
  const { l } = useI18n();
  const fiveHour = group.buckets.find((b) => b.window === "5h") ?? null;
  const weekly = group.buckets.find((b) => b.window === "weekly") ?? null;
  const title =
    group.id === "gemini"
      ? l("Gemini 模型组", "Gemini Models")
      : group.id === "claude_gpt"
        ? l("Claude / GPT 模型组", "Claude / GPT Models")
        : group.name;

  const renderBar = (label: string, bucket: typeof fiveHour) => {
    if (!bucket) return null;
    const pct = Math.max(0, Math.min(100, bucket.remainingPct));
    const barColor = pct <= 15 ? "bg-accent" : pct <= 35 ? "bg-warn" : "bg-ok";
    const reset = formatResetCountdown(bucket.resetTime);
    return (
      <div className="flex flex-col gap-1">
        <div className="flex flex-wrap items-center justify-between gap-1 text-xs tabular-nums">
          <span className="text-ink2">{label}</span>
          <span className="font-bold text-ink">
            {l("剩余 {pct}", "{pct} left", { pct: formatQuotaPct(pct) })}
            {reset && <span className="ml-1.5 font-normal text-ink2">· {reset}</span>}
          </span>
        </div>
        <div className="h-2 w-full overflow-hidden rounded-full bg-sunk">
          <div className={`h-full rounded-full transition-all ${barColor}`} style={{ width: `${pct}%` }} />
        </div>
      </div>
    );
  };

  return (
    <div className="flex flex-col gap-2.5 rounded-xl border border-line bg-bg px-3.5 py-3">
      <div className="text-[13px] font-bold text-ink">{title}</div>
      {renderBar(l("5 小时额度", "5-Hour Quota"), fiveHour)}
      {renderBar(l("周额度", "Weekly Quota"), weekly)}
    </div>
  );
};

const OverviewCard: React.FC<{ label: string; value: string; sub: string }> = ({ label, value, sub }) => (
  <div className="flex min-w-0 flex-col gap-0.5 rounded-xl border border-line bg-panel px-4 py-3">
    <span className="text-xs text-ink2">{label}</span>
    <span className="break-words text-lg font-bold text-ink tabular-nums">{value}</span>
    <span className="break-words text-xs leading-relaxed text-ink2">{sub}</span>
  </div>
);
