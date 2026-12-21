import React, { useEffect, useMemo } from "react";
import { Icon } from "@iconify/react";
import { PhaseTimingBar } from "./PhaseTimingBar";
import { StepProgress } from "@/ui/StepProgress";
import { describeChanges, type SettingChange } from "./TrialSettings";
import type { TranslationSettings } from "@/types";
import { suggestFor, type Suggestion } from "@/utils/benchAdvice";
import { envDifferences, gb, NOISE_RATIO, runWasTight, type RunEnv } from "@/utils/machine";
import { averageSteps, perPageMs, type BenchPage, type BenchRun } from "@/utils/benchRuns";
import { duration, phaseName, remainingMs, slowestStep, stepName, SLOW_STEP_MS, type PageStep } from "./benchmarkTiming";
import { useI18n } from "@/i18n";

export const ChangeList: React.FC<{ title: string; changes: SettingChange[] }> = ({ title, changes }) => (
  <div>
    <div className="mb-1 font-bold text-ink">{title}</div>
    <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
      {changes.map((c) => (
        <li key={c.label} className="flex gap-1">
          <span className="shrink-0 text-ink">{c.label}</span>
          <span className="text-ink2">
            {c.from} → <span className="font-bold text-accent-ink">{c.to}</span>
          </span>
        </li>
      ))}
    </ul>
  </div>
);

/** One run in the list on the right. */
export const RunCard: React.FC<{
  run: BenchRun;
  selected: boolean;
  comparing?: boolean;
  live?: { started: number; steps: Map<number, PageStep>; warming: boolean; elapsed: number; now: number };
  onSelect: () => void;
  onStop?: () => void;
  onDelete?: () => void;
}> = ({ run, selected, comparing, live, onSelect, onStop, onDelete }) => {
  const { l } = useI18n();
  const done = run.pages.filter((p) => p.durationMs != null && !p.error).length;
  const failed = run.pages.filter((p) => p.error).length;
  const per = perPageMs(run);
  return (
    <div
      onClick={onSelect}
      className={`group flex cursor-pointer flex-col gap-1.5 rounded-xl border p-3 transition ${
        selected ? "border-main bg-main-soft/40 shadow-xs ring-1 ring-main" : "border-line bg-panel hover:border-ink2/40"
      }`}
    >
      <div className="flex items-center gap-2 text-[13px]">
        <span className="min-w-0 flex-1 truncate font-bold text-ink">
          {l("第 {n} 次", "Run #{n}", { n: run.number })}
          {comparing && (
            <span className="ml-1.5 rounded bg-line px-1 py-px text-[11px] font-medium text-ink2">{l("对比", "Comparing")}</span>
          )}
        </span>
        {live ? (
          <span className="text-xs font-semibold text-main">{l("跑分中", "Running")}</span>
        ) : (
          <span className="text-xs font-semibold tabular-nums text-main">
            {per ? l("每页 {d}", "{d}/page", { d: duration(per) }) : "—"}
          </span>
        )}
        {onDelete && !live && (
          <button
            type="button"
            aria-label={l("删掉第 {n} 次", "Delete Run #{n}", { n: run.number })}
            onClick={(e) => {
              e.stopPropagation();
              onDelete();
            }}
            className="-mr-1 hidden rounded p-0.5 text-ink2 hover:bg-line/60 hover:text-accent-ink group-hover:block"
          >
            <Icon icon="carbon:trash-can" className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
      <div className="text-xs text-ink2">
        {run.projectTitle} · {run.scope}
        {!live ? l(" · 共 {d}", " · {d} total", { d: duration(run.wallMs) }) : ""}
      </div>
      {run.changes.length > 0 && (
        <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
          {run.changes.map((change) => (
            <li key={change.label} className="flex gap-1">
              <span className="shrink-0 text-ink">{change.label}</span>
              <span className="min-w-0 truncate text-ink2">
                {change.from} → <span className="font-bold text-accent-ink">{change.to}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {live ? (
        <div className="space-y-1.5">
          <div className="relative h-1.5 overflow-hidden rounded-full bg-sunk">
            <div className="absolute inset-y-0 left-0 bg-main/30" style={{ width: `${(live.started / run.total) * 100}%` }} />
            <div className="relative h-full bg-main transition-all" style={{ width: `${((done + failed) / run.total) * 100}%` }} />
          </div>
          <div className="flex items-center justify-between gap-2 text-xs text-ink2">
            <span className="tabular-nums">
              {l("做完 {done}/{total} 页 · {elapsed}", "{done}/{total} pages · {elapsed}", {
                done: done + failed,
                total: run.total,
                elapsed: duration(live.elapsed),
              })}
              {(() => {
                const left = remainingMs(live.elapsed, done + failed, run.total);
                return left != null ? l(" · 约还要 {d}", " · ~{d} left", { d: duration(left) }) : "";
              })()}
            </span>
            {onStop && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onStop();
                }}
                className="rounded px-1.5 py-0.5 font-semibold text-accent-ink hover:bg-accent/10"
              >
                {l("停下", "Stop")}
              </button>
            )}
          </div>
          {live.warming ? (
            <div className="text-xs text-ink2">
              {l("先跑 1 页预热，把模型载入，不算成绩…", "Warming up 1 page to load models (not timed)…")}
            </div>
          ) : live.steps.size > 0 ? (
            <ul className="m-0 list-none space-y-0.5 p-0 text-xs">
              {[...live.steps.entries()]
                .sort((a, b) => a[0] - b[0])
                .map(([index, step]) => {
                  const ms = live.now - step.since;
                  const slow = ms > SLOW_STEP_MS;
                  return (
                    <li key={index} className={`flex gap-1.5 tabular-nums ${slow ? "font-semibold text-warn" : "text-ink2"}`}>
                      <span className="shrink-0 text-ink">{l("第 {n} 页", "Page {n}", { n: run.pages[index]?.pageNumber ?? "" })}</span>
                      <span className="min-w-0 flex-1 truncate">{stepName(step.stage)}</span>
                      <span className="shrink-0">{slow ? l("已等 {d}", "waiting {d}", { d: duration(ms) }) : duration(ms)}</span>
                    </li>
                  );
                })}
            </ul>
          ) : (
            done + failed === 0 && <div className="text-xs text-ink2">{l("正在开始…", "Starting…")}</div>
          )}
        </div>
      ) : (
        <>
          {run.state === "stopped" && (
            <div className="text-xs font-semibold text-warn">
              {l("停在 {done}/{total} 页", "Stopped at {done}/{total} pages", { done: done + failed, total: run.total })}
            </div>
          )}
          {run.state === "failed" && (
            <div className="truncate text-xs font-semibold text-accent-ink">
              {l("没跑完：{err}", "Failed: {err}", { err: run.error ?? "" })}
            </div>
          )}
          {failed > 0 && <div className="text-xs font-semibold text-accent-ink">{l("{n} 页失败", "{n} failed", { n: failed })}</div>}
          <PhaseTimingBar phaseBreakdown={averageSteps(run.pages)} showLegend={false} />
        </>
      )}
    </div>
  );
};

/** One run: how fast, where the time went, which pages were slow, and every page's result. */
export const RunView: React.FC<{
  run: BenchRun;
  live: { startedAt: number; started: Set<number>; steps: Map<number, PageStep>; warming: boolean; now: number } | null;
  pictures: Map<string, string>;
  wantPicture: (runId: string, index: number) => void;
  onOpenPage: (index: number) => void;
  onOpenInSingle?: (page: BenchPage) => void;
  onDiagnose?: () => void;
  onTry?: (patch: Partial<TranslationSettings>) => void;
}> = ({ run, live, pictures, wantPicture, onOpenPage, onOpenInSingle, onDiagnose, onTry }) => {
  const { l, locale } = useI18n();
  const finished = run.pages.filter((p) => p.durationMs != null && !p.error);
  const failed = run.pages.filter((p) => p.error);
  const wall = live ? (live.warming ? 0 : live.now - live.startedAt) : run.wallMs;
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const advice = useMemo(() => (live ? [] : suggestFor(run)), [live, run, locale]);
  const per = finished.length > 0 ? wall / finished.length : null;
  const avgPage = finished.length > 0 ? finished.reduce((n, p) => n + (p.durationMs ?? 0), 0) / finished.length : null;
  const avgWait =
    finished.length > 0
      ? finished.reduce((n, p) => n + Object.values(p.queueBreakdown ?? {}).reduce((a, b) => a + b, 0), 0) / finished.length
      : 0;
  const steps = averageSteps(finished);
  const slowest = [...finished].sort((a, b) => (b.durationMs ?? 0) - (a.durationMs ?? 0)).slice(0, 5);

  useEffect(() => {
    if (live) return;
    run.pages.forEach((p) => p.durationMs != null && !p.error && wantPicture(run.id, p.index));
  }, [run, live, wantPicture]);

  return (
    <div className="mx-auto max-w-[1100px] space-y-6">
      {live?.warming && (
        <div className="flex items-center gap-2 rounded-xl border border-main/30 bg-main-soft/40 px-4 py-3 text-[13px] text-ink">
          <Icon icon="carbon:fire" className="h-4 w-4 shrink-0 text-main" />
          {l(
            "先用第 1 页预热，把模型载入内存。这一页不算成绩，预热完才开始计时。",
            "Running Page 1 as a warm-up to load models into memory. This page is excluded from timing.",
          )}
        </div>
      )}
      {advice.length > 0 && <Conclusion advice={advice} onTry={onTry} />}
      {/* The numbers */}
      <div className="grid grid-cols-3 gap-3">
        <Stat
          label={live ? l("已经跑了", "Elapsed") : l("一共用了", "Total Time")}
          value={duration(wall)}
          note={(() => {
            const left = live ? remainingMs(wall, finished.length + failed.length, run.total) : null;
            return left != null ? l("约还要 {d}", "~{d} left", { d: duration(left) }) : l("{n} 页", "{n} pages", { n: run.total });
          })()}
        />
        <Stat
          label={l("平均每页", "Avg / Page")}
          value={duration(per)}
          note={
            avgPage != null
              ? avgWait > 0
                ? l("单看一页，从开始到做完 {dur}，其中排队 {wait}", "Per-page latency {dur} (incl. {wait} queued)", {
                    dur: duration(avgPage),
                    wait: duration(avgWait),
                  })
                : l("单看一页，从开始到做完 {dur}", "Per-page latency {dur}", { dur: duration(avgPage) })
              : live
                ? l("第一页做完后开始算", "Available after first page finishes")
                : l("没有做完的页", "No finished pages")
          }
          strong
        />
        <Stat
          label={l("做完", "Completed")}
          value={l("{done} / {total} 页", "{done} / {total}", { done: finished.length, total: run.total })}
          note={
            failed.length > 0
              ? l("{n} 页失败", "{n} failed", { n: failed.length })
              : live
                ? l("正在做 {active} 页 · 排队 {queued} 页", "{active} active · {queued} queued", {
                    active: live.steps.size,
                    queued: Math.max(0, run.total - finished.length - live.started.size),
                  })
                : l("没有失败", "0 failed")
          }
          warn={failed.length > 0}
        />
      </div>

      {/* Where the time went */}
      <section className="space-y-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">{l("每一步平均用时", "Average Time per Step")}</h3>
        {Object.keys(steps).length > 0 ? (
          <PhaseTimingBar phaseBreakdown={steps} showLegend />
        ) : (
          <p className="m-0 text-[13px] text-ink2">
            {live ? l("第一页做完后开始算，之后每做完一页更新一次。", "Updates as each page finishes.") : l("没有做完的页。", "No finished pages.")}
          </p>
        )}
      </section>

      {!live && run.env && <EnvLine env={run.env} />}

      {/* Slow pages */}
      {slowest.length > 1 && (
        <section className="space-y-2">
          <h3 className="m-0 text-[13px] font-bold text-ink">{l("最慢的几页", "Slowest Pages")}</h3>
          <ul className="m-0 list-none divide-y divide-line overflow-hidden rounded-xl border border-line bg-panel p-0 text-[13px]">
            {slowest.map((page) => {
              const step = slowestStep(page);
              return (
                <li key={page.index} className="flex items-center gap-3 px-3 py-2">
                  <button type="button" onClick={() => onOpenPage(page.index)} className="font-semibold text-ink hover:text-main">
                    {l("第 {n} 页", "Page {n}", { n: page.pageNumber })}
                  </button>
                  <span className="tabular-nums text-ink">{duration(page.durationMs)}</span>
                  {step && (
                    <span className="min-w-0 flex-1 truncate text-ink2">
                      {l("最慢的一步：{name} {dur}", "Slowest step: {name} ({dur})", {
                        name: phaseName(step.phase),
                        dur: duration(step.ms),
                      })}
                    </span>
                  )}
                  {onOpenInSingle && (
                    <button
                      type="button"
                      onClick={() => onOpenInSingle(page)}
                      className="ml-auto shrink-0 rounded-md px-2 py-0.5 text-xs font-semibold text-main hover:bg-main-soft"
                    >
                      {l("在单页对比里看", "Inspect in Lab")}
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </section>
      )}

      {/* Every page */}
      <section className="space-y-2">
        <h3 className="m-0 text-[13px] font-bold text-ink">{live ? l("每一页", "Pages") : l("每一页的成品", "Finished Pages")}</h3>
        <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(120px, 1fr))" }}>
          {run.pages.map((page) => {
            const url = pictures.get(`${run.id}:${page.index}`);
            const pending = page.durationMs == null && !page.error;
            const step = pending ? live?.steps.get(page.index) : undefined;
            const stepMs = step && live ? live.now - step.since : 0;
            const slow = stepMs > SLOW_STEP_MS;
            return (
              <button
                key={page.index}
                type="button"
                disabled={pending}
                onClick={() => onOpenPage(page.index)}
                className="group flex flex-col gap-1 text-left disabled:cursor-default"
              >
                <div
                  className={`flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded-lg border ${
                    page.error
                      ? "border-accent/50 bg-panel"
                      : step
                        ? slow
                          ? "border-warn bg-warn-soft ring-1 ring-warn"
                          : "border-main bg-main-soft/30 ring-1 ring-main"
                        : pending && live
                          ? "border-dashed border-line bg-sunk"
                          : "border-line bg-panel group-hover:border-main"
                  }`}
                >
                  {url ? (
                    <img src={url} alt="" className="h-full w-full object-contain" />
                  ) : page.error ? (
                    <Icon icon="carbon:warning-alt" className="h-6 w-6 text-accent-ink" />
                  ) : step ? (
                    <StepProgress stage={step.stage} since={step.since} now={live?.now} />
                  ) : pending ? (
                    <span className="text-xs text-ink2">
                      {live ? (live.started.has(page.index) ? l("开始了", "Started") : l("排队中", "Queued")) : l("没跑到", "Not run")}
                    </span>
                  ) : (
                    <span className="text-xs text-ink2">…</span>
                  )}
                </div>
                <span className={`flex justify-between text-xs ${page.error ? "text-accent-ink" : "text-ink2"}`}>
                  <span>{l("第 {n} 页", "P.{n}", { n: page.pageNumber })}</span>
                  <span className="tabular-nums">{page.error ? l("失败", "Failed") : page.durationMs != null ? duration(page.durationMs) : ""}</span>
                </span>
              </button>
            );
          })}
        </div>
      </section>

      {onDiagnose && finished.length > 0 && (
        <div className="flex justify-end">
          <button
            type="button"
            onClick={onDiagnose}
            className="flex items-center gap-1 rounded-md px-2 py-1 text-xs text-ink2 hover:bg-line/60 hover:text-ink"
          >
            <Icon icon="carbon:ai-status" className="h-3.5 w-3.5" />
            {l("让 AI 看看还能怎么提速", "Ask AI for Speed Tips")}
          </button>
        </div>
      )}
    </div>
  );
};

/** What a run says, on top of its numbers: a sentence or two and what to try next. */
const Conclusion: React.FC<{ advice: Suggestion[]; onTry?: (patch: Partial<TranslationSettings>) => void }> = ({ advice, onTry }) => {
  const { l } = useI18n();
  return (
    <section className="space-y-2">
      <h3 className="m-0 text-[13px] font-bold text-ink">{l("结论", "Summary")}</h3>
      <ul className="m-0 list-none space-y-2 p-0">
        {advice.map((item) => (
          <li
            key={item.text}
            className={`flex flex-wrap items-center gap-x-3 gap-y-1.5 rounded-xl border px-4 py-2.5 text-[13px] leading-relaxed ${
              item.tone === "warn"
                ? "border-warn/30 bg-warn-soft text-warn"
                : item.tone === "ok"
                  ? "border-ok/30 bg-ok-soft text-ok"
                  : "border-line bg-panel text-ink"
            }`}
          >
            <span className="min-w-0 flex-1">{item.text}</span>
            {item.action && onTry && (
              <button
                type="button"
                onClick={() => onTry(item.action!.patch)}
                className="shrink-0 rounded-lg border border-main/40 bg-panel px-2.5 py-1 text-xs font-semibold text-main hover:bg-main-soft"
              >
                {item.action.label}
              </button>
            )}
          </li>
        ))}
      </ul>
    </section>
  );
};

/** The machine a run ran on, in one line. */
const EnvLine: React.FC<{ env: RunEnv }> = ({ env }) => {
  const { l } = useI18n();
  const tight = runWasTight(env);
  return (
    <p className={`m-0 text-xs leading-relaxed ${tight ? "text-warn" : "text-ink2"}`}>
      {l(
        "跑的时候：可用内存 {startAvail}（最少 {minAvail}）/ 共 {total} · 交换空间最多 {swap}{battery}{lowPower}{engine}{warmup} · 引擎 {ver}",
        "During run: Free RAM {startAvail} (min {minAvail}) / {total} · Max swap {swap}{battery}{lowPower}{engine}{warmup} · Engine {ver}",
        {
          startAvail: gb(env.start.memoryAvailable),
          minAvail: gb(env.minAvailable),
          total: gb(env.start.memoryTotal, 0),
          swap: gb(env.maxSwap ?? env.start.swapUsed, 0),
          battery: env.start.onPower === false ? l(" · 用电池", " · On battery") : "",
          lowPower: env.start.lowPower ? l(" · 低电量模式", " · Low Power Mode") : "",
          engine: env.maxEngine != null ? l(" · 引擎最多占 {v}", " · Engine peak {v}", { v: gb(env.maxEngine) }) : "",
          warmup: env.warmup ? l(" · 先预热了模型", " · Warmed up") : l(" · 没有预热", " · No warm-up"),
          ver: env.start.engineVersion,
        },
      )}
    </p>
  );
};

/** A page tile while the page runs: its step, how far along, and for how long. */
const Stat: React.FC<{ label: string; value: string; note?: string; strong?: boolean; warn?: boolean }> = ({
  label,
  value,
  note,
  strong,
  warn,
}) => (
  <div className={`rounded-xl border bg-panel px-4 py-3 ${strong ? "border-main/50" : "border-line"}`}>
    <div className="text-xs text-ink2">{label}</div>
    <div className={`mt-0.5 text-xl font-bold tabular-nums ${warn ? "text-accent-ink" : strong ? "text-main" : "text-ink"}`}>{value}</div>
    {note && <div className={`mt-0.5 text-xs ${warn ? "text-accent-ink" : "text-ink2"}`}>{note}</div>}
  </div>
);

/** Two runs, number by number: the one compared with on the left, the one on view on the right. */
export const RunCompare: React.FC<{ a: BenchRun; b: BenchRun }> = ({ a, b }) => {
  const { l } = useI18n();
  const stepsA = averageSteps(a.pages.filter((p) => !p.error));
  const stepsB = averageSteps(b.pages.filter((p) => !p.error));
  const phases = [...new Set([...Object.keys(stepsA), ...Object.keys(stepsB)])].sort(
    (x, y) => (stepsB[y] ?? stepsA[y] ?? 0) - (stepsB[x] ?? stepsA[x] ?? 0),
  );
  const failed = (r: BenchRun) => r.pages.filter((p) => p.error).length;
  const samePages = a.pages.length === b.pages.length && a.pages.every((p, i) => p.pageId === b.pages[i]?.pageId);
  const settingsDiff = describeChanges(b.settings, a.settings);
  const envNotes = envDifferences(a.env, b.env);
  const perA = perPageMs(a);
  const perB = perPageMs(b);
  const change = perA && perB ? (perB - perA) / perA : null;
  const verdict: { tone: "ok" | "warn" | "info"; text: string } | null =
    change == null
      ? null
      : envNotes.length > 0
        ? {
            tone: "warn",
            text: l(
              "两次跑的条件不一样：{notes}。差别不一定来自设置。想比得准，把两组设置连着各跑一次。",
              "Run conditions differed: {notes}. Speed differences may not come from settings—run both back-to-back for a fair comparison.",
              { notes: envNotes.join(l("；", "; ")) },
            ),
          }
        : Math.abs(change) < NOISE_RATIO
          ? {
              tone: "info",
              text:
                settingsDiff.length > 0
                  ? l(
                      "差别在 {pct}% 以内，属于正常波动：这几项改动对速度影响不大。",
                      "Within {pct}% normal variance—these changes had little effect on speed.",
                      { pct: Math.round(NOISE_RATIO * 100) },
                    )
                  : l("设置一样，差别在 {pct}% 以内，属于正常波动。", "Same settings, within {pct}% normal variance.", {
                      pct: Math.round(NOISE_RATIO * 100),
                    }),
            }
          : settingsDiff.length > 0
            ? {
                tone: "ok",
                text:
                  change < 0
                    ? l(
                        "第 {b} 次比第 {a} 次快 {pct}%，两次条件一致，这个差别来自设置。",
                        "Run #{b} was {pct}% faster than Run #{a} under matching conditions—this gain comes from settings.",
                        { a: a.number, b: b.number, pct: Math.round(Math.abs(change) * 100) },
                      )
                    : l(
                        "第 {b} 次比第 {a} 次慢 {pct}%，两次条件一致，这个差别来自设置。",
                        "Run #{b} was {pct}% slower than Run #{a} under matching conditions—this difference comes from settings.",
                        { a: a.number, b: b.number, pct: Math.round(Math.abs(change) * 100) },
                      ),
              }
            : {
                tone: "warn",
                text: l(
                  "设置一样，却差了 {pct}%。记下的电脑状态看不出原因，可能是别的程序在抢资源。",
                  "Same settings, yet speed differed by {pct}%. Recorded stats show no clear cause—background apps may have competed for resources.",
                  { pct: Math.round(Math.abs(change) * 100) },
                ),
              };
  const anyWarmup = !!(a.env?.warmup || b.env?.warmup);
  const rows: Array<{ label: string; a: number | null; b: number | null; main?: boolean }> = [
    { label: l("平均每页", "Avg / Page"), a: perPageMs(a), b: perPageMs(b), main: true },
    { label: l("一共用了", "Total Time"), a: a.wallMs, b: b.wallMs },
    ...phases.map((phase) => ({ label: phaseName(phase), a: stepsA[phase] ?? null, b: stepsB[phase] ?? null })),
  ];
  return (
    <div className="mx-auto max-w-[820px] space-y-5">
      {verdict && (
        <p
          className={`m-0 rounded-xl border px-4 py-2.5 text-[13px] leading-relaxed ${
            verdict.tone === "warn"
              ? "border-warn/30 bg-warn-soft text-warn"
              : verdict.tone === "ok"
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-line bg-panel text-ink"
          }`}
        >
          {verdict.text}
        </p>
      )}
      {!anyWarmup && Math.abs((stepsA.decode ?? 0) - (stepsB.decode ?? 0)) > 1000 && (
        <p className="m-0 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
          {l(
            "第 {n} 次包含了加载模型的时间（读图、准备模型 {dur}），所以显得慢。想比得准，可以把它再跑一次，或者看下面各步的用时。",
            "Run #{n} included model loading time ({dur}), making it look slower. Rerun it or compare per-step timings below.",
            {
              n: (stepsA.decode ?? 0) > (stepsB.decode ?? 0) ? a.number : b.number,
              dur: duration(Math.max(stepsA.decode ?? 0, stepsB.decode ?? 0)),
            },
          )}
        </p>
      )}
      {!samePages && (
        <p className="m-0 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
          {l(
            "两次跑的页不一样（{a} 和 {b}），看「平均每页」比看总时间更准。",
            "Different pages were tested ({a} vs. {b}). Compare \"Avg / Page\" rather than total time.",
            { a: a.scope, b: b.scope },
          )}
        </p>
      )}
      <table className="w-full border-collapse overflow-hidden rounded-xl border border-line bg-panel text-[13px]">
        <thead>
          <tr className="border-b border-line text-left text-xs text-ink2">
            <th className="px-3 py-2 font-medium"></th>
            <th className="px-3 py-2 text-right font-medium">{l("第 {n} 次", "Run #{n}", { n: a.number })}</th>
            <th className="px-3 py-2 text-right font-bold text-main">{l("第 {n} 次", "Run #{n}", { n: b.number })}</th>
            <th className="px-3 py-2 text-right font-medium">{l("差别", "Diff")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.label} className={`border-b border-line/60 last:border-0 ${row.main ? "bg-main-soft/30 font-bold" : ""}`}>
              <td className="px-3 py-1.5 text-ink">{row.label}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{duration(row.a)}</td>
              <td className="px-3 py-1.5 text-right tabular-nums text-ink">{duration(row.b)}</td>
              <td className="px-3 py-1.5 text-right">
                <Difference a={row.a} b={row.b} />
              </td>
            </tr>
          ))}
          <tr>
            <td className="px-3 py-1.5 text-ink">{l("失败", "Failed")}</td>
            <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{l("{n} 页", "{n}", { n: failed(a) })}</td>
            <td className="px-3 py-1.5 text-right tabular-nums text-ink">{l("{n} 页", "{n}", { n: failed(b) })}</td>
            <td />
          </tr>
        </tbody>
      </table>
      <section className="space-y-1.5">
        <h3 className="m-0 text-[13px] font-bold text-ink">
          {l("第 {b} 次和第 {a} 次的设置差别", "Setting Changes (Run #{a} → Run #{b})", { a: a.number, b: b.number })}
        </h3>
        {settingsDiff.length > 0 ? (
          <ChangeList title="" changes={settingsDiff} />
        ) : (
          <p className="m-0 text-[13px] text-ink2">{l("设置一样。", "Identical settings.")}</p>
        )}
      </section>
      <section className="space-y-1.5">
        <h3 className="m-0 text-[13px] font-bold text-ink">{l("跑的时候的电脑", "Machine Conditions")}</h3>
        {a.env || b.env ? (
          <table className="w-full border-collapse overflow-hidden rounded-xl border border-line bg-panel text-[13px]">
            <tbody>
              {(
                [
                  [l("可用内存（开始 / 最少）", "Free RAM (Start / Min)"), (e: RunEnv) => `${gb(e.start.memoryAvailable)} / ${gb(e.minAvailable)}`],
                  [l("交换空间（最多）", "Max Swap"), (e: RunEnv) => gb(e.maxSwap ?? e.start.swapUsed)],
                  [
                    l("引擎占用（开始 / 最多）", "Engine Memory (Start / Peak)"),
                    (e: RunEnv) => `${gb(e.start.engine?.total ?? null)} / ${gb(e.maxEngine ?? null)}`,
                  ],
                  [
                    l("电源", "Power"),
                    (e: RunEnv) =>
                      (e.start.onPower === false ? l("电池", "Battery") : l("插着电", "Plugged in")) +
                      (e.start.lowPower ? l(" · 低电量模式", " · Low Power") : ""),
                  ],
                  [l("先预热模型", "Model Warm-up"), (e: RunEnv) => (e.warmup ? l("是", "Yes") : l("否", "No"))],
                  [l("引擎版本", "Engine Version"), (e: RunEnv) => e.start.engineVersion],
                ] as Array<[string, (e: RunEnv) => string]>
              ).map(([label, show]) => (
                <tr key={label} className="border-b border-line/60 last:border-0">
                  <td className="px-3 py-1.5 text-ink">{label}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-ink2">{a.env ? show(a.env) : l("没记录", "Not recorded")}</td>
                  <td className="px-3 py-1.5 text-right tabular-nums text-ink">{b.env ? show(b.env) : l("没记录", "Not recorded")}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : (
          <p className="m-0 text-[13px] text-ink2">
            {l("这两次都是旧版本跑的，没记下当时的电脑状态。", "Both runs were recorded on an older version without machine stats.")}
          </p>
        )}
      </section>
    </div>
  );
};

const Difference: React.FC<{ a: number | null; b: number | null }> = ({ a, b }) => {
  const { l } = useI18n();
  if (a == null || b == null || a <= 0) return <span className="text-ink2">—</span>;
  const change = (b - a) / a;
  if (Math.abs(change) < NOISE_RATIO) return <span className="text-ink2">{l("差不多", "Similar")}</span>;
  const pct = Math.round(Math.abs(change) * 100);
  return change < 0 ? (
    <span className="font-semibold text-ok">{l("快 {pct}%", "{pct}% faster", { pct })}</span>
  ) : (
    <span className="font-semibold text-warn">{l("慢 {pct}%", "{pct}% slower", { pct })}</span>
  );
};

/** One page large: the result, the same page from the compared run, or the original. */
export const PageLightbox: React.FC<{
  run: BenchRun;
  compared: BenchRun | null;
  index: number;
  view: "result" | "compare" | "original";
  pictures: Map<string, string>;
  originals: Map<string, string>;
  wantPicture: (runId: string, index: number) => void;
  onView: (view: "result" | "compare" | "original") => void;
  onIndex: (index: number) => void;
  onClose: () => void;
  onOpenInSingle?: (page: BenchPage) => void;
}> = ({ run, compared, index, view, pictures, originals, wantPicture, onView, onIndex, onClose, onOpenInSingle }) => {
  const { l } = useI18n();
  const page = run.pages[index];
  const twin = compared?.pages.find((p) => p.pageId === page?.pageId && p.durationMs != null && !p.error) ?? null;
  const viewable = run.pages.filter((p) => p.durationMs != null || p.error).map((p) => p.index);
  const at = viewable.indexOf(index);
  useEffect(() => {
    if (twin && compared) wantPicture(compared.id, twin.index);
  }, [twin, compared, wantPicture]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
      if (e.key === "ArrowRight" && at < viewable.length - 1) onIndex(viewable[at + 1]);
      if (e.key === "ArrowLeft" && at > 0) onIndex(viewable[at - 1]);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [at, viewable, onClose, onIndex]);
  if (!page) return null;
  const url =
    view === "original"
      ? originals.get(page.pageId)
      : view === "compare" && compared && twin
        ? pictures.get(`${compared.id}:${twin.index}`)
        : pictures.get(`${run.id}:${page.index}`);
  const views: Array<{ value: "result" | "compare" | "original"; label: string }> = [
    { value: "result", label: l("第 {n} 次", "Run #{n}", { n: run.number }) },
    ...(compared && twin ? [{ value: "compare" as const, label: l("第 {n} 次", "Run #{n}", { n: compared.number }) }] : []),
    { value: "original", label: l("原图", "Original") },
  ];
  return (
    <div className="fixed inset-0 z-50 flex flex-col bg-black/70 backdrop-blur-xs" onClick={onClose}>
      <div className="flex items-center gap-3 bg-panel px-4 py-2 text-[13px]" onClick={(e) => e.stopPropagation()}>
        <strong className="text-ink">{l("第 {n} 页", "Page {n}", { n: page.pageNumber })}</strong>
        <span className="tabular-nums text-ink2">
          {page.error ? l("失败：{err}", "Failed: {err}", { err: page.error }) : duration(page.durationMs)}
        </span>
        <div className="flex gap-0.5">
          {views.map((v) => (
            <button
              key={v.value}
              type="button"
              onClick={() => onView(v.value)}
              className={`rounded-md px-2 py-0.5 ${view === v.value ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"}`}
            >
              {v.label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex items-center gap-1">
          {onOpenInSingle && (
            <button
              type="button"
              onClick={() => onOpenInSingle(page)}
              className="rounded-md px-2 py-0.5 font-semibold text-main hover:bg-main-soft"
            >
              {l("在单页对比里看", "Inspect in Lab")}
            </button>
          )}
          <button
            type="button"
            aria-label={l("上一页", "Previous page")}
            disabled={at <= 0}
            onClick={() => onIndex(viewable[at - 1])}
            className="rounded p-1 text-ink2 hover:bg-line/60 disabled:opacity-40"
          >
            <Icon icon="carbon:chevron-left" className="h-4 w-4" />
          </button>
          <button
            type="button"
            aria-label={l("下一页", "Next page")}
            disabled={at >= viewable.length - 1}
            onClick={() => onIndex(viewable[at + 1])}
            className="rounded p-1 text-ink2 hover:bg-line/60 disabled:opacity-40"
          >
            <Icon icon="carbon:chevron-right" className="h-4 w-4" />
          </button>
          <button type="button" aria-label={l("关闭", "Close")} onClick={onClose} className="rounded p-1 text-ink2 hover:bg-line/60">
            <Icon icon="carbon:close" className="h-4 w-4" />
          </button>
        </div>
      </div>
      <div className="flex min-h-0 flex-1 items-center justify-center p-4">
        {url ? (
          <img src={url} alt="" className="max-h-full max-w-full object-contain shadow-2xl" onClick={(e) => e.stopPropagation()} />
        ) : (
          <span className="text-[13px] text-white/80">
            {page.error ? l("这一页没有成品", "No result for this page") : l("正在读取…", "Loading…")}
          </span>
        )}
      </div>
    </div>
  );
};
