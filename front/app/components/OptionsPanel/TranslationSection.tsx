import React from "react";
import { Icon } from "@iconify/react";
import { useSettings } from "@/context/SettingsContext";
import {
  targetLanguages,
  offlineTranslators,
  cloudTranslators,
  freeCloudTranslators,
  getTranslatorLabel,
  needsManagedKey,
  unsupportedCredentialReason,
} from "@/config";
import type { TranslatorKey } from "@/types";
import type { BackendState } from "@/utils/backend";
import { LlmConfigGroup } from "./LlmConfigGroup";

interface TranslationSectionProps {
  isOpen: boolean;
  onToggle: () => void;
  backend: BackendState | null;
  onOpenKeyManager: () => void;
  onOpenRulesManager: () => void;
  availableModels: string[];
  isRefreshingModels: boolean;
  refreshModels: (announce?: boolean) => void;
  modelNotice: { type: "success" | "error"; text: string } | null;
}

export const TranslationSection: React.FC<TranslationSectionProps> = ({
  isOpen,
  onToggle,
  onOpenKeyManager,
  onOpenRulesManager,
  availableModels,
  isRefreshingModels,
  refreshModels,
  modelNotice,
}) => {
  const {
    translator,
    setTranslator,
    targetLanguage,
    setTargetLanguage,
    llmModel,
    setLlmModel,
    skipLang,
    setSkipLang,
    preDict,
    postDict,
    filterText,
  } = useSettings();

  const isLlm = needsManagedKey(translator);
  const unsupportedReason = unsupportedCredentialReason(translator);

  const totalRules = preDict.length + postDict.length;

  return (
    <div className="border border-slate-200 rounded-xl overflow-hidden bg-white shadow-2xs">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={isOpen}
        className="w-full px-3.5 py-2.5 bg-slate-50/80 hover:bg-slate-100 flex items-center justify-between font-semibold text-sm text-slate-800 transition focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
      >
        <span className="flex items-center gap-2">
          <Icon icon="carbon:operations-record" className="w-4 h-4 text-indigo-600" />
          翻译服务与语言
        </span>
        <Icon
          icon="carbon:chevron-down"
          className={`w-3.5 h-3.5 text-slate-500 transition-transform ${
            isOpen ? "rotate-180" : ""
          }`}
        />
      </button>

      {isOpen && (
        <div className="p-3.5 space-y-3">
          {/* Target Language */}
          <div>
            <label className="block text-slate-700 mb-1.5 font-semibold text-[13px]">
              目标翻译语言
            </label>
            <select
              value={targetLanguage}
              onChange={(e) => setTargetLanguage(e.target.value)}
              aria-label="目标翻译语言"
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-800 font-medium text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              {targetLanguages.map((lang) => (
                <option key={lang.id} value={lang.id}>
                  {lang.name} ({lang.id})
                </option>
              ))}
            </select>
          </div>

          {/* Translator Provider */}
          <div>
            <label className="block text-slate-700 mb-1.5 font-semibold text-[13px]">
              翻译服务商 / 引擎
            </label>
            <select
              value={translator}
              onChange={(e) => setTranslator(e.target.value as TranslatorKey)}
              aria-label="翻译服务商 / 引擎"
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-2 text-slate-800 font-medium text-sm focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <optgroup label="大语言模型 (推荐，自然生动)">
                {cloudTranslators.map((key) => (
                  <option key={key} value={key}>
                    {getTranslatorLabel(key)}
                  </option>
                ))}
              </optgroup>
              <optgroup label="本地离线模型 (安全免Key)">
                {offlineTranslators.map((key) => (
                  <option key={key} value={key}>
                    {getTranslatorLabel(key)}
                  </option>
                ))}
              </optgroup>
              <optgroup label="免费在线翻译接口">
                {freeCloudTranslators.map((key) => (
                  <option key={key} value={key}>
                    {getTranslatorLabel(key)}
                  </option>
                ))}
              </optgroup>
            </select>
            {unsupportedReason && (
              <div
                role="alert"
                className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-2.5 text-[11px] text-amber-900 space-y-2"
              >
                <p className="leading-relaxed font-medium">{unsupportedReason}</p>
                <div className="flex flex-wrap gap-1.5">
                  <button
                    type="button"
                    onClick={() => setTranslator("custom_openai")}
                    className="rounded-md border border-amber-300 bg-white px-2 py-1 font-semibold text-amber-900 hover:bg-amber-100 transition"
                  >
                    切换为自定义 OpenAI 接口
                  </button>
                  <button
                    type="button"
                    onClick={() => setTranslator("deepseek")}
                    className="rounded-md bg-indigo-600 px-2 py-1 font-semibold text-white hover:bg-indigo-700 transition"
                  >
                    切换为 DeepSeek
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Rules & Dictionary Hub Trigger */}
          <button
            type="button"
            onClick={onOpenRulesManager}
            className="w-full px-3 py-2 bg-indigo-50/70 hover:bg-indigo-100/70 border border-indigo-200/80 rounded-lg flex items-center justify-between transition group text-left"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Icon icon="carbon:notebook" className="w-4 h-4 text-indigo-600 shrink-0" />
              <div className="min-w-0">
                <div className="text-xs font-semibold text-indigo-950 flex items-center gap-1.5">
                  术语库与过滤规则
                  {totalRules > 0 && (
                    <span className="px-1.5 py-0.2 text-[10px] font-bold bg-indigo-200 text-indigo-800 rounded-full">
                      {totalRules}
                    </span>
                  )}
                </div>
                <div className="text-[11px] text-indigo-700/80 truncate">
                  {preDict.length} 条OCR纠正 · {postDict.length} 条术语 · {filterText.trim() ? "已滤水印" : "无过滤"}
                </div>
              </div>
            </div>
            <span className="text-xs font-semibold text-indigo-600 group-hover:translate-x-0.5 transition-transform shrink-0 flex items-center">
              配置
              <Icon icon="carbon:chevron-right" className="w-3.5 h-3.5 ml-0.5" />
            </span>
          </button>

          {/* Skip Source Language */}
          <div>
            <div className="flex items-center justify-between mb-1">
              <label className="text-slate-700 font-semibold text-[13px]">
                跳过指定识别语言 (可选)
              </label>
              {skipLang !== "" && (
                <button
                  type="button"
                  onClick={() => setSkipLang("")}
                  className="text-[11px] text-indigo-600 hover:text-indigo-800 font-medium hover:underline"
                >
                  恢复全部翻译
                </button>
              )}
            </div>
            <select
              value={skipLang}
              onChange={(e) => setSkipLang(e.target.value)}
              aria-label="跳过指定识别语言"
              className="w-full bg-slate-50 border border-slate-300 rounded-lg px-3 py-1.5 text-slate-800 font-medium text-xs focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-500"
            >
              <option value="">全部翻译 (默认)</option>
              <option value="en">跳过英文 (原图为英文时不翻译)</option>
              <option value="ja">跳过日文 (原图为日文时不翻译)</option>
              <option value="zh">跳过中文 (原图为中文时不翻译)</option>
              <option value="ko">跳过韩文 (原图为韩文时不翻译)</option>
            </select>
          </div>

          {/* LLM Key and Model Controls */}
          {isLlm && (
            <LlmConfigGroup
              onOpenKeyManager={onOpenKeyManager}
              availableModels={availableModels}
              isRefreshingModels={isRefreshingModels}
              refreshModels={refreshModels}
              modelNotice={modelNotice}
            />
          )}
        </div>
      )}
    </div>
  );
};

export default TranslationSection;
