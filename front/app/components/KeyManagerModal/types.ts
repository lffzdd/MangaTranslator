import type { KeyProfile } from "@/utils/backend";
import type { CredentialBinding, KeyProfileId } from "@/types";
import type { ManagedKeyProvider } from "@/config";

/** Only the providers the desktop keychain can store; see config.managedKeyProviders. */
export type KeyProvider = ManagedKeyProvider;

export interface ProviderMeta {
  name: string;
  badge: string;
  description: string;
}

export const PROVIDER_CONFIGS: Record<KeyProvider, ProviderMeta> = {
  gemini: {
    name: "Google Gemini",
    badge: "bg-blue-50 text-blue-700 border-blue-200",
    description: "Gemini API 密钥",
  },
  deepseek: {
    name: "DeepSeek",
    badge: "bg-indigo-50 text-indigo-700 border-indigo-200",
    description: "DeepSeek API 密钥",
  },
  custom_openai: {
    name: "自定义 OpenAI",
    badge: "bg-violet-50 text-violet-700 border-violet-200",
    description: "兼容 OpenAI 规范的第三方接口密钥",
  },
};

export type EditorMode =
  | { type: "none" }
  | { type: "add" }
  | { type: "edit"; profile: KeyProfile };

export interface TestResult {
  ok: boolean;
  message: string;
}

export interface Notice {
  text: string;
  ok?: boolean;
}

export interface KeyManagerModalProps {
  provider: KeyProvider;
  backend: { status: "ready"; baseUrl: string; nonce?: string } | null;
  activeProfileId: KeyProfileId | null;
  /**
   * Reports the profile the user selected, or null when the active key was
   * removed. The profile id, its provider and the engine handle travel together
   * so no caller has to guess which one the engine wants.
   */
  onUse: (binding: CredentialBinding | null) => void;
  onClose: () => void;
}
