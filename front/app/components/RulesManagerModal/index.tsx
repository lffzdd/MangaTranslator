import React, { useEffect, useState } from "react";
import { Icon } from "@iconify/react";
import type { DictionaryEntry } from "@/types";
import type { RulesTab } from "./types";
import { TerminologyTab } from "./TerminologyTab";
import { OcrCorrectionTab } from "./OcrCorrectionTab";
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
      aria-label="术语库与过滤规则管理"
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-slate-900/50 backdrop-blur-xs animate-in fade-in duration-150"
      onClick={onClose}
    >
      <div
        className="w-full max-w-2xl bg-white rounded-2xl shadow-2xl border border-slate-200 overflow-hidden flex flex-col max-h-[85vh] animate-in zoom-in-95 duration-150"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-slate-100 bg-slate-50/70">
          <div className="flex items-center gap-2.5">
            <div className="w-8 h-8 rounded-lg bg-indigo-100 text-indigo-600 flex items-center justify-center font-bold">
              <Icon icon="carbon:book" className="w-5 h-5" />
            </div>
            <div>
              <h2 className="text-sm font-bold text-slate-800">
                专有名词、纠错与过滤规则库
              </h2>
              <p className="text-[11px] text-slate-500">
                配置翻译映射表与文本黑名单，保障汉化品质与术语统一
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="关闭"
            className="p-1 rounded-lg hover:bg-slate-200/60 text-slate-400 hover:text-slate-700 transition"
          >
            <Icon icon="carbon:close" className="w-5 h-5" />
          </button>
        </div>

        {/* Tab Navigation */}
        <div className="flex border-b border-slate-200 px-6 bg-slate-50/40 text-xs font-semibold">
          <button
            type="button"
            onClick={() => setActiveTab("post_dict")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "post_dict"
                ? "border-indigo-600 text-indigo-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            <Icon icon="carbon:user-avatar-filled-alt" className="w-3.5 h-3.5" />
            专有名词 / 人名统一
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-slate-200 text-slate-700 text-[10px]">
              {postDict.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("pre_dict")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "pre_dict"
                ? "border-amber-600 text-amber-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            <Icon icon="carbon:spell-check" className="w-3.5 h-3.5" />
            OCR 预纠错映射
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-slate-200 text-slate-700 text-[10px]">
              {preDict.length}
            </span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab("filter_text")}
            className={`py-3 px-4 border-b-2 transition flex items-center gap-1.5 ${
              activeTab === "filter_text"
                ? "border-rose-600 text-rose-600"
                : "border-transparent text-slate-500 hover:text-slate-800"
            }`}
          >
            <Icon icon="carbon:filter-remove" className="w-3.5 h-3.5" />
            水印与拟声词过滤
            <span className="ml-1 px-1.5 py-0.2 rounded-full bg-slate-200 text-slate-700 text-[10px]">
              {filterTagsCount}
            </span>
          </button>
        </div>

        {/* Tab Body */}
        <div className="flex-1 overflow-y-auto p-6">
          {activeTab === "post_dict" && (
            <TerminologyTab entries={postDict} onChange={onUpdatePostDict} />
          )}
          {activeTab === "pre_dict" && (
            <OcrCorrectionTab entries={preDict} onChange={onUpdatePreDict} />
          )}
          {activeTab === "filter_text" && (
            <FilterBlacklistTab filterText={filterText} onChange={onUpdateFilterText} />
          )}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between px-6 py-3.5 bg-slate-50 border-t border-slate-100">
          <span className="text-xs text-slate-400">
            规则将自动实时保存并作用于随后的翻译流程
          </span>
          <button
            type="button"
            onClick={onClose}
            className="px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-900 text-white font-semibold text-xs transition"
          >
            完成
          </button>
        </div>
      </div>
    </div>
  );
};

export default RulesManagerModal;
