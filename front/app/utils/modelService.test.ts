import { afterEach, describe, expect, it, vi } from "vitest";
import {
  filterProviderModels,
  getCachedCliRuntimeStatus,
  isCachedCliStatusReady,
  isModelPlausibleForProvider,
  refreshExternalCliModels,
  resolveModelForProvider,
  setCachedCliRuntimeStatus,
} from "./modelService";
import type { ReadyBackend, TranslatorRuntimeStatus } from "@/api/client";

describe("filterProviderModels", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    if (typeof window !== "undefined" && window.localStorage) {
      window.localStorage.clear();
    }
  });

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

  it("caches ready CLI runtime status in localStorage and skips probing when force is false", async () => {
    const store = new Map<string, string>();
    vi.stubGlobal("window", {
      localStorage: {
        getItem: (key: string) => store.get(key) ?? null,
        setItem: (key: string, value: string) => {
          store.set(key, value);
        },
        clear: () => store.clear(),
      },
    });
    const cached: TranslatorRuntimeStatus = {
      provider: "antigravity",
      authMode: "external_cli",
      available: true,
      loggedIn: true,
      binaryPath: "/usr/local/bin/agy",
      defaultModel: "gemini-helium-low",
      models: ["gemini-helium-low", "gemini-4-carbon-low"],
      hint: null,
    };
    setCachedCliRuntimeStatus("antigravity", cached);
    expect(isCachedCliStatusReady(getCachedCliRuntimeStatus("antigravity"))).toBe(true);

    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const backend: ReadyBackend = { status: "ready", baseUrl: "http://127.0.0.1:9999", nonce: "n" };
    const res = await refreshExternalCliModels(backend, "antigravity", false);
    expect(res.models).toEqual(["gemini-helium-low", "gemini-4-carbon-low"]);
    expect(res.status.defaultModel).toBe("gemini-helium-low");
    expect(fetchSpy).not.toHaveBeenCalled();

    vi.unstubAllGlobals();
  });
});
