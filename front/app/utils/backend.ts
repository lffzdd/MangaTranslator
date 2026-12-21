import type { CredentialHandle, KeyProfileId } from "@/types";
import { asKeyProfileId } from "@/types";
import { L } from "@/i18n";

export type BackendState =
  | { status: "checking"; message: string }
  | { status: "ready"; baseUrl: string; nonce?: string }
  | { status: "error"; message: string };

interface DesktopBackendInfo {
  baseUrl: string;
  nonce: string;
}

export interface KeyProfile { id: KeyProfileId; provider: string; label: string; createdAt: number }

export async function invokeDesktop<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(command, args);
}

/**
 * Branding happens here and nowhere else: the host owns both identifier
 * namespaces, so this is the only place that may assert them.
 */
export async function listKeyProfiles(provider: string): Promise<KeyProfile[]> {
  try {
    const profiles = await invokeDesktop<KeyProfile[]>("list_key_profiles", { provider });
    return Array.isArray(profiles)
      ? profiles.map((profile) => ({ ...profile, id: asKeyProfileId(profile.id) }))
      : [];
  } catch { return []; }
}

export async function saveKeyProfile(input: { id?: KeyProfileId; provider: string; label: string; secret?: string }): Promise<KeyProfile> {
  const saved = await invokeDesktop<KeyProfile>("save_key_profile", { input });
  return { ...saved, id: asKeyProfileId(saved.id) };
}

export async function activateKeyProfile(id: KeyProfileId): Promise<CredentialHandle> {
  return await invokeDesktop<string>("activate_key_profile", { id }) as CredentialHandle;
}

export async function testSavedCredential(id: string): Promise<{ ok: boolean; message: string }> {
  return invokeDesktop<{ ok: boolean; message: string }>("test_saved_credential", { id });
}

export async function deleteKeyProfile(id: string): Promise<void> {
  return invokeDesktop<void>("delete_key_profile", { id });
}

const LOCAL_FALLBACK = import.meta.env.VITE_API_BASE_URL || "http://127.0.0.1:8000";

async function getDesktopBackendInfo(): Promise<DesktopBackendInfo | null> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<DesktopBackendInfo | null>("backend_info");
  } catch {
    return null;
  }
}

export async function connectBackend(): Promise<BackendState> {
  const desktop = await getDesktopBackendInfo();
  const baseUrl = desktop?.baseUrl || LOCAL_FALLBACK;
  const nonce = desktop?.nonce;

  let lastError = L("无法连接本地后端", "Unable to reach local backend");
  const intervals = [300, 400, 500, 600, 800, 1000, 1000, 1200, 1500, 1500, 1500];

  for (let attempt = 0; attempt <= intervals.length; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/health`, {
        headers: nonce ? { "X-Manga-Translator-Nonce": nonce } : undefined,
        signal: AbortSignal.timeout(3_000),
      });
      if (!response.ok) {
        throw new Error(L("健康检查返回 HTTP {status}", "Health check returned HTTP {status}", { status: response.status }));
      }
      const payload = (await response.json()) as { status?: string; service?: string };
      if (payload.status !== "ok" || payload.service !== "manga-translator") {
        throw new Error(L("后端服务标识不匹配（未检测到有效的漫画翻译引擎）", "Backend identity mismatch (valid manga translation engine not detected)"));
      }
      return { status: "ready", baseUrl, nonce };
    } catch (error) {
      if (error instanceof Error) {
        const msg = error.message;
        if (msg.includes("Load failed") || msg.includes("Failed to fetch")) {
          lastError = L("引擎冷启动中或连接不可达（正在重试）", "Engine is starting up or unreachable (retrying)");
        } else {
          lastError = msg;
        }
      }
      if (attempt < intervals.length) {
        await new Promise((resolve) => window.setTimeout(resolve, intervals[attempt]));
      }
    }
  }
  return { status: "error", message: L("本地引擎未就绪：{error}", "Local engine not ready: {error}", { error: lastError }) };
}

/**
 * Single fast health-check against an already-known backend (2 s timeout, no retries).
 * Use this before resuming translation to detect a server that crashed during a cancel,
 * without blocking the UI for the full multi-retry reconnect delay.
 *
 * Returns the same `ready` state if healthy, or an `error` state on any failure.
 */
export async function quickCheckBackend(
  backend: Extract<BackendState, { status: "ready" }>
): Promise<BackendState> {
  try {
    const response = await fetch(`${backend.baseUrl}/health`, {
      headers: backend.nonce ? { "X-Manga-Translator-Nonce": backend.nonce } : undefined,
      signal: AbortSignal.timeout(2_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = (await response.json()) as { status?: string; service?: string };
    if (payload.status !== "ok" || payload.service !== "manga-translator") {
      throw new Error("backend identity mismatch");
    }
    return backend;
  } catch {
    return { status: "error", message: L("本地引擎无响应，请稍候再试或重启应用", "Local engine is not responding. Try again shortly or restart the app.") };
  }
}

export function backendHeaders(backend: Extract<BackendState, { status: "ready" }>): HeadersInit {
  return backend.nonce
    ? { "X-Manga-Translator-Nonce": backend.nonce }
    : {};
}

export type LocalModelComponent = "detector" | "ocr" | "inpainter" | "upscaler" | "colorizer";

export interface LocalModelSelection {
  detector?: string;
  ocr?: string;
  inpainter?: string;
  upscaler?: string;
  colorizer?: string;
}

export interface LocalModelStatus {
  component: LocalModelComponent;
  key: string;
  label: string;
  downloaded: boolean;
  error?: string;
}

export async function fetchLocalModelStatus(
  backend: Extract<BackendState, { status: "ready" }>,
  selection: LocalModelSelection,
): Promise<LocalModelStatus[]> {
  const response = await fetch(`${backend.baseUrl}/v1/models/status`, {
    method: "POST",
    headers: { ...backendHeaders(backend), "Content-Type": "application/json" },
    body: JSON.stringify(selection),
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) {
    throw new Error(L("读取本地模型状态失败（HTTP {status}）", "Failed to load local model status (HTTP {status})", { status: response.status }));
  }
  const payload = (await response.json()) as { models?: LocalModelStatus[] };
  return payload.models || [];
}

export async function downloadLocalModel(
  backend: Extract<BackendState, { status: "ready" }>,
  component: LocalModelComponent,
  key: string,
  onProgress?: (progress: string) => void,
): Promise<LocalModelStatus> {
  const response = await fetch(`${backend.baseUrl}/v1/models/download`, {
    method: "POST",
    headers: { ...backendHeaders(backend), "Content-Type": "application/json" },
    body: JSON.stringify({ component, key }),
  });
  if (!response.ok || !response.body) {
    throw new Error(L("下载本地模型失败（HTTP {status}）", "Failed to download local model (HTTP {status})", { status: response.status }));
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let result: LocalModelStatus | null = null;
  const consume = (chunk: string) => {
    buffer += chunk;
    const lines = buffer.split("\n");
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (!line.trim()) continue;
      const event = JSON.parse(line) as { type?: string; progress?: string; status?: LocalModelStatus; message?: string };
      if (event.type === "progress") onProgress?.(event.progress || "");
      if (event.type === "error") throw new Error(event.message || L("模型下载失败", "Model download failed"));
      if (event.type === "done") result = event.status || null;
    }
  };

  while (true) {
    const { done, value } = await reader.read();
    consume(decoder.decode(value || new Uint8Array(), { stream: !done }));
    if (done) break;
  }
  consume(decoder.decode());
  if (!result) throw new Error(L("模型下载未返回完成状态", "Model download ended without completion status"));
  return result;
}

export async function testCredential(
  backend: { status: "ready"; baseUrl: string; nonce?: string } | null,
  translator: string,
  apiKey?: string
): Promise<{ ok: boolean; message: string }> {
  const secret = apiKey?.trim();
  if (!secret) {
    return { ok: false, message: L("请选择或输入要测试的 API Key", "Select or enter an API key to test") };
  }

  // 1. Desktop mode: Invoke Tauri native command (no Python engine required, direct connectivity test)
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    return await invoke<{ ok: boolean; message: string }>("test_api_credential", {
      provider: translator,
      secret,
    });
  } catch (tauriError) {
    // 2. Web fallback: If running in pure web browser mode and local backend is connected
    if (backend && backend.status === "ready") {
      try {
        return {
          ok: false,
          message: L(
            "浏览器开发模式不接收 API Key 明文，请在桌面应用中测试",
            "Browser dev mode does not accept raw API keys. Please test in the desktop app.",
          ),
        };
      } catch (err) {
        return {
          ok: false,
          message: L("测试请求失败: {error}", "Test request failed: {error}", {
            error: err instanceof Error ? err.message : L("请检查网络", "check network"),
          }),
        };
      }
    }

    return {
      ok: false,
      message: L("无法完成测试: {error}", "Unable to complete test: {error}", {
        error: tauriError instanceof Error ? tauriError.message : String(tauriError),
      }),
    };
  }
}

export async function fetchLogs(
  backend: Extract<BackendState, { status: "ready" }>,
  since = 0,
  level = ""
): Promise<import("@/types").LogEntry[]> {
  try {
    const url = new URL(`${backend.baseUrl}/v1/logs`);
    if (since > 0) url.searchParams.set("since", since.toString());
    if (level) url.searchParams.set("level", level);
    const res = await fetch(url.toString(), {
      headers: backendHeaders(backend),
      signal: AbortSignal.timeout(4000),
    });
    if (!res.ok) return [];
    const data = (await res.json()) as { logs?: import("@/types").LogEntry[] };
    return data.logs || [];
  } catch {
    return [];
  }
}

export async function clearLogs(
  backend: Extract<BackendState, { status: "ready" }>
): Promise<boolean> {
  try {
    const res = await fetch(`${backend.baseUrl}/v1/logs`, {
      method: "DELETE",
      headers: backendHeaders(backend),
      signal: AbortSignal.timeout(4000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

export async function openStandaloneLogsWindow(): Promise<void> {
  try {
    const { invoke } = await import("@tauri-apps/api/core");
    await invoke("open_logs_window");
  } catch {
    window.open("/?view=logs-standalone", "logs-standalone", "width=880,height=540,resizable=yes");
  }
}
