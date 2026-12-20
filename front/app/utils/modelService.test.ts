import { describe, expect, it } from "vitest";
import { filterProviderModels, isModelPlausibleForProvider, resolveModelForProvider } from "./modelService";

describe("filterProviderModels", () => {
  it("keeps Gemini text translation models and strips non-translation variants", () => {
    const raw = [
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash",
      "gemini-flash-latest",
      "gemini-2.5-flash-preview-tts",
      "gemini-2.5-flash-image",
      "gemini-3.1-flash-image-preview",
      "gemini-3.5-transcribe",
      "gemini-nano-banana-2.1",
      "gemini-robotics-er-2-preview",
      "gemini-2.5-computer-use-preview-10-2025",
      "gemini-3.1-pro-preview-customtools",
      "gemini-helium-low",
      "gemini-4-carbon-low",
    ];
    expect(filterProviderModels("gemini", raw)).toEqual([
      "gemini-3.5-flash-lite",
      "gemini-3.5-flash",
      "gemini-flash-latest",
    ]);
  });

  it("leaves non-Gemini provider model lists untouched", () => {
    const raw = ["deepseek-chat", "deepseek-reasoner"];
    expect(filterProviderModels("deepseek", raw)).toEqual(raw);
  });

  it("never leaks Antigravity CLI models into Gemini", () => {
    expect(isModelPlausibleForProvider("gemini", "gemini-helium-low")).toBe(false);
    expect(isModelPlausibleForProvider("gemini", "claude-sonnet-5-5-low")).toBe(false);
    expect(isModelPlausibleForProvider("gemini", "gemini-2.5-flash")).toBe(true);

    expect(
      resolveModelForProvider("gemini", "gemini-helium-low", ["gemini-2.5-flash", "gemini-flash-latest"])
    ).toBe("gemini-2.5-flash");
    expect(resolveModelForProvider("gemini", "gemini-helium-low", [])).toBe("");
    expect(
      resolveModelForProvider(
        "antigravity",
        "claude-sonnet-5-5-low",
        ["gemini-helium-low", "claude-sonnet-5-5-low"],
        "gemini-helium-low"
      )
    ).toBe("claude-sonnet-5-5-low");
  });
});
