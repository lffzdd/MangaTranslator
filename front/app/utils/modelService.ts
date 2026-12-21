import { invokeDesktop } from "./backend";
import { fetchTranslatorRuntimeStatus, type ReadyBackend, type TranslatorRuntimeStatus } from "@/api/client";
import { L } from "@/i18n";

const CACHE_STORAGE_KEY = "manga_translator_models_cache_v2";
const CLI_STATUS_STORAGE_KEY = "manga_translator_cli_status_cache_v1";

interface ModelCacheEntry {
  models: string[];
  updatedAt: number;
}

type ModelCacheStore = Record<string, ModelCacheEntry>;

interface CliStatusCacheEntry {
  status: TranslatorRuntimeStatus;
  updatedAt: number;
}

type CliStatusCacheStore = Record<string, CliStatusCacheEntry>;

function readCliStatusCache(): CliStatusCacheStore {
  if (typeof window === "undefined" || !window.localStorage) return {};
  try {
    const raw = window.localStorage.getItem(CLI_STATUS_STORAGE_KEY);
    return raw ? (JSON.parse(raw) as CliStatusCacheStore) : {};
  } catch {
    return {};
  }
}

function writeCliStatusCache(store: CliStatusCacheStore): void {
  if (typeof window === "undefined" || !window.localStorage) return;
  try {
    window.localStorage.setItem(CLI_STATUS_STORAGE_KEY, JSON.stringify(store));
  } catch (e) {
    console.warn("Failed to persist CLI runtime status cache:", e);
  }
}

export function getCachedCliRuntimeStatus(provider: string): TranslatorRuntimeStatus | null {
  const entry = readCliStatusCache()[provider];
  if (!entry || !entry.status || typeof entry.status !== "object") return null;
  const models = Array.isArray(entry.status.models) ? entry.status.models : [];
  return { ...entry.status, models };
}

export function loadAllCachedCliRuntimeStatus(): Record<string, TranslatorRuntimeStatus | null> {
  const store = readCliStatusCache();
  const out: Record<string, TranslatorRuntimeStatus | null> = {};
  for (const [provider, entry] of Object.entries(store)) {
    if (entry && entry.status && typeof entry.status === "object") {
      out[provider] = {
        ...entry.status,
        models: Array.isArray(entry.status.models) ? entry.status.models : [],
      };
    }
  }
  return out;
}

export function setCachedCliRuntimeStatus(provider: string, status: TranslatorRuntimeStatus): void {
  const store = readCliStatusCache();
  store[provider] = {
    status: { ...status, models: Array.isArray(status.models) ? status.models : [] },
    updatedAt: Date.now(),
  };
  writeCliStatusCache(store);
}

export function isCachedCliStatusReady(status: TranslatorRuntimeStatus | null | undefined): boolean {
  return Boolean(status && status.available && status.loggedIn && Array.isArray(status.models) && status.models.length > 0);
}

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
  // Antigravity CLI subscription model aliases do not exist on Google AI Studio v1beta.
  "helium",
  "hydrogen",
  "carbon",
  "neon",
  "orchestrator",
];

/** Whether `model` can plausibly belong to `provider` (prevents cross-provider model leaks). */
export function isModelPlausibleForProvider(provider: string, model: string): boolean {
  const name = model.trim();
  if (!name) return false;
  const p = provider.trim().toLowerCase();
  const lower = name.toLowerCase();
  if (p === "gemini") {
    return lower.startsWith("gemini") && !GEMINI_NON_TRANSLATION_TOKENS.some((token) => lower.includes(token));
  }
  if (p === "deepseek") {
    return !lower.startsWith("gemini") && !lower.startsWith("claude") && !lower.startsWith("gpt-");
  }
  if (p === "antigravity") {
    return !lower.startsWith("deepseek");
  }
  return true;
}

/**
 * Picks a safe model for `provider` when switching providers, applying presets,
 * or hydrating persisted settings. Never carries over an incompatible model
 * from a previous provider (e.g. Antigravity's `gemini-helium-low` into `gemini`).
 */
export function resolveModelForProvider(
  provider: string,
  candidate: string | undefined,
  knownModels?: string[],
  defaultModel?: string | null,
): string {
  const models = knownModels && knownModels.length > 0 ? knownModels : getAvailableModels(provider).models;
  const trimmed = (candidate || "").trim();
  if (trimmed) {
    if (models.includes(trimmed)) return trimmed;
    if (models.length === 0 && isModelPlausibleForProvider(provider, trimmed)) return trimmed;
  }
  if (defaultModel && models.includes(defaultModel)) return defaultModel;
  return models[0] || "";
}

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
    throw new Error(L("请先选择已保存的 API Key，再获取可用模型列表", "Select a saved API key before fetching available models."));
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

  throw new Error(L("桌面钥匙串不可用，无法在不暴露明文的情况下读取模型列表", "Desktop keychain is unavailable; cannot fetch models without exposing your API key."));
}

/**
 * Probes an external local CLI provider (e.g. `agy`) through the Python engine
 * and caches its reported models alongside the live status payload.
 * When `force` is false and a ready cached status already exists in localStorage,
 * returns the cached snapshot without re-running the CLI subprocess.
 */
export async function refreshExternalCliModels(
  backend: ReadyBackend,
  provider: string,
  force = true,
): Promise<{ status: TranslatorRuntimeStatus; models: string[] }> {
  if (!force) {
    const cached = getCachedCliRuntimeStatus(provider);
    if (isCachedCliStatusReady(cached) && cached) {
      return { status: cached, models: cached.models };
    }
  }
  const status = await fetchTranslatorRuntimeStatus(backend, provider, force);
  const models = Array.isArray(status.models) ? status.models : [];
  setCachedCliRuntimeStatus(provider, { ...status, models });
  if (models.length > 0) {
    setCachedModels(provider, models);
  }
  return { status: { ...status, models }, models };
}
