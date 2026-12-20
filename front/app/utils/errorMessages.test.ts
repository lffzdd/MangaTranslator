import { describe, expect, it } from "vitest";
import {
  classifyTranslationError,
  friendlyTranslationError,
  summarizeBatchErrors,
} from "./errorMessages";

describe("classifyTranslationError", () => {
  it("classifies 401/403 and invalid API key errors with open-keys remediation", () => {
    const res = classifyTranslationError("openai.AuthenticationError: Error code: 401 - Incorrect API key provided");
    expect(res.category).toBe("auth");
    expect(res.action).toBe("open-keys");
    expect(res.title).toContain("鉴权失败");
  });

  it("classifies expired or mismatched credential handles separately", () => {
    const res = classifyTranslationError("credential handle is unknown or expired");
    expect(res.category).toBe("auth");
    expect(res.action).toBe("open-keys");
    expect(res.title).toContain("凭据已失效");
  });

  it("classifies 429 daily quota errors and extracts model name", () => {
    const res = classifyTranslationError(
      "429 RESOURCE_EXHAUSTED: GenerateRequestsPerDayPerProjectPerModel exceeded for models/gemini-2.5-flash"
    );
    expect(res.category).toBe("rate_limit");
    expect(res.action).toBe("switch-model");
    expect(res.message).toContain("gemini-2.5-flash");
    expect(res.message).toContain("每日配额");
  });

  it("classifies CUDA and MPS OOM errors with low-vram remediation", () => {
    const cuda = classifyTranslationError("torch.cuda.OutOfMemoryError: CUDA out of memory. Tried to allocate 2.00 GiB");
    expect(cuda.category).toBe("vram_oom");
    expect(cuda.action).toBe("low-vram");

    const mps = classifyTranslationError("MPS backend out of memory (MPS allocated: 12.4 GB)");
    expect(mps.category).toBe("vram_oom");
    expect(mps.action).toBe("low-vram");
  });

  it("classifies local model verification / download errors with open-models action", () => {
    const res = classifyTranslationError("ModelVerificationException: checksum mismatch for lama_large");
    expect(res.category).toBe("model_missing");
    expect(res.action).toBe("open-models");
  });

  it("classifies network timeout errors cleanly", () => {
    const res = classifyTranslationError("APIConnectionError: Request timed out after 60s");
    expect(res.category).toBe("network");
    expect(res.action).toBeNull();
  });

  it("classifies corrupted / truncated image errors", () => {
    const res = classifyTranslationError("PIL.UnidentifiedImageError: cannot identify image file");
    expect(res.category).toBe("corrupt_image");
    expect(res.action).toBeNull();
  });

  it("classifies empty or safety-blocked model output", () => {
    const res = classifyTranslationError("Gemini returned empty translation (blocked by safety filter)");
    expect(res.category).toBe("empty_output");
    expect(res.action).toBe("switch-model");
  });

  it("is idempotent when passed an already-friendly Chinese error string", () => {
    const first = friendlyTranslationError("CUDA out of memory");
    const second = classifyTranslationError(first);
    expect(second.category).toBe("vram_oom");
    expect(second.action).toBe("low-vram");

    const authFriendly = friendlyTranslationError("401 Unauthorized");
    expect(classifyTranslationError(authFriendly).category).toBe("auth");

    const rateFriendly = friendlyTranslationError("429 Too Many Requests");
    expect(classifyTranslationError(rateFriendly).category).toBe("rate_limit");
  });

  it("classifies Antigravity CLI missing/auth errors without suggesting the API key vault", () => {
    const missing = classifyTranslationError("未在本机检测到 Antigravity CLI（agy），请先安装并运行 `agy login`。");
    expect(missing.category).toBe("auth");
    expect(missing.action).toBeNull();
    expect(missing.title).toContain("Antigravity CLI");

    const unauth = classifyTranslationError("本机 Antigravity CLI 尚未登录，请先运行 agy login");
    expect(unauth.category).toBe("auth");
    expect(unauth.action).toBeNull();
    expect(unauth.hint).toContain("agy login");

    const rateLimited = classifyTranslationError("Antigravity CLI 限流或配额不足 (429 rate limit / quota): weekly limit");
    expect(rateLimited.category).toBe("rate_limit");
    expect(rateLimited.action).toBe("switch-model");
  });

  it("preserves unknown messages without swallowing details", () => {
    const res = classifyTranslationError("Custom weird backend error #99");
    expect(res.category).toBe("unknown");
    expect(res.message).toBe("Custom weird backend error #99");
    expect(res.action).toBeNull();
  });
});

describe("summarizeBatchErrors", () => {
  it("returns null for an empty list", () => {
    expect(summarizeBatchErrors([])).toBeNull();
  });

  it("prioritizes actionable errors over non-actionable errors even when fewer", () => {
    const summary = summarizeBatchErrors([
      "Request timed out",
      "Request timed out",
      "CUDA out of memory",
    ]);
    expect(summary).not.toBeNull();
    expect(summary?.primary.category).toBe("vram_oom");
    expect(summary?.primary.action).toBe("low-vram");
    expect(summary?.affectedCount).toBe(1);
    expect(summary?.totalCount).toBe(3);
  });

  it("picks the most frequent actionable category and breaks ties by priority", () => {
    const summary = summarizeBatchErrors([
      "CUDA out of memory",
      "401 Invalid API key",
    ]);
    expect(summary?.primary.category).toBe("auth");
    expect(summary?.primary.action).toBe("open-keys");
  });
});
