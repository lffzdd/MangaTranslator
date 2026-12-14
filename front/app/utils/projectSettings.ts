import type { TranslationSettings } from "@/types";
import { getTranslatorLabel, inpainterOptions, languageOptions } from "@/config";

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

const PIPELINE_LABELS: Record<string, string> = {
  translate: "汉化",
  raw: "去字",
  upscale: "超分",
  colorize: "上色",
};

/** One line a person can read at a glance, e.g. "汉化 · DeepSeek · 简体中文 · Lama Large". */
export function summarizeSettings(settings: Partial<TranslationSettings>): string {
  const mode = settings.pipelineMode ?? "translate";
  const parts: string[] = [PIPELINE_LABELS[mode] ?? mode];
  if (mode === "translate") {
    if (settings.translator) {
      const model = settings.llmModel ? ` ${settings.llmModel}` : "";
      parts.push(`${getTranslatorLabel(settings.translator)}${model}`);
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
  if (settings.enableUpscale) parts.push(`超分 ${settings.upscaleRatio ?? 2}x`);
  if (settings.enableColorize) parts.push("上色");
  return parts.join(" · ");
}
