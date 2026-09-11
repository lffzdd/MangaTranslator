import type { DictionaryEntry } from "@/types";

export type RulesTab = "post_dict" | "pre_dict" | "filter_text";

export const DEFAULT_PRE_DICT_EXAMPLES: DictionaryEntry[] = [
  { id: "pre-1", src: "rn", dst: "m" },
  { id: "pre-2", src: "11", dst: "!!" },
];

export const DEFAULT_POST_DICT_EXAMPLES: DictionaryEntry[] = [
  { id: "post-1", src: "ルフィ", dst: "路飞" },
  { id: "post-2", src: "ゾロ", dst: "索隆" },
];

export const DEFAULT_FILTER_TAGS = ["SFX", "嵌字", "招募", "禁转"];
