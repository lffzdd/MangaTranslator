import React, { useEffect, useRef, useState } from "react";
import { getStage, stageTitle, type StageId } from "@/pipeline/stages";
import { DetectionInside, InpaintInside, MaskInside, type DetectionTrace, type InsideFiles } from "./StepInside";
import { useI18n } from "@/i18n";

/** What a trial kept from each step, fetched before the trial page is removed. */
export interface TrialSteps {
  /** Size of the image the engine worked on; region coordinates are in it. */
  canvas: { width: number; height: number } | null;
  regions: Array<{
    id: string;
    lines: number[][][];
    bbox: number[];
    sourceText: string;
    translation: string;
    direction: string;
  }>;
  /** The mask as a red, see-through overlay; null when the engine did not keep it. */
  maskOverlayUrl: string | null;
  /** The page after inpainting, before text is drawn. */
  baseUrl: string | null;
  /** The page after colorizing/upscaling; null when no preprocessing ran. */
  preparedUrl?: string | null;
  /** Inside detection and mask refinement (see StepInside); absent for older trials. */
  dbUrl?: string | null;
  candidates?: DetectionTrace | null;
  fragmentsUrl?: string | null;
  crfUrl?: string | null;
  /** The detector's text pixels, grey by how sure it is (white = surely text). */
  textmapUrl?: string | null;
  maskMethod?: string;
  dilation?: number;
}

/**
 * How a trial is being looked at. It belongs to the person, not the trial:
 * the lab keeps it while switching trials, so a new trial opens where the
 * last one was being looked at.
 */
export interface StepView {
  stage: StageId;
  /** 拆开看这一步 instead of the step's result. */
  inside: boolean;
  /** Step 1's result: its text boxes, or its text pixels. */
  detectView: "boxes" | "pixels";
  /** The sub-step open in 拆开看, per step. */
  sub: Partial<Record<StageId, number>>;
}

export const DEFAULT_STEP_VIEW: StepView = { stage: "detect", inside: false, detectView: "boxes", sub: {} };

interface StepViewerProps {
  sourceUrl: string;
  resultUrl: string;
  steps: TrialSteps | null;
  phaseBreakdown: Record<string, number>;
  onExplain?: (stage: StageId) => void;
  /** Called when the user picks a step, so the settings can follow. */
  onStepChange?: (stage: StageId) => void;
  /** For a rerun: the steps before this one were reused from an earlier trial. */
  reusedBefore?: StageId;
  /** The trial stopped after this step: the later ones did not run. */
  stoppedAfter?: StageId;
  /** How it is looked at; kept by the caller across trials. */
  view?: StepView;
  onViewChange?: (view: StepView) => void;
}

const PREPARE_STEP = { stage: "prepare" as StageId, phase: "preprocessing" };
const VIEW_STEPS: Array<{ stage: StageId; phase: string }> = [
  { stage: "detect", phase: "detection" },
  { stage: "ocr", phase: "ocr" },
  { stage: "merge", phase: "text_merge" },
  { stage: "translate", phase: "translation" },
  { stage: "mask", phase: "mask" },
  { stage: "inpaint", phase: "inpainting" },
  { stage: "render", phase: "rendering" },
];

/** One trial, step by step: what each step found or produced on this page. */
export const StepViewer: React.FC<StepViewerProps> = ({
  sourceUrl,
  resultUrl,
  steps,
  phaseBreakdown,
  onExplain,
  onStepChange,
  reusedBefore,
  stoppedAfter,
  view: viewProp,
  onViewChange,
}) => {
  const { l, locale } = useI18n();
  const seconds = (ms: number | undefined) =>
    ms === undefined ? "" : ms < 1000 ? `${ms} ms` : l("{s} 秒", "{s}s", { s: (ms / 1000).toFixed(1) });
  const directionLabel = (dir: string) => {
    switch (dir) {
      case "h":
        return l("横排", "Horizontal");
      case "hr":
        return l("横排（右起）", "Horizontal (RTL)");
      case "v":
      case "vr":
        return l("竖排", "Vertical");
      case "auto":
        return l("自动", "Auto");
      default:
        return dir;
    }
  };
  const viewSteps = steps?.preparedUrl ? [PREPARE_STEP, ...VIEW_STEPS] : VIEW_STEPS;
  const [ownView, setOwnView] = useState<StepView>(DEFAULT_STEP_VIEW);
  const view = viewProp ?? ownView;
  const setView = onViewChange ?? setOwnView;
  // The key handler is registered once; it reads the latest through refs.
  const latest = useRef({ view, setView, viewSteps, onStepChange });
  latest.current = { view, setView, viewSteps, onStepChange };
  const found = viewSteps.findIndex((v) => v.stage === view.stage);
  const at = found >= 0 ? found : 0;
  const pick = (next: number | ((i: number) => number)) => {
    const { view, setView, viewSteps, onStepChange } = latest.current;
    const index = viewSteps.findIndex((v) => v.stage === view.stage);
    const target = typeof next === "function" ? next(index >= 0 ? index : 0) : next;
    const stage = viewSteps[target].stage;
    if (stage === view.stage) return;
    setView({ ...view, stage });
    // Only when picked: opening a trial should not move the settings column.
    onStepChange?.(stage);
  };
  const [hover, setHover] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const inside = view.inside;
  const setInside = (on: boolean) => setView({ ...view, inside: on });
  const detectView = view.detectView;
  const setDetectView = (next: "boxes" | "pixels") => setView({ ...view, detectView: next });
  const sub = view.sub[view.stage];
  const setSub = (index: number) => setView({ ...view, sub: { ...view.sub, [view.stage]: index } });
  const ranUpTo = stoppedAfter ? viewSteps.findIndex((v) => v.stage === stoppedAfter) : viewSteps.length - 1;
  const current = viewSteps[Math.min(at, viewSteps.length - 1)];
  const stage = getStage(current.stage, locale);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // The lab stays mounted while another section is shown.
      if (!rootRef.current?.offsetParent) return;
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [role=listbox]")) return;
      if (event.key === "ArrowRight") pick((i) => Math.min(latest.current.viewSteps.length - 1, i + 1));
      if (event.key === "ArrowLeft") pick((i) => Math.max(0, i - 1));
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const regions = steps?.regions ?? [];
  const lineCount = regions.reduce((n, region) => n + region.lines.length, 0);
  const reusedIndex = reusedBefore ? viewSteps.findIndex((v) => v.stage === reusedBefore) : -1;
  const notRun = at > ranUpTo;
  const pixels = current.stage === "detect" && detectView === "pixels" && !!steps?.textmapUrl;
  const image = notRun
    ? null
    : pixels
      ? steps!.textmapUrl!
      : current.stage === "render"
        ? resultUrl
        : current.stage === "inpaint"
          ? (steps?.baseUrl ?? null)
          : (steps?.preparedUrl ?? sourceUrl);
  const canvas = steps?.canvas;
  const showLines = current.stage === "detect" || current.stage === "ocr";
  const showBoxes = current.stage === "merge" || current.stage === "translate";
  const canOpen = !!steps && !notRun && (current.stage === "detect" || current.stage === "mask" || current.stage === "inpaint");
  const insideFiles: InsideFiles | null = steps
    ? {
        pageUrl: steps.preparedUrl ?? sourceUrl,
        width: steps.candidates?.width ?? canvas?.width ?? 0,
        height: steps.candidates?.height ?? canvas?.height ?? 0,
        dbUrl: steps.dbUrl,
        candidates: steps.candidates,
        fragmentsUrl: steps.fragmentsUrl,
        crfUrl: steps.crfUrl,
        textmapUrl: steps.textmapUrl,
        maskOverlayUrl: steps.maskOverlayUrl,
        lines: regions.flatMap((region) => region.lines),
        inpaintedUrl: steps.baseUrl,
        dilation: steps.dilation,
        maskMethod: steps.maskMethod,
      }
    : null;

  return (
    <div ref={rootRef} className="flex h-full min-h-0 w-full flex-1 flex-col gap-3 self-stretch">
      {/* The steps, read as one flow from 1 to 7: the one on view opens the panel below. */}
      <div className="flex flex-none items-stretch" role="tablist" aria-label={l("处理步骤", "Pipeline steps")}>
        {viewSteps.map((step, i) => {
          const s = getStage(step.stage, locale);
          const active = i === at;
          const skipped = i > ranUpTo;
          const reused = !skipped && reusedIndex > i;
          const last = i === viewSteps.length - 1;
          return (
            <button
              key={step.stage}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => pick(i)}
              title={l("{does}（← → 切换）", "{does} (← → to switch)", { does: s.does })}
              className={`group relative flex min-w-0 flex-1 flex-col gap-1 rounded-t-lg px-2 pb-2 pt-1.5 text-left ${
                active ? "" : "hover:bg-line/60"
              }`}
            >
              <span className="flex w-full items-center">
                <span
                  className={`flex h-5 w-5 flex-none items-center justify-center rounded-full text-[11px] font-bold tabular-nums ${
                    active
                      ? "bg-main text-on-main"
                      : skipped
                        ? "border border-dashed border-ink2/60 text-ink2"
                        : reused
                          ? "bg-line text-ink2"
                          : "bg-main-soft text-main"
                  }`}
                >
                  {s.n}
                </span>
                {!last && (
                  <span className={`mx-1.5 h-px flex-1 ${skipped || i + 1 > ranUpTo ? "border-t border-dashed border-line" : "bg-line"}`} />
                )}
              </span>
              <span className={`truncate text-[12.5px] font-bold ${active ? "text-main" : skipped ? "text-ink2" : "text-ink"}`}>
                {s.name}
              </span>
              <span className="truncate text-[11px] tabular-nums text-ink2">
                {skipped ? l("没跑到", "Not run") : reused ? l("沿用", "Reused") : seconds(phaseBreakdown[step.phase]) || s.short}
              </span>
              {active && <span className="absolute inset-x-2 -bottom-px h-0.5 rounded-full bg-main" />}
            </button>
          );
        })}
      </div>

      {/* The step's panel: how to look at it, then the picture and what it means. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl rounded-tl-none border border-line">
        <div className="flex min-h-[40px] flex-none flex-wrap items-center gap-2 border-b border-line bg-panel px-3 py-1.5">
          {canOpen ? (
            <>
              <ViewTabs
                label={l("看什么", "View mode")}
                value={inside ? "inside" : "result"}
                onChange={(value) => setInside(value === "inside")}
                options={[
                  { value: "result", label: l("这一步的结果", "Step Result") },
                  { value: "inside", label: l("拆开看这一步", "Inspect Inside") },
                ]}
              />
              {current.stage === "detect" && !inside && steps?.textmapUrl && (
                <>
                  <span className="h-4 w-px bg-line" aria-hidden />
                  <ViewTabs
                    label={l("第 1 步的两份输出", "Step 1 outputs")}
                    value={detectView}
                    onChange={setDetectView}
                    options={[
                      { value: "boxes", label: l("文字框", "Text Boxes") },
                      { value: "pixels", label: l("文字像素", "Text Pixels") },
                    ]}
                  />
                </>
              )}
            </>
          ) : (
            <span className="text-[12.5px] text-ink2">
              {notRun ? l("这一版没跑到这一步", "This version stopped before this step") : l("这一步的结果", "Step Result")}
            </span>
          )}
        </div>
        <div className="flex min-h-0 flex-1">
          {/* Picture with this step's marks */}
          <div className="flex min-w-0 flex-1 flex-col items-center gap-2 overflow-y-auto p-3">
            {canOpen && inside && insideFiles && insideFiles.width > 0 ? (
              <div className="w-full max-w-[900px]">
                {current.stage === "detect" ? (
                  <DetectionInside files={insideFiles} big sub={sub} onSub={setSub} />
                ) : current.stage === "mask" ? (
                  <MaskInside files={insideFiles} big sub={sub} onSub={setSub} />
                ) : (
                  <InpaintInside files={insideFiles} big sub={sub} onSub={setSub} />
                )}
              </div>
            ) : (
              <div className="flex min-h-0 w-full flex-1 items-start justify-center overflow-hidden">
                {image ? (
                  <FitFrame src={image} alt={stage.name}>
                    {current.stage === "mask" && steps?.maskOverlayUrl && (
                      <img src={steps.maskOverlayUrl} alt="" className="pointer-events-none absolute inset-0 h-full w-full" />
                    )}
                    {canvas && (showLines || showBoxes) && (
                      <svg
                        viewBox={`0 0 ${canvas.width} ${canvas.height}`}
                        preserveAspectRatio="none"
                        className="pointer-events-none absolute inset-0 h-full w-full"
                        aria-hidden
                      >
                        {regions.map((region, index) =>
                          showLines ? (
                            region.lines.map((line, j) => (
                              <polygon
                                key={`${region.id}-${j}`}
                                points={line.map((p) => p.join(",")).join(" ")}
                                fill={hover === region.id ? "rgba(59,91,219,0.25)" : "rgba(59,91,219,0.08)"}
                                stroke="#3b5bdb"
                                strokeWidth={Math.max(1.5, canvas.width / 500)}
                                vectorEffect="non-scaling-stroke"
                              />
                            ))
                          ) : (
                            <g key={region.id}>
                              <rect
                                x={region.bbox[0]}
                                y={region.bbox[1]}
                                width={region.bbox[2]}
                                height={region.bbox[3]}
                                fill={hover === region.id ? "rgba(217,72,15,0.22)" : "rgba(217,72,15,0.06)"}
                                stroke="#d9480f"
                                strokeWidth={2}
                                vectorEffect="non-scaling-stroke"
                              />
                              <text
                                x={region.bbox[0] + 4}
                                y={region.bbox[1] + Math.max(16, canvas.width / 45)}
                                fontSize={Math.max(14, canvas.width / 45)}
                                fontWeight="bold"
                                fill="#d9480f"
                                stroke="white"
                                strokeWidth={3}
                                paintOrder="stroke"
                              >
                                {index + 1}
                              </text>
                            </g>
                          ),
                        )}
                      </svg>
                    )}
                  </FitFrame>
                ) : (
                  <p className="max-w-sm text-center text-[13px] text-ink2">
                    {notRun
                      ? l(
                          "这次试跑停在了前面，这一步还没跑。在左侧点「接着跑」就能看到。",
                          "This trial stopped earlier, so this step has not run yet. Click \"Continue\" on the left to run it.",
                        )
                      : l(
                          "这次试跑没有留下这一步的图。用新版引擎再试跑一次就能看到。",
                          "This trial did not save an image for this step. Rerun with a newer engine to view it.",
                        )}
                  </p>
                )}
              </div>
            )}
          </div>

          {/* What this step is, and what it did on this page */}
          <aside className="flex w-64 flex-none flex-col gap-3 overflow-y-auto border-l border-line bg-panel p-4 text-[13px] leading-relaxed">
            <div>
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="m-0 text-[15px] font-bold text-ink">{stageTitle(stage, locale)}</h3>
                {onExplain && (
                  <button type="button" onClick={() => onExplain(stage.id)} className="shrink-0 text-main hover:underline">
                    {l("详细说明 ›", "Guide ›")}
                  </button>
                )}
              </div>
              <p className="m-0 mt-1 text-ink">{stage.does}</p>
              <p className="m-0 mt-1 text-ink2">{l("产出：{output}", "Output: {output}", { output: stage.output })}</p>
            </div>

            <div className="rounded-lg bg-sunk p-3">
              <div className="mb-1.5 font-bold text-ink">{l("这一页", "This Page")}</div>
              {!steps ? (
                <span className="text-ink2">{l("没有拿到这一步的数据。", "No step data captured.")}</span>
              ) : current.stage === "prepare" ? (
                <span>
                  {l(
                    "上色或放大后的页面。后面每一步都在这张图上做，框的位置也以它为准。",
                    "Colorized or upscaled image. Every subsequent step and coordinate uses this image.",
                  )}
                </span>
              ) : notRun ? (
                <span className="text-ink2">{l("这一步还没跑。", "This step has not run yet.")}</span>
              ) : current.stage === "detect" ? (
                <span>
                  {pixels
                    ? l(
                        "检测模型的另一份输出：每个像素是不是字，越白越确定。第 5 步「遮罩细化」从这里出发，决定擦掉哪些像素。",
                        "The detector's second output: per-pixel text confidence (whiter = more confident). Step 5 (Mask Refinement) uses this to choose which pixels to erase.",
                      )
                    : l(
                        "找到 {n} 行字（蓝框）。漏掉的字后面不会被翻译和擦除。",
                        "Detected {n} text lines (blue boxes). Missed text won't be translated or erased.",
                        { n: lineCount },
                      )}
                </span>
              ) : current.stage === "ocr" ? (
                <RegionList regions={regions} hover={hover} onHover={setHover} show="source" />
              ) : current.stage === "merge" ? (
                <span>
                  {l(
                    "{lines} 行合成了 {regions} 个区域（橙框，按编号）。一个气泡应该对应一个区域。",
                    "{lines} lines merged into {regions} numbered regions (orange boxes). Ideally, each speech bubble is one region.",
                    { lines: lineCount, regions: regions.length },
                  )}
                </span>
              ) : current.stage === "translate" ? (
                <RegionList regions={regions} hover={hover} onHover={setHover} show="both" />
              ) : current.stage === "mask" ? (
                <span>
                  {steps.maskOverlayUrl
                    ? l(
                        "红色部分会被擦掉重画。红色盖不住字的边缘，说明遮罩偏小；盖到了线稿，说明偏大。",
                        "Red areas will be erased and redrawn. Leftover edges mean the mask is too tight; covering line art means it's too wide.",
                      )
                    : l("这次试跑没有留下遮罩图。", "This trial did not save a mask image.")}
                </span>
              ) : current.stage === "inpaint" ? (
                <span>
                  {l(
                    "擦掉原文后的画面。看看网点、画面上的字有没有补干净。",
                    "Page with source text erased. Check whether screentones and artwork were restored cleanly.",
                  )}
                </span>
              ) : (
                <div className="flex flex-col gap-1">
                  {regions.map((region, i) => (
                    <span key={region.id}>
                      {i + 1}. {directionLabel(region.direction)}
                    </span>
                  ))}
                  {regions.length === 0 && <span className="text-ink2">{l("这一页没有排入文字。", "No text was typeset on this page.")}</span>}
                </div>
              )}
            </div>

            {stage.symptoms.length > 0 && (
              <details className="group">
                <summary className="mb-1.5 flex cursor-pointer list-none items-center gap-1 font-bold text-ink [&::-webkit-details-marker]:hidden">
                  <span className="text-[10px] text-ink2 transition-transform group-open:rotate-90">▶</span>
                  {l("看到这些，就调这里", "Troubleshooting")}
                </summary>
                <ul className="m-0 flex list-none flex-col gap-2 p-0">
                  {stage.symptoms.map((symptom) => (
                    <li key={symptom.see}>
                      <span className="text-ink">{symptom.see}</span>
                      <span className="block text-ink2">→ {symptom.fix}</span>
                    </li>
                  ))}
                </ul>
              </details>
            )}
          </aside>
        </div>
      </div>
    </div>
  );
};

/** Light text tabs for the options of the step on view. */
function ViewTabs<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <div className="flex flex-none gap-0.5 text-[12.5px]" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={`whitespace-nowrap rounded-md px-2 py-0.5 ${
            value === option.value ? "bg-main-soft font-bold text-main" : "text-ink2 hover:bg-line/60 hover:text-ink"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** A row of mutually exclusive choices, styled like the lab's 查看方式. */
export function Segmented<T extends string>({
  label,
  value,
  onChange,
  options,
}: {
  label: string;
  value: T;
  onChange: (value: T) => void;
  options: Array<{ value: T; label: string }>;
}) {
  return (
    <div className="flex flex-none rounded-lg border border-line/80 bg-sunk p-0.5 text-[13px]" role="radiogroup" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={value === option.value}
          onClick={() => onChange(option.value)}
          className={`whitespace-nowrap rounded-md px-2.5 py-1 font-medium transition ${
            value === option.value ? "bg-panel text-main shadow-xs" : "text-ink2 hover:text-ink"
          }`}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/**
 * A picture scaled to fit its container whole, with overlays laid over it at
 * exactly its size. Overlays use the picture's own pixel space, so they line
 * up however the picture is scaled.
 */
const FitFrame: React.FC<{ src: string; alt: string; children?: React.ReactNode }> = ({ src, alt, children }) => {
  const box = useRef<HTMLDivElement>(null);
  const [room, setRoom] = useState<{ w: number; h: number } | null>(null);
  const [natural, setNatural] = useState<{ w: number; h: number } | null>(null);
  useEffect(() => {
    const element = box.current;
    if (!element) return;
    const observer = new ResizeObserver(([entry]) => setRoom({ w: entry.contentRect.width, h: entry.contentRect.height }));
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  const scale = room && natural ? Math.min(room.w / natural.w, room.h / natural.h, 1) : 0;
  return (
    <div ref={box} className="flex h-full w-full items-start justify-center">
      <div
        className="relative flex-none overflow-hidden rounded-lg border border-line bg-panel shadow-lg"
        style={natural && scale ? { width: natural.w * scale, height: natural.h * scale } : { visibility: "hidden" }}
      >
        <img
          src={src}
          alt={alt}
          onLoad={(event) => setNatural({ w: event.currentTarget.naturalWidth, h: event.currentTarget.naturalHeight })}
          className="block h-full w-full select-none"
        />
        {children}
      </div>
    </div>
  );
};

const RegionList: React.FC<{
  regions: TrialSteps["regions"];
  hover: string | null;
  onHover: (id: string | null) => void;
  show: "source" | "both";
}> = ({ regions, hover, onHover, show }) => {
  const { l } = useI18n();
  if (regions.length === 0) return <span className="text-ink2">{l("这一页没有认出文字。", "No text recognized on this page.")}</span>;
  return (
    <ol className="m-0 flex list-none flex-col gap-1.5 p-0">
      {regions.map((region, i) => (
        <li
          key={region.id}
          onMouseEnter={() => onHover(region.id)}
          onMouseLeave={() => onHover(null)}
          className={`select-text rounded-md px-1.5 py-1 ${hover === region.id ? "bg-panel" : ""}`}
        >
          <span className="mr-1 font-bold text-ink2">{i + 1}</span>
          <span className="text-ink">{region.sourceText || l("（空）", "(Empty)")}</span>
          {show === "both" && <span className="block pl-3.5 text-main">{region.translation || l("（无译文）", "(No translation)")}</span>}
        </li>
      ))}
    </ol>
  );
};

/** Turns a black-and-white mask PNG into a red, half see-through overlay. */
export async function maskToOverlay(blob: Blob): Promise<string> {
  const bitmap = await createImageBitmap(blob);
  const canvas = document.createElement("canvas");
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const context = canvas.getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  const data = context.getImageData(0, 0, canvas.width, canvas.height);
  for (let i = 0; i < data.data.length; i += 4) {
    const on = data.data[i] > 127;
    data.data[i] = 230;
    data.data[i + 1] = 40;
    data.data[i + 2] = 40;
    data.data[i + 3] = on ? 140 : 0;
  }
  context.putImageData(data, 0, 0);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return URL.createObjectURL(out!);
}

/** A page picture with an overlay painted on it, as one picture (for side-by-side compares). */
export async function composite(baseUrl: string, overlayUrl: string): Promise<string> {
  const load = (url: string) =>
    new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = url;
    });
  const [base, overlay] = await Promise.all([load(baseUrl), load(overlayUrl)]);
  const canvas = document.createElement("canvas");
  canvas.width = base.naturalWidth;
  canvas.height = base.naturalHeight;
  const context = canvas.getContext("2d")!;
  context.drawImage(base, 0, 0);
  context.drawImage(overlay, 0, 0, canvas.width, canvas.height);
  const out = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
  return URL.createObjectURL(out!);
}
