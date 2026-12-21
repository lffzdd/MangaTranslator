import { afterEach, describe, expect, it } from "vitest";
import {
  L,
  createTranslator,
  formatTemplate,
  getLocale,
  getLocalePreference,
  localePreferenceLabel,
  localized,
  nextLocalePreference,
  setLocalePreference,
} from "./index";
import { getTranslatorLabel } from "@/config";
import { formatKindLabel, formatQuotaDeltaChip, formatRunDuration } from "@/utils/runMetrics";
import { classifyTranslationError } from "@/utils/errorMessages";
import { getTranslationReadiness } from "@/context/SettingsContext";
import { volumeLabel } from "@/utils/volumeLabel";
import { formatEta } from "@/ui/format";

describe("i18n core", () => {
  afterEach(() => {
    setLocalePreference("system");
  });

  it("defaults to zh-CN in test environment and switches cleanly to en", () => {
    expect(getLocalePreference()).toBe("system");
    expect(getLocale()).toBe("zh-CN");
    expect(L("作品库", "Library")).toBe("作品库");

    setLocalePreference("en");
    expect(getLocalePreference()).toBe("en");
    expect(getLocale()).toBe("en");
    expect(L("作品库", "Library")).toBe("Library");
    expect(localized({ "zh-CN": "共 {n} 页", en: "{n} pages" }, { n: 40 })).toBe("40 pages");
  });

  it("supports typed domain catalogs and interpolation", () => {
    const t = createTranslator({
      greeting: { "zh-CN": "第 {n} 页", en: "Page {n}" },
    } as const);
    setLocalePreference("zh-CN");
    expect(t("greeting", { n: 3 })).toBe("第 3 页");
    setLocalePreference("en");
    expect(t("greeting", { n: 3 })).toBe("Page 3");
    expect(formatTemplate("Hello {name}", { name: "Manga" })).toBe("Hello Manga");
  });

  it("cycles system -> zh-CN -> en -> system", () => {
    expect(nextLocalePreference("system")).toBe("zh-CN");
    expect(nextLocalePreference("zh-CN")).toBe("en");
    expect(nextLocalePreference("en")).toBe("system");
    expect(localePreferenceLabel("en", "en")).toBe("English");
    expect(localePreferenceLabel("zh-CN", "en")).toBe("简体中文");
    expect(localePreferenceLabel("system", "en")).toBe("System");
    expect(localePreferenceLabel("system", "zh-CN")).toBe("跟随系统");
  });

  it("switches core domain helpers cleanly into English without residual Han characters", () => {
    setLocalePreference("en");
    const samples = [
      getTranslatorLabel("antigravity"),
      getTranslatorLabel("offline"),
      formatRunDuration(102_000),
      formatKindLabel("batch"),
      formatQuotaDeltaChip({ beforeRemainingPct: 35, afterRemainingPct: 32.5, usedPct: 2.5, resetOccurred: false }, "5h") ?? "",
      classifyTranslationError("429 RESOURCE_EXHAUSTED").title,
      getTranslationReadiness("translate", "deepseek", null, "").blockedReason ?? "",
      volumeLabel("Vol 03", 2),
      formatEta(135) ?? "",
    ];
    for (const text of samples) {
      expect(text.length).toBeGreaterThan(0);
      expect(text).not.toMatch(/[\u4e00-\u9fff]/);
    }
  });
});
