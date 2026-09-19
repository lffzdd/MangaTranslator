import { describe, expect, it } from "vitest";

import type { CredentialBinding, CredentialHandle, KeyProfileId } from "@/types";
import { activeBindingFor, credentialFor, normalizeProvider, providerSearchOrder } from "./credentials";

/**
 * Test-only fabrication of branded identifiers. Application code must obtain
 * these from the desktop host (see utils/backend.ts), never by casting.
 */
const profileId = (value: string) => value as KeyProfileId;
const handle = (value: string) => value as CredentialHandle;

const deepseekBinding: CredentialBinding = {
  profileId: profileId("deepseek-1"),
  provider: "deepseek",
  label: "我的 DeepSeek",
  handle: handle("opaque-handle"),
};

describe("provider normalization", () => {
  it("mirrors the engine's openai/chatgpt alias", () => {
    expect(normalizeProvider(" OpenAI ")).toBe("chatgpt");
    expect(normalizeProvider("chatgpt")).toBe("chatgpt");
    expect(normalizeProvider("DeepSeek")).toBe("deepseek");
  });
});

describe("credential selection", () => {
  it("hands out the handle only for the provider it was minted for", () => {
    expect(credentialFor(deepseekBinding, "deepseek")).toBe(deepseekBinding.handle);
    // This is the regression that broke the tuning lab: a DeepSeek binding must
    // never be sent for a Gemini job, where the engine rejects it outright.
    expect(credentialFor(deepseekBinding, "gemini")).toBeNull();
  });

  it("treats a missing binding as unconfigured", () => {
    expect(credentialFor(null, "deepseek")).toBeNull();
    expect(activeBindingFor(null, "deepseek")).toBeNull();
  });

  it("reports the binding only to its own provider", () => {
    expect(activeBindingFor(deepseekBinding, "deepseek")).toBe(deepseekBinding);
    expect(activeBindingFor(deepseekBinding, "custom_openai")).toBeNull();
  });

  it("rejects anything that is not a credential binding", () => {
    // The brand turns this into a compile error; at runtime it must not
    // quietly produce a handle either.
    // @ts-expect-error a raw keychain profile id is not a credential binding
    expect(() => credentialFor("deepseek-1", "deepseek")).toThrow();
    expect(() =>
      credentialFor({ provider: "deepseek", handle: "opaque-handle" } as never, "deepseek")
    ).toThrow();
  });
});

describe("persisted selection re-mounting", () => {
  it("asks the current engine first, then the other storables", () => {
    expect(providerSearchOrder("gemini")).toEqual(["gemini", "deepseek", "custom_openai"]);
  });

  it("still searches every storable provider when the engine keeps no key", () => {
    // A persisted preference survives an engine switch to a keyless engine, so
    // the search must not be limited to that engine.
    expect(providerSearchOrder("none")).toEqual(["gemini", "deepseek", "custom_openai"]);
    expect(providerSearchOrder("deepl")).toEqual(["gemini", "deepseek", "custom_openai"]);
  });
});
