import React, { useEffect, useRef, useState } from "react";
import { useI18n } from "@/i18n";

/**
 * 「拆开看」: what happens inside text detection, mask refinement and
 * inpainting, drawn from the files a lab trial keeps (or the sample page's).
 * Grey maps are coloured here, in a canvas, so the threshold can be dragged.
 */

/** The engine's `candidates` step file: every region detection considered. */
export interface DetectionTrace {
  width: number;
  height: number;
  textThreshold: number;
  boxThreshold: number;
  unclipRatio: number;
  candidates: Array<{
    contour: number[][];
    rect: number[][];
    score: number;
    /** The final text-line box; absent when the region was dropped. */
    box?: number[][];
    dropped?: "score" | "small";
  }>;
}

export interface InsideFiles {
  /** The page the engine worked on; every map below has its size. */
  pageUrl: string;
  width: number;
  height: number;
  dbUrl?: string | null;
  candidates?: DetectionTrace | null;
  /** 255 = text pixel kept for a text line, 128 = dropped. */
  fragmentsUrl?: string | null;
  /** Kept pixels after snapping to the strokes. */
  crfUrl?: string | null;
  /** The detector's text pixels, grey by how sure it is. */
  textmapUrl?: string | null;
  /** The final mask as a see-through overlay (its alpha is the mask). */
  maskOverlayUrl?: string | null;
  /** The text lines mask refinement matched pixels against. */
  lines?: number[][][];
  inpaintedUrl?: string | null;
  /** 遮罩外扩 of this run. */
  dilation?: number;
  /** "fill" when the mask was whole boxes, so there are no pixel steps. */
  maskMethod?: string;
}

const BLUE: [number, number, number] = [59, 91, 219];
const ORANGE: [number, number, number] = [232, 89, 12];
const SKY: [number, number, number] = [77, 171, 247];

/** A short inferno-like ramp: black → purple → orange → pale yellow. */
const HEAT = (() => {
  const stops: Array<[number, [number, number, number]]> = [
    [0, [0, 0, 4]],
    [0.25, [87, 16, 110]],
    [0.5, [188, 55, 84]],
    [0.75, [249, 142, 9]],
    [1, [252, 255, 164]],
  ];
  const lut = new Uint8ClampedArray(256 * 3);
  for (let v = 0; v < 256; v++) {
    const t = v / 255;
    const i = Math.min(stops.length - 2, Math.floor(t * (stops.length - 1)));
    const [t0, c0] = stops[i];
    const [t1, c1] = stops[i + 1];
    const f = (t - t0) / (t1 - t0);
    for (let k = 0; k < 3; k++) lut[v * 3 + k] = c0[k] + (c1[k] - c0[k]) * f;
  }
  return lut;
})();

function loadImage(url: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve(image);
    image.onerror = () => reject(new Error(`could not load ${url}`));
    image.src = url;
  });
}

/** Pixels of an image drawn at width × height. */
function pixels(image: HTMLImageElement, width: number, height: number): Uint8ClampedArray {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  context.drawImage(image, 0, 0, width, height);
  return context.getImageData(0, 0, width, height).data;
}

type Painter = (out: Uint8ClampedArray, maps: Uint8ClampedArray[], width: number, height: number) => void;

/** A canvas that paints from the given images, at the page's size. */
const MapCanvas: React.FC<{
  width: number;
  height: number;
  sources: [string] | [string, string];
  paint: Painter;
  /** Repaints when this changes (the painter is a new function every render). */
  version?: string | number;
  big?: boolean;
  children?: React.ReactNode;
}> = ({ width, height, sources, paint, version, big, children }) => {
  const { l } = useI18n();
  const ref = useRef<HTMLCanvasElement>(null);
  const [maps, setMaps] = useState<Uint8ClampedArray[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [primary, overlay] = sources;
  const painter = useRef(paint);
  useEffect(() => {
    painter.current = paint;
  }, [paint]);

  useEffect(() => {
    let alive = true;
    setMaps(null);
    setFailed(false);
    Promise.all((overlay === undefined ? [primary] : [primary, overlay]).map(loadImage))
      .then((images) => alive && setMaps(images.map((image) => pixels(image, width, height))))
      .catch(() => alive && setFailed(true));
    return () => {
      alive = false;
    };
  }, [primary, overlay, width, height]);

  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !maps) return;
    const context = canvas.getContext("2d")!;
    const image = context.createImageData(width, height);
    painter.current(image.data, maps, width, height);
    context.putImageData(image, 0, 0);
  }, [maps, version, width, height]);

  if (failed) return <p className="m-0 p-6 text-center text-[13px] text-ink2">{l("图没能加载出来。", "Failed to load image.")}</p>;
  // The frame shrinks to the canvas, so overlays drawn over it line up with it.
  return (
    <div className="relative mx-auto w-fit max-w-full">
      <canvas
        ref={ref}
        width={width}
        height={height}
        className={`block ${big ? "max-h-[calc(100vh-360px)] w-auto max-w-full" : "h-auto w-full"} ${maps ? "" : "animate-pulse bg-sunk"}`}
      />
      {children && (
        <svg
          viewBox={`0 0 ${width} ${height}`}
          preserveAspectRatio="none"
          className="pointer-events-none absolute inset-0 h-full w-full"
          aria-hidden
        >
          {children}
        </svg>
      )}
    </div>
  );
};

const points = (ps: number[][]) => ps.map((p) => p.join(",")).join(" ");

/** page × keep + colour × (1 − keep) */
function mix(out: Uint8ClampedArray, i: number, page: Uint8ClampedArray, keep: number, color: readonly number[]) {
  out[i] = page[i] * keep + color[0] * (1 - keep);
  out[i + 1] = page[i + 1] * keep + color[1] * (1 - keep);
  out[i + 2] = page[i + 2] * keep + color[2] * (1 - keep);
  out[i + 3] = 255;
}

interface SubStep {
  label: string;
  view: React.ReactNode;
  caption: React.ReactNode;
}

/** Sub-step chips, the picture and its caption. */
const SubSteps: React.FC<{ steps: SubStep[]; initial?: number; at?: number; onAt?: (index: number) => void }> = ({
  steps,
  initial = 0,
  at: atProp,
  onAt,
}) => {
  const { l } = useI18n();
  const [ownAt, setOwnAt] = useState(initial);
  const at = atProp ?? ownAt;
  const setAt = onAt ?? setOwnAt;
  const current = steps[Math.min(at, steps.length - 1)];
  return (
    <div className="flex min-h-0 w-full flex-col gap-2">
      <div className="flex flex-wrap gap-1" role="tablist" aria-label={l("这一步里面", "Inside this step")}>
        {steps.map((step, i) => (
          <button
            key={i}
            type="button"
            role="tab"
            aria-selected={i === at}
            onClick={() => setAt(i)}
            className={`rounded-lg border px-2.5 py-1 text-[13px] ${
              i === at ? "border-main bg-main text-on-main" : "border-line bg-panel text-ink hover:border-main"
            }`}
          >
            <span className="mr-1 tabular-nums opacity-70">{"①②③④⑤"[i]}</span>
            {step.label}
          </button>
        ))}
      </div>
      <div key={at} className="overflow-hidden rounded-lg border border-line bg-panel">
        {current.view}
      </div>
      <div className="m-0 text-[13px] leading-relaxed text-ink">{current.caption}</div>
    </div>
  );
};

/** ``sub``/``onSub``: the open sub-step, when the caller keeps it. */
interface InsideProps {
  files: InsideFiles;
  big?: boolean;
  sub?: number;
  onSub?: (index: number) => void;
}

const Missing: React.FC<{ what: string }> = ({ what }) => {
  const { l } = useI18n();
  return (
    <p className="m-0 rounded-lg bg-sunk p-4 text-[13px] text-ink2">
      {l(
        "这次试跑没有留下{what}。用新版引擎再试跑一次就能看到。",
        "This trial did not save {what}. Rerun with a newer engine to inspect it.",
        { what },
      )}
    </p>
  );
};

/** Inside 1 文本检测: probability map → threshold → rectangles and scores → boxes. */
export const DetectionInside: React.FC<InsideProps> = ({ files, big, sub, onSub }) => {
  const { l, locale } = useI18n();
  const trace = files.candidates;
  const [threshold, setThreshold] = useState(trace?.textThreshold ?? 0.5);
  useEffect(() => setThreshold(trace?.textThreshold ?? 0.5), [trace]);
  if (!files.dbUrl || !trace) return <Missing what={l("检测的概率图", "the detection probability map")} />;

  const { width, height } = files;
  const kept = trace.candidates.filter((c) => c.box);
  const dropped = trace.candidates.filter((c) => !c.box);
  const lowScore = dropped.filter((c) => c.dropped === "score");
  const stroke = Math.max(1.5, width / 450);
  const font = Math.max(11, width / 70);

  const heat: Painter = (out, [db]) => {
    for (let i = 0; i < out.length; i += 4) {
      const v = db[i] * 3;
      out[i] = HEAT[v];
      out[i + 1] = HEAT[v + 1];
      out[i + 2] = HEAT[v + 2];
      out[i + 3] = 255;
    }
  };
  const cut =
    (t: number): Painter =>
    (out, [db, page]) => {
      const level = t * 255;
      for (let i = 0; i < out.length; i += 4) {
        if (db[i] >= level) mix(out, i, page, 0.25, BLUE);
        else mix(out, i, page, 0.45, [255, 255, 255]);
      }
    };
  const dim: Painter = (out, [page]) => {
    for (let i = 0; i < out.length; i += 4) mix(out, i, page, 0.55, [255, 255, 255]);
  };

  const steps: SubStep[] = [
    {
      label: l("概率图", "Probability Map"),
      view: <MapCanvas big={big} width={width} height={height} sources={[files.dbUrl]} paint={heat} />,
      caption:
        locale === "en" ? (
          <>
            Rather than drawing boxes directly, the model scores each pixel on how likely it is text—brighter means more confident. Notice it
            draws a <b>solid bar</b> per line, slightly shrunk during training so adjacent lines stay separate. Dim regions are where the model
            is uncertain.
          </>
        ) : (
          <>
            模型不直接画框，而是给每个像素打一个「这里是字」的分数，越亮越像字。注意它画的是一行一个<b>实心长条</b>
            ，而且比字本身瘦一圈（训练时故意缩小，好让挨着的两行分开），不是一笔一画。暗淡的地方是模型拿不准的。
          </>
        ),
    },
    {
      label: l("按像素阈值切块", "Threshold Blobs"),
      view: (
        <MapCanvas
          big={big}
          width={width}
          height={height}
          sources={[files.dbUrl, files.pageUrl]}
          paint={cut(threshold)}
          version={threshold}
        />
      ),
      caption: (
        <div className="flex flex-col gap-2">
          <span>
            {l(
              "分数高于「文字像素阈值」的像素记为字（蓝色），连在一起的成为一块。这时每块还是不规则的形状。这次是 {v}。",
              "Pixels scoring above \"Text Pixel Threshold\" are marked as text (blue) and grouped into irregular blobs. This run used {v}.",
              { v: trace.textThreshold },
            )}
          </span>
          <label className="flex items-center gap-2">
            <span className="shrink-0 text-ink2">{l("拖动预览", "Preview threshold")}</span>
            <input
              type="range"
              min={0.1}
              max={0.95}
              step={0.05}
              value={threshold}
              onChange={(e) => setThreshold(Number(e.target.value))}
              className="min-w-0 flex-1 accent-[var(--color-main)]"
            />
            <span className="w-9 shrink-0 tabular-nums">{threshold.toFixed(2)}</span>
          </label>
          <span className="text-[12px] text-ink2">
            {l(
              "这里只预览切块，后面的框不会跟着变；要看框的变化，改「文字像素阈值」再试跑。",
              "Preview only—downstream boxes don't update here. Change \"Text Pixel Threshold\" and rerun to see updated boxes.",
            )}
          </span>
        </div>
      ),
    },
    {
      label: l("套矩形、打分", "Fit Rects & Score"),
      view: (
        <MapCanvas big={big} width={width} height={height} sources={[files.dbUrl, files.pageUrl]} paint={cut(trace.textThreshold)}>
          {trace.candidates.map((c, i) => (
            <g key={i}>
              <polygon
                points={points(c.rect)}
                fill="none"
                stroke={c.box ? "#e8590c" : "#868e96"}
                strokeWidth={stroke}
                strokeDasharray={c.box ? undefined : `${stroke * 3} ${stroke * 2}`}
                vectorEffect="non-scaling-stroke"
              />
              <text
                x={Math.min(...c.rect.map((p) => p[0]))}
                y={Math.min(...c.rect.map((p) => p[1])) - 3}
                fontSize={font}
                fontWeight="bold"
                fill={c.box ? "#e8590c" : "#495057"}
                stroke="white"
                strokeWidth={3}
                paintOrder="stroke"
              >
                {c.score.toFixed(2)}
              </text>
            </g>
          ))}
        </MapCanvas>
      ),
      caption: l(
        "每一块套上能包住它的最小矩形（可以是斜的），再算块里的平均分数，标在矩形上方。平均分低于「文字框阈值」（这次是 {boxThreshold}）的被扔掉（灰色虚线）：这一页扔掉了 {n} 块{suffix}。",
        "Each blob gets a tight (possibly rotated) bounding rectangle and an average score shown above it. Blobs below \"Text Box Threshold\" ({boxThreshold} here) are dropped (dashed gray)—{n} dropped on this page{suffix}.",
        {
          boxThreshold: trace.boxThreshold,
          n: lowScore.length,
          suffix: lowScore.length > 0 ? l("，多是画面里模型拿不准的地方", ", mostly uncertain artwork areas") : "",
        },
      ),
    },
    {
      label: l("撑大成框", "Expand to Boxes"),
      view: (
        <MapCanvas big={big} width={width} height={height} sources={[files.pageUrl]} paint={dim}>
          {kept.map((c, i) => (
            <g key={i}>
              <polygon
                points={points(c.rect)}
                fill="none"
                stroke="#e8590c"
                strokeWidth={stroke * 0.7}
                strokeDasharray={`${stroke * 2} ${stroke * 2}`}
                vectorEffect="non-scaling-stroke"
              />
              <polygon
                points={points(c.box!)}
                fill="rgba(59,91,219,0.08)"
                stroke="#3b5bdb"
                strokeWidth={stroke}
                vectorEffect="non-scaling-stroke"
              />
            </g>
          ))}
        </MapCanvas>
      ),
      caption: l(
        "留下的 {n} 块按「文字框外扩」（这次是 {ratio}）往外撑大，补回训练时缩掉的那一圈（橙色虚线 → 蓝框），再取一次矩形，得到最终的 {n} 个文字框。框只是包住高分区域的外壳，四角会多包进一点背景。",
        "The {n} kept blobs expand by \"Text Box Unclip\" ({ratio} here) to recover the margin shrunk during training (dashed orange → blue box), yielding the final {n} text boxes. Boxes wrap the high-score core, so corners include a bit of background.",
        { n: kept.length, ratio: trace.unclipRatio },
      ),
    },
  ];
  if (files.textmapUrl) {
    steps.push({
      label: l("另一份输出：文字像素", "Second Output: Text Pixels"),
      view: <MapCanvas big={big} width={width} height={height} sources={[files.textmapUrl]} paint={heat} />,
      caption: l(
        "同一个模型同时还画了这张图：不分行，逐像素判断「这是不是字的笔画」，越亮越确定。上面四步只用到概率图；这张留给第 5 步「遮罩细化」，决定到底擦掉哪些像素。它的分辨率比原图低，笔画多的字会糊成一团，第 5 步会再把它修细。",
        "The same model outputs a second map: without splitting lines, it predicts per-pixel text strokes (brighter = more confident). The four steps above only use the probability map; this map goes to Step 5 (Mask Refinement) to choose which pixels to erase. Because it runs at lower resolution, dense strokes look blobby and are refined in Step 5.",
      ),
    });
  }
  return <SubSteps steps={steps} at={sub} onAt={onSub} />;
};

/** Inside 5 遮罩细化: text pixels → kept by the boxes → snapped to strokes → widened. */
export const MaskInside: React.FC<InsideProps> = ({ files, big, sub, onSub }) => {
  const { l } = useI18n();
  const { width, height } = files;
  if (files.maskMethod === "fill") {
    return (
      <p className="m-0 rounded-lg bg-sunk p-4 text-[13px] text-ink2">
        {l(
          "这次用的是「整框」遮罩：每行字的框整块擦掉，不经过下面这些逐像素的步骤。把「遮罩形状」改回「贴字形」再试跑就能看到。",
          "This run used \"Full Box\" masking, which erases entire line boxes without pixel-level refinement. Switch \"Mask Shape\" back to \"Fit Text\" and rerun to inspect these steps.",
        )}
      </p>
    );
  }
  if (!files.fragmentsUrl || !files.crfUrl) return <Missing what={l("遮罩细化的中间图", "intermediate mask refinement maps")} />;
  const stroke = Math.max(1.5, width / 450);
  const lines = files.lines ?? [];

  const all: Painter = (out, [fragments, page]) => {
    for (let i = 0; i < out.length; i += 4) {
      if (fragments[i] > 64) mix(out, i, page, 0.15, ORANGE);
      else mix(out, i, page, 0.5, [255, 255, 255]);
    }
  };
  const sorted: Painter = (out, [fragments, page]) => {
    for (let i = 0; i < out.length; i += 4) {
      if (fragments[i] > 191) mix(out, i, page, 0.15, ORANGE);
      else if (fragments[i] > 64) mix(out, i, page, 0.15, SKY);
      else mix(out, i, page, 0.5, [255, 255, 255]);
    }
  };
  const snapped: Painter = (out, [crf, page]) => {
    for (let i = 0; i < out.length; i += 4) {
      if (crf[i] > 127) mix(out, i, page, 0.15, ORANGE);
      else mix(out, i, page, 0.5, [255, 255, 255]);
    }
  };
  const boxes = lines.map((line, i) => (
    <polygon key={i} points={points(line)} fill="none" stroke="#3b5bdb" strokeWidth={stroke} vectorEffect="non-scaling-stroke" />
  ));

  const steps: SubStep[] = [
    {
      label: l("来自第 1 步的文字像素", "Text Pixels from Step 1"),
      view: <MapCanvas big={big} width={width} height={height} sources={[files.fragmentsUrl, files.pageUrl]} paint={all} />,
      caption: l(
        "第 1 步文本检测除了文字框，还输出了一张「文字像素」图（在第 1 步「拆开看」的最后一小步）。这里把它里面的字的像素标成橙色。它不分行，只看像素，所以字和字之间是断开的碎片；画面里像字的线条（比如拟声词）也会被标上。",
        "Alongside text boxes, Step 1 also outputs a text-pixel map (shown in the last sub-step of Step 1's inspector), highlighted in orange here. Because it works pixel-by-pixel without grouping lines, characters appear as fragments and text-like artwork (such as SFX) can also be marked.",
      ),
    },
    {
      label: l("按文字框筛选", "Filter by Text Boxes"),
      view: (
        <MapCanvas big={big} width={width} height={height} sources={[files.fragmentsUrl, files.pageUrl]} paint={sorted}>
          {boxes}
        </MapCanvas>
      ),
      caption: l(
        "每块碎片去找跟它重叠的文字框（蓝框）：沾上框的留下（橙色），哪个框都不沾的扔掉（浅蓝）。所以没被检测成字的地方，就算像字也不会被擦；反过来，检测漏掉的字也不会被擦。",
        "Each fragment is checked against detected text boxes (blue): overlapping ones stay (orange) and untouched ones are discarded (light blue). Undetected artwork stays intact, though missed text won't be erased either.",
      ),
    },
    {
      label: l("贴着笔画修正", "Snap to Strokes"),
      view: <MapCanvas big={big} width={width} height={height} sources={[files.crfUrl, files.pageUrl]} paint={snapped} />,
      caption: l(
        "上一步的碎片很粗（模型这张图的分辨率只有原图一半左右，笔画多的字会糊成一团）。这里按原图的颜色边缘再修一遍（DenseCRF）：模型拿不准、颜色又像底色的像素被去掉，遮罩贴回真正的笔画。如果某一行还是实心方块，说明这一步没分清字和底色，那一行会被整块擦掉。",
        "Because the pixel map is roughly half resolution, dense characters clump together. DenseCRF refines the mask against the original image's color edges, dropping uncertain background-colored pixels so the mask hugs true strokes. If a line stays a solid block, foreground and background couldn't be separated and the whole block will be erased.",
      ),
    },
    {
      label: l("外扩", "Dilate"),
      view: files.maskOverlayUrl ? (
        <div className="relative mx-auto w-fit max-w-full">
          <img
            src={files.pageUrl}
            alt=""
            width={width}
            height={height}
            className={`block ${big ? "max-h-[calc(100vh-360px)] w-auto max-w-full" : "h-auto w-full"}`}
          />
          <img src={files.maskOverlayUrl} alt="" className="pointer-events-none absolute inset-0 h-full w-full" />
        </div>
      ) : (
        <Missing what={l("最终遮罩", "the final mask")} />
      ),
      caption:
        files.dilation !== undefined
          ? l(
              "按每行的字号，加上「遮罩外扩」（这次是 {d}），把笔画撑粗一圈，盖住抗锯齿的灰边和描边。形状还是跟着字走的，不是方框。红色就是交给修复模型的遮罩。",
              "The mask is dilated based on each line's font size plus \"Mask Dilation\" ({d} here) to cover anti-aliased edges and outlines while staying stroke-shaped. Red shows the final mask sent to the inpainter.",
              { d: files.dilation },
            )
          : l(
              "按每行的字号加上「遮罩外扩」，把笔画撑粗一圈，盖住抗锯齿的灰边和描边。形状还是跟着字走的，不是方框。红色就是交给修复模型的遮罩。",
              "The mask is dilated based on each line's font size plus \"Mask Dilation\" to cover anti-aliased edges and outlines while staying stroke-shaped. Red shows the final mask sent to the inpainter.",
            ),
    },
  ];
  return <SubSteps steps={steps} initial={1} at={sub ?? (onSub ? 1 : undefined)} onAt={onSub} />;
};

/** Inside 6 去字修复: what the model is given, and what it painted. */
export const InpaintInside: React.FC<InsideProps> = ({ files, big, sub, onSub }) => {
  const { l } = useI18n();
  const { width, height } = files;
  if (!files.maskOverlayUrl || !files.inpaintedUrl) return <Missing what={l("修复前后的图", "before/after inpainting images")} />;
  const holes: Painter = (out, [page, mask]) => {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const i = (y * width + x) * 4;
        if (mask[i + 3] > 0) {
          const v = ((x >> 3) + (y >> 3)) & 1 ? 204 : 236;
          out[i] = out[i + 1] = out[i + 2] = v;
          out[i + 3] = 255;
        } else {
          out[i] = page[i];
          out[i + 1] = page[i + 1];
          out[i + 2] = page[i + 2];
          out[i + 3] = 255;
        }
      }
    }
  };
  const steps: SubStep[] = [
    {
      label: l("模型看到的", "Model Input"),
      view: <MapCanvas big={big} width={width} height={height} sources={[files.pageUrl, files.maskOverlayUrl]} paint={holes} />,
      caption: l(
        "交给修复模型的是原图加遮罩：棋盘格是要它补的洞，其余都是原图的真实像素。洞是贴着字形的细缝，字和字之间的背景还在，模型照着四周补，补完不容易留下一块颜色不一样的「补丁」。",
        "The inpainter sees the original image with masked holes (checkerboard) to fill while keeping all other pixels intact. Because holes hug the strokes closely, intact background between characters helps avoid visible rectangular patches.",
      ),
    },
    {
      label: l("补完", "Inpainted Result"),
      view: (
        <img
          src={files.inpaintedUrl}
          alt=""
          width={width}
          height={height}
          className={`mx-auto block ${big ? "max-h-[calc(100vh-360px)] w-auto max-w-full" : "h-auto w-full"}`}
        />
      ),
      caption: l("模型只重画洞里的像素，洞外保持原样。", "The model only redraws pixels inside the holes; everything outside stays untouched."),
    },
  ];
  return <SubSteps steps={steps} at={sub} onAt={onSub} />;
};
