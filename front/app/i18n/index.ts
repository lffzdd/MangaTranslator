import { useCallback, useSyncExternalStore } from "react";

export type Locale = "zh-CN" | "en";
export type LocalePreference = "system" | Locale;
export type LocalizedText = Record<Locale, string>;
export type MessageCatalog = Record<string, LocalizedText>;

const STORAGE_KEY = "manga_studio_locale";

type Listener = () => void;
const listeners = new Set<Listener>();

function isVitestEnv(): boolean {
  try {
    return typeof process !== "undefined" && Boolean(process.env?.VITEST);
  } catch {
    return false;
  }
}

export function resolveSystemLocale(): Locale {
  if (isVitestEnv()) return "zh-CN";
  if (typeof navigator === "undefined") return "zh-CN";
  const lang = (navigator.languages?.[0] || navigator.language || "").toLowerCase();
  if (!lang || lang.startsWith("zh")) return "zh-CN";
  return "en";
}

function readStoredPreference(): LocalePreference {
  if (typeof window === "undefined" || !window.localStorage) return "system";
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === "zh-CN" || raw === "en" || raw === "system") return raw;
  } catch {
    // ignore storage errors
  }
  return "system";
}

let currentPreference: LocalePreference = readStoredPreference();
let currentLocale: Locale = currentPreference === "system" ? resolveSystemLocale() : currentPreference;

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== "undefined" && document.documentElement) {
    document.documentElement.lang = locale;
  }
}

syncDocumentLang(currentLocale);

function notify(): void {
  for (const listener of listeners) listener();
}

export function getLocalePreference(): LocalePreference {
  return currentPreference;
}

export function getLocale(): Locale {
  return currentLocale;
}

export function intlLocale(locale: Locale = currentLocale): string {
  return locale === "en" ? "en-US" : "zh-CN";
}

export function setLocalePreference(next: LocalePreference): void {
  currentPreference = next;
  currentLocale = next === "system" ? resolveSystemLocale() : next;
  if (typeof window !== "undefined" && window.localStorage) {
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // ignore storage errors
    }
  }
  syncDocumentLang(currentLocale);
  notify();
}

export function nextLocalePreference(pref: LocalePreference): LocalePreference {
  if (pref === "system") return "zh-CN";
  if (pref === "zh-CN") return "en";
  return "system";
}

export function localePreferenceLabel(pref: LocalePreference, locale: Locale = currentLocale): string {
  if (pref === "system") return locale === "en" ? "System" : "跟随系统";
  if (pref === "zh-CN") return "简体中文";
  return "English";
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * Picks the localized copy for the active UI locale. Requiring `Record<Locale, string>`
 * guarantees compile-time parity across every supported UI language.
 */
export function localized(text: LocalizedText, vars?: Record<string, string | number>, locale: Locale = currentLocale): string {
  const template = text[locale] ?? text["zh-CN"];
  if (!vars) return template;
  return formatTemplate(template, vars);
}

/** Shorthand for co-located bilingual strings (`L("中文", "English")`). */
export function L(zh: string, en: string, vars?: Record<string, string | number>, locale: Locale = currentLocale): string {
  const template = locale === "en" ? en : zh;
  if (!vars) return template;
  return formatTemplate(template, vars);
}

export function formatTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
  );
}

/** Creates a compile-time checked translator over a domain message catalog. */
export function createTranslator<T extends MessageCatalog>(catalog: T) {
  return (key: keyof T, vars?: Record<string, string | number>, locale: Locale = currentLocale): string =>
    localized(catalog[key], vars, locale);
}

/**
 * React hook subscribing to UI locale changes via `useSyncExternalStore`.
 * Works anywhere without requiring a wrapping Context Provider.
 */
export function useI18n() {
  const locale = useSyncExternalStore(subscribe, getLocale, () => "zh-CN" as Locale);
  const preference = useSyncExternalStore(subscribe, getLocalePreference, () => "system" as LocalePreference);

  const l = useCallback(
    (zh: string, en: string, vars?: Record<string, string | number>) => L(zh, en, vars, locale),
    [locale],
  );

  const pick = useCallback(
    (text: LocalizedText, vars?: Record<string, string | number>) => localized(text, vars, locale),
    [locale],
  );

  return {
    locale,
    preference,
    isEn: locale === "en",
    setPreference: setLocalePreference,
    l,
    pick,
  };
}
