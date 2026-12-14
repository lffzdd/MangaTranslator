import React, { useEffect, useRef } from "react";
import { STAGES, STAGE_BY_ID, type StageId } from "@/pipeline/stages";
import { SETTING_GROUPS } from "@/screens/settings/schema";
import { PipelineSample } from "./PipelineSample";

interface PipelineGuideProps {
  /** The step to show; the page scrolls to it when it changes. */
  stage: StageId;
  onStageChange: (stage: StageId) => void;
  /** Opens 翻译参数 at this step's settings. */
  onOpenSettings: (group: string) => void;
  /** Switches to 单页试跑 at this step; with the sample page loaded when asked. */
  onTryInLab: (stage: StageId, withSample: boolean) => void;
}

/** 「翻译是怎么做的」: the pipeline as a flow, each step with its models, settings and fixes. */
export const PipelineGuide: React.FC<PipelineGuideProps> = ({ stage, onStageChange, onOpenSettings, onTryInLab }) => {
  const detailRef = useRef<HTMLDivElement>(null);
  const current = STAGE_BY_ID[stage];
  const group = SETTING_GROUPS.find((g) => g.stage === stage);

  useEffect(() => {
    detailRef.current?.scrollTo({ top: 0 });
  }, [stage]);

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-bg">
      {/* The flow */}
      <div className="flex-none border-b border-line bg-panel px-6 py-4">
        <h2 className="m-0 text-[17px] font-bold text-ink">翻译是怎么做的</h2>
        <p className="m-0 mt-1 text-[13px] text-ink2">
          每一页都按这个顺序处理。点一步看它做什么、用什么模型、哪些参数管它。
        </p>
        <ol className="m-0 mt-3 flex list-none flex-wrap items-stretch gap-1 p-0" aria-label="处理步骤">
          {STAGES.map((s, i) => {
            const active = s.id === stage;
            return (
              <li key={s.id} className="flex items-center gap-1">
                {i > 0 && <span className="text-ink2/50">›</span>}
                <button
                  type="button"
                  onClick={() => onStageChange(s.id)}
                  aria-current={active ? "step" : undefined}
                  className={`flex flex-col items-start rounded-lg border px-3 py-1.5 text-left leading-tight ${
                    active
                      ? "border-main bg-main text-on-main"
                      : s.always
                      ? "border-line bg-panel text-ink hover:border-main"
                      : "border-dashed border-line bg-panel text-ink2 hover:border-main"
                  }`}
                  title={s.always ? s.does : `可选 · ${s.does}`}
                >
                  <span className="text-[13px] font-bold">
                    {s.n} {s.name}
                  </span>
                  <span className={`text-[11px] ${active ? "text-on-main/80" : "text-ink2"}`}>{s.short}</span>
                </button>
              </li>
            );
          })}
        </ol>
      </div>

      {/* The step */}
      <div ref={detailRef} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto grid max-w-[1280px] items-start gap-8 lg:grid-cols-[minmax(0,1fr)_minmax(360px,440px)]">
        <div className="flex min-w-0 flex-col gap-5">
          <header className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0">
              <div className="text-[13px] text-ink2">{current.always ? `第 ${current.n} 步` : "可选步骤"}</div>
              <h3 className="m-0 text-xl font-bold text-ink">{current.name}</h3>
              <p className="m-0 mt-1.5 text-[15px] leading-relaxed text-ink">{current.does}</p>
            </div>
            <div className="flex shrink-0 gap-2">
              {current.id !== "prepare" && (
                <button
                  type="button"
                  onClick={() => onTryInLab(current.id, false)}
                  className="h-9 rounded-lg border border-line bg-panel px-3 text-sm text-ink hover:border-main"
                >
                  用自己的图试
                </button>
              )}
              {group && (
                <button
                  type="button"
                  onClick={() => onOpenSettings(group.id)}
                  className="h-9 rounded-lg bg-main px-3 text-sm font-bold text-on-main hover:bg-main/90"
                >
                  调这一步的参数
                </button>
              )}
            </div>
          </header>

          <section className="grid gap-3 sm:grid-cols-2">
            <Card title="产出">{current.output}</Card>
            <Card title="为什么重要">{current.detail}</Card>
          </section>

          {current.models && (
            <section>
              <SectionTitle>可选的{current.models.label}</SectionTitle>
              <div className="overflow-hidden rounded-xl border border-line bg-panel">
                {current.models.options.map((model, i) => (
                  <div key={model.value} className={`flex gap-4 px-4 py-2.5 text-sm ${i > 0 ? "border-t border-sunk" : ""}`}>
                    <span className="w-40 shrink-0 font-bold text-ink">{model.name}</span>
                    <span className="text-ink2">{model.note}</span>
                  </div>
                ))}
              </div>
            </section>
          )}

          {group && (
            <section>
              <SectionTitle>管这一步的参数</SectionTitle>
              <div className="overflow-hidden rounded-xl border border-line bg-panel">
                {group.rows.map((row, i) => (
                  <div key={row.key} className={`flex gap-4 px-4 py-2.5 text-sm ${i > 0 ? "border-t border-sunk" : ""}`}>
                    <span className="w-40 shrink-0 font-bold text-ink">{row.label}</span>
                    <span className="leading-relaxed text-ink2">{row.help ?? row.hint}</span>
                  </div>
                ))}
              </div>
            </section>
          )}
          {!group && current.id === "merge" && (
            <p className="m-0 text-sm text-ink2">这一步没有可调的参数。</p>
          )}

          {current.symptoms.length > 0 && (
            <section>
              <SectionTitle>看到这些，就调这里</SectionTitle>
              <div className="grid gap-2 sm:grid-cols-2">
                {current.symptoms.map((symptom) => (
                  <div key={symptom.see} className="rounded-xl border border-line bg-panel px-4 py-3 text-sm leading-relaxed">
                    <div className="text-ink">{symptom.see}</div>
                    <div className="mt-0.5 text-main">→ {symptom.fix}</div>
                  </div>
                ))}
              </div>
            </section>
          )}

          <nav className="flex justify-between border-t border-line pt-4 text-sm">
            {current.n > 0 ? (
              <button type="button" className="text-main hover:underline" onClick={() => onStageChange(STAGES[current.n - 1].id)}>
                ‹ {STAGES[current.n - 1].n} {STAGES[current.n - 1].name}
              </button>
            ) : (
              <span />
            )}
            {current.n < STAGES.length - 1 && (
              <button type="button" className="text-main hover:underline" onClick={() => onStageChange(STAGES[current.n + 1].id)}>
                {STAGES[current.n + 1].n} {STAGES[current.n + 1].name} ›
              </button>
            )}
          </nav>
        </div>

        <aside className="lg:sticky lg:top-0 lg:max-h-[calc(100vh-230px)] lg:overflow-y-auto lg:pr-1">
          <PipelineSample stage={current.id} onTryInLab={() => onTryInLab(current.id, true)} />
        </aside>
        </div>
      </div>
    </div>
  );
};

const SectionTitle: React.FC<{ children: React.ReactNode }> = ({ children }) => (
  <h4 className="m-0 mb-2 text-[13px] font-bold text-ink2">{children}</h4>
);

const Card: React.FC<{ title: string; children: React.ReactNode }> = ({ title, children }) => (
  <div className="rounded-xl border border-line bg-panel px-4 py-3">
    <div className="text-[13px] font-bold text-ink2">{title}</div>
    <div className="mt-1 text-sm leading-relaxed text-ink">{children}</div>
  </div>
);
