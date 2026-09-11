import React, { useState } from "react";
import { Icon } from "@iconify/react";

interface FilterBlacklistTabProps {
  filterText: string;
  onChange: (filterText: string) => void;
}

const PRESET_TAGS = [
  "(SFX)",
  "SFX",
  "招募",
  "嵌字",
  "禁转",
  "图源",
  "水印",
  "TO BE CONTINUED",
];

export const FilterBlacklistTab: React.FC<FilterBlacklistTabProps> = ({
  filterText,
  onChange,
}) => {
  const [newTag, setNewTag] = useState("");

  const tags = filterText
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean);

  const handleAddTag = (tagToAdd: string) => {
    const trimmed = tagToAdd.trim();
    if (!trimmed) return;
    if (tags.includes(trimmed)) return;
    const next = [...tags, trimmed];
    onChange(next.join(", "));
    setNewTag("");
  };

  const handleRemoveTag = (tagToRemove: string) => {
    const next = tags.filter((t) => t !== tagToRemove);
    onChange(next.join(", "));
  };

  const handleClearAll = () => {
    onChange("");
  };

  return (
    <div className="space-y-4">
      <div className="text-xs text-slate-600 bg-rose-50/70 p-3 rounded-xl border border-rose-100">
        <span className="font-bold text-rose-900 block mb-0.5">
          水印与拟声词过滤黑名单 (Filter Blacklist)
        </span>
        <span>
          匹配到此名单中关键词的文本气泡将被直接跳过（不予抹除，亦不予翻译），专门用于保留漫画拟声手写字或避开汉化组招募水印。
        </span>
      </div>

      {/* Tag input bar */}
      <form
        onSubmit={(e) => {
          e.preventDefault();
          handleAddTag(newTag);
        }}
        className="flex items-center gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-xl"
      >
        <input
          type="text"
          placeholder="输入要屏蔽过滤的关键词或拟声词 (如: SFX 或 招募)..."
          value={newTag}
          onChange={(e) => setNewTag(e.target.value)}
          className="flex-1 bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-rose-500"
        />
        <button
          type="submit"
          disabled={!newTag.trim()}
          className="px-3 py-1.5 rounded-lg bg-rose-600 text-white font-semibold text-xs hover:bg-rose-700 disabled:opacity-50 transition flex items-center gap-1 shrink-0"
        >
          <Icon icon="carbon:add" className="w-3.5 h-3.5" />
          添加标签
        </button>
      </form>

      {/* Quick suggestions */}
      <div>
        <span className="text-xs text-slate-500 font-medium block mb-1.5">
          快捷点击添加常用过滤词：
        </span>
        <div className="flex flex-wrap gap-1.5">
          {PRESET_TAGS.map((tag) => {
            const isAdded = tags.includes(tag);
            return (
              <button
                key={tag}
                type="button"
                onClick={() => handleAddTag(tag)}
                disabled={isAdded}
                className={`text-[11px] px-2 py-1 rounded-md border transition flex items-center gap-1 ${
                  isAdded
                    ? "bg-slate-100 text-slate-400 border-slate-200 cursor-not-allowed"
                    : "bg-white text-slate-700 border-slate-300 hover:border-rose-300 hover:bg-rose-50/50"
                }`}
              >
                <span>{tag}</span>
                {isAdded ? (
                  <Icon icon="carbon:checkmark" className="w-3 h-3 text-emerald-600" />
                ) : (
                  <Icon icon="carbon:add" className="w-3 h-3 text-slate-400" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Tags list */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span>当前激活的过滤词 ({tags.length} 个)</span>
          {tags.length > 0 && (
            <button
              type="button"
              onClick={handleClearAll}
              className="text-slate-400 hover:text-red-600 text-xs transition"
            >
              清空全部
            </button>
          )}
        </div>

        <div className="min-h-[120px] max-h-56 overflow-y-auto p-3 bg-white border border-slate-200 rounded-xl flex flex-wrap content-start gap-2">
          {tags.length === 0 ? (
            <div className="w-full py-8 text-center text-xs text-slate-400">
              当前未设置任何过滤词，所有检测到的文字都会正常处理。
            </div>
          ) : (
            tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 border border-rose-200 text-rose-800 text-xs font-medium"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  title={`移除 ${tag}`}
                  className="p-0.5 hover:bg-rose-200/60 rounded text-rose-500 hover:text-rose-900 transition"
                >
                  <Icon icon="carbon:close" className="w-3 h-3" />
                </button>
              </span>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
