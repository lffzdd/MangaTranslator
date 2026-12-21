import type { TranslationSettings } from "@/types";
import { inpainterOptions, languageOptions } from "@/config";
import { L } from "@/i18n";
import { localizedTranslatorLabel } from "@/screens/settings/schema";

/**
 * What a project remembers: everything that decides how its pages come out.
 * Hardware settings (concurrency, VRAM mode, batch size, precision) and the
 * chosen API key stay machine-wide.
 */
export const PROJECT_SETTING_KEYS = [
  "pipelineMode",
  "detectionResolution",
  "textDetector",
  "ocrModel",
  "renderTextDirection",
  "translator",
  "targetLanguage",
  "llmModel",
  "inpaintingSize",
  "customUnclipRatio",
  "customBoxThreshold",
  "customTextThreshold",
  "maskDilationOffset",
  "maskMethod",
  "inpainter",
  "fontPath",
  "fontSizeOffset",
  "fontSizeMinimum",
  "disableFontBorder",
  "alignment",
  "lineSpacing",
  "uppercase",
  "fontColor",
  "enableUpscale",
  "upscaler",
  "upscaleRatio",
  "revertUpscaling",
  "enableColorize",
  "colorizer",
  "colorizationSize",
  "denoiseSigma",
  "detInvert",
  "ignoreBubble",
  "preDict",
  "postDict",
  "filterText",
  "skipLang",
  "temperature",
  "systemPrompt",
] as const satisfies ReadonlyArray<keyof TranslationSettings>;

export type ProjectSettings = Partial<Pick<TranslationSettings, (typeof PROJECT_SETTING_KEYS)[number]>>;

const storageKey = (projectId: string) => `manga_studio_project_settings:${projectId}`;

export function pickProjectSettings(settings: Partial<TranslationSettings>): ProjectSettings {
  const picked: Record<string, unknown> = {};
  for (const key of PROJECT_SETTING_KEYS) {
    if (settings[key] !== undefined) picked[key] = settings[key];
  }
  return picked as ProjectSettings;
}

export function loadProjectSettings(projectId: string): ProjectSettings | null {
  try {
    const raw = localStorage.getItem(storageKey(projectId));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? pickProjectSettings(parsed) : null;
  } catch {
    return null;
  }
}

export function saveProjectSettings(projectId: string, settings: Partial<TranslationSettings>): void {
  try {
    localStorage.setItem(storageKey(projectId), JSON.stringify(pickProjectSettings(settings)));
  } catch {
    // Storage unavailable: the project falls back to the current settings.
  }
}

export function removeProjectSettings(projectId: string): void {
  try {
    localStorage.removeItem(storageKey(projectId));
  } catch {
    // ignore
  }
}

/** True when every key the snapshot holds has the same value in `current`. */
export function settingsMatchSnapshot(
  current: Partial<TranslationSettings>,
  snapshot: ProjectSettings
): boolean {
  return Object.entries(snapshot).every(
    ([key, value]) =>
      JSON.stringify(current[key as keyof TranslationSettings]) === JSON.stringify(value)
  );
}

function pipelineModeLabel(mode: string): string {
  switch (mode) {
    case "translate":
      return L("汉化", "Translate");
    case "raw":
      return L("去字", "Clean");
    case "upscale":
      return L("超分", "Upscale");
    case "colorize":
      return L("上色", "Colorize");
    default:
      return mode;
  }
}

/** One line a person can read at a glance, e.g. "汉化 · DeepSeek · 简体中文 · Lama Large". */
export function summarizeSettings(settings: Partial<TranslationSettings>): string {
  const mode = settings.pipelineMode ?? "translate";
  const parts: string[] = [pipelineModeLabel(mode)];
  if (mode === "translate") {
    if (settings.translator) {
      const model = settings.llmModel ? ` ${settings.llmModel}` : "";
      parts.push(`${localizedTranslatorLabel(settings.translator)}${model}`);
    }
    if (settings.targetLanguage) {
      parts.push(
        languageOptions.find((option) => option.value === settings.targetLanguage)?.label ??
          settings.targetLanguage
      );
    }
  }
  if (mode === "translate" || mode === "raw") {
    if (settings.inpainter) {
      const label = inpainterOptions.find((option) => option.value === settings.inpainter)?.label;
      parts.push((label ?? settings.inpainter).replace(/（.*?）|\(.*?\)/g, "").trim());
    }
  }
  if (settings.enableUpscale) parts.push(L("超分 {ratio}x", "Upscale {ratio}x", { ratio: settings.upscaleRatio ?? 2 }));
  if (settings.enableColorize) parts.push(L("上色", "Colorize"));
  return parts.join(" · ");
}
