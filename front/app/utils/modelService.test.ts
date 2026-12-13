import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { getTranslationReadiness } from "@/context/SettingsContext";
import type { CredentialHandle } from "@/types";
import { filterProviderModels, modelMismatchReason, resolveProviderModel } from "./modelService";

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

const CACHE = {
  gemini: { models: ["gemini-pro-latest", "gemini-3.1-flash-lite"], updatedAt: 1 },
  deepseek: { models: ["deepseek-flash", "deepseek-pro"], updatedAt: 1 },
};

beforeEach(() => {
  const store = new Map<string, string>([["manga_translator_models_cache_v2", JSON.stringify(CACHE)]]);
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => void store.set(key, value),
      removeItem: (key: string) => void store.delete(key),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("per-provider model resolution", () => {
  it("keeps the remembered model while the provider still offers it", () => {
    // Regression: switching DeepSeek -> Gemini used to replace the chosen
    // gemini-3.1-flash-lite with the first cached model.
    expect(resolveProviderModel("gemini", "gemini-3.1-flash-lite")).toBe("gemini-3.1-flash-lite");
  });

  it("never lets another provider's model become current", () => {
    expect(resolveProviderModel("gemini", "deepseek-flash")).toBe("gemini-pro-latest");
    expect(resolveProviderModel("gemini", undefined)).toBe("gemini-pro-latest");
  });

  it("trusts the remembered model when nothing is cached for the provider", () => {
    expect(resolveProviderModel("openai", "gpt-x")).toBe("gpt-x");
    expect(resolveProviderModel("openai", undefined)).toBe("");
  });
});

describe("model / provider mismatch", () => {
  it("blocks a Gemini job carrying a DeepSeek model", () => {
    // Regression: jobs were submitted as translator=gemini, model=deepseek-flash
    // and failed with 404 NOT_FOUND inside the engine.
    expect(modelMismatchReason("gemini", "deepseek-flash")).toContain("deepseek-flash");
    const readiness = getTranslationReadiness(
      "translate",
      "gemini",
      "handle" as CredentialHandle,
      "deepseek-flash"
    );
    expect(readiness.canStart).toBe(false);
    expect(readiness.blockedReason).toContain("deepseek-flash");
  });

  it("accepts a model the provider offers", () => {
    expect(modelMismatchReason("gemini", "gemini-3.1-flash-lite")).toBeNull();
    expect(
      getTranslationReadiness("translate", "gemini", "handle" as CredentialHandle, "gemini-3.1-flash-lite").canStart
    ).toBe(true);
  });
});
