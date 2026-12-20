import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  commandJob,
  fetchJobDetail,
  listRuns,
  type JobDetail,
  type JobDetailPage,
  type JobKind,
  type JobRunItem,
  type ReadyBackend,
} from "@/api/client";
import { useSettings } from "@/context/SettingsContext";
import { ResizeEdge, useResizablePanel } from "@/ui/resizable";
import { Button } from "@/ui/Button";
import {
  cacheHitRate,
  estimateUsageCost,
  formatDateTime,
  formatKindLabel,
  formatQuotaDeltaChip,
  formatRunDuration,
  formatRunState,
  formatTokens,
  formatTranslatorAndModel,
  throughputMsOf,
} from "@/utils/runMetrics";
import { RunDetailView } from "./RunDetailView";

export interface RunHistoryDrawerProps {
  backend: ReadyBackend | null;
  projectId: string;
  projectTitle: string;
  initialJobId?: string | null;
  jobActive?: boolean;
  runsVersion?: number;
  onJumpToPage?: (page: JobDetailPage) => void;
  onRetriedJob?: () => void;
  onClose: () => void;
}

type KindFilter = "all" | JobKind;

export const RunHistoryDrawer: React.FC<RunHistoryDrawerProps> = ({
  backend,
  projectId,
  projectTitle,
  initialJobId = null,
  jobActive = false,
  runsVersion = 0,
  onJumpToPage,
  onRetriedJob,
  onClose,
}) => {
  const panel = useResizablePanel({
    storageKey: "manga_studio_runs_drawer_width",
    defaultWidth: 680,
    min: 500,
    max: 980,
    edge: "left",
  });
  const { credentialFor } = useSettings();
  const panelRef = useRef<HTMLDivElement>(null);

  const [runs, setRuns] = useState<JobRunItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loadingList, setLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [kindFilter, setKindFilter] = useState<KindFilter>("all");
  const [hideSingles, setHideSingles] = useState(false);

  const [selectedJobId, setSelectedJobId] = useState<string | null>(initialJobId);
  const [detail, setDetail] = useState<JobDetail | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState(false);

  useEffect(() => {
    setSelectedJobId(initialJobId);
  }, [initialJobId]);

  const loadList = useCallback(async () => {
    if (!backend) return;
    setLoadingList(true);
    setListError(null);
    try {
      const res = await listRuns(backend, { projectId, limit: 100 });
      setRuns(res.runs);
      setTotal(res.total);
    } catch (error) {
      setListError(error instanceof Error ? error.message : String(error));
    } finally {
      setLoadingList(false);
    }
  }, [backend, projectId]);

  useEffect(() => {
    void loadList();
  }, [loadList, runsVersion]);

  useEffect(() => {
    if (!backend || !selectedJobId) {
      setDetail(null);
      setDetailError(null);
      return;
    }
    let cancelled = false;
    setLoadingDetail(true);
    setDetailError(null);
    void fetchJobDetail(backend, selectedJobId)
      .then((data) => {
        if (!cancelled) setDetail(data);
      })
      .catch((error) => {
        if (!cancelled) setDetailError(error instanceof Error ? error.message : String(error));
      })
      .finally(() => {
        if (!cancelled) setLoadingDetail(false);
      });
    return () => {
      cancelled = true;
    };
  }, [backend, selectedJobId, runsVersion]);

  const hasPendingQuota = Boolean(
    detail?.summary?.quota?.pending || runs.some((r) => r.summary.quota?.pending),
  );
  useEffect(() => {
    if (!backend || !hasPendingQuota) return;
    const timer = window.setTimeout(() => {
      void loadList();
      if (selectedJobId) {
        void fetchJobDetail(backend, selectedJobId)
          .then((data) => setDetail(data))
          .catch(() => {});
      }
    }, 4500);
    return () => window.clearTimeout(timer);
  }, [backend, hasPendingQuota, loadList, selectedJobId]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      if (selectedJobId) setSelectedJobId(null);
      else onClose();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [selectedJobId, onClose]);

  useEffect(() => {
    panelRef.current?.focus();
  }, []);

  const singleCount = useMemo(() => runs.filter((r) => (r.summary?.kind ?? r.kind) === "single").length, [runs]);

  const filteredRuns = useMemo(() => {
    return runs.filter((run) => {
      const kind = run.summary?.kind ?? run.kind;
      if (kindFilter !== "all" && kind !== kindFilter) return false;
      if (kindFilter === "all" && hideSingles && kind === "single") return false;
      return true;
    });
  }, [runs, kindFilter, hideSingles]);

  const handleRetryFailed = async (jobDetail: JobDetail) => {
    if (!backend) return;
    setRetrying(true);
    try {
      const provider = jobDetail.summary?.translator ?? "";
      const handle = provider ? credentialFor(provider) ?? undefined : undefined;
      await commandJob(backend, jobDetail.id, "retry-failed", handle);
      onRetriedJob?.();
      onClose();
    } catch (error) {
      setDetailError(error instanceof Error ? error.message : String(error));
    } finally {
      setRetrying(false);
    }
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/30" onMouseDown={onClose}>
      <div
        ref={panelRef}
        tabIndex={-1}
        role="dialog"
        aria-modal="true"
        aria-labelledby="run-history-title"
        onMouseDown={(e) => e.stopPropagation()}
        style={{ width: panel.width }}
        className="relative flex h-full max-w-full flex-col bg-panel text-ink shadow-[-10px_0_40px_rgba(0,0,0,.2)] outline-none"
      >
        <ResizeEdge {...panel.edgeProps} label="调整运行记录栏宽度" />
        <header className="flex items-center gap-3 border-b border-line px-6 py-4">
          <div className="flex min-w-0 flex-col">
            <h2 id="run-history-title" className="text-lg font-bold">
              运行记录
            </h2>
            <span className="truncate text-[13px] text-ink2">
              《{projectTitle}》 · 共 {total} 次运行
            </span>
          </div>
          <div className="flex-1" />
          <Button size="sm" variant="ghost" onClick={() => void loadList()} disabled={loadingList}>
            {loadingList ? "刷新中…" : "刷新"}
          </Button>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="flex h-9 w-9 items-center justify-center rounded-lg bg-sunk text-ink hover:bg-line"
          >
            ✕
          </button>
        </header>

        <div className="flex min-h-0 flex-1 flex-col overflow-auto px-6 py-5">
          {selectedJobId ? (
            loadingDetail ? (
              <div className="py-12 text-center text-sm text-ink2">正在读取本次运行详情…</div>
            ) : detailError ? (
              <div className="flex flex-col gap-3">
                <Button size="sm" variant="ghost" className="self-start" onClick={() => setSelectedJobId(null)}>
                  ← 返回列表
                </Button>
                <div role="alert" className="rounded-xl bg-accent-soft px-4 py-3 text-sm text-accent-ink">
                  读取运行详情失败：{detailError}
                </div>
              </div>
            ) : detail ? (
              <RunDetailView
                detail={detail}
                onBack={() => setSelectedJobId(null)}
                onJumpToPage={
                  onJumpToPage
                    ? (page) => {
                        onJumpToPage(page);
                        onClose();
                      }
                    : undefined
                }
                onRetryFailed={handleRetryFailed}
                retrying={retrying}
                jobActive={jobActive}
              />
            ) : null
          ) : (
            <div className="flex flex-col gap-4">
              {/* Filter strip */}
              <div className="flex flex-wrap items-center gap-1.5">
                {(
                  [
                    { key: "all", label: "全部" },
                    { key: "batch", label: "批量翻译" },
                    { key: "retry", label: "重试失败页" },
                    { key: "single", label: "单页重翻" },
                  ] as Array<{ key: KindFilter; label: string }>
                ).map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    onClick={() => setKindFilter(item.key)}
                    className={`rounded-full px-3 py-1 text-xs font-bold ${
                      kindFilter === item.key
                        ? "bg-main text-on-main"
                        : "border border-line text-ink2 hover:border-main hover:text-ink"
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
                {kindFilter === "all" && singleCount > 0 && (
                  <>
                    <span className="flex-1" />
                    <label className="flex cursor-pointer items-center gap-1.5 text-xs text-ink2">
                      <input
                        type="checkbox"
                        checked={hideSingles}
                        onChange={(e) => setHideSingles(e.target.checked)}
                        className="accent-main"
                      />
                      隐藏单页重翻 ({singleCount})
                    </label>
                  </>
                )}
              </div>

              {listError && (
                <div role="alert" className="rounded-xl bg-accent-soft px-4 py-3 text-sm text-accent-ink">
                  {listError}
                </div>
              )}

              {loadingList && runs.length === 0 ? (
                <div className="py-12 text-center text-sm text-ink2">正在读取运行记录…</div>
              ) : filteredRuns.length === 0 ? (
                <div className="rounded-xl border border-dashed border-line py-12 text-center text-sm text-ink2">
                  {runs.length === 0 ? "这部作品还没有运行记录，翻译一次后会自动留在这里。" : "当前筛选条件下没有记录。"}
                </div>
              ) : (
                <div className="flex flex-col gap-2">
                  {filteredRuns.map((run) => {
                    const s = run.summary;
                    const state = formatRunState(run.state, s.failedPages);
                    const hitPct = cacheHitRate(s.usage);
                    const hasTokens = s.usage.inputTokens > 0 || s.usage.outputTokens > 0;
                    const cost = estimateUsageCost(s.translator, s.model, s.usage);
                    const throughputMs = throughputMsOf(s);
                    const q = s.quota;
                    const qChips =
                      q && !q.pending
                        ? [formatQuotaDeltaChip(q.fiveHour, "5h"), formatQuotaDeltaChip(q.weekly, "周")].filter(Boolean)
                        : [];
                    return (
                      <button
                        key={run.id}
                        type="button"
                        onClick={() => setSelectedJobId(run.id)}
                        className="flex flex-col gap-1.5 rounded-xl border border-line bg-bg px-4 py-3 text-left transition hover:border-main hover:bg-sunk/40"
                      >
                        <div className="flex flex-wrap items-center gap-2">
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
                          {s.volumeName && <span className="min-w-0 truncate text-xs font-medium text-ink">{s.volumeName}</span>}
                          <span className="flex-1" />
                          <span className="whitespace-nowrap text-xs text-ink2 tabular-nums">{formatDateTime(run.createdAt)}</span>
                        </div>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[13px] text-ink2 tabular-nums">
                          <span className="whitespace-nowrap">
                            <strong className="text-ink">{s.completedPages}</strong>/{s.totalPages} 页
                            {s.failedPages > 0 && <span className="ml-1 font-bold text-accent-ink">· {s.failedPages} 失败</span>}
                          </span>
                          <span className="whitespace-nowrap">{formatRunDuration(s.activeDurationMs)}</span>
                          {throughputMs != null && throughputMs > 0 && (
                            <span className="whitespace-nowrap text-xs">均 {(throughputMs / 1000).toFixed(1)} 秒/页</span>
                          )}
                          <span>{formatTranslatorAndModel(s.translator, s.model)}</span>
                        </div>

                        {(hasTokens || s.usage.retries > 0 || q?.pending || qChips.length > 0) && (
                          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink2 tabular-nums">
                            {hasTokens && (
                              <span>
                                输入 {formatTokens(s.usage.inputTokens)}
                                {hitPct != null && hitPct > 0 && <span className="text-ok"> ({hitPct}% 缓存)</span>}
                                {" · "}输出 {formatTokens(s.usage.outputTokens)}
                              </span>
                            )}
                            {q?.pending ? (
                              <span className="whitespace-nowrap text-main">同步额度中…</span>
                            ) : qChips.length > 0 ? (
                              <span className="whitespace-nowrap font-medium text-main">{qChips.join(" · ")}</span>
                            ) : cost.kind === "estimated" && hasTokens ? (
                              <span className="whitespace-nowrap font-medium text-ink">{cost.formatted}</span>
                            ) : cost.kind === "subscription" && hasTokens ? (
                              <span className="whitespace-nowrap text-main">{cost.label}</span>
                            ) : null}
                            {s.usage.retries > 0 && (
                              <span className="whitespace-nowrap text-accent-ink">重试 {s.usage.retries} 次</span>
                            )}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
