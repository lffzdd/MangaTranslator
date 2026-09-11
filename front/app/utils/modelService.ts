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

/**
 * Reads only models previously returned by the provider. We deliberately do
 * not ship a guessed model list: availability depends on the account and can
 * change independently of the desktop app.
 */
export function getAvailableModels(provider: string): { models: string[]; isCached: boolean; updatedAt?: number } {
  const store = readModelCache();
  const entry = store[provider];
  if (entry && Array.isArray(entry.models) && entry.models.length > 0) {
    return { models: entry.models, isCached: true, updatedAt: entry.updatedAt };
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
  if (!models.length) return;
  const store = readModelCache();
  store[provider] = {
    models,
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
  secret: string,
  baseUrl?: string
): Promise<string[]> {
  const trimmedKey = secret.trim();
  if (!trimmedKey) {
    throw new Error("请先选择或输入有效的 API Key，再获取可用模型列表");
  }

  // 1. Try Tauri Native IPC first
  try {
    const models = await invokeDesktop<string[]>("fetch_provider_models", {
      provider,
      secret: trimmedKey,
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

  // 2. Web browser fallback (if running in dev web mode without Tauri)
  if (provider === "gemini") {
    const res = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models?key=${trimmedKey}`
    );
    if (!res.ok) {
      throw new Error(`Gemini 返回错误 (HTTP ${res.status})`);
    }
    const json = await res.json();
    const rawList = (json.models || []) as Array<{ name: string; supportedGenerationMethods?: string[] }>;
    const list = rawList
      .filter((m) => {
        const canGen = !m.supportedGenerationMethods || m.supportedGenerationMethods.includes("generateContent");
        return canGen && m.name.includes("gemini");
      })
      .map((m) => m.name.replace(/^models\//, ""))
      .sort()
      .reverse();

    if (!list.length) throw new Error("未在 Gemini API 返回结果中找到支持对话/翻译的 gemini 模型");
    setCachedModels(provider, list);
    return list;
  } else if (provider === "deepseek") {
    const res = await fetch("https://api.deepseek.com/models", {
      headers: { Authorization: `Bearer ${trimmedKey}` },
    });
    if (!res.ok) {
      throw new Error(`DeepSeek 返回错误 (HTTP ${res.status})`);
    }
    const json = await res.json();
    const list = ((json.data || []) as Array<{ id: string }>).map((m) => m.id);
    if (!list.length) throw new Error("DeepSeek 云端没有返回可用模型");
    setCachedModels(provider, list);
    return list;
  } else if (provider === "custom_openai" || provider === "openai") {
    const url = `${(baseUrl || "https://api.openai.com/v1").replace(/\/+$/, "")}/models`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${trimmedKey}` },
    });
    if (!res.ok) {
      throw new Error(`OpenAI 返回错误 (HTTP ${res.status})`);
    }
    const json = await res.json();
    const list = ((json.data || []) as Array<{ id: string }>).map((m) => m.id).sort();
    if (!list.length) throw new Error("未找到可用模型");
    setCachedModels(provider, list);
    return list;
  }

  throw new Error(`暂不支持供应商 ${provider} 的动态模型拉取`);
}
