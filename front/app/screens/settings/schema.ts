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
import { ADVANCED_BATCH_SLIDER_MAX, MAX_CONCURRENCY, MIN_PIPELINE_VALUE } from "@/utils/pipelineLimits";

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
  | { type: "textarea"; placeholder?: string };

export interface SettingRow {
  key: SettingKey;
  label: string;
  hint?: string;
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
  rows: SettingRow[];
}

const opts = (values: Array<string | number>, label = (v: string) => v): Option[] =>
  values.map((v) => ({ value: String(v), label: label(String(v)) }));

const usesLlm = (s: TranslationSettings) =>
  ["deepseek", "gemini", "openai", "custom_openai", "groq"].includes(s.translator);

export const TRANSLATOR_OPTIONS: Option[] = (Object.keys(translatorLabels) as TranslatorKey[]).map((key) => ({
  value: key,
  label: translatorLabels[key],
}));

export const SETTING_GROUPS: SettingGroup[] = [
  {
    id: "translate",
    name: "翻译",
    note: "翻译服务、语言和提示词",
    rows: [
      { key: "translator", label: "翻译服务", control: { type: "select", options: TRANSLATOR_OPTIONS }, keywords: "引擎 模型 服务" },
      { key: "targetLanguage", label: "译文语言", control: { type: "select", options: languageOptions }, keywords: "目标 语言" },
      {
        key: "llmModel",
        label: "模型名",
        hint: "留空用服务的默认模型",
        control: { type: "text", placeholder: "例如 deepseek-chat" },
        visible: usesLlm,
        keywords: "model",
      },
      {
        key: "temperature",
        label: "温度",
        hint: "越高越有变化，越低越稳定",
        control: { type: "number", min: 0, max: 1, step: 0.05 },
        visible: usesLlm,
        keywords: "temperature 随机",
      },
      {
        key: "systemPrompt",
        label: "额外提示词",
        hint: "会加在给模型的说明后面，例如人名译法、语气",
        control: { type: "textarea", placeholder: "例如：人物对话用口语，保留日式敬称" },
        visible: usesLlm,
        keywords: "prompt 提示",
      },
      {
        key: "skipLang",
        label: "跳过这些语言的文字",
        hint: "用逗号分隔的语言代码，例如 CHS,ENG",
        control: { type: "text", placeholder: "不跳过" },
        keywords: "过滤",
      },
    ],
  },
  {
    id: "detect",
    name: "找字",
    note: "文字检测与识别",
    rows: [
      { key: "textDetector", label: "检测模型", control: { type: "select", options: textDetectorOptions } },
      {
        key: "detectionResolution",
        label: "检测分辨率",
        hint: "大图或小字多时调高，会更慢",
        control: { type: "select", options: opts(detectionResolutions, (v) => `${v} px`) },
      },
      { key: "ocrModel", label: "识别模型", control: { type: "select", options: ocrModelOptions }, keywords: "OCR" },
      {
        key: "customBoxThreshold",
        label: "文字框阈值",
        hint: "调低能找到更淡的字，也更容易误判",
        control: { type: "number", min: 0.1, max: 0.9, step: 0.05 },
        keywords: "threshold",
      },
      {
        key: "customUnclipRatio",
        label: "文字框外扩",
        control: { type: "number", min: 1, max: 4, step: 0.1 },
        keywords: "unclip",
      },
      { key: "detInvert", label: "反色检测（白字黑底）", control: { type: "toggle" } },
      {
        key: "ignoreBubble",
        label: "忽略气泡外的字",
        hint: "0 为不忽略；越高越只保留气泡里的字",
        control: { type: "number", min: 0, max: 50, step: 5 },
        keywords: "拟声词 背景字",
      },
    ],
  },
  {
    id: "inpaint",
    name: "去字",
    note: "擦掉原文、补画背景",
    rows: [
      { key: "inpainter", label: "修图模型", control: { type: "select", options: inpainterOptions }, keywords: "inpaint lama" },
      {
        key: "inpaintingSize",
        label: "修图尺寸",
        control: { type: "select", options: opts(inpaintingSizes, (v) => `${v} px`) },
      },
      {
        key: "maskDilationOffset",
        label: "遮罩外扩",
        hint: "原文擦不干净时调大",
        control: { type: "number", min: 0, max: 60, step: 1, unit: "px" },
        keywords: "遮罩 mask",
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
      },
    ],
  },
  {
    id: "typeset",
    name: "排版",
    note: "字体、方向和字号",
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
      },
      { key: "fontPath", label: "字体", control: { type: "select", options: "fonts" } },
      {
        key: "fontSizeOffset",
        label: "字号增减",
        control: { type: "number", min: -10, max: 10, step: 1 },
        keywords: "字号",
      },
      {
        key: "fontSizeMinimum",
        label: "最小字号",
        hint: "-1 为自动",
        control: { type: "number", min: -1, max: 60, step: 1 },
        keywords: "字号",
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
      },
      { key: "lineSpacing", label: "行距", control: { type: "number", min: -5, max: 15, step: 1 } },
      { key: "fontColor", label: "文字颜色", hint: "留空自动取原文颜色", control: { type: "text", placeholder: "自动" } },
      { key: "disableFontBorder", label: "不加描边", control: { type: "toggle" }, keywords: "描边" },
      { key: "uppercase", label: "英文全大写", control: { type: "toggle" } },
    ],
  },
  {
    id: "enhance",
    name: "画质",
    note: "超分辨率和上色",
    rows: [
      { key: "enableUpscale", label: "先放大再处理", control: { type: "toggle" }, keywords: "超分 upscale" },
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
      },
      {
        key: "upscaleRatio",
        label: "放大倍数",
        control: { type: "select", options: opts([2, 3, 4], (v) => `${v} 倍`), numeric: true },
        visible: (s) => !!s.enableUpscale,
      },
      {
        key: "revertUpscaling",
        label: "完成后缩回原尺寸",
        control: { type: "toggle" },
        visible: (s) => !!s.enableUpscale,
      },
      { key: "enableColorize", label: "黑白上色", control: { type: "toggle" }, keywords: "colorize" },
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
      },
      {
        key: "denoiseSigma",
        label: "上色降噪",
        control: { type: "number", min: 0, max: 100, step: 5 },
        visible: (s) => !!s.enableColorize,
      },
    ],
  },
  {
    id: "perf",
    name: "速度",
    note: "显存和并发",
    rows: [
      {
        key: "vramProfile",
        label: "显存模式",
        control: {
          type: "select",
          options: [
            { value: "auto", label: "自动" },
            { value: "high", label: "高速（显存大）" },
            { value: "low", label: "省显存（逐页处理）" },
          ],
        },
        keywords: "显存 vram",
      },
      {
        key: "maxConcurrency",
        label: "同时处理页数",
        control: { type: "number", min: MIN_PIPELINE_VALUE, max: MAX_CONCURRENCY, step: 1 },
        keywords: "并发",
      },
      {
        key: "batchSize",
        label: "每批送去翻译的页数",
        control: { type: "number", min: MIN_PIPELINE_VALUE, max: ADVANCED_BATCH_SLIDER_MAX, step: 1 },
        keywords: "批量 batch",
      },
    ],
  },
];

export const ALL_ROWS: SettingRow[] = SETTING_GROUPS.flatMap((g) => g.rows);

export function sameValue(a: unknown, b: unknown): boolean {
  if (Array.isArray(a) || Array.isArray(b)) return JSON.stringify(a ?? []) === JSON.stringify(b ?? []);
  if ((a === undefined || a === "") && (b === undefined || b === "")) return true;
  return a === b;
}

/** Rows whose value differs from the baseline the user started from. */
export function changedKeys(settings: TranslationSettings, baseline: Partial<TranslationSettings>): Set<SettingKey> {
  const out = new Set<SettingKey>();
  for (const row of ALL_ROWS) {
    if (!(row.key in baseline)) continue;
    if (!sameValue(settings[row.key], baseline[row.key])) out.add(row.key);
  }
  return out;
}

export function matchesQuery(row: SettingRow, group: SettingGroup, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return [row.label, row.hint, row.keywords, group.name, String(row.key)]
    .filter(Boolean)
    .some((text) => text!.toLowerCase().includes(q));
}
