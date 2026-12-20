import { describe, expect, it } from "vitest";

import type { CredentialBinding, CredentialHandle, KeyProfileId } from "@/types";
import { getTranslationReadiness } from "./SettingsContext";
import { getTranslatorAuthMode, isExternalCliProvider, needsManagedKey } from "@/config";
import { credentialFor } from "@/utils/credentials";

const profileId = (value: string) => value as KeyProfileId;
const handle = (value: string) => value as CredentialHandle;

const geminiBinding: CredentialBinding = {
  profileId: profileId("gemini-1"),
  provider: "gemini",
  label: "我的 Gemini",
  handle: handle("opaque-handle"),
};

describe("translation readiness", () => {
  it("requires a credential handle and model for managed providers", () => {
    expect(getTranslationReadiness("translate", "gemini", null, "gemini-flash-latest").canStart).toBe(false);
    expect(getTranslationReadiness("translate", "gemini", credentialFor(geminiBinding, "gemini"), "").canStart).toBe(false);
    expect(
      getTranslationReadiness("translate", "gemini", credentialFor(geminiBinding, "gemini"), "gemini-flash-latest").canStart
    ).toBe(true);
  });

  it("refuses to start when the mounted key belongs to another provider", () => {
    // Regression: selecting Gemini while a DeepSeek key was mounted used to
    // send the DeepSeek handle and fail deep inside the engine.
    const deepseekBinding: CredentialBinding = { ...geminiBinding, profileId: profileId("deepseek-1"), provider: "deepseek" };
    const readiness = getTranslationReadiness(
      "translate",
      "gemini",
      credentialFor(deepseekBinding, "gemini"),
      "gemini-flash-latest"
    );
    expect(readiness.canStart).toBe(false);
    expect(readiness.blockedReason).toContain("API Key");
  });

  it("does not require cloud credentials for non-translation stages", () => {
    expect(getTranslationReadiness("raw", "gemini", null, "").canStart).toBe(true);
  });

  it("blocks engines the desktop host cannot store a key for", () => {
    const readiness = getTranslationReadiness("translate", "openai", null, "gpt-4o-mini");
    expect(readiness.canStart).toBe(false);
    expect(readiness.blockedReason).toContain("托管");
    expect(getTranslationReadiness("translate", "openai", null, "gpt-4o-mini").blockedReason).not.toContain("请先");
  });

  it("lets the tuning lab rely on the engine default model", () => {
    expect(
      getTranslationReadiness("translate", "deepseek", handle("opaque-handle"), "", { requireModel: false }).canStart
    ).toBe(true);
  });

  it("treats antigravity as external_cli without requiring a managed API key", () => {
    expect(needsManagedKey("antigravity")).toBe(false);
    expect(isExternalCliProvider("antigravity")).toBe(true);
    expect(getTranslatorAuthMode("antigravity")).toBe("external_cli");
    expect(getTranslatorAuthMode("gemini")).toBe("keychain");
    expect(getTranslatorAuthMode("offline")).toBe("none");

    expect(
      getTranslationReadiness("translate", "antigravity", null, "gemini-helium-low", {
        cliStatus: { available: false, loggedIn: false, hint: "未检测到 agy" },
      })
    ).toEqual({ canStart: false, blockedReason: "未检测到 agy" });

    expect(
      getTranslationReadiness("translate", "antigravity", null, "gemini-helium-low", {
        cliStatus: { available: true, loggedIn: false, hint: "请运行 agy login" },
      })
    ).toEqual({ canStart: false, blockedReason: "请运行 agy login" });

    expect(
      getTranslationReadiness("translate", "antigravity", null, "", {
        cliStatus: { available: true, loggedIn: true, hint: null },
      }).canStart
    ).toBe(false);

    expect(
      getTranslationReadiness("translate", "antigravity", null, "gemini-helium-low", {
        cliStatus: { available: true, loggedIn: true, hint: null },
      }).canStart
    ).toBe(true);
  });
});
