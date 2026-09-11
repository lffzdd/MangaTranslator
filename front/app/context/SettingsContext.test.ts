import { describe, expect, it } from "vitest";

import { getTranslationReadiness } from "./SettingsContext";

describe("translation readiness", () => {
  it("requires a credential handle and model for managed providers", () => {
    expect(getTranslationReadiness("translate", "gemini", "", "gemini-flash-latest").canStart).toBe(false);
    expect(getTranslationReadiness("translate", "gemini", "opaque-handle", "").canStart).toBe(false);
    expect(getTranslationReadiness("translate", "gemini", "opaque-handle", "gemini-flash-latest").canStart).toBe(true);
  });

  it("does not require cloud credentials for non-translation stages", () => {
    expect(getTranslationReadiness("raw", "gemini", "", "").canStart).toBe(true);
  });
});
