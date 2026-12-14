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

export const STAGES: Stage[] = [
  {
    id: "prepare",
    n: 0,
    name: "预处理",
    short: "上色、放大",
    does: "可选。在找字之前先给黑白页上色，或把小图放大。",
    output: "上色或放大后的图，后面所有步骤都在它上面做",
    detail:
      "放大能让小字更容易被找到和认出来，适合分辨率低的扫描；完成后可以缩回原尺寸。上色会改变整页的颜色，翻译仍然照常进行。两者都很耗显存和时间，默认关闭。",
    models: {
      key: "upscaler",
      label: "放大模型",
      options: [
        { value: "esrgan", name: "RealESRGAN", note: "通用，速度适中" },
        { value: "waifu2x", name: "Waifu2x", note: "专为动漫画风，线条干净" },
        { value: "4xultrasharp", name: "4xUltraSharp", note: "锐度高，细节多，较慢" },
      ],
    },
    symptoms: [
      { see: "图很小，字糊，识别错得多", fix: "打开「先放大再处理」，2 倍通常就够" },
      { see: "上色颜色太淡或太艳", fix: "调「上色降噪」：数值越大颜色越淡、越平滑" },
    ],
    always: false,
  },
  {
    id: "detect",
    n: 1,
    name: "文本检测",
    short: "找出文字在哪",
    does: "在整页里找出每一行文字的位置。找的是「行」，不是整个气泡。",
    output: "每行文字的框，加一张逐像素标出笔画的文字图",
    detail:
      "模型不直接画框：它一次给出两张图。一张给每个像素打「这里是一行字」的分数，高于「文字像素阈值」的像素连成一块块，每块套上最小矩形、平均分够「文字框阈值」的留下，再按「文字框外扩」撑大，就是每行的框。另一张逐像素标出哪些是字的笔画，第 5 步用它决定擦哪里。这一步漏掉的字，后面不会被翻译、也不会被擦掉；多找的（把花纹当成字），会被当作文字处理。",
    models: {
      key: "textDetector",
      label: "检测模型",
      options: [
        { value: "default", name: "DBNet（默认）", note: "对日漫竖排、横排都稳，推荐" },
        { value: "ctd", name: "CTD", note: "专为漫画训练，气泡里的字很准，背景字一般" },
        { value: "paddle", name: "Paddle", note: "对横排、中英文印刷体友好" },
      ],
    },
    symptoms: [
      { see: "小字、注音、细字没被找到", fix: "调高「检测分辨率」，或调低「文字框阈值」" },
      { see: "相邻两行被框成了一个", fix: "调高「文字像素阈值」，或调小「文字框外扩」" },
      { see: "花纹、网点被当成字", fix: "调高「文字框阈值」" },
      { see: "框只盖住字的一部分", fix: "调大「文字框外扩」" },
      { see: "黑底白字的字找不到", fix: "打开「反色检测」" },
    ],
    always: true,
  },
  {
    id: "ocr",
    n: 2,
    name: "文字识别",
    short: "把字认出来",
    does: "逐行把框里的图变成文字（OCR）。",
    output: "每一行的原文",
    detail:
      "认错的字会直接变成错的译文，所以译文怪的时候先看这一步认出了什么。这里还可以过滤掉气泡外的字，比如拟声词和背景字，它们就既不翻译也不擦掉。",
    models: {
      key: "ocrModel",
      label: "识别模型",
      options: [
        { value: "48px", name: "48px", note: "日文、英文都准，推荐" },
        { value: "32px", name: "32px", note: "轻量，快，准确率稍低" },
        { value: "48px_ctc", name: "48px CTC", note: "另一种解码方式，个别字体更准" },
        { value: "mocr", name: "Manga OCR", note: "专认日漫手写感字体，实验性，较慢" },
      ],
    },
    symptoms: [
      { see: "原文认错，译文莫名其妙", fix: "换识别模型试试，日漫可以试 Manga OCR" },
      { see: "拟声词、背景字也被翻译了", fix: "把「忽略气泡外的字」调到 5–10" },
      { see: "气泡里的正常对话被漏掉", fix: "把「忽略气泡外的字」调低或设为 0" },
    ],
    always: true,
  },
  {
    id: "merge",
    n: 3,
    name: "合并文本行",
    short: "拼成一段段话",
    does: "把属于同一个气泡的几行文字合成一段，得到一个个「文本区域」。",
    output: "文本区域：每块一段原文，带它在图上的范围",
    detail:
      "翻译以区域为单位，排版也排进区域里。两个气泡被合成一块，译文就会挤在一起；一句话被拆成两块，就会被拆开翻译。这一步没有可调的参数，它按行的距离和方向自动判断。",
    symptoms: [{ see: "两个气泡的话被拼在一起翻译", fix: "这一步不可调；可以在校对时手动改那块的译文" }],
    always: true,
  },
  {
    id: "translate",
    n: 4,
    name: "翻译",
    short: "译成目标语言",
    does: "把一页的所有区域一起交给翻译服务，带着上下文翻译。",
    output: "每个区域的译文",
    detail:
      "大模型翻译（DeepSeek、Gemini 等）会一次看到整页，能照顾前后文和语气；额外提示词、术语表都在这一步起作用。一批送几页由「每批送去翻译的页数」决定，多页一起送能让人名、称呼更一致。",
    symptoms: [
      { see: "人名、专有名词前后不一致", fix: "在「术语表」里固定译法，或调大每批页数" },
      { see: "语气不对、太书面", fix: "在「额外提示词」里写明想要的风格" },
      { see: "同一句每次译得不一样", fix: "调低「温度」" },
    ],
    always: true,
  },
  {
    id: "mask",
    n: 5,
    name: "遮罩细化",
    short: "圈出要擦的笔画",
    does: "拿第 1 步的笔画图，只留下落在文字框里的部分，贴着原图的笔画修一遍，再撑粗一圈，决定第 6 步擦掉哪些像素。",
    output: "最终遮罩：贴着字形的不规则区域，会被擦掉重画",
    detail:
      "框决定哪些笔画算数：哪个框都不沾的碎片（画面里的线条、没被检测成字的拟声词）会被扔掉。留下的按字号和「遮罩外扩」撑粗，盖住字的灰边和描边。遮罩太小，文字的边缘留在图上（残边、灰影）；太大，会把气泡边框、头发、线稿也一起擦掉重画。「遮罩形状」改成整框，就是把每行的框整块擦掉。",
    symptoms: [
      { see: "擦完还留着字的灰边、轮廓", fix: "调大「遮罩外扩」，每次加 5–10" },
      { see: "气泡边框、线稿被擦糊了", fix: "调小「遮罩外扩」" },
    ],
    always: true,
  },
  {
    id: "inpaint",
    n: 6,
    name: "去字修复",
    short: "擦掉原文、补背景",
    does: "用修图模型把遮罩里的内容重画成背景，不是简单涂白。",
    output: "没有原文的干净图",
    detail:
      "模型拿到的是原图加遮罩，只重画遮罩里的像素，遮罩外保持原样。遮罩贴着字形，字和字之间的背景还在，模型照着四周补细缝。白底气泡怎么修都干净；难的是字压在网点、画面或渐变上的情况，这时模型要「猜」被字挡住的背景，模型越好、修图尺寸越大，补得越自然，也越慢、越占显存。",
    models: {
      key: "inpainter",
      label: "修图模型",
      options: [
        { value: "lama_large", name: "LaMa Large", note: "效果最好，网点和画面也补得自然，推荐" },
        { value: "lama_mpe", name: "LaMa MPE", note: "更快，白底气泡足够" },
        { value: "default", name: "AOT", note: "轻量，复杂背景一般" },
        { value: "sd", name: "Stable Diffusion", note: "能补大面积，慢，可能画出不存在的东西" },
        { value: "none", name: "不修", note: "只把遮罩处涂白" },
        { value: "original", name: "保留原图", note: "不擦原文，译文直接叠上去" },
      ],
    },
    symptoms: [
      { see: "擦过的地方糊成一片、有色块", fix: "换 LaMa Large，或调大「修图尺寸」" },
      { see: "显存不够、报错", fix: "调小「修图尺寸」，或精度用 FP16" },
    ],
    always: true,
  },
  {
    id: "render",
    n: 7,
    name: "渲染排版",
    short: "把译文排进去",
    does: "把译文按区域的位置和大小排回图上：选横排或竖排、定字号、换行、描边。",
    output: "成品页",
    detail:
      "「自动」方向会同时看目标语言和区域的形状：译成中文时，竖长的气泡倾向竖排。字号会自动缩放到放得下；放不下时字会很小，可以用「最小字号」兜底，或在校对时手动改短译文。",
    symptoms: [
      { see: "字太小", fix: "调大「字号增减」，或设一个「最小字号」" },
      { see: "该横排的排成了竖排", fix: "「文字方向」改为横排；只想改一页可以在校对时改" },
      { see: "字和画面糊在一起看不清", fix: "保持描边，或设「文字颜色」" },
    ],
    always: true,
  },
];

export const STAGE_BY_ID = Object.fromEntries(STAGES.map((stage) => [stage.id, stage])) as Record<StageId, Stage>;

/** "1 文本检测", "0 预处理" */
export const stageTitle = (stage: Stage) => `${stage.n}　${stage.name}`;
