import { describe, expect, it } from "vitest";
import { filterProviderModels } from "./modelService";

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
});
