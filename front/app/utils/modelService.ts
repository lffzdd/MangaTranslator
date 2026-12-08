import { invokeDesktop } from "./backend";

const CACHE_STORAGE_KEY = "manga_translator_models_cache_v2";

interface ModelCacheEntry {
  models: string[];
  updatedAt: number;
}

type ModelCacheStore = Record<string, ModelCacheEntry>;

function readModelCache(): ModelCacheStore {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(CACHE_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as ModelCacheStore) : {};
  } catch {
    return {};
  }
}

function writeModelCache(store: ModelCacheStore): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(CACHE_STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    console.warn("Failed to persist model cache:", e);
  }
}

const GEMINI_NON_TRANSLATION_TOKENS = [
  "-tts",
  "-image",
  "-audio",
  "-transcribe",
  "robotics",
  "computer-use",
  "embedding",
  "aqa",
  "nano-banana",
  "-live",
  "customtools",
];

export function filterProviderModels(provider: string, models: string[]): string[] {
  if (provider.trim().toLowerCase() !== "gemini") return models;
  return models.filter((name) => {
    const lower = name.trim().toLowerCase();
    return (
      lower.startsWith("gemini") &&
      !GEMINI_NON_TRANSLATION_TOKENS.some((token) => lower.includes(token))
    );
  });
}

/**
 * Reads only models previously returned by the provider. We deliberately do
 * not ship a guessed model list: availability depends on the account and can
 * change independently of the desktop app.
 */
export function getAvailableModels(provider: string): { models: string[]; isCached: boolean; updatedAt?: number } {
  const store = readModelCache();
  const entry = store[provider];
  if (entry && Array.isArray(entry.models) && entry.models.length > 0) {
    const filtered = filterProviderModels(provider, entry.models);
    if (filtered.length > 0) {
      return { models: filtered, isCached: true, updatedAt: entry.updatedAt };
    }
  }
  return {
    models: [],
    isCached: false,
  };
}

/**
 * Saves fetched models to the persistent cache.
 */
export function setCachedModels(provider: string, models: string[]): void {
  const filtered = filterProviderModels(provider, models);
  if (!filtered.length) return;
  const store = readModelCache();
  store[provider] = {
    models: filtered,
    updatedAt: Date.now(),
  };
  writeModelCache(store);
}

/**
 * Fetches available models for a provider dynamically from official upstream API.
 * Uses native Tauri IPC if running inside desktop app, or browser fetch fallback.
 */
export async function refreshProviderModels(
  provider: string,
  profileId: string,
  baseUrl?: string
): Promise<string[]> {
  if (!profileId.trim()) {
    throw new Error("请先选择已保存的 API Key，再获取可用模型列表");
  }

  // 1. Try Tauri Native IPC first
  try {
    const models = await invokeDesktop<string[]>("fetch_provider_models", {
      profileId,
      baseUrl: baseUrl || null,
    });
    if (Array.isArray(models) && models.length > 0) {
      setCachedModels(provider, models);
      return models;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!msg.includes("not found") && !msg.includes("plugin")) {
      throw new Error(msg);
    }
  }

  throw new Error("桌面钥匙串不可用，无法在不暴露明文的情况下读取模型列表");
}
