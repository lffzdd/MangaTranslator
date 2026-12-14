import React, { useEffect, useState } from "react";
import type { StageId } from "@/pipeline/stages";
import { DetectionInside, InpaintInside, MaskInside, type DetectionTrace, type InsideFiles } from "./StepInside";

/** What scripts/build_pipeline_sample.py writes to public/pipeline-sample/manifest.json. */
export interface SampleManifest {
  credits: { work: string; author: string; translators: { ja: string; zh: string }; license: string; url: string } | null;
  page: { image: string; width: number; height: number };
  timings: Record<string, number>;
  regions: Array<{ lines: number[][][]; bbox: number[]; sourceText: string; translation: string }>;
  mask: string;
  inpainted: string;
  result: string;
  /** Inside detection and mask refinement, for 「拆开看」. */
  inside?: { db: string; candidates: DetectionTrace; fragments: string; crf: string; dilation: number };
  variants: {
    detect: { options: Array<{ value: number; lines: number[][][] }> };
    mask: { options: Array<{ value: number; mask: string; inpainted: string }> };
    /** The mask as whole boxes (遮罩形状 = 整框). */
    maskFill?: { mask: string; inpainted: string };
    inpaint: { options: Array<{ value: string; inpainted: string }> };
    render: { options: Array<{ value: string; result: string }> };
  };
}

const BASE = `${import.meta.env.BASE_URL ?? "/"}pipeline-sample/`;
const url = (file: string) => `${BASE}${file}`;

let cached: Promise<SampleManifest | null> | null = null;
export function loadSample(): Promise<SampleManifest | null> {
  cached ??= fetch(url("manifest.json"))
    .then((r) => (r.ok ? (r.json() as Promise<SampleManifest>) : null))
    .catch(() => null);
  return cached;
}

/** The sample page as a File, for trying it in 单页试跑. */
export async function sampleFile(): Promise<File> {
  const blob = await (await fetch(url("page.jpg"))).blob();
  return new File([blob], "pepper-carrot-e06p05.jpg", { type: blob.type || "image/jpeg" });
}

const PHASE: Partial<Record<StageId, string>> = {
  prepare: "preprocessing",
  detect: "detection",
  ocr: "ocr",
  merge: "text_merge",
  translate: "translation",
  mask: "mask",
  inpaint: "inpainting",
  render: "rendering",
};

const seconds = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} 秒`);

interface Choice {
  label: string;
  note: string;
}

/** One step of the sample page: the picture with that step's marks, plus its variants. */
export const PipelineSample: React.FC<{ stage: StageId; onTryInLab?: () => void }> = ({ stage, onTryInLab }) => {
  const [sample, setSample] = useState<SampleManifest | null | undefined>(undefined);
  const [choice, setChoice] = useState(0);
  const [hover, setHover] = useState<number | null>(null);
  const [large, setLarge] = useState(false);
  const [inside, setInside] = useState(false);

  useEffect(() => {
    let alive = true;
    void loadSample().then((m) => alive && setSample(m));
    return () => {
      alive = false;
    };
  }, []);

  // Each step opens on its default variant.
  useEffect(() => {
    setChoice(stage === "detect" || stage === "mask" ? 1 : 0);
    setHover(null);
  }, [stage]);

  useEffect(() => {
    if (!large) return;
    const close = (event: KeyboardEvent) => event.key === "Escape" && setLarge(false);
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [large]);

  if (sample === undefined) return <div className="h-64 animate-pulse rounded-xl bg-sunk" />;
  if (sample === null) return null;

  const { page, variants } = sample;
  const canOpen = !!sample.inside && (stage === "detect" || stage === "mask" || stage === "inpaint");
  const showInside = canOpen && inside;
  const insideFiles: InsideFiles | null = sample.inside
    ? {
        pageUrl: url(page.image),
        width: page.width,
        height: page.height,
        dbUrl: url(sample.inside.db),
        candidates: sample.inside.candidates,
        fragmentsUrl: url(sample.inside.fragments),
        crfUrl: url(sample.inside.crf),
        maskOverlayUrl: url(sample.mask),
        lines: sample.regions.flatMap((r) => r.lines),
        inpaintedUrl: url(sample.inpainted),
        dilation: sample.inside.dilation,
      }
    : null;
  let choices: Choice[] = [];
  let image = url(page.image);
  let overlay: string | null = null;
  let lines: number[][][] = [];
  let boxes = false;
  let caption = "";

  switch (stage) {
    case "prepare":
      caption = "这一页清晰、本来就是彩色的，不需要预处理：原图直接进入下一步。";
      break;
    case "detect": {
      choices = variants.detect.options.map((o) => ({
        label: `阈值 ${o.value}`,
        note: `${o.lines.length} 行`,
      }));
      lines = variants.detect.options[choice]?.lines ?? [];
      caption = `找到 ${lines.length} 行字（蓝框）。注意画面上的「パチパチ」拟声词大多没被当成文字：调低阈值能多找到一些，调高会连对话也漏掉。`;
      break;
    }
    case "ocr":
      lines = sample.regions.flatMap((r) => r.lines);
      caption = "每个框里的字被认成了下面的文字。悬停一条，图上对应的框会高亮。";
      break;
    case "merge":
      boxes = true;
      caption = `${sample.regions.flatMap((r) => r.lines).length} 行合成了 ${sample.regions.length} 个区域（橙框），基本是一个气泡一块。`;
      break;
    case "translate":
      boxes = true;
      caption = "每块区域的原文和译文。示例用的是官方中文版的译文，实际会交给你选的翻译服务。";
      break;
    case "mask": {
      choices = variants.mask.options.map((o) => ({
        label: `外扩 ${o.value}`,
        note: o.value === 30 ? "默认" : "",
      }));
      if (variants.maskFill) choices.push({ label: "整框", note: "对比" });
      const fill = !!variants.maskFill && choice === variants.mask.options.length;
      overlay = url(fill ? variants.maskFill!.mask : (variants.mask.options[choice]?.mask ?? sample.mask));
      caption = fill
        ? "「遮罩形状」改成整框：每行字的框整块擦掉，字之间的背景也一起没了，修复模型要补的面积大得多。"
        : "红色部分会被擦掉重画。它贴着字形，不是方框。外扩越大，红色越往外，越不容易留下字的边，但也越容易擦到气泡边框和画面。";
      break;
    }
    case "inpaint": {
      const maskOptions = variants.mask.options;
      choices = [
        { label: "LaMa Large", note: "外扩 30" },
        { label: "不修", note: "只涂白" },
        ...maskOptions.filter((o) => o.value !== 30).map((o) => ({ label: `LaMa · 外扩 ${o.value}`, note: "" })),
        ...(variants.maskFill ? [{ label: "LaMa · 整框遮罩", note: "" }] : []),
      ];
      const pick = [
        variants.inpaint.options[0].inpainted,
        variants.inpaint.options[1].inpainted,
        ...maskOptions.filter((o) => o.value !== 30).map((o) => o.inpainted),
        ...(variants.maskFill ? [variants.maskFill.inpainted] : []),
      ];
      image = url(pick[choice] ?? sample.inpainted);
      caption =
        choice === 1
          ? "「不修」只把遮罩涂白：白块盖到了气泡外的帽子和画面上。"
          : choice === 2
            ? "外扩 0：遮罩只盖住笔画，字的边缘可能留下灰点。"
            : choice === 3
              ? "外扩 60：擦得太多，有的气泡边框也被当成要擦的部分，补成了背景。"
              : choice === 4
                ? "整框遮罩：每行字的框整块重画。白底气泡里看不出差别，压在画面上的字周围会补出一块块糊的方形。"
                : "LaMa 把遮罩里的内容重画成背景：气泡变干净，气泡外的画面也补得自然。";
      break;
    }
    case "render": {
      choices = [
        { label: "原图", note: "" },
        ...variants.render.options.map((o) => ({
          label: o.value === "auto" ? "成品 · 自动方向" : "成品 · 全部竖排",
          note: "",
        })),
      ];
      image = choice === 0 ? url(page.image) : url(variants.render.options[choice - 1]?.result ?? sample.result);
      caption =
        choice === 2
          ? "强制竖排：宽气泡里的竖排挤成一团，这时应该用「自动」或横排。"
          : choice === 1
            ? "自动方向：中文在这些宽气泡里都排成了横排。"
            : "翻译前的原图，切换看看成品。";
      break;
    }
  }

  const timing = PHASE[stage] ? sample.timings[PHASE[stage]!] : undefined;
  const figure = (big: boolean) => (
    <div className={`relative overflow-hidden rounded-lg border border-line bg-panel ${big ? "" : "cursor-zoom-in"}`}>
      <img
        src={image}
        alt={`示例页 · ${stage}`}
        width={page.width}
        height={page.height}
        className={`block select-none ${big ? "max-h-[92vh] w-auto" : "h-auto w-full"}`}
      />
      {overlay && <img src={overlay} alt="" className="pointer-events-none absolute inset-0 h-full w-full" />}
      {(lines.length > 0 || boxes) && (
        <svg viewBox={`0 0 ${page.width} ${page.height}`} className="pointer-events-none absolute inset-0 h-full w-full" aria-hidden>
          {lines.map((line, i) => (
            <polygon
              key={i}
              points={line.map((p) => p.join(",")).join(" ")}
              fill={
                hover !== null && sample.regions[hover]?.lines.some((l) => l === line) ? "rgba(59,91,219,0.35)" : "rgba(59,91,219,0.08)"
              }
              stroke="#3b5bdb"
              strokeWidth={1.5}
              vectorEffect="non-scaling-stroke"
            />
          ))}
          {boxes &&
            sample.regions.map((region, i) => (
              <g key={i}>
                <rect
                  x={region.bbox[0]}
                  y={region.bbox[1]}
                  width={region.bbox[2]}
                  height={region.bbox[3]}
                  fill={hover === i ? "rgba(217,72,15,0.25)" : "rgba(217,72,15,0.06)"}
                  stroke="#d9480f"
                  strokeWidth={2}
                  vectorEffect="non-scaling-stroke"
                />
                <text
                  x={region.bbox[0] + 3}
                  y={region.bbox[1] + 18}
                  fontSize={18}
                  fontWeight="bold"
                  fill="#d9480f"
                  stroke="white"
                  strokeWidth={3}
                  paintOrder="stroke"
                >
                  {i + 1}
                </text>
              </g>
            ))}
        </svg>
      )}
    </div>
  );

  return (
    <div className="flex flex-col gap-2.5">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[13px] font-bold text-ink2">示例页{timing !== undefined ? ` · 这一步用了 ${seconds(timing)}` : ""}</span>
        {onTryInLab && stage !== "prepare" && (
          <button type="button" onClick={onTryInLab} className="text-[13px] text-main hover:underline">
            用这页去实验室调参数 ›
          </button>
        )}
      </div>

      {canOpen && (
        <div className="flex gap-1 self-start rounded-lg bg-sunk p-0.5 text-[13px]" role="radiogroup" aria-label="看什么">
          {[
            { on: false, label: "结果对比" },
            { on: true, label: "拆开看这一步" },
          ].map((tab) => (
            <button
              key={tab.label}
              type="button"
              role="radio"
              aria-checked={inside === tab.on}
              onClick={() => setInside(tab.on)}
              className={`rounded-md px-2.5 py-0.5 ${inside === tab.on ? "bg-panel font-bold text-ink shadow-sm" : "text-ink2 hover:text-ink"}`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      )}

      {showInside && insideFiles ? (
        stage === "detect" ? (
          <DetectionInside files={insideFiles} />
        ) : stage === "mask" ? (
          <MaskInside files={insideFiles} />
        ) : (
          <InpaintInside files={insideFiles} />
        )
      ) : (
        <>
          {choices.length > 0 && (
            <div className="flex flex-wrap gap-1" role="radiogroup" aria-label="对比">
              {choices.map((c, i) => (
                <button
                  key={c.label}
                  type="button"
                  role="radio"
                  aria-checked={i === choice}
                  onClick={() => setChoice(i)}
                  className={`rounded-lg border px-2.5 py-1 text-[13px] ${
                    i === choice ? "border-main bg-main text-on-main" : "border-line bg-panel text-ink hover:border-main"
                  }`}
                >
                  {c.label}
                  {c.note && <span className={`ml-1 text-[11px] ${i === choice ? "text-on-main/80" : "text-ink2"}`}>{c.note}</span>}
                </button>
              ))}
            </div>
          )}

          <button type="button" onClick={() => setLarge(true)} className="block text-left" title="点击放大">
            {figure(false)}
          </button>
          <p className="m-0 text-[13px] leading-relaxed text-ink">{caption}</p>
        </>
      )}

      {(stage === "ocr" || stage === "translate") && (
        <ol className="m-0 flex list-none flex-col gap-1 p-0 text-[13px]">
          {sample.regions.map((region, i) => (
            <li
              key={i}
              onMouseEnter={() => setHover(i)}
              onMouseLeave={() => setHover(null)}
              className={`select-text rounded-md px-2 py-1 ${hover === i ? "bg-sunk" : ""}`}
            >
              <span className="mr-1.5 font-bold text-ink2">{i + 1}</span>
              <span className="text-ink">{region.sourceText}</span>
              {stage === "translate" && <span className="block pl-4 text-main">{region.translation}</span>}
            </li>
          ))}
        </ol>
      )}

      {sample.credits && (
        <p className="m-0 text-[11px] leading-relaxed text-ink2">
          示例：{sample.credits.work}，作者 {sample.credits.author}，日文翻译 {sample.credits.translators.ja}，中文翻译{" "}
          {sample.credits.translators.zh}，{sample.credits.license}，{sample.credits.url}
        </p>
      )}

      {large && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4"
          onClick={() => setLarge(false)}
          role="dialog"
          aria-label="示例页放大"
        >
          {figure(true)}
        </div>
      )}
    </div>
  );
};
