import {
  detectionResolutions,
  inpainterOptions,
  inpaintingSizes,
  languageOptions,
  ocrModelOptions,
  textDetectorOptions,
  translatorLabels,
} from "@/config";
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
}

export type RowControl =
  | { type: "select"; options: Option[] | "fonts"; numeric?: boolean }
  | { type: "toggle" }
  | { type: "number"; min: number; max: number; step: number; unit?: string }
  | { type: "text"; placeholder?: string }
  | { type: "model" }
  | { type: "textarea"; placeholder?: string };

export interface SettingRow {
  key: SettingKey;
  label: string;
  hint?: string;
  /** Longer note behind the ？: what it does and when to change it. */
  help?: string;
  /** Extra words the search box should match. */
  keywords?: string;
  control: RowControl;
  /** Hidden when it has no effect with the current values. */
  visible?: (s: TranslationSettings) => boolean;
}

export interface SettingGroup {
  id: string;
  name: string;
  note: string;
  /** The pipeline step these settings belong to; absent for 速度. */
  stage?: StageId;
  rows: SettingRow[];
}

const opts = (
  values: Array<string | number>,
  label = (v: string) => v,
): Option[] =>
  values.map((v) => ({ value: String(v), label: label(String(v)) }));

const usesLlm = (s: TranslationSettings) =>
  ["deepseek", "gemini", "antigravity", "openai", "custom_openai", "groq"].includes(
    s.translator,
  );

const supportsTemperature = (s: TranslationSettings) =>
  usesLlm(s) && s.translator !== "antigravity";

export const TRANSLATOR_OPTIONS: Option[] = (
  Object.keys(translatorLabels) as TranslatorKey[]
).map((key) => ({
  value: key,
  label: translatorLabels[key],
}));

export const SETTING_GROUPS: SettingGroup[] = [
  {
    id: "prepare",
    name: "0　预处理",
    note: "可选：先上色或放大",
    stage: "prepare",
    rows: [
      {
        key: "enableUpscale",
        label: "先放大再处理",
        control: { type: "toggle" },
        keywords: "超分 upscale",
        help: "在找字之前先放大，适合分辨率低、字很小的扫描；很耗时间。",
      },
      {
        key: "upscaler",
        label: "放大模型",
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
      },
      {
        key: "upscaleRatio",
        label: "放大倍数",
        control: {
          type: "select",
          options: opts([2, 3, 4], (v) => `${v} 倍`),
          numeric: true,
        },
        visible: (s) => !!s.enableUpscale,
        help: "放大几倍。2 倍通常够用，倍数越高越慢。",
      },
      {
        key: "revertUpscaling",
        label: "完成后缩回原尺寸",
        control: { type: "toggle" },
        visible: (s) => !!s.enableUpscale,
        help: "翻译完再缩回原尺寸，文件不会变大。",
      },
      {
        key: "enableColorize",
        label: "黑白上色",
        control: { type: "toggle" },
        keywords: "colorize",
        help: "给黑白页上色，在找字之前做。很耗时间和显存。",
      },
      {
        key: "colorizationSize",
        label: "上色尺寸",
        control: {
          type: "select",
          options: [
            { value: "576", label: "576 px（快）" },
            { value: "1024", label: "1024 px（细）" },
          ],
          numeric: true,
        },
        visible: (s) => !!s.enableColorize,
        help: "上色时把页面缩放到多大。1024 更细，576 更快。",
      },
      {
        key: "denoiseSigma",
        label: "上色降噪",
        control: { type: "number", min: 0, max: 100, step: 5 },
        visible: (s) => !!s.enableColorize,
        help: "影响上色的浓淡：越大颜色越淡、越平滑。",
      },
    ],
  },
  {
    id: "detect",
    name: "1　文本检测",
    note: "找出每行字在哪",
    stage: "detect",
    rows: [
      {
        key: "textDetector",
        label: "检测模型",
        control: { type: "select", options: textDetectorOptions },
        help: "决定能不能找到字。漏字多可以换一个模型对比。",
      },
      {
        key: "detectionResolution",
        label: "检测分辨率",
        hint: "大图或小字多时调高，会更慢",
        control: {
          type: "select",
          options: opts(detectionResolutions, (v) => `${v} px`),
        },
        help: "把页面缩放到多大再找字。越大越能找到小字和注音，越慢、越占显存。漏小字时调高。",
      },
      {
        key: "customBoxThreshold",
        label: "文字框阈值",
        hint: "调低能找到更淡的字，也更容易误判",
        control: { type: "number", min: 0.1, max: 0.9, step: 0.05 },
        keywords: "threshold",
        help: "切出来的每一块，平均分数要高于这个值才算一行字。调低能找到更淡、更小的字，也更容易把花纹、拟声词当成字；把花纹当字时调高。",
      },
      {
        key: "customTextThreshold",
        label: "文字像素阈值",
        hint: "一般不用动",
        control: { type: "number", min: 0.1, max: 0.9, step: 0.05 },
        keywords: "text threshold 概率图",
        help: "检测模型给每个像素打「像不像字」的分数，高于这个值的像素连成一块，再套成框。调低块会变大、相邻的行容易粘在一起；调高块会变瘦、淡的字会断开或消失。实验室里「拆开看」第 1 步可以拖动预览。",
      },
      {
        key: "customUnclipRatio",
        label: "文字框外扩",
        control: { type: "number", min: 1, max: 4, step: 0.1 },
        keywords: "unclip",
        help: "模型画出的文字区域比字本身瘦一圈，这里决定往外撑多少形成框。框只盖住字的一部分时调大；框连到旁边的东西时调小。",
      },
      {
        key: "detInvert",
        label: "反色检测（白字黑底）",
        control: { type: "toggle" },
        help: "先把页面黑白颠倒再找字，用于黑底白字。普通页面不要开，会变慢。",
      },
    ],
  },
  {
    id: "ocr",
    name: "2　文字识别",
    note: "把字认出来、过滤背景字",
    stage: "ocr",
    rows: [
      {
        key: "ocrModel",
        label: "识别模型",
        control: { type: "select", options: ocrModelOptions },
        keywords: "OCR",
        help: "决定字认得准不准。原文认错、译文怪的时候换一个试试。",
      },
      {
        key: "ignoreBubble",
        label: "忽略气泡外的字",
        hint: "0 为不忽略；越高越只保留气泡里的字",
        control: { type: "number", min: 0, max: 50, step: 5 },
        keywords: "拟声词 背景字",
        help: "过滤气泡外的字（拟声词、背景字），它们就不翻译也不擦。0 为不过滤，推荐 5–10；太高会把正常对话也过滤掉。",
      },
    ],
  },
  {
    id: "translate",
    name: "4　翻译",
    note: "翻译服务、语言和提示词",
    stage: "translate",
    rows: [
      {
        key: "translator",
        label: "翻译服务",
        control: { type: "select", options: TRANSLATOR_OPTIONS },
        keywords: "引擎 模型 服务",
        help: "大模型（DeepSeek、Gemini 等）能看整页上下文，译得最自然；离线翻译不联网但质量一般。",
      },
      {
        key: "targetLanguage",
        label: "译文语言",
        control: { type: "select", options: languageOptions },
        keywords: "目标 语言",
        help: "译成哪种语言；也会影响自动排版方向（中文、日文更容易竖排）。",
      },
      {
        key: "llmModel",
        label: "模型名",
        hint: "连上 Key 或检测本机 CLI 后会自动取到可用模型",
        control: { type: "model" },
        visible: usesLlm,
        keywords: "model",
        help: "同一服务的不同模型：大模型更准更贵，lite / flash / helium-low 类更快更省配额。",
      },
      {
        key: "temperature",
        label: "温度",
        hint: "越高越有变化，越低越稳定",
        control: { type: "number", min: 0, max: 1, step: 0.05 },
        visible: supportsTemperature,
        keywords: "temperature 随机",
        help: "控制译文的随机性。0.1–0.3 稳定、前后一致；调高会更有变化，也更容易乱译。",
      },
      {
        key: "systemPrompt",
        label: "额外提示词",
        hint: "会加在给模型的说明后面，例如人名译法、语气",
        control: {
          type: "textarea",
          placeholder: "例如：人物对话用口语，保留日式敬称",
        },
        visible: usesLlm,
        keywords: "prompt 提示",
        help: "附加给大模型的要求，例如称呼怎么译、用什么语气。只对大模型有效。",
      },
      {
        key: "skipLang",
        label: "跳过这些语言的文字",
        hint: "用逗号分隔的语言代码，例如 CHS,ENG",
        control: { type: "text", placeholder: "不跳过" },
        keywords: "过滤",
        help: "原文已经是这些语言的区域会原样保留，例如页面里本来就有的中文。",
      },
    ],
  },
  {
    id: "mask",
    name: "5　遮罩细化",
    note: "决定擦掉哪些像素",
    stage: "mask",
    rows: [
      {
        key: "maskDilationOffset",
        label: "遮罩外扩",
        hint: "原文擦不干净时调大",
        control: { type: "number", min: 0, max: 60, step: 1 },
        keywords: "遮罩 mask 外扩 膨胀 dilation",
        help: "把要擦的笔画往外撑粗。数值越大撑得越粗，大字比小字撑得多；它不是像素数，默认 30 大约是往外扩十来个像素。留下字的灰边、轮廓时调大；擦坏了气泡边框和线稿时调小。",
      },
      {
        key: "maskMethod",
        label: "遮罩形状",
        hint: "一般用贴字形",
        control: {
          type: "select",
          options: [
            { value: "fit_text", label: "贴字形（推荐）" },
            { value: "fill", label: "整框" },
          ],
        },
        keywords: "遮罩 mask fill 整框 方框",
        help: "贴字形：只擦字的笔画，字之间露出的背景保留原样，修图模型只补细缝。整框：把每行字的框整块擦掉重画，字压在画面上时补出的范围大得多，主要用来对比。",
      },
    ],
  },
  {
    id: "inpaint",
    name: "6　去字修复",
    note: "擦掉原文、补画背景",
    stage: "inpaint",
    rows: [
      {
        key: "inpainter",
        label: "修图模型",
        control: { type: "select", options: inpainterOptions },
        keywords: "inpaint lama",
        help: "决定擦掉原文后补出的背景好不好。字压在网点、画面上时差别最明显。",
      },
      {
        key: "inpaintingSize",
        label: "修图尺寸",
        control: {
          type: "select",
          options: opts(inpaintingSizes, (v) => `${v} px`),
        },
        help: "背景是纯色（比如白色对话框）的文字直接填色；其余的只裁出文字周围，按原图分辨率修补。这里是每块最多按多大来修：超出的才缩小。一般 1024 就够，显存不够报错时调小。",
      },
      {
        key: "inpaintingPrecision",
        label: "修图精度",
        control: {
          type: "select",
          options: [
            { value: "fp16", label: "FP16（省显存）" },
            { value: "bf16", label: "BF16" },
            { value: "fp32", label: "FP32（最准，最占显存）" },
          ],
        },
        help: "LaMa 的计算精度。FP16、BF16 省显存，效果几乎一样；只有出现色块、花屏时再试 FP32。",
      },
    ],
  },
  {
    id: "render",
    name: "7　渲染排版",
    note: "字体、方向和字号",
    stage: "render",
    rows: [
      {
        key: "renderTextDirection",
        label: "文字方向",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动" },
            { value: "vertical", label: "竖排" },
            { value: "horizontal", label: "横排" },
          ],
        },
        keywords: "竖排 横排",
        help: "自动会看目标语言和气泡形状；整本都想横排或竖排时再固定。",
      },
      {
        key: "fontPath",
        label: "字体",
        control: { type: "select", options: "fonts" },
        help: "译文用的字体。",
      },
      {
        key: "fontSizeOffset",
        label: "字号增减",
        control: { type: "number", min: -10, max: 10, step: 1 },
        keywords: "字号",
        help: "在自动算出的字号上统一加减。整本字都偏小时调大。",
      },
      {
        key: "fontSizeMinimum",
        label: "最小字号",
        hint: "-1 为自动",
        control: { type: "number", min: -1, max: 60, step: 1 },
        keywords: "字号",
        help: "字号的下限，避免长译文被缩得太小；设了以后长句可能超出气泡。",
      },
      {
        key: "alignment",
        label: "对齐",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动" },
            { value: "left", label: "左对齐" },
            { value: "center", label: "居中" },
            { value: "right", label: "右对齐" },
          ],
        },
        help: "多行译文的对齐方式。自动会按横竖排选择。",
      },
      {
        key: "lineSpacing",
        label: "行距",
        control: { type: "number", min: -5, max: 15, step: 1 },
        help: "行与行之间的距离，正数更松。",
      },
      {
        key: "fontColor",
        label: "文字颜色",
        hint: "留空自动取原文颜色",
        control: { type: "text", placeholder: "自动" },
        help: "留空时自动取原文的颜色；填颜色值（如 #000000）统一使用。",
      },
      {
        key: "disableFontBorder",
        label: "不加描边",
        control: { type: "toggle" },
        keywords: "描边",
        help: "默认会给字加一圈描边，让字在画面上也看得清；白底气泡里可以关掉。",
      },
      {
        key: "uppercase",
        label: "英文全大写",
        control: { type: "toggle" },
        help: "译成英文时全部大写，符合美漫习惯。",
      },
    ],
  },
  {
    id: "perf",
    name: "运行速度",
    note: "显存和并发",
    rows: [
      {
        key: "vramProfile",
        label: "显存模式",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动" },
            { value: "high", label: "全速（专心翻译时）" },
            { value: "low", label: "省显存（逐页处理）" },
          ],
        },
        keywords: "显存 vram",
        help: "自动：引擎最多用这台电脑六成的内存，给浏览器和别的软件留出空间，按内存决定放几页进来、显卡一批算几页。全速：电脑专门用来翻译时选，引擎可以用到八成五，显卡一批也能放更多页；系统仍然会留 1.5 GB，也不会超过显卡的安全上限。省内存：一次只处理 1 页、每页后清空显存，最慢但最稳。",
      },
      {
        key: "maxConcurrency",
        label: "翻译同时请求数",
        control: {
          type: "number",
          min: MIN_PIPELINE_VALUE,
          max: MAX_CONCURRENCY,
          step: 1,
        },
        keywords: "并发 同时处理 页数",
        help: "同时最多向翻译服务发几个请求。在这以内引擎自己调：按每个请求要多久、页面多快送到翻译，发刚好够用的数；服务限流时自动减半、再慢慢加回来。一般留最大就行，服务限得紧（比如免费额度）时再调小。",
      },
      {
        key: "batchSize",
        label: "显卡一批最多几页",
        control: {
          type: "number",
          min: MIN_PIPELINE_VALUE,
          max: ADVANCED_BATCH_SLIDER_MAX,
          step: 1,
        },
        keywords: "批量 batch",
        help: "检测、文字识别、去字修复时，最多把几页合成一批一起算。实际一批放几页由引擎按显存预算决定，不会超过这里的数。翻译总是一页一个请求。",
      },
    ],
  },
];

export const ALL_ROWS: SettingRow[] = SETTING_GROUPS.flatMap((g) => g.rows);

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
    row.hint,
    row.help,
    row.keywords,
    group.name,
    group.note,
    String(row.key),
  ]
    .filter(Boolean)
    .some((text) => text!.toLowerCase().includes(q));
}
