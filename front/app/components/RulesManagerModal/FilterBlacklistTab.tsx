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
      <div className="text-xs text-ink bg-accent-soft/70 p-3 rounded-xl border border-accent/30">
        <span className="font-bold text-accent-ink block mb-0.5">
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
        className="flex items-center gap-2 p-2.5 bg-sunk border border-line rounded-xl"
      >
        <input
          type="text"
          placeholder="输入要屏蔽过滤的关键词或拟声词 (如: SFX 或 招募)..."
          value={newTag}
          onChange={(e) => setNewTag(e.target.value)}
          className="flex-1 bg-panel border border-line rounded-lg px-3 py-1.5 text-xs text-ink focus:outline-hidden focus:ring-2 focus:ring-accent"
        />
        <button
          type="submit"
          disabled={!newTag.trim()}
          className="px-3 py-1.5 rounded-lg bg-accent text-white font-semibold text-xs hover:bg-accent disabled:opacity-50 transition flex items-center gap-1 shrink-0"
        >
          <Icon icon="carbon:add" className="w-3.5 h-3.5" />
          添加标签
        </button>
      </form>

      {/* Quick suggestions */}
      <div>
        <span className="text-xs text-ink2 font-medium block mb-1.5">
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
                    ? "bg-sunk text-ink2 border-line cursor-not-allowed"
                    : "bg-panel text-ink border-line hover:border-accent hover:bg-accent-soft/50"
                }`}
              >
                <span>{tag}</span>
                {isAdded ? (
                  <Icon icon="carbon:checkmark" className="w-3 h-3 text-ok" />
                ) : (
                  <Icon icon="carbon:add" className="w-3 h-3 text-ink2" />
                )}
              </button>
            );
          })}
        </div>
      </div>

      {/* Active Tags list */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs text-ink2">
          <span>当前激活的过滤词 ({tags.length} 个)</span>
          {tags.length > 0 && (
            <button
              type="button"
              onClick={handleClearAll}
              className="text-ink2 hover:text-accent-ink text-xs transition"
            >
              清空全部
            </button>
          )}
        </div>

        <div className="min-h-[120px] max-h-56 overflow-y-auto p-3 bg-panel border border-line rounded-xl flex flex-wrap content-start gap-2">
          {tags.length === 0 ? (
            <div className="w-full py-8 text-center text-xs text-ink2">
              当前未设置任何过滤词，所有检测到的文字都会正常处理。
            </div>
          ) : (
            tags.map((tag) => (
              <span
                key={tag}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-accent-soft border border-accent/30 text-accent-ink text-xs font-medium"
              >
                <span>{tag}</span>
                <button
                  type="button"
                  onClick={() => handleRemoveTag(tag)}
                  title={`移除 ${tag}`}
                  className="p-0.5 hover:bg-accent/30 rounded text-accent-ink hover:text-accent-ink transition"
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
