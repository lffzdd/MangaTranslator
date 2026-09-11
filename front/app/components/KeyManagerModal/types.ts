import type { KeyProfile } from "@/utils/backend";

export type KeyProvider = "gemini" | "deepseek" | "custom_openai";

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
  activeProfileId: string | null;
  onUse: (credentialHandle: string, profileId: string | null) => void;
  onClose: () => void;
}
