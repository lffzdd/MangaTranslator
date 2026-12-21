import type {
  JobKind,
  JobState,
  JobSummary,
  ModelUsageBucket,
  QuotaWindowDelta,
  TranslationUsage,
} from "@/api/client";
import { getTranslatorLabel, isExternalCliProvider } from "@/config";
import { getLocale, L } from "@/i18n";
import { SETTING_GROUPS, sameValue, type SettingKey } from "@/screens/settings/schema";
import {
  validTranslators,
  type DictionaryEntry,
  type InpaintPrecision,
  type PipelineMode,
  type TranslationSettings,
  type TranslatorKey,
  type VramProfile,
} from "@/types";

export function formatTokens(count: number | null | undefined): string {
  const n = Math.max(0, Math.round(count ?? 0));
  if (n < 1000) return String(n);
  if (n < 10_000) return `${(n / 1000).toFixed(2)}k`;
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatRunDuration(ms: number | null | undefined): string {
  if (ms == null || ms <= 0) return "—";
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const totalSec = ms / 1000;
  if (totalSec < 60) return L("{s} 秒", "{s}s", { s: totalSec.toFixed(1) });
  const mins = Math.floor(totalSec / 60);
  const secs = Math.round(totalSec % 60);
  if (mins < 60) {
    return secs > 0
      ? L("{m} 分 {s} 秒", "{m}m {s}s", { m: mins, s: secs })
      : L("{m} 分钟", "{m}m", { m: mins });
  }
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0
    ? L("{h} 小时 {m} 分", "{h}h {m}m", { h: hours, m: remMins })
    : L("{h} 小时", "{h}h", { h: hours });
}

export function formatDateTime(ts: number | null | undefined): string {
  if (!ts) return "—";
  const d = new Date(ts);
  const now = new Date();
  const sameDay =
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate();
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  if (sameDay) return L("今天 {hh}:{mm}", "Today {hh}:{mm}", { hh, mm });
  const sameYear = d.getFullYear() === now.getFullYear();
  const month = d.getMonth() + 1;
  const day = d.getDate();
  return sameYear ? `${month}/${day} ${hh}:${mm}` : `${d.getFullYear()}/${month}/${day} ${hh}:${mm}`;
}

export function formatRelativeTime(ts: number | null | undefined): string {
  if (!ts) return "";
  const diffSec = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (diffSec < 45) return L("刚刚", "Just now");
  if (diffSec < 3600) return L("{m} 分钟前", "{m}m ago", { m: Math.max(1, Math.round(diffSec / 60)) });
  if (diffSec < 86_400) return L("{h} 小时前", "{h}h ago", { h: Math.round(diffSec / 3600) });
  return formatDateTime(ts);
}

export function cacheHitRate(usage: Pick<TranslationUsage, "inputTokens" | "cacheReadTokens"> | null | undefined): number | null {
  if (!usage || !usage.inputTokens || usage.inputTokens <= 0) return null;
  const clamped = Math.max(0, Math.min(usage.cacheReadTokens ?? 0, usage.inputTokens));
  return Math.round((clamped / usage.inputTokens) * 100);
}

/** Real throughput per completed page: total active wall duration / completed pages. */
export function throughputMsOf(summary: JobSummary | null | undefined): number | null {
  if (!summary) return null;
  if (summary.throughputMsPerPage != null && summary.throughputMsPerPage > 0) return summary.throughputMsPerPage;
  if (summary.activeDurationMs != null && summary.activeDurationMs > 0 && summary.completedPages > 0) {
    return Math.round(summary.activeDurationMs / summary.completedPages);
  }
  return summary.avgPageDurationMs ?? null;
}

/** Pure per-page execution duration sum across pipeline stages (excluding queue wait). */
export function execDurationMsOf(
  phaseBreakdown: Record<string, number> | null | undefined,
  explicitAvgExecMs?: number | null,
): number | null {
  if (explicitAvgExecMs != null && explicitAvgExecMs > 0) return explicitAvgExecMs;
  if (!phaseBreakdown) return null;
  let total = 0;
  for (const val of Object.values(phaseBreakdown)) {
    if (typeof val === "number" && val > 0) total += val;
  }
  return total > 0 ? total : null;
}

export function formatQuotaPct(pct: number | null | undefined): string {
  if (pct == null || !Number.isFinite(pct)) return "—";
  const clamped = Math.max(0, Math.min(100, pct));
  if (clamped === 0) return "0%";
  if (clamped < 0.05) return "<0.05%";
  if (clamped < 10) return `${clamped.toFixed(2).replace(/\.?0+$/, "")}%`;
  return `${clamped.toFixed(1).replace(/\.0$/, "")}%`;
}

export function formatResetCountdown(isoTime: string | null | undefined): string | null {
  if (!isoTime) return null;
  const target = Date.parse(isoTime);
  if (!Number.isFinite(target)) return null;
  const diffMs = target - Date.now();
  if (diffMs <= 60_000) return L("即将重置", "Resets soon");
  const totalMins = Math.round(diffMs / 60_000);
  if (totalMins < 60) return L("{m} 分钟后重置", "Resets in {m}m", { m: totalMins });
  const hours = Math.floor(totalMins / 60);
  const mins = totalMins % 60;
  if (hours < 24) {
    return mins > 0
      ? L("{h} 小时 {m} 分后重置", "Resets in {h}h {m}m", { h: hours, m: mins })
      : L("{h} 小时后重置", "Resets in {h}h", { h: hours });
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0
    ? L("{d} 天 {h} 小时后重置", "Resets in {d}d {h}h", { d: days, h: remHours })
    : L("{d} 天后重置", "Resets in {d}d", { d: days });
}

export function formatQuotaDeltaChip(win: QuotaWindowDelta | null | undefined, label: string): string | null {
  if (!win) return null;
  if (win.resetOccurred) {
    const rem =
      win.afterRemainingPct != null
        ? L("（剩 {pct}）", " ({pct} left)", { pct: formatQuotaPct(win.afterRemainingPct) })
        : "";
    return L("{label} 期间重置{rem}", "{label} reset{rem}", { label, rem });
  }
  if (win.usedPct != null) {
    const usedText = win.usedPct === 0 ? "≈0%" : `-${formatQuotaPct(win.usedPct)}`;
    const rem =
      win.afterRemainingPct != null
        ? L("（剩 {pct}）", " ({pct} left)", { pct: formatQuotaPct(win.afterRemainingPct) })
        : "";
    return `${label} ${usedText}${rem}`;
  }
  if (win.afterRemainingPct != null) {
    return L("{label} 剩 {pct}", "{label} {pct} left", {
      label,
      pct: formatQuotaPct(win.afterRemainingPct),
    });
  }
  return null;
}

export function formatKindLabel(kind: JobKind | string | undefined): string {
  if (kind === "retry") return L("重试失败页", "Retry Failed");
  if (kind === "single") return L("单页重翻", "Single Page");
  return L("批量翻译", "Batch");
}

export function formatPipelineModeLabel(mode: string | null | undefined): string {
  if (mode === "raw") return L("只去字", "Erase Only");
  if (mode === "upscale") return L("放大画质", "Upscale");
  if (mode === "colorize") return L("黑白上色", "Colorize");
  return L("完整翻译", "Full Translate");
}

export const ACTIVE_JOB_STATES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "pausing",
  "paused",
  "canceling",
]);

export function isActiveJobState(state: string | null | undefined): boolean {
  return Boolean(state && ACTIVE_JOB_STATES.has(state));
}

export function formatRunState(state: JobState | string, failedPages = 0): { label: string; tone: "ok" | "warn" | "accent" | "plain" } {
  switch (state) {
    case "completed":
      return { label: L("已完成", "Completed"), tone: "ok" };
    case "failed":
      return { label: failedPages > 0 ? L("部分失败", "Partial Fail") : L("失败", "Failed"), tone: "accent" };
    case "canceled":
      return { label: L("已取消", "Canceled"), tone: "plain" };
    case "interrupted":
      return { label: L("已中断", "Interrupted"), tone: "warn" };
    case "paused":
    case "pausing":
      return { label: L("已暂停", "Paused"), tone: "warn" };
    case "running":
    case "queued":
      return { label: L("进行中", "Running"), tone: "plain" };
    default:
      return { label: String(state), tone: "plain" };
  }
}

export type CostEstimate =
  | {
      kind: "estimated";
      currency: "¥" | "$";
      amount: number;
      formatted: string;
      note: string;
    }
  | {
      kind: "subscription";
      label: string;
      note: string;
    }
  | {
      kind: "local";
      label: string;
      note: string;
    }
  | {
      kind: "unknown";
      label: string;
      note: string;
    };

interface ModelPricePerMillion {
  currency: "¥" | "$";
  inputMiss: number;
  inputHit: number;
  output: number;
}

/**
 * Reference public list prices (per 1M tokens) strictly for non-binding cost
 * estimates. Subscription & custom OpenAI providers never show fake money.
 */
function lookupReferencePrice(translator: string | null | undefined, model: string | null | undefined): ModelPricePerMillion | null {
  const t = (translator || "").trim().toLowerCase();
  const m = (model || "").trim().toLowerCase();
  if (t === "deepseek") {
    // DeepSeek standard list price (CNY / 1M tokens, unified for chat & reasoner)
    return { currency: "¥", inputMiss: 2.0, inputHit: 0.2, output: 3.0 };
  }
  if (t === "gemini") {
    if (m.includes("flash-lite") || m.includes("lite")) {
      return { currency: "$", inputMiss: 0.1, inputHit: 0.025, output: 0.4 };
    }
    if (m.includes("pro")) {
      return { currency: "$", inputMiss: 1.25, inputHit: 0.3125, output: 10.0 };
    }
    // Gemini Flash family default reference
    return { currency: "$", inputMiss: 0.3, inputHit: 0.075, output: 2.5 };
  }
  return null;
}

export function formatMoney(currency: "¥" | "$", amount: number): string {
  if (amount <= 0) return `${currency}0.00`;
  if (amount < 0.01) return `< ${currency}0.01`;
  return `${currency}${amount.toFixed(amount < 1 ? 3 : 2)}`;
}

export function estimateUsageCost(
  translator: string | null | undefined,
  model: string | null | undefined,
  usage: Pick<TranslationUsage, "inputTokens" | "outputTokens" | "cacheReadTokens"> | null | undefined,
): CostEstimate {
  const t = (translator || "").trim().toLowerCase();
  if (!t || t === "none" || t === "offline" || t === "sugoi" || t === "nllb" || t === "m2m100") {
    return {
      kind: "local",
      label: L("本地运行", "Local"),
      note: L("在本机执行，不产生云端调用费用", "Runs locally with no cloud API cost"),
    };
  }
  if (isExternalCliProvider(t)) {
    return {
      kind: "subscription",
      label: L("订阅额度", "Subscription"),
      note: L("复用本机 Antigravity 订阅，不按量单独计费", "Uses local Antigravity subscription; not billed per token"),
    };
  }
  const price = lookupReferencePrice(t, model);
  if (!price) {
    return {
      kind: "unknown",
      label: L("按服务商计费", "Provider billed"),
      note: L("自定义或第三方接口单价未知，仅统计 Token", "Unit pricing unknown for custom/third-party endpoints; only tokens are counted"),
    };
  }
  const input = Math.max(0, usage?.inputTokens ?? 0);
  const hit = Math.max(0, Math.min(usage?.cacheReadTokens ?? 0, input));
  const miss = Math.max(0, input - hit);
  const output = Math.max(0, usage?.outputTokens ?? 0);
  const amount = (miss * price.inputMiss + hit * price.inputHit + output * price.output) / 1_000_000;
  return {
    kind: "estimated",
    currency: price.currency,
    amount,
    formatted: L("参考约 {money}", "est. {money}", { money: formatMoney(price.currency, amount) }),
    note: L("按官方公开参考单价估算（实际账单以服务商为准）", "Estimated from public list pricing; actual provider billing may vary"),
  };
}

export interface AggregatedCurrencyTotals {
  cny: number;
  usd: number;
  subscriptionPages: number;
  localPages: number;
  unknownPages: number;
}

export function summarizeModelBucketsCost(buckets: ModelUsageBucket[]): AggregatedCurrencyTotals {
  const totals: AggregatedCurrencyTotals = {
    cny: 0,
    usd: 0,
    subscriptionPages: 0,
    localPages: 0,
    unknownPages: 0,
  };
  for (const b of buckets) {
    const est = estimateUsageCost(b.translator, b.model, b.usage);
    if (est.kind === "estimated") {
      if (est.currency === "¥") totals.cny += est.amount;
      else totals.usd += est.amount;
    } else if (est.kind === "subscription") {
      totals.subscriptionPages += b.completedPages;
    } else if (est.kind === "local") {
      totals.localPages += b.completedPages;
    } else {
      totals.unknownPages += b.completedPages;
    }
  }
  return totals;
}

export function formatTranslatorAndModel(translator: string | null | undefined, model: string | null | undefined): string {
  const t = (translator || "").trim();
  if (!t || t === "none") return L("无翻译（仅图像处理）", "No translation (image processing only)");
  const label = getTranslatorLabel(t);
  const m = (model || "").trim();
  return m ? `${label} · ${m}` : label;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asString(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function asNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function asBoolean(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

function isTranslatorKey(value: string): value is TranslatorKey {
  return (validTranslators as string[]).includes(value);
}

/**
 * Reconstructs UI TranslationSettings from a persisted engine job `config`
 * snapshot so users can apply a past run's settings in one click.
 */
export function parseJobConfigToSettings(
  config: Record<string, unknown>,
  resolvedModel?: string | null,
): Partial<TranslationSettings> {
  const detector = asRecord(config.detector);
  const ocr = asRecord(config.ocr);
  const render = asRecord(config.render);
  const translatorObj = asRecord(config.translator);
  const inpainterObj = asRecord(config.inpainter);
  const upscale = asRecord(config.upscale);
  const colorizer = asRecord(config.colorizer);

  const rawTranslator = asString(translatorObj.translator)?.trim() ?? "";
  let pipelineMode: PipelineMode = "translate";
  if (!rawTranslator || rawTranslator === "none") {
    if (asString(colorizer.colorizer) && asString(colorizer.colorizer) !== "none") {
      pipelineMode = "colorize";
    } else if (asNumber(upscale.upscale_ratio) || asString(detector.detector) === "none") {
      pipelineMode = "upscale";
    } else {
      pipelineMode = "raw";
    }
  }

  const patch: Partial<TranslationSettings> = { pipelineMode };

  const detName = asString(detector.detector);
  if (detName && detName !== "none") patch.textDetector = detName;
  const detSize = asNumber(detector.detection_size);
  if (detSize) patch.detectionResolution = String(detSize);
  if (asNumber(detector.box_threshold) !== undefined) patch.customBoxThreshold = asNumber(detector.box_threshold);
  if (asNumber(detector.text_threshold) !== undefined) patch.customTextThreshold = asNumber(detector.text_threshold);
  if (asNumber(detector.unclip_ratio) !== undefined) patch.customUnclipRatio = asNumber(detector.unclip_ratio);
  if (asBoolean(detector.det_invert) !== undefined) patch.detInvert = asBoolean(detector.det_invert);

  const ocrName = asString(ocr.ocr);
  if (ocrName) patch.ocrModel = ocrName;
  if (asNumber(ocr.ignore_bubble) !== undefined) patch.ignoreBubble = asNumber(ocr.ignore_bubble);

  if (pipelineMode === "translate") {
    if (rawTranslator && isTranslatorKey(rawTranslator)) {
      patch.translator = rawTranslator;
    }
    const targetLang = asString(translatorObj.target_lang);
    if (targetLang) patch.targetLanguage = targetLang;
    const model = (asString(translatorObj.model) || resolvedModel || "").trim();
    if (model) patch.llmModel = model;
    if (asNumber(translatorObj.temperature) !== undefined) patch.temperature = asNumber(translatorObj.temperature);
    if (asString(translatorObj.system_prompt) !== undefined) patch.systemPrompt = asString(translatorObj.system_prompt) ?? "";
    if (asString(translatorObj.skip_lang) !== undefined) patch.skipLang = asString(translatorObj.skip_lang) ?? "";
    if (Array.isArray(translatorObj.pre_dict)) patch.preDict = translatorObj.pre_dict as DictionaryEntry[];
    if (Array.isArray(translatorObj.post_dict)) patch.postDict = translatorObj.post_dict as DictionaryEntry[];
  }

  const inpName = asString(inpainterObj.inpainter);
  if (inpName && inpName !== "none") patch.inpainter = inpName;
  const inpSize = asNumber(inpainterObj.inpainting_size);
  if (inpSize) patch.inpaintingSize = String(inpSize);
  const inpPrec = asString(inpainterObj.inpainting_precision);
  if (inpPrec === "fp32" || inpPrec === "fp16" || inpPrec === "bf16") {
    patch.inpaintingPrecision = inpPrec as InpaintPrecision;
  }

  if (asNumber(config.mask_dilation_offset) !== undefined) patch.maskDilationOffset = asNumber(config.mask_dilation_offset);
  if (asString(config.mask_method)) patch.maskMethod = asString(config.mask_method);
  if (asString(config.filter_text) !== undefined) patch.filterText = asString(config.filter_text) ?? "";

  if (asString(render.direction)) patch.renderTextDirection = asString(render.direction);
  const align = asString(render.alignment);
  if (align === "auto" || align === "left" || align === "center" || align === "right") patch.alignment = align;
  if (asString(render.font_path)) patch.fontPath = asString(render.font_path);
  if (asNumber(render.font_size_offset) !== undefined) patch.fontSizeOffset = asNumber(render.font_size_offset);
  if (asNumber(render.font_size_minimum) !== undefined) patch.fontSizeMinimum = asNumber(render.font_size_minimum);
  if (asBoolean(render.disable_font_border) !== undefined) patch.disableFontBorder = asBoolean(render.disable_font_border);
  if (asNumber(render.line_spacing) !== undefined) patch.lineSpacing = asNumber(render.line_spacing);
  if (asBoolean(render.uppercase) !== undefined) patch.uppercase = asBoolean(render.uppercase);
  if (asString(render.font_color) !== undefined) patch.fontColor = asString(render.font_color) ?? "";

  if (Object.keys(upscale).length > 0) {
    patch.enableUpscale = true;
    if (asString(upscale.upscaler)) patch.upscaler = asString(upscale.upscaler);
    if (asNumber(upscale.upscale_ratio) !== undefined) patch.upscaleRatio = asNumber(upscale.upscale_ratio);
    if (asBoolean(upscale.revert_upscaling) !== undefined) patch.revertUpscaling = asBoolean(upscale.revert_upscaling);
  } else if (pipelineMode === "translate") {
    patch.enableUpscale = false;
  }

  if (Object.keys(colorizer).length > 0 && asString(colorizer.colorizer) !== "none") {
    patch.enableColorize = true;
    if (asString(colorizer.colorizer)) patch.colorizer = asString(colorizer.colorizer);
    if (asNumber(colorizer.colorization_size) !== undefined) patch.colorizationSize = asNumber(colorizer.colorization_size);
    if (asNumber(colorizer.denoise_sigma) !== undefined) patch.denoiseSigma = asNumber(colorizer.denoise_sigma);
  } else if (pipelineMode === "translate") {
    patch.enableColorize = false;
  }

  const vram = asString(config.vram_profile);
  if (vram === "auto" || vram === "balanced" || vram === "low" || vram === "high") {
    patch.vramProfile = vram as VramProfile;
  }
  if (asNumber(config.concurrency) !== undefined) patch.maxConcurrency = asNumber(config.concurrency);
  if (asNumber(config.batch_size) !== undefined) patch.batchSize = asNumber(config.batch_size);

  return patch;
}

export interface SettingDiffItem {
  key: SettingKey;
  label: string;
  currentText: string;
  runText: string;
}

const ROW_BY_KEY: Partial<Record<SettingKey, (typeof SETTING_GROUPS)[number]["rows"][number]>> = (() => {
  const map: Partial<Record<SettingKey, (typeof SETTING_GROUPS)[number]["rows"][number]>> = {};
  for (const group of SETTING_GROUPS) {
    for (const row of group.rows) {
      map[row.key] = row;
    }
  }
  return map;
})();

const SETTING_LABEL_EN: Partial<Record<SettingKey, string>> = {
  pipelineMode: "Task Mode",
  targetLanguage: "Target Language",
  enableUpscale: "Upscale Before Processing",
  upscaler: "Upscaler",
  upscaleRatio: "Upscale Ratio",
  revertUpscaling: "Revert Upscaling",
  enableColorize: "Colorize",
  colorizationSize: "Colorization Size",
  denoiseSigma: "Colorize Denoise",
  textDetector: "Text Detector",
  detectionResolution: "Detection Resolution",
  customBoxThreshold: "Box Threshold",
  customTextThreshold: "Text Pixel Threshold",
  customUnclipRatio: "Box Unclip Ratio",
  detInvert: "Invert Detection",
  ocrModel: "OCR Model",
  ignoreBubble: "Ignore Non-Bubble Text",
  translator: "Translator",
  llmModel: "Model",
  temperature: "Temperature",
  systemPrompt: "Extra Prompt",
  skipLang: "Skip Languages",
  maskDilationOffset: "Mask Dilation",
  maskMethod: "Mask Shape",
  inpainter: "Inpainter",
  inpaintingSize: "Inpainting Size",
  inpaintingPrecision: "Inpainting Precision",
  renderTextDirection: "Text Direction",
  fontPath: "Font",
  fontSizeOffset: "Font Size Offset",
  fontSizeMinimum: "Minimum Font Size",
  alignment: "Alignment",
  lineSpacing: "Line Spacing",
  fontColor: "Text Color",
  disableFontBorder: "Disable Text Outline",
  uppercase: "Uppercase English",
  vramProfile: "VRAM Profile",
  maxConcurrency: "Max Concurrent Requests",
  batchSize: "GPU Batch Size",
  preDict: "Pre-Translation Glossary",
  postDict: "Post-Translation Glossary",
  filterText: "Filter Text",
  colorizer: "Colorizer",
};

function getSettingRowLabel(key: SettingKey): string {
  const row = ROW_BY_KEY[key] as { label: string; labelEn?: string } | undefined;
  if (getLocale() === "en") {
    if (row?.labelEn) return row.labelEn;
    return SETTING_LABEL_EN[key] ?? key;
  }
  if (key === "pipelineMode") return "任务类型";
  if (key === "targetLanguage") return row?.label ?? "目标语言";
  return row?.label ?? key;
}

function formatSettingVal(key: SettingKey, val: unknown): string {
  if (val === undefined || val === null || val === "") return L("默认", "Default");
  if (typeof val === "boolean") return val ? L("开", "On") : L("关", "Off");
  if (key === "translator") return getTranslatorLabel(String(val));
  if (key === "pipelineMode") return formatPipelineModeLabel(String(val));
  if (Array.isArray(val)) return L("{n} 条", "{n} items", { n: val.length });
  return String(val);
}

export function diffRunSettingsAgainstCurrent(
  runPatch: Partial<TranslationSettings>,
  current: TranslationSettings,
): SettingDiffItem[] {
  const diffs: SettingDiffItem[] = [];
  for (const rawKey of Object.keys(runPatch) as SettingKey[]) {
    if (rawKey === "activeKeyProfileId") continue;
    const nextVal = runPatch[rawKey];
    if (nextVal === undefined) continue;
    const curVal = current[rawKey];
    if (!sameValue(nextVal, curVal)) {
      diffs.push({
        key: rawKey,
        label: getSettingRowLabel(rawKey),
        currentText: formatSettingVal(rawKey, curVal),
        runText: formatSettingVal(rawKey, nextVal),
      });
    }
  }
  return diffs;
}

export function describeConfigSnapshot(config: Record<string, unknown>, summary?: JobSummary | null): Array<{ label: string; value: string }> {
  const items: Array<{ label: string; value: string }> = [];
  const parsed = parseJobConfigToSettings(config, summary?.model);
  items.push({ label: L("模式", "Mode"), value: formatPipelineModeLabel(summary?.pipelineMode ?? parsed.pipelineMode) });
  if ((summary?.pipelineMode ?? parsed.pipelineMode) === "translate") {
    items.push({ label: L("翻译", "Translator"), value: formatTranslatorAndModel(summary?.translator ?? parsed.translator, summary?.model ?? parsed.llmModel) });
    if (summary?.targetLanguage ?? parsed.targetLanguage) {
      items.push({ label: L("目标语", "Target"), value: String(summary?.targetLanguage ?? parsed.targetLanguage) });
    }
  }
  if (parsed.textDetector) items.push({ label: L("检测", "Detector"), value: `${parsed.textDetector}${parsed.detectionResolution ? ` · ${parsed.detectionResolution}` : ""}` });
  if (parsed.ocrModel) items.push({ label: L("识别", "OCR"), value: parsed.ocrModel });
  if (parsed.inpainter) items.push({ label: L("修图", "Inpainter"), value: `${parsed.inpainter}${parsed.inpaintingSize ? ` · ${parsed.inpaintingSize}` : ""}` });
  if (parsed.enableUpscale) items.push({ label: L("放大", "Upscale"), value: `${parsed.upscaler ?? "esrgan"} ×${parsed.upscaleRatio ?? 2}` });
  if (parsed.enableColorize) items.push({ label: L("上色", "Colorize"), value: parsed.colorizer ?? "mc2" });
  if (parsed.maxConcurrency) items.push({ label: L("并发", "Concurrency"), value: `${parsed.maxConcurrency}` });
  return items;
}
