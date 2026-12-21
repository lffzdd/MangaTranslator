import type { DictionaryEntry } from "@/types";
import { getLocale, type Locale } from "@/i18n";

export type RulesTab = "post_dict" | "pre_dict" | "filter_text";

export const DEFAULT_PRE_DICT_EXAMPLES: DictionaryEntry[] = [
  { id: "pre-1", src: "rn", dst: "m" },
  { id: "pre-2", src: "11", dst: "!!" },
];

export const DEFAULT_POST_DICT_EXAMPLES: DictionaryEntry[] = [
  { id: "post-1", src: "ルフィ", dst: "路飞" },
  { id: "post-2", src: "ゾロ", dst: "索隆" },
];

export const DEFAULT_POST_DICT_EXAMPLES_EN: DictionaryEntry[] = [
  { id: "post-1", src: "ルフィ", dst: "Luffy" },
  { id: "post-2", src: "ゾロ", dst: "Zoro" },
];

export const DEFAULT_FILTER_TAGS = ["SFX", "嵌字", "招募", "禁转"];
export const DEFAULT_FILTER_TAGS_EN = ["SFX", "(SFX)", "TO BE CONTINUED"];

export function getDefaultPostDictExamples(locale: Locale = getLocale()): DictionaryEntry[] {
  return locale === "en" ? DEFAULT_POST_DICT_EXAMPLES_EN : DEFAULT_POST_DICT_EXAMPLES;
}

export function getDefaultFilterText(locale: Locale = getLocale()): string {
  return locale === "en" ? "SFX, TO BE CONTINUED" : "SFX, 招募, 禁转";
}
