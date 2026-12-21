import { L, getLocale, type Locale, type LocalizedText } from "@/i18n";

/**
 * The translation pipeline, step by step, in the words the app uses everywhere:
 * the settings drawer groups its parameters by these steps, the lab shows a
 * trial's output for each, and the explainer page walks through them.
 * Order and meaning follow manga_translator.py.
 */

export type StageId = "prepare" | "detect" | "ocr" | "merge" | "translate" | "mask" | "inpaint" | "render";

export interface StageModel {
  /** The setting value, e.g. "lama_large". */
  value: string;
  name: string;
  /** One line: what it is good at, what it costs. */
  note: string;
}

export interface StageSymptom {
  /** What you see on the page. */
  see: string;
  /** What to change. */
  fix: string;
}

export interface Stage {
  id: StageId;
  /** Step number as shown in the app; 0 is optional preprocessing. */
  n: number;
  name: string;
  /** A few words for compact places, e.g. the step line in the lab. */
  short: string;
  does: string;
  output: string;
  /** How this step feeds the next ones; why it matters. */
  detail: string;
  /** Which setting picks the model, and the choices. */
  models?: { key: string; label: string; options: StageModel[] };
  symptoms: StageSymptom[];
  /** True when every page goes through it; false for opt-in steps. */
  always: boolean;
}

interface StageModelDef {
  value: string;
  name: LocalizedText;
  note: LocalizedText;
}

interface StageSymptomDef {
  see: LocalizedText;
  fix: LocalizedText;
}

interface StageDef {
  id: StageId;
  n: number;
  name: LocalizedText;
  short: LocalizedText;
  does: LocalizedText;
  output: LocalizedText;
  detail: LocalizedText;
  models?: { key: string; label: LocalizedText; options: StageModelDef[] };
  symptoms: StageSymptomDef[];
  always: boolean;
}

const t = (zh: string, en: string): LocalizedText => ({ "zh-CN": zh, en });

const STAGE_DEFS: StageDef[] = [
  {
    id: "prepare",
    n: 0,
    name: t("预处理", "Preprocess"),
    short: t("上色、放大", "Colorize, upscale"),
    does: t(
      "可选。在找字之前先给黑白页上色，或把小图放大。",
      "Optional. Colorize B&W pages or upscale small images before detecting text.",
    ),
    output: t(
      "上色或放大后的图，后面所有步骤都在它上面做",
      "Colorized or upscaled image used by all subsequent steps",
    ),
    detail: t(
      "放大能让小字更容易被找到和认出来，适合分辨率低的扫描；完成后可以缩回原尺寸。上色会改变整页的颜色，翻译仍然照常进行。两者都很耗显存和时间，默认关闭。",
      "Upscaling helps detect and recognize small text on low-res scans, and can be reverted to the original size afterward. Colorizing updates page colors while translation runs normally. Both use significant VRAM and time, so they are off by default.",
    ),
    models: {
      key: "upscaler",
      label: t("放大模型", "Upscaler"),
      options: [
        { value: "esrgan", name: t("RealESRGAN", "RealESRGAN"), note: t("通用，速度适中", "General-purpose, balanced speed") },
        { value: "waifu2x", name: t("Waifu2x", "Waifu2x"), note: t("专为动漫画风，线条干净", "Built for anime/manga art with clean lines") },
        { value: "4xultrasharp", name: t("4xUltraSharp", "4xUltraSharp"), note: t("锐度高，细节多，较慢", "High sharpness and detail, slower") },
      ],
    },
    symptoms: [
      {
        see: t("图很小，字糊，识别错得多", "Small image, blurry text, frequent OCR errors"),
        fix: t("打开「先放大再处理」，2 倍通常就够", "Enable \"Upscale Before Processing\" (2x is usually enough)"),
      },
      {
        see: t("上色颜色太淡或太艳", "Colors look too washed out or oversaturated"),
        fix: t("调「上色降噪」：数值越大颜色越淡、越平滑", "Adjust \"Colorize Denoise\": higher values produce softer, smoother colors"),
      },
    ],
    always: false,
  },
  {
    id: "detect",
    n: 1,
    name: t("文本检测", "Text Detection"),
    short: t("找出文字在哪", "Locate text"),
    does: t(
      "在整页里找出每一行文字的位置。找的是「行」，不是整个气泡。",
      "Finds the position of every line of text on the page—individual lines, not whole speech bubbles.",
    ),
    output: t(
      "每行文字的框，加一张逐像素标出笔画的文字图",
      "Bounding boxes for each text line, plus a pixel-level stroke map",
    ),
    detail: t(
      "模型不直接画框：它一次给出两张图。一张给每个像素打「这里是一行字」的分数，高于「文字像素阈值」的像素连成一块块，每块套上最小矩形、平均分够「文字框阈值」的留下，再按「文字框外扩」撑大，就是每行的框。另一张逐像素标出哪些是字的笔画，第 5 步用它决定擦哪里。这一步漏掉的字，后面不会被翻译、也不会被擦掉；多找的（把花纹当成字），会被当作文字处理。",
      "The model outputs two maps rather than direct boxes. The first scores each pixel as part of a text line: pixels above \"Text Pixel Threshold\" form connected blobs, each gets a minimum rectangle, those meeting \"Text Box Threshold\" are kept, and \"Text Box Unclip\" expands them into final line boxes. The second marks text strokes per pixel for Step 5 to decide what to erase. Missed text won't be translated or erased; false positives (like patterns) will be treated as text.",
    ),
    models: {
      key: "textDetector",
      label: t("检测模型", "Detector"),
      options: [
        {
          value: "default",
          name: t("DBNet（默认）", "DBNet (Default)"),
          note: t("对日漫竖排、横排都稳，推荐", "Reliable for vertical and horizontal manga text (recommended)"),
        },
        {
          value: "ctd",
          name: t("CTD", "CTD"),
          note: t("专为漫画训练，气泡里的字很准，背景字一般", "Trained for comics; very accurate in bubbles, weaker on background text"),
        },
        {
          value: "paddle",
          name: t("Paddle", "Paddle"),
          note: t("对横排、中英文印刷体友好", "Strong on horizontal Chinese/English printed text"),
        },
      ],
    },
    symptoms: [
      {
        see: t("小字、注音、细字没被找到", "Small text, furigana, or thin strokes missed"),
        fix: t("调高「检测分辨率」，或调低「文字框阈值」", "Increase \"Detection Resolution\" or lower \"Text Box Threshold\""),
      },
      {
        see: t("相邻两行被框成了一个", "Adjacent lines merged into one box"),
        fix: t("调高「文字像素阈值」，或调小「文字框外扩」", "Increase \"Text Pixel Threshold\" or reduce \"Text Box Unclip\""),
      },
      {
        see: t("花纹、网点被当成字", "Patterns or screentones detected as text"),
        fix: t("调高「文字框阈值」", "Increase \"Text Box Threshold\""),
      },
      {
        see: t("框只盖住字的一部分", "Boxes only cover part of the text"),
        fix: t("调大「文字框外扩」", "Increase \"Text Box Unclip\""),
      },
      {
        see: t("黑底白字的字找不到", "White text on dark background missed"),
        fix: t("打开「反色检测」", "Enable \"Invert Detection\""),
      },
    ],
    always: true,
  },
  {
    id: "ocr",
    n: 2,
    name: t("文字识别", "OCR"),
    short: t("把字认出来", "Read text"),
    does: t("逐行把框里的图变成文字（OCR）。", "Converts each detected text line image into characters (OCR)."),
    output: t("每一行的原文", "Source text for each line"),
    detail: t(
      "认错的字会直接变成错的译文，所以译文怪的时候先看这一步认出了什么。这里还可以过滤掉气泡外的字，比如拟声词和背景字，它们就既不翻译也不擦掉。",
      "Misread characters directly lead to wrong translations, so check OCR output first when translations look off. You can also filter out text outside speech bubbles (like SFX or background text) so it is neither translated nor erased.",
    ),
    models: {
      key: "ocrModel",
      label: t("识别模型", "OCR Model"),
      options: [
        { value: "48px", name: t("48px", "48px"), note: t("日文、英文都准，推荐", "Accurate for Japanese and English (recommended)") },
        { value: "32px", name: t("32px", "32px"), note: t("轻量，快，准确率稍低", "Lightweight and fast, slightly lower accuracy") },
        { value: "48px_ctc", name: t("48px CTC", "48px CTC"), note: t("另一种解码方式，个别字体更准", "Alternative decoder, more accurate on some fonts") },
        {
          value: "mocr",
          name: t("Manga OCR", "Manga OCR"),
          note: t("专认日漫手写感字体，实验性，较慢", "Specialized for handwritten-style manga fonts; experimental and slower"),
        },
      ],
    },
    symptoms: [
      {
        see: t("原文认错，译文莫名其妙", "Source text misread, causing nonsensical translations"),
        fix: t("换识别模型试试，日漫可以试 Manga OCR", "Try another OCR model (Manga OCR works well for Japanese manga)"),
      },
      {
        see: t("拟声词、背景字也被翻译了", "SFX or background text gets translated"),
        fix: t("把「忽略气泡外的字」调到 5–10", "Set \"Ignore Non-Bubble Text\" to 5–10"),
      },
      {
        see: t("气泡里的正常对话被漏掉", "Normal bubble dialogue gets skipped"),
        fix: t("把「忽略气泡外的字」调低或设为 0", "Lower \"Ignore Non-Bubble Text\" or set it to 0"),
      },
    ],
    always: true,
  },
  {
    id: "merge",
    n: 3,
    name: t("合并文本行", "Merge Lines"),
    short: t("拼成一段段话", "Group into blocks"),
    does: t(
      "把属于同一个气泡的几行文字合成一段，得到一个个「文本区域」。",
      "Groups lines from the same speech bubble into unified text regions.",
    ),
    output: t(
      "文本区域：每块一段原文，带它在图上的范围",
      "Text regions: one source passage and bounding area per block",
    ),
    detail: t(
      "翻译以区域为单位，排版也排进区域里。两个气泡被合成一块，译文就会挤在一起；一句话被拆成两块，就会被拆开翻译。这一步没有可调的参数，它按行的距离和方向自动判断。",
      "Both translation and typesetting operate per region. If two bubbles merge, their text crowds together; if one sentence splits, it is translated separately. This step has no configurable settings—it uses line distance and orientation automatically.",
    ),
    symptoms: [
      {
        see: t("两个气泡的话被拼在一起翻译", "Two separate bubbles merged into one block"),
        fix: t("这一步不可调；可以在校对时手动改那块的译文", "Not configurable here; adjust the region's translation during proofreading"),
      },
    ],
    always: true,
  },
  {
    id: "translate",
    n: 4,
    name: t("翻译", "Translation"),
    short: t("译成目标语言", "Translate text"),
    does: t(
      "把一页的所有区域一起交给翻译服务，带着上下文翻译。",
      "Sends all regions on the page together to the translation provider with full context.",
    ),
    output: t("每个区域的译文", "Translated text for each region"),
    detail: t(
      "大模型翻译（DeepSeek、Gemini 等）会一次看到整页，能照顾前后文和语气；额外提示词、术语表都在这一步起作用。一批送几页由「每批送去翻译的页数」决定，多页一起送能让人名、称呼更一致。",
      "LLM translators (DeepSeek, Gemini, etc.) see the whole page at once to preserve context and tone. Extra prompts and glossaries apply here. Batching multiple pages helps keep names and terms consistent.",
    ),
    symptoms: [
      {
        see: t("人名、专有名词前后不一致", "Character names or terms vary across pages"),
        fix: t("在「术语表」里固定译法，或调大每批页数", "Lock terms in the \"Glossary\" or increase pages per batch"),
      },
      {
        see: t("语气不对、太书面", "Tone feels stiff or unnatural"),
        fix: t("在「额外提示词」里写明想要的风格", "Specify the desired style in \"Extra Prompt\""),
      },
      {
        see: t("同一句每次译得不一样", "Same line translates differently each run"),
        fix: t("调低「温度」", "Lower \"Temperature\""),
      },
    ],
    always: true,
  },
  {
    id: "mask",
    n: 5,
    name: t("遮罩细化", "Mask Refinement"),
    short: t("圈出要擦的笔画", "Outline strokes"),
    does: t(
      "拿第 1 步的笔画图，只留下落在文字框里的部分，贴着原图的笔画修一遍，再撑粗一圈，决定第 6 步擦掉哪些像素。",
      "Filters Step 1's stroke map to detected boxes, snaps it to image edges, and dilates it to decide which pixels Step 6 will erase.",
    ),
    output: t(
      "最终遮罩：贴着字形的不规则区域，会被擦掉重画",
      "Final mask: tight stroke-shaped regions marked for erasure and redrawing",
    ),
    detail: t(
      "框决定哪些笔画算数：哪个框都不沾的碎片（画面里的线条、没被检测成字的拟声词）会被扔掉。留下的按字号和「遮罩外扩」撑粗，盖住字的灰边和描边。遮罩太小，文字的边缘留在图上（残边、灰影）；太大，会把气泡边框、头发、线稿也一起擦掉重画。「遮罩形状」改成整框，就是把每行的框整块擦掉。",
      "Boxes filter which strokes count—fragments touching no box (artwork lines, undetected SFX) are dropped. Remaining pixels are dilated by font size and \"Mask Dilation\" to cover anti-aliased edges and outlines. Too small leaves ghost fringes; too large erases bubble borders or line art. Switching \"Mask Shape\" to Full Box erases entire line boxes.",
    ),
    symptoms: [
      {
        see: t("擦完还留着字的灰边、轮廓", "Gray edges or text outlines left behind"),
        fix: t("调大「遮罩外扩」，每次加 5–10", "Increase \"Mask Dilation\" in steps of 5–10"),
      },
      {
        see: t("气泡边框、线稿被擦糊了", "Bubble borders or line art smudged"),
        fix: t("调小「遮罩外扩」", "Decrease \"Mask Dilation\""),
      },
    ],
    always: true,
  },
  {
    id: "inpaint",
    n: 6,
    name: t("去字修复", "Inpainting"),
    short: t("擦掉原文、补背景", "Erase & restore"),
    does: t(
      "用修图模型把遮罩里的内容重画成背景，不是简单涂白。",
      "Uses an inpainting model to reconstruct the background inside the mask instead of simply painting white.",
    ),
    output: t("没有原文的干净图", "Clean image with source text removed"),
    detail: t(
      "模型拿到的是原图加遮罩，只重画遮罩里的像素，遮罩外保持原样。遮罩贴着字形，字和字之间的背景还在，模型照着四周补细缝。白底气泡怎么修都干净；难的是字压在网点、画面或渐变上的情况，这时模型要「猜」被字挡住的背景，模型越好、修图尺寸越大，补得越自然，也越慢、越占显存。",
      "The model receives the original image plus mask and only redraws masked pixels. Because the mask hugs strokes tightly, surrounding background pixels help fill narrow gaps cleanly. Plain white bubbles are easy; text over screentones, artwork, or gradients is harder—stronger models and larger inpainting sizes look cleaner, at higher VRAM and time cost.",
    ),
    models: {
      key: "inpainter",
      label: t("修图模型", "Inpainter"),
      options: [
        {
          value: "lama_large",
          name: t("LaMa Large", "LaMa Large"),
          note: t("效果最好，网点和画面也补得自然，推荐", "Best quality; restores screentones and artwork naturally (recommended)"),
        },
        { value: "lama_mpe", name: t("LaMa MPE", "LaMa MPE"), note: t("更快，白底气泡足够", "Faster; great for white speech bubbles") },
        { value: "default", name: t("AOT", "AOT"), note: t("轻量，复杂背景一般", "Lightweight; modest on complex backgrounds") },
        {
          value: "sd",
          name: t("Stable Diffusion", "Stable Diffusion"),
          note: t("能补大面积，慢，可能画出不存在的东西", "Handles large areas, slow, may hallucinate details"),
        },
        { value: "none", name: t("不修", "None"), note: t("只把遮罩处涂白", "Fills masked areas with plain white") },
        {
          value: "original",
          name: t("保留原图", "Keep Original"),
          note: t("不擦原文，译文直接叠上去", "Leaves original text untouched; overlays translation"),
        },
      ],
    },
    symptoms: [
      {
        see: t("擦过的地方糊成一片、有色块", "Erased areas look blurry or blotchy"),
        fix: t("换 LaMa Large，或调大「修图尺寸」", "Switch to LaMa Large or increase \"Inpainting Size\""),
      },
      {
        see: t("显存不够、报错", "Out of VRAM / memory error"),
        fix: t("调小「修图尺寸」，或精度用 FP16", "Lower \"Inpainting Size\" or use FP16 precision"),
      },
    ],
    always: true,
  },
  {
    id: "render",
    n: 7,
    name: t("渲染排版", "Typesetting"),
    short: t("把译文排进去", "Render text"),
    does: t(
      "把译文按区域的位置和大小排回图上：选横排或竖排、定字号、换行、描边。",
      "Typesets translated text back onto the page: direction, font size, wrapping, and outlines.",
    ),
    output: t("成品页", "Finished translated page"),
    detail: t(
      "「自动」方向会同时看目标语言和区域的形状：译成中文时，竖长的气泡倾向竖排。字号会自动缩放到放得下；放不下时字会很小，可以用「最小字号」兜底，或在校对时手动改短译文。",
      "\"Auto\" direction considers both target language and bubble shape (tall bubbles prefer vertical layout for Chinese). Font size shrinks to fit automatically; set \"Minimum Font Size\" as a floor, or shorten text during proofreading.",
    ),
    symptoms: [
      {
        see: t("字太小", "Text is too small"),
        fix: t("调大「字号增减」，或设一个「最小字号」", "Increase \"Font Size Offset\" or set \"Minimum Font Size\""),
      },
      {
        see: t("该横排的排成了竖排", "Horizontal text laid out vertically"),
        fix: t(
          "「文字方向」改为横排；只想改一页可以在校对时改",
          "Set \"Text Direction\" to Horizontal (or edit a single page during proofreading)",
        ),
      },
      {
        see: t("字和画面糊在一起看不清", "Text blends into artwork and is hard to read"),
        fix: t("保持描边，或设「文字颜色」", "Keep text outline enabled or set \"Text Color\""),
      },
    ],
    always: true,
  },
];

function resolveStage(def: StageDef, locale: Locale): Stage {
  return {
    id: def.id,
    n: def.n,
    name: def.name[locale],
    short: def.short[locale],
    does: def.does[locale],
    output: def.output[locale],
    detail: def.detail[locale],
    models: def.models
      ? {
          key: def.models.key,
          label: def.models.label[locale],
          options: def.models.options.map((opt) => ({
            value: opt.value,
            name: opt.name[locale],
            note: opt.note[locale],
          })),
        }
      : undefined,
    symptoms: def.symptoms.map((sym) => ({
      see: sym.see[locale],
      fix: sym.fix[locale],
    })),
    always: def.always,
  };
}

function liveStage(def: StageDef): Stage {
  const pick = (text: LocalizedText) => text[getLocale()] ?? text["zh-CN"];
  return {
    id: def.id,
    n: def.n,
    get name() {
      return pick(def.name);
    },
    get short() {
      return pick(def.short);
    },
    get does() {
      return pick(def.does);
    },
    get output() {
      return pick(def.output);
    },
    get detail() {
      return pick(def.detail);
    },
    get models() {
      if (!def.models) return undefined;
      const locale = getLocale();
      return {
        key: def.models.key,
        label: def.models.label[locale],
        options: def.models.options.map((opt) => ({
          value: opt.value,
          name: opt.name[locale],
          note: opt.note[locale],
        })),
      };
    },
    get symptoms() {
      const locale = getLocale();
      return def.symptoms.map((sym) => ({
        see: sym.see[locale],
        fix: sym.fix[locale],
      }));
    },
    always: def.always,
  };
}

const STAGE_DEF_BY_ID = Object.fromEntries(STAGE_DEFS.map((def) => [def.id, def])) as Record<StageId, StageDef>;

/** Returns all pipeline stages resolved for the given (or active) UI locale. */
export function getStages(locale: Locale = getLocale()): Stage[] {
  return STAGE_DEFS.map((def) => resolveStage(def, locale));
}

/** Returns a single pipeline stage resolved for the given (or active) UI locale. */
export function getStage(id: StageId, locale: Locale = getLocale()): Stage {
  return resolveStage(STAGE_DEF_BY_ID[id], locale);
}

/** Live-localized stage descriptors (backward compatible with static imports). */
export const STAGES: Stage[] = STAGE_DEFS.map(liveStage);

export const STAGE_BY_ID = Object.fromEntries(STAGES.map((stage) => [stage.id, stage])) as Record<StageId, Stage>;

/** "1 文本检测", "0 预处理" / "1 Text Detection", "0 Preprocess" */
export const stageTitle = (stage: Stage, locale?: Locale) =>
  L(`${stage.n}\u3000${stage.name}`, `${stage.n} ${stage.name}`, undefined, locale);
