import {
  detectionResolutions,
  getTranslatorLabel,
  inpainterOptions,
  inpaintingSizes,
  languageOptions,
  ocrModelOptions,
  textDetectorOptions,
  translatorLabels,
} from "@/config";
import { getLocale, type Locale } from "@/i18n";
import type { TranslationSettings, TranslatorKey } from "@/types";
import type { StageId } from "@/pipeline/stages";
import {
  ADVANCED_BATCH_SLIDER_MAX,
  MAX_CONCURRENCY,
  MIN_PIPELINE_VALUE,
} from "@/utils/pipelineLimits";

export type SettingKey = keyof TranslationSettings;

export interface Option {
  value: string;
  label: string;
  labelEn?: string;
}

export type RowControl =
  | { type: "select"; options: Option[] | "fonts"; numeric?: boolean }
  | { type: "toggle" }
  | { type: "number"; min: number; max: number; step: number; unit?: string; unitEn?: string }
  | { type: "text"; placeholder?: string; placeholderEn?: string }
  | { type: "model" }
  | { type: "textarea"; placeholder?: string; placeholderEn?: string };

export interface SettingRow {
  key: SettingKey;
  label: string;
  labelEn?: string;
  hint?: string;
  hintEn?: string;
  /** Longer note behind the ？: what it does and when to change it. */
  help?: string;
  helpEn?: string;
  /** Extra words the search box should match. */
  keywords?: string;
  control: RowControl;
  /** Hidden when it has no effect with the current values. */
  visible?: (s: TranslationSettings) => boolean;
}

export interface SettingGroup {
  id: string;
  name: string;
  nameEn?: string;
  note: string;
  noteEn?: string;
  /** The pipeline step these settings belong to; absent for 速度. */
  stage?: StageId;
  rows: SettingRow[];
}

const opts = (
  values: Array<string | number>,
  label = (v: string) => v,
  labelEn?: (v: string) => string,
): Option[] =>
  values.map((v) => {
    const s = String(v);
    return labelEn ? { value: s, label: label(s), labelEn: labelEn(s) } : { value: s, label: label(s) };
  });

const usesLlm = (s: TranslationSettings) =>
  ["deepseek", "gemini", "antigravity", "openai", "custom_openai", "groq"].includes(
    s.translator,
  );

const supportsTemperature = (s: TranslationSettings) =>
  usesLlm(s) && s.translator !== "antigravity";

const TRANSLATOR_LABELS_EN: Record<TranslatorKey, string> = {
  deepseek: "DeepSeek (recommended)",
  gemini: "Google Gemini",
  antigravity: "Antigravity CLI (local subscription)",
  openai: "OpenAI (GPT-4o / GPT-4o-mini)",
  custom_openai: "Custom OpenAI-Compatible API",
  groq: "Groq (ultra-fast inference)",
  offline: "Offline Sugoi Model",
  sakura: "Sakura (light novel / manga)",
  qwen2: "Alibaba Qwen2 7B",
  qwen2_big: "Alibaba Qwen2 72B",
  nllb: "Meta NLLB (lightweight)",
  nllb_big: "Meta NLLB 3.3B",
  sugoi: "Sugoi V4 (Japanese manga)",
  jparacrawl: "JParaCrawl",
  jparacrawl_big: "JParaCrawl Big",
  m2m100: "M2M-100 (418M)",
  m2m100_big: "M2M-100 Big (1.2B)",
  mbart50: "mBART-50",
  youdao: "Youdao Translate",
  baidu: "Baidu Translate",
  deepl: "DeepL Translate",
  papago: "Naver Papago",
  caiyun: "Caiyun Translate",
  none: "Clean Only (no translation)",
};

const DETECTOR_LABELS_EN: Record<string, string> = {
  default: "Default (DBNet, recommended)",
  ctd: "CTD",
  paddle: "Paddle",
};

const OCR_LABELS_EN: Record<string, string> = {
  "48px": "48px OCR (recommended)",
  "32px": "32px OCR (lightweight)",
  "48px_ctc": "48px OCR CTC",
  mocr: "Manga OCR (experimental)",
};

const INPAINTER_LABELS_EN: Record<string, string> = {
  lama_large: "Lama Large (recommended)",
  default: "AOT",
  lama_mpe: "Lama MPE",
  sd: "SD",
  none: "None",
  original: "Original",
};

export function localizedTranslatorLabel(key: TranslatorKey | string, locale: Locale = getLocale()): string {
  if (locale === "en") {
    return (TRANSLATOR_LABELS_EN as Record<string, string>)[key] || getTranslatorLabel(key);
  }
  return getTranslatorLabel(key);
}

export const TRANSLATOR_OPTIONS: Option[] = (
  Object.keys(translatorLabels) as TranslatorKey[]
).map((key) => ({
  value: key,
  label: translatorLabels[key],
  labelEn: TRANSLATOR_LABELS_EN[key],
}));

const DETECTOR_OPTIONS: Option[] = textDetectorOptions.map((o) => ({
  ...o,
  labelEn: DETECTOR_LABELS_EN[o.value] ?? o.label,
}));

const OCR_OPTIONS: Option[] = ocrModelOptions.map((o) => ({
  ...o,
  labelEn: OCR_LABELS_EN[o.value] ?? o.label,
}));

const INPAINTER_OPTIONS: Option[] = inpainterOptions.map((o) => ({
  ...o,
  labelEn: INPAINTER_LABELS_EN[o.value] ?? o.label,
}));

export const SETTING_GROUPS: SettingGroup[] = [
  {
    id: "prepare",
    name: "0　预处理",
    nameEn: "0  Preprocess",
    note: "可选：先上色或放大",
    noteEn: "Optional: colorize or upscale first",
    stage: "prepare",
    rows: [
      {
        key: "enableUpscale",
        label: "先放大再处理",
        labelEn: "Upscale before detection",
        control: { type: "toggle" },
        keywords: "超分 upscale",
        help: "在找字之前先放大，适合分辨率低、字很小的扫描；很耗时间。",
        helpEn: "Upscales the page before text detection. Helpful for low-res scans with tiny text, but significantly slower.",
      },
      {
        key: "upscaler",
        label: "放大模型",
        labelEn: "Upscaler model",
        control: {
          type: "select",
          options: [
            { value: "esrgan", label: "RealESRGAN" },
            { value: "waifu2x", label: "Waifu2x" },
            { value: "4xultrasharp", label: "4xUltraSharp" },
          ],
        },
        visible: (s) => !!s.enableUpscale,
        help: "Waifu2x 线条最干净，RealESRGAN 通用，4xUltraSharp 最锐。",
        helpEn: "Waifu2x produces the cleanest line art, RealESRGAN is general-purpose, and 4xUltraSharp is the sharpest.",
      },
      {
        key: "upscaleRatio",
        label: "放大倍数",
        labelEn: "Upscale factor",
        control: {
          type: "select",
          options: opts([2, 3, 4], (v) => `${v} 倍`, (v) => `${v}x`),
          numeric: true,
        },
        visible: (s) => !!s.enableUpscale,
        help: "放大几倍。2 倍通常够用，倍数越高越慢。",
        helpEn: "How much to enlarge the page. 2x is usually enough; higher factors take much longer.",
      },
      {
        key: "revertUpscaling",
        label: "完成后缩回原尺寸",
        labelEn: "Revert to original size",
        control: { type: "toggle" },
        visible: (s) => !!s.enableUpscale,
        help: "翻译完再缩回原尺寸，文件不会变大。",
        helpEn: "Scales the finished page back down to its original dimensions so output files stay compact.",
      },
      {
        key: "enableColorize",
        label: "黑白上色",
        labelEn: "Colorize B&W",
        control: { type: "toggle" },
        keywords: "colorize",
        help: "给黑白页上色，在找字之前做。很耗时间和显存。",
        helpEn: "Adds color to black-and-white pages before text detection. Uses significant time and VRAM.",
      },
      {
        key: "colorizationSize",
        label: "上色尺寸",
        labelEn: "Colorization size",
        control: {
          type: "select",
          options: [
            { value: "576", label: "576 px（快）", labelEn: "576 px (fast)" },
            { value: "1024", label: "1024 px（细）", labelEn: "1024 px (detailed)" },
          ],
          numeric: true,
        },
        visible: (s) => !!s.enableColorize,
        help: "上色时把页面缩放到多大。1024 更细，576 更快。",
        helpEn: "Target size during colorization. 1024 px is more detailed; 576 px is faster.",
      },
      {
        key: "denoiseSigma",
        label: "上色降噪",
        labelEn: "Colorization denoise",
        control: { type: "number", min: 0, max: 100, step: 5 },
        visible: (s) => !!s.enableColorize,
        help: "影响上色的浓淡：越大颜色越淡、越平滑。",
        helpEn: "Controls color saturation and smoothing. Higher values produce softer, paler colors.",
      },
    ],
  },
  {
    id: "detect",
    name: "1　文本检测",
    nameEn: "1  Text Detection",
    note: "找出每行字在哪",
    noteEn: "Locate every line of text",
    stage: "detect",
    rows: [
      {
        key: "textDetector",
        label: "检测模型",
        labelEn: "Detector model",
        control: { type: "select", options: DETECTOR_OPTIONS },
        help: "决定能不能找到字。漏字多可以换一个模型对比。",
        helpEn: "Determines how reliably text is found. Try another model if lines are frequently missed.",
      },
      {
        key: "detectionResolution",
        label: "检测分辨率",
        labelEn: "Detection resolution",
        hint: "大图或小字多时调高，会更慢",
        hintEn: "Raise for large pages or small text (slower)",
        control: {
          type: "select",
          options: opts(detectionResolutions, (v) => `${v} px`),
        },
        help: "把页面缩放到多大再找字。越大越能找到小字和注音，越慢、越占显存。漏小字时调高。",
        helpEn: "Size the page is scaled to for detection. Higher values catch smaller text and furigana, but are slower and use more VRAM.",
      },
      {
        key: "customBoxThreshold",
        label: "文字框阈值",
        labelEn: "Text box threshold",
        hint: "调低能找到更淡的字，也更容易误判",
        hintEn: "Lower catches fainter text, but adds false positives",
        control: { type: "number", min: 0.1, max: 0.9, step: 0.05 },
        keywords: "threshold",
        help: "切出来的每一块，平均分数要高于这个值才算一行字。调低能找到更淡、更小的字，也更容易把花纹、拟声词当成字；把花纹当字时调高。",
        helpEn: "Minimum average score for a detected region to count as text. Lower it for faint or tiny text; raise it if patterns or SFX are mistaken for dialogue.",
      },
      {
        key: "customTextThreshold",
        label: "文字像素阈值",
        labelEn: "Text pixel threshold",
        hint: "一般不用动",
        hintEn: "Usually leave as default",
        control: { type: "number", min: 0.1, max: 0.9, step: 0.05 },
        keywords: "text threshold 概率图 probability",
        help: "检测模型给每个像素打「像不像字」的分数，高于这个值的像素连成一块，再套成框。调低块会变大、相邻的行容易粘在一起；调高块会变瘦、淡的字会断开或消失。实验室里「拆开看」第 1 步可以拖动预览。",
        helpEn: "Per-pixel text probability threshold before grouping into boxes. Lowering merges nearby lines; raising thins boxes and may drop faint text. Preview live in Lab step 1.",
      },
      {
        key: "customUnclipRatio",
        label: "文字框外扩",
        labelEn: "Box expansion (unclip)",
        control: { type: "number", min: 1, max: 4, step: 0.1 },
        keywords: "unclip",
        help: "模型画出的文字区域比字本身瘦一圈，这里决定往外撑多少形成框。框只盖住字的一部分时调大；框连到旁边的东西时调小。",
        helpEn: "Expands raw detected masks outward into text boxes. Increase if boxes clip characters; decrease if boxes bleed into adjacent regions.",
      },
      {
        key: "detInvert",
        label: "反色检测（白字黑底）",
        labelEn: "Invert colors (white on black)",
        control: { type: "toggle" },
        help: "先把页面黑白颠倒再找字，用于黑底白字。普通页面不要开，会变慢。",
        helpEn: "Inverts page colors before detection to catch light text on dark backgrounds. Keep off for normal pages to avoid extra overhead.",
      },
    ],
  },
  {
    id: "ocr",
    name: "2　文字识别",
    nameEn: "2  Text Recognition (OCR)",
    note: "把字认出来、过滤背景字",
    noteEn: "Read text and filter background noise",
    stage: "ocr",
    rows: [
      {
        key: "ocrModel",
        label: "识别模型",
        labelEn: "OCR model",
        control: { type: "select", options: OCR_OPTIONS },
        keywords: "OCR",
        help: "决定字认得准不准。原文认错、译文怪的时候换一个试试。",
        helpEn: "Controls character recognition accuracy. Switch models if source text is misread or translations look off.",
      },
      {
        key: "ignoreBubble",
        label: "忽略气泡外的字",
        labelEn: "Ignore text outside bubbles",
        hint: "0 为不忽略；越高越只保留气泡里的字",
        hintEn: "0 = keep all; higher keeps only speech bubbles",
        control: { type: "number", min: 0, max: 50, step: 5 },
        keywords: "拟声词 背景字 sfx background",
        help: "过滤气泡外的字（拟声词、背景字），它们就不翻译也不擦。0 为不过滤，推荐 5–10；太高会把正常对话也过滤掉。",
        helpEn: "Filters out text outside speech bubbles (SFX, background signs) so it is neither translated nor erased. 0 disables filtering; 5–10 is recommended.",
      },
    ],
  },
  {
    id: "translate",
    name: "4　翻译",
    nameEn: "4  Translation",
    note: "翻译服务、语言和提示词",
    noteEn: "Provider, target language, and prompts",
    stage: "translate",
    rows: [
      {
        key: "translator",
        label: "翻译服务",
        labelEn: "Translation provider",
        control: { type: "select", options: TRANSLATOR_OPTIONS },
        keywords: "引擎 模型 服务 engine provider",
        help: "大模型（DeepSeek、Gemini 等）能看整页上下文，译得最自然；离线翻译不联网但质量一般。",
        helpEn: "LLMs (DeepSeek, Gemini, etc.) see full-page context for natural dialogue; offline engines need no internet but have lower quality.",
      },
      {
        key: "targetLanguage",
        label: "译文语言",
        labelEn: "Target language",
        control: { type: "select", options: languageOptions },
        keywords: "目标 语言 language",
        help: "译成哪种语言；也会影响自动排版方向（中文、日文更容易竖排）。",
        helpEn: "Language to translate into; also guides automatic text orientation (e.g. vertical for CJK).",
      },
      {
        key: "llmModel",
        label: "模型名",
        labelEn: "Model name",
        hint: "连上 Key 或检测本机 CLI 后会自动取到可用模型",
        hintEn: "Auto-populated after connecting a key or detecting local CLI",
        control: { type: "model" },
        visible: usesLlm,
        keywords: "model",
        help: "同一服务的不同模型：大模型更准更贵，lite / flash / helium-low 类更快更省配额。",
        helpEn: "Choose a model from this provider: larger models are more accurate; lite / flash / helium-low models are faster and cheaper.",
      },
      {
        key: "temperature",
        label: "温度",
        labelEn: "Temperature",
        hint: "越高越有变化，越低越稳定",
        hintEn: "Higher = more varied, lower = more consistent",
        control: { type: "number", min: 0, max: 1, step: 0.05 },
        visible: supportsTemperature,
        keywords: "temperature 随机 randomness",
        help: "控制译文的随机性。0.1–0.3 稳定、前后一致；调高会更有变化，也更容易乱译。",
        helpEn: "Controls translation randomness. 0.1–0.3 keeps phrasing steady and consistent; higher values add variety but risk hallucinations.",
      },
      {
        key: "systemPrompt",
        label: "额外提示词",
        labelEn: "Extra instructions",
        hint: "会加在给模型的说明后面，例如人名译法、语气",
        hintEn: "Appended to the model prompt, e.g. tone or honorifics",
        control: {
          type: "textarea",
          placeholder: "例如：人物对话用口语，保留日式敬称",
          placeholderEn: "e.g. Use casual spoken dialogue and keep Japanese honorifics",
        },
        visible: usesLlm,
        keywords: "prompt 提示",
        help: "附加给大模型的要求，例如称呼怎么译、用什么语气。只对大模型有效。",
        helpEn: "Additional guidance for LLM translators, such as character names, tone, or style rules. Only applies to LLM providers.",
      },
      {
        key: "skipLang",
        label: "跳过这些语言的文字",
        labelEn: "Skip source languages",
        hint: "用逗号分隔的语言代码，例如 CHS,ENG",
        hintEn: "Comma-separated codes, e.g. CHS,ENG",
        control: { type: "text", placeholder: "不跳过", placeholderEn: "None" },
        keywords: "过滤 filter skip",
        help: "原文已经是这些语言的区域会原样保留，例如页面里本来就有的中文。",
        helpEn: "Text regions already in these languages are left untouched (e.g. existing English text on a page).",
      },
    ],
  },
  {
    id: "mask",
    name: "5　遮罩细化",
    nameEn: "5  Mask Refinement",
    note: "决定擦掉哪些像素",
    noteEn: "Choose which pixels to erase",
    stage: "mask",
    rows: [
      {
        key: "maskDilationOffset",
        label: "遮罩外扩",
        labelEn: "Mask dilation",
        hint: "原文擦不干净时调大",
        hintEn: "Increase if faint traces of original text remain",
        control: { type: "number", min: 0, max: 60, step: 1 },
        keywords: "遮罩 mask 外扩 膨胀 dilation",
        help: "把要擦的笔画往外撑粗。数值越大撑得越粗，大字比小字撑得多；它不是像素数，默认 30 大约是往外扩十来个像素。留下字的灰边、轮廓时调大；擦坏了气泡边框和线稿时调小。",
        helpEn: "Expands the erase mask around text strokes (scaled to font size; default 30 is roughly a dozen pixels). Increase if text outlines linger; decrease if bubble borders or line art get erased.",
      },
      {
        key: "maskMethod",
        label: "遮罩形状",
        labelEn: "Mask shape",
        hint: "一般用贴字形",
        hintEn: "Fit text strokes works best in most cases",
        control: {
          type: "select",
          options: [
            { value: "fit_text", label: "贴字形（推荐）", labelEn: "Fit text strokes (recommended)" },
            { value: "fill", label: "整框", labelEn: "Fill whole box" },
          ],
        },
        keywords: "遮罩 mask fill 整框 方框",
        help: "贴字形：只擦字的笔画，字之间露出的背景保留原样，修图模型只补细缝。整框：把每行字的框整块擦掉重画，字压在画面上时补出的范围大得多，主要用来对比。",
        helpEn: "Fit text strokes erases only glyphs so background art between letters stays intact. Fill whole box erases each bounding box completely — mainly useful for comparison.",
      },
    ],
  },
  {
    id: "inpaint",
    name: "6　去字修复",
    nameEn: "6  Inpainting",
    note: "擦掉原文、补画背景",
    noteEn: "Erase original text and rebuild art",
    stage: "inpaint",
    rows: [
      {
        key: "inpainter",
        label: "修图模型",
        labelEn: "Inpainter model",
        control: { type: "select", options: INPAINTER_OPTIONS },
        keywords: "inpaint lama",
        help: "决定擦掉原文后补出的背景好不好。字压在网点、画面上时差别最明显。",
        helpEn: "Controls how cleanly artwork behind erased text is reconstructed — most noticeable over screentones and backgrounds.",
      },
      {
        key: "inpaintingSize",
        label: "修图尺寸",
        labelEn: "Inpainting size",
        control: {
          type: "select",
          options: opts(inpaintingSizes, (v) => `${v} px`),
        },
        help: "背景是纯色（比如白色对话框）的文字直接填色；其余的只裁出文字周围，按原图分辨率修补。这里是每块最多按多大来修：超出的才缩小。一般 1024 就够，显存不够报错时调小。",
        helpEn: "Solid bubbles are filled directly; complex areas are cropped and inpainted at full detail up to this max size. 1024 px is usually enough; lower it if VRAM runs out.",
      },
      {
        key: "inpaintingPrecision",
        label: "修图精度",
        labelEn: "Inpainting precision",
        control: {
          type: "select",
          options: [
            { value: "fp16", label: "FP16（省显存）", labelEn: "FP16 (lower VRAM)" },
            { value: "bf16", label: "BF16", labelEn: "BF16" },
            { value: "fp32", label: "FP32（最准，最占显存）", labelEn: "FP32 (highest precision, most VRAM)" },
          ],
        },
        help: "LaMa 的计算精度。FP16、BF16 省显存，效果几乎一样；只有出现色块、花屏时再试 FP32。",
        helpEn: "Floating-point precision for LaMa. FP16 and BF16 save VRAM with nearly identical quality; try FP32 only if color blocks or artifacts appear.",
      },
    ],
  },
  {
    id: "render",
    name: "7　渲染排版",
    nameEn: "7  Typesetting & Render",
    note: "字体、方向和字号",
    noteEn: "Font, orientation, and sizing",
    stage: "render",
    rows: [
      {
        key: "renderTextDirection",
        label: "文字方向",
        labelEn: "Text direction",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动", labelEn: "Auto" },
            { value: "vertical", label: "竖排", labelEn: "Vertical" },
            { value: "horizontal", label: "横排", labelEn: "Horizontal" },
          ],
        },
        keywords: "竖排 横排 vertical horizontal orientation",
        help: "自动会看目标语言和气泡形状；整本都想横排或竖排时再固定。",
        helpEn: "Auto picks orientation from target language and bubble shape. Force Horizontal or Vertical to keep the whole book uniform.",
      },
      {
        key: "fontPath",
        label: "字体",
        labelEn: "Font",
        control: { type: "select", options: "fonts" },
        help: "译文用的字体。",
        helpEn: "Font used to render translated text.",
      },
      {
        key: "fontSizeOffset",
        label: "字号增减",
        labelEn: "Font size offset",
        control: { type: "number", min: -10, max: 10, step: 1 },
        keywords: "字号 font size",
        help: "在自动算出的字号上统一加减。整本字都偏小时调大。",
        helpEn: "Adds or subtracts a uniform offset from auto-calculated font sizes. Increase if dialogue looks too small.",
      },
      {
        key: "fontSizeMinimum",
        label: "最小字号",
        labelEn: "Minimum font size",
        hint: "-1 为自动",
        hintEn: "-1 = auto",
        control: { type: "number", min: -1, max: 60, step: 1 },
        keywords: "字号 font size",
        help: "字号的下限，避免长译文被缩得太小；设了以后长句可能超出气泡。",
        helpEn: "Floor for rendered font size so long lines don't shrink too small. Setting a floor may cause long lines to overflow bubbles.",
      },
      {
        key: "alignment",
        label: "对齐",
        labelEn: "Alignment",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动", labelEn: "Auto" },
            { value: "left", label: "左对齐", labelEn: "Left" },
            { value: "center", label: "居中", labelEn: "Center" },
            { value: "right", label: "右对齐", labelEn: "Right" },
          ],
        },
        help: "多行译文的对齐方式。自动会按横竖排选择。",
        helpEn: "Alignment for multi-line translations. Auto adapts to horizontal or vertical layout.",
      },
      {
        key: "lineSpacing",
        label: "行距",
        labelEn: "Line spacing",
        control: { type: "number", min: -5, max: 15, step: 1 },
        help: "行与行之间的距离，正数更松。",
        helpEn: "Spacing between lines of text; positive values add more breathing room.",
      },
      {
        key: "fontColor",
        label: "文字颜色",
        labelEn: "Text color",
        hint: "留空自动取原文颜色",
        hintEn: "Leave blank to match original color",
        control: { type: "text", placeholder: "自动", placeholderEn: "Auto" },
        help: "留空时自动取原文的颜色；填颜色值（如 #000000）统一使用。",
        helpEn: "Automatically matches original text color when blank. Enter a hex code (e.g. #000000) to force one color.",
      },
      {
        key: "disableFontBorder",
        label: "不加描边",
        labelEn: "Disable text outline",
        control: { type: "toggle" },
        keywords: "描边 stroke border outline",
        help: "默认会给字加一圈描边，让字在画面上也看得清；白底气泡里可以关掉。",
        helpEn: "A stroke outline is added by default for readability over artwork; turn off for cleaner text inside plain white bubbles.",
      },
      {
        key: "uppercase",
        label: "英文全大写",
        labelEn: "Uppercase English",
        control: { type: "toggle" },
        help: "译成英文时全部大写，符合美漫习惯。",
        helpEn: "Renders English translations in ALL CAPS, matching traditional Western comic lettering.",
      },
    ],
  },
  {
    id: "perf",
    name: "运行速度",
    nameEn: "Performance",
    note: "显存和并发",
    noteEn: "Memory and concurrency",
    rows: [
      {
        key: "vramProfile",
        label: "显存模式",
        labelEn: "Memory mode",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动", labelEn: "Auto" },
            { value: "high", label: "全速（专心翻译时）", labelEn: "Full speed (dedicated)" },
            { value: "low", label: "省显存（逐页处理）", labelEn: "Low memory (page by page)" },
          ],
        },
        keywords: "显存 vram memory ram",
        help: "自动：引擎最多用这台电脑六成的内存，给浏览器和别的软件留出空间，按内存决定放几页进来、显卡一批算几页。全速：电脑专门用来翻译时选，引擎可以用到八成五，显卡一批也能放更多页；系统仍然会留 1.5 GB，也不会超过显卡的安全上限。省内存：一次只处理 1 页、每页后清空显存，最慢但最稳。",
        helpEn: "Auto: uses up to 60% of system RAM, leaving headroom for other apps. Full speed: uses up to 85% when the machine is dedicated to translating (keeping 1.5 GB free and respecting GPU limits). Low memory: processes one page at a time and flushes VRAM after each page — slowest but safest.",
      },
      {
        key: "maxConcurrency",
        label: "翻译同时请求数",
        labelEn: "Concurrent translation requests",
        control: {
          type: "number",
          min: MIN_PIPELINE_VALUE,
          max: MAX_CONCURRENCY,
          step: 1,
        },
        keywords: "并发 同时处理 页数 concurrency parallel",
        help: "同时最多向翻译服务发几个请求。在这以内引擎自己调：按每个请求要多久、页面多快送到翻译，发刚好够用的数；服务限流时自动减半、再慢慢加回来。一般留最大就行，服务限得紧（比如免费额度）时再调小。",
        helpEn: "Maximum simultaneous requests to the translation provider. The engine adapts automatically based on latency and backs off on rate limits. Leave at max unless your API has strict rate limits.",
      },
      {
        key: "batchSize",
        label: "显卡一批最多几页",
        labelEn: "Max GPU batch size",
        control: {
          type: "number",
          min: MIN_PIPELINE_VALUE,
          max: ADVANCED_BATCH_SLIDER_MAX,
          step: 1,
        },
        keywords: "批量 batch gpu",
        help: "检测、文字识别、去字修复时，最多把几页合成一批一起算。实际一批放几页由引擎按显存预算决定，不会超过这里的数。翻译总是一页一个请求。",
        helpEn: "Maximum pages batched together during detection, OCR, and inpainting. Actual batch size is capped dynamically by the memory budget. Translation always sends one request per page.",
      },
    ],
  },
];

export const ALL_ROWS: SettingRow[] = SETTING_GROUPS.flatMap((g) => g.rows);

export function localizedGroupName(group: SettingGroup, locale: Locale = getLocale()): string {
  return locale === "en" && group.nameEn ? group.nameEn : group.name;
}

export function localizedGroupNote(group: SettingGroup, locale: Locale = getLocale()): string {
  return locale === "en" && group.noteEn ? group.noteEn : group.note;
}

export function localizedRowLabel(row: SettingRow, locale: Locale = getLocale()): string {
  return locale === "en" && row.labelEn ? row.labelEn : row.label;
}

export function localizedRowHint(row: SettingRow, locale: Locale = getLocale()): string | undefined {
  return locale === "en" && row.hintEn ? row.hintEn : row.hint;
}

export function localizedRowHelp(row: SettingRow, locale: Locale = getLocale()): string | undefined {
  return locale === "en" && row.helpEn ? row.helpEn : row.help;
}

export function localizedOptionLabel(option: Option, locale: Locale = getLocale()): string {
  return locale === "en" && option.labelEn ? option.labelEn : option.label;
}

export function localizedPlaceholder(
  control: Extract<RowControl, { placeholder?: string }>,
  locale: Locale = getLocale(),
): string | undefined {
  return locale === "en" && control.placeholderEn ? control.placeholderEn : control.placeholder;
}

export function localizedUnit(
  control: Extract<RowControl, { type: "number" }>,
  locale: Locale = getLocale(),
): string | undefined {
  return locale === "en" && control.unitEn ? control.unitEn : control.unit;
}

export function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b))
    return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  if ((a === undefined || a === "") && (b === undefined || b === ""))
    return true;
  return a === b;
}

/** Rows whose value differs from the baseline the user started from. */
export function changedKeys(
  settings: TranslationSettings,
  baseline: Partial<TranslationSettings>,
): Set<SettingKey> {
  const out = new Set<SettingKey>();
  for (const row of ALL_ROWS) {
    if (!(row.key in baseline)) continue;
    if (!sameValue(settings[row.key], baseline[row.key])) out.add(row.key);
  }
  return out;
}

export function matchesQuery(
  row: SettingRow,
  group: SettingGroup,
  query: string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [
    row.label,
    row.labelEn,
    row.hint,
    row.hintEn,
    row.help,
    row.helpEn,
    row.keywords,
    group.name,
    group.nameEn,
    group.note,
    group.noteEn,
    String(row.key),
  ]
    .filter(Boolean)
    .some((text) => text!.toLowerCase().includes(q));
}
