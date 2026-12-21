import React, { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import { useI18n } from "@/i18n";
import type { DictionaryEntry } from "@/types";
import type { RulesTab } from "./types";
import { DictionaryTab } from "./DictionaryTab";
import { FilterBlacklistTab } from "./FilterBlacklistTab";

import { useSettings } from "@/context/SettingsContext";

interface RulesManagerModalProps {
  isOpen: boolean;
  onClose: () => void;
  preDict?: DictionaryEntry[];
  onUpdatePreDict?: (entries: DictionaryEntry[]) => void;
  postDict?: DictionaryEntry[];
  onUpdatePostDict?: (entries: DictionaryEntry[]) => void;
  filterText?: string;
  onUpdateFilterText?: (text: string) => void;
}

export const RulesManagerModal: React.FC<RulesManagerModalProps> = ({
  isOpen,
  onClose,
  preDict: propPreDict,
  onUpdatePreDict: propOnUpdatePreDict,
  postDict: propPostDict,
  onUpdatePostDict: propOnUpdatePostDict,
  filterText: propFilterText,
  onUpdateFilterText: propOnUpdateFilterText,
}) => {
  const { l } = useI18n();
  const {
    preDict: ctxPreDict,
    setPreDict: ctxSetPreDict,
    postDict: ctxPostDict,
    setPostDict: ctxSetPostDict,
    filterText: ctxFilterText,
    setFilterText: ctxSetFilterText,
  } = useSettings();

  const preDict = propPreDict ?? ctxPreDict;
  const onUpdatePreDict = propOnUpdatePreDict ?? ctxSetPreDict;
  const postDict = propPostDict ?? ctxPostDict;
  const onUpdatePostDict = propOnUpdatePostDict ?? ctxSetPostDict;
  const filterText = propFilterText ?? ctxFilterText;
  const onUpdateFilterText = propOnUpdateFilterText ?? ctxSetFilterText;

  const [activeTab, setActiveTab] = useState<RulesTab>("post_dict");

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isOpen, onClose]);

  if (!isOpen) return null;

  const filterTagsCount = filterText
    .split(",")
    .map((t) => t.trim())
    .filter(Boolean).length;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={l("术语库与过滤规则管理", "Glossary & Filter Rules")}
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-xs animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-panel rounded-2xl shadow-2xl border border-line overflow-hidden flex flex-col max-h-[85vh] animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-line bg-sunk/70">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-main-soft text-main flex items-center justify-center font-bold">
              <Icon icon="carbon:book" className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-ink">
                {l("专有名词、纠错与过滤规则库", "Glossary, OCR Fixes & Filter Rules")}
              </h2>
              <p className="text-[11px] text-ink2">
                {l(
                  "配置翻译映射表与文本黑名单，保障汉化品质与术语统一",
                  "Configure term mappings and text filters to keep names and terminology consistent",
                )}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={l("关闭", "Close")}
            className="p-1 rounded-lg hover:bg-line/60 text-ink2 hover:text-ink transition"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex border-b border-line px-6 bg-sunk/40 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActiveTab("post_dict")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "post_dict"
                ? "border-main text-main"
                : "border-transparent text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:user-avatar-filled-alt" className="w-3.5 h-3.5" />
            {l("专有名词 / 人名统一", "Glossary & Names")}
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-line text-ink text-[10px]">
              {postDict.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("pre_dict")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "pre_dict"
                ? "border-warn text-warn"
                : "border-transparent text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:spell-check" className="w-3.5 h-3.5" />
            {l("OCR 预纠错映射", "OCR Pre-Fixes")}
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-line text-ink text-[10px]">
              {preDict.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("filter_text")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "filter_text"
                ? "border-accent text-accent-ink"
                : "border-transparent text-ink2 hover:text-ink"
            }`}
          >
            <Icon icon="carbon:filter-remove" className="w-3.5 h-3.5" />
            {l("水印与拟声词过滤", "Filter Blacklist")}
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-line text-ink text-[10px]">
              {filterTagsCount}
            </span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {activeTab === "post_dict" && (
            <DictionaryTab stage="post" entries={postDict} onChange={onUpdatePostDict} />
          )}
          {activeTab === "pre_dict" && (
            <DictionaryTab stage="pre" entries={preDict} onChange={onUpdatePreDict} />
          )}
          {activeTab === "filter_text" && (
            <FilterBlacklistTab filterText={filterText} onChange={onUpdateFilterText} />
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 bg-sunk border-t border-line">
          <span className="text-xs text-ink2">
            {l(
              "点「完成」后回到翻译参数，按「保存」才会生效",
              'Click "Done" to return to Settings, then click "Save" to apply',
            )}
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-main hover:bg-main/90 text-on-main font-semibold text-xs transition"
          >
            {l("完成", "Done")}
          </button>
        </div>
      </div>
    </div>
  );
};

export default RulesManagerModal;
