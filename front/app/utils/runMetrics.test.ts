import { describe, expect, it } from "vitest";
import {
  cacheHitRate,
  diffRunSettingsAgainstCurrent,
  estimateUsageCost,
  execDurationMsOf,
  formatQuotaDeltaChip,
  formatQuotaPct,
  formatRunDuration,
  formatTokens,
  parseJobConfigToSettings,
  summarizeModelBucketsCost,
  throughputMsOf,
} from "./runMetrics";
import { SETTING_DEFAULTS, buildConfigPayload } from "./translationConfig";
import type { TranslationSettings } from "@/types";

describe("runMetrics", () => {
  it("formats tokens and durations compactly", () => {
    expect(formatTokens(0)).toBe("0");
    expect(formatTokens(938)).toBe("938");
    expect(formatTokens(28400)).toBe("28.4k");
    expect(formatTokens(28460)).toBe("28.5k");
    expect(formatTokens(1_250_000)).toBe("1.25M");
    expect(formatRunDuration(850)).toBe("850 ms");
    expect(formatRunDuration(4250)).toBe("4.3 秒");
    expect(formatRunDuration(102_000)).toBe("1 分 42 秒");
  });

  it("estimates costs honestly per provider type", () => {
    const ds = estimateUsageCost("deepseek", "deepseek-chat", {
      inputTokens: 1_000_000,
      cacheReadTokens: 500_000,
      outputTokens: 500_000,
    });
    expect(ds.kind).toBe("estimated");
    if (ds.kind === "estimated") {
      expect(ds.currency).toBe("¥");
      // 0.5M * 2 + 0.5M * 0.2 + 0.5M * 3 = 1.0 + 0.1 + 1.5 = 2.6
      expect(ds.amount).toBeCloseTo(2.6, 5);
    }

    const agy = estimateUsageCost("antigravity", "gemini-helium-low", {
      inputTokens: 50_000,
      cacheReadTokens: 30_000,
      outputTokens: 10_000,
    });
    expect(agy.kind).toBe("subscription");

    const custom = estimateUsageCost("custom_openai", "local-llm", {
      inputTokens: 10_000,
      cacheReadTokens: 0,
      outputTokens: 2_000,
    });
    expect(custom.kind).toBe("unknown");

    const offline = estimateUsageCost("offline", "", null);
    expect(offline.kind).toBe("local");

    expect(cacheHitRate({ inputTokens: 1000, cacheReadTokens: 680 })).toBe(68);
    expect(cacheHitRate({ inputTokens: 0, cacheReadTokens: 0 })).toBeNull();
  });

  it("reconstructs settings from engine job config and computes diffs", () => {
    const source: TranslationSettings = {
      ...SETTING_DEFAULTS,
      activeKeyProfileId: null,
      translator: "antigravity",
      llmModel: "gemini-helium-low",
      targetLanguage: "CHS",
      inpainter: "lama_mpe",
    };
    const payload = buildConfigPayload(source);
    const parsed = parseJobConfigToSettings(payload);
    expect(parsed.translator).toBe("antigravity");
    expect(parsed.llmModel).toBe("gemini-helium-low");
    expect(parsed.inpainter).toBe("lama_mpe");

    const current: TranslationSettings = { ...source, translator: "deepseek", llmModel: "deepseek-chat" };
    const diffs = diffRunSettingsAgainstCurrent(parsed, current);
    expect(diffs.map((d) => d.key)).toContain("translator");
    expect(diffs.map((d) => d.key)).toContain("llmModel");
  });

  it("keeps CNY and USD totals separate when aggregating model buckets", () => {
    const totals = summarizeModelBucketsCost([
      {
        translator: "deepseek",
        model: "deepseek-chat",
        runs: 2,
        completedPages: 20,
        failedPages: 0,
        activeDurationMs: 60_000,
        avgPageDurationMs: 3000,
        usage: { inputTokens: 500_000, outputTokens: 100_000, cacheReadTokens: 0, thinkingTokens: 0, requests: 20, retries: 0, splits: 0, textBlocks: 100, sourceChars: 2000 },
      },
      {
        translator: "gemini",
        model: "gemini-2.5-flash",
        runs: 1,
        completedPages: 10,
        failedPages: 0,
        activeDurationMs: 30_000,
        avgPageDurationMs: 3000,
        usage: { inputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 0, thinkingTokens: 0, requests: 10, retries: 0, splits: 0, textBlocks: 50, sourceChars: 1000 },
      },
      {
        translator: "antigravity",
        model: "gemini-helium-low",
        runs: 3,
        completedPages: 40,
        failedPages: 0,
        activeDurationMs: 90_000,
        avgPageDurationMs: 2250,
        usage: { inputTokens: 100_000, outputTokens: 20_000, cacheReadTokens: 60_000, thinkingTokens: 0, requests: 40, retries: 0, splits: 0, textBlocks: 200, sourceChars: 4000 },
      },
    ]);
    expect(totals.cny).toBeGreaterThan(0);
    expect(totals.usd).toBeGreaterThan(0);
    expect(totals.subscriptionPages).toBe(40);
  });

  it("computes real throughput, pure execution sum, and quota delta labels", () => {
    expect(execDurationMsOf({ translation: 2030, ocr: 1465, detection: 1141 })).toBe(4636);
    expect(
      throughputMsOf({
        kind: "batch",
        pipelineMode: "translate",
        totalPages: 40,
        completedPages: 40,
        failedPages: 0,
        canceledPages: 0,
        interruptedPages: 0,
        activeDurationMs: 124_000,
        avgPageDurationMs: 64_500,
        usage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, thinkingTokens: 0, requests: 0, retries: 0, splits: 0, textBlocks: 0, sourceChars: 0 },
      })
    ).toBe(3100);
    expect(formatQuotaPct(9.58)).toBe("9.58%");
    expect(formatQuotaPct(33.0)).toBe("33%");
    expect(
      formatQuotaDeltaChip(
        { beforeRemainingPct: 35, afterRemainingPct: 32.5, usedPct: 2.5, resetOccurred: false },
        "5h"
      )
    ).toBe("5h -2.5%（剩 32.5%）");
    expect(
      formatQuotaDeltaChip(
        { beforeRemainingPct: 10, afterRemainingPct: 99, usedPct: null, resetOccurred: true },
        "5h"
      )
    ).toBe("5h 期间重置（剩 99%）");
  });
});
