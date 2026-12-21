import { L } from "@/i18n";
import type { PresetProfile, TranslationSettings } from "@/types";

const STORAGE_KEY = "manga_translator_user_presets";
export const USER_PRESETS_CHANGED_EVENT = "manga-user-presets-changed";

export function loadUserPresets(): PresetProfile[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function saveUserPresets(presets: PresetProfile[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(presets));
  } catch {
    // Storage full or unavailable: presets simply are not persisted.
  }
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(USER_PRESETS_CHANGED_EVENT));
  }
}

/** Adds a preset (newest first) and tells every open preset picker. */
export function addUserPreset(
  name: string,
  settings: Partial<TranslationSettings>,
  description = L("用户自定义方案", "Custom preset")
): PresetProfile {
  const preset: PresetProfile = {
    id: `user-preset-${Date.now()}`,
    name,
    description,
    settings: { ...settings },
  };
  saveUserPresets([preset, ...loadUserPresets()]);
  return preset;
}

/** Changes one saved preset (name or settings) in place. */
export function updateUserPreset(id: string, change: Partial<Pick<PresetProfile, "name" | "settings">>): void {
  saveUserPresets(loadUserPresets().map((preset) => (preset.id === id ? { ...preset, ...change } : preset)));
}

export function deleteUserPreset(id: string): void {
  saveUserPresets(loadUserPresets().filter((preset) => preset.id !== id));
}
