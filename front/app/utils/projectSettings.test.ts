import { describe, expect, it } from "vitest";

import { pickProjectSettings, settingsMatchSnapshot, summarizeSettings } from "./projectSettings";

describe("pickProjectSettings", () => {
  it("keeps output settings and drops machine-wide ones", () => {
    const picked = pickProjectSettings({
      translator: "deepseek",
      inpainter: "lama_large",
      maxConcurrency: 8,
      vramProfile: "low",
      activeKeyProfileId: "gemini-1",
    } as never);
    expect(picked).toEqual({ translator: "deepseek", inpainter: "lama_large" });
  });
});

describe("settingsMatchSnapshot", () => {
  it("compares only the keys the snapshot holds, arrays by value", () => {
    const snapshot = { translator: "deepseek", preDict: [{ from: "a", to: "b" }] } as never;
    expect(
      settingsMatchSnapshot({ translator: "deepseek", preDict: [{ from: "a", to: "b" }], inpainter: "x" } as never, snapshot),
    ).toBe(true);
    expect(settingsMatchSnapshot({ translator: "gemini" } as never, snapshot)).toBe(false);
  });
});

describe("summarizeSettings", () => {
  it("reads like a sentence for a translate project", () => {
    expect(
      summarizeSettings({ pipelineMode: "translate", translator: "deepseek", targetLanguage: "CHS", inpainter: "lama_large" } as never),
    ).toMatch(/^汉化 · .+ · 简体中文 · Lama Large$/);
  });
});
