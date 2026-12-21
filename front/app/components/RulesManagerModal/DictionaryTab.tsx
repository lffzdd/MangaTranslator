import React, { useState } from "react";
import { Icon } from "@iconify/react";
import { useI18n, type LocalizedText } from "@/i18n";
import type { DictionaryEntry } from "@/types";
import { downloadBlob } from "@/utils/exportUtils";

interface DictionaryCopy {
  filename: string;
  rule: LocalizedText;
  title: LocalizedText;
  description: LocalizedText;
  sourcePlaceholder: LocalizedText;
  targetPlaceholder: LocalizedText;
}

const dictionaries: Record<"pre" | "post", DictionaryCopy> = {
  pre: {
    filename: "ocr_correction_pre_dict.txt",
    rule: {
      "zh-CN": " OCR 预纠错规则",
      en: "OCR pre-fix rules",
    },
    title: {
      "zh-CN": "OCR 预纠错映射表 (Pre-Translation Dictionary)",
      en: "OCR Pre-Fix Dictionary",
    },
    description: {
      "zh-CN": "在 OCR 识别后、送入翻译器前执行替换，专门纠正 OCR 常见错字（如英文 rn 错认成 m，11 错认成 !! 等）。",
      en: "Applied after OCR and before translation to fix recurring OCR misreads (e.g. 'rn' -> 'm', '11' -> '!!').",
    },
    sourcePlaceholder: {
      "zh-CN": "OCR 误读文字 (如: rn 或 11)",
      en: "Misread OCR text (e.g. rn or 11)",
    },
    targetPlaceholder: {
      "zh-CN": "纠正为正确文字 (如: m 或 !!)",
      en: "Corrected text (e.g. m or !!)",
    },
  },
  post: {
    filename: "manga_terminology_post_dict.txt",
    rule: {
      "zh-CN": "专有名词规则",
      en: "glossary rules",
    },
    title: {
      "zh-CN": "译后专有名词映射表 (Post-Translation Dictionary)",
      en: "Post-Translation Glossary",
    },
    description: {
      "zh-CN": "在大模型/翻译引擎输出后执行精确替换，用于统一主角人名、招式、术语与地名翻译。",
      en: "Applied after translation for exact replacements to keep character names, moves, and terms consistent.",
    },
    sourcePlaceholder: {
      "zh-CN": "原文匹配词 (如: ルフィ)",
      en: "Text to match (e.g. ルフィ)",
    },
    targetPlaceholder: {
      "zh-CN": "统一目标译名 (如: 路飞)",
      en: "Preferred translation (e.g. Luffy)",
    },
  },
};

interface DictionaryTabProps {
  stage: keyof typeof dictionaries;
  entries: DictionaryEntry[];
  onChange: (entries: DictionaryEntry[]) => void;
}

export const DictionaryTab: React.FC<DictionaryTabProps> = ({
  stage,
  entries,
  onChange,
}) => {
  const { l, pick } = useI18n();
  const isPre = stage === "pre";
  const labels = dictionaries[stage];
  const ruleLabel = pick(labels.rule);
  const [newSrc, setNewSrc] = useState("");
  const [newDst, setNewDst] = useState("");
  const [search, setSearch] = useState("");

  const newId = () => `${stage}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

  const handleAdd = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!newSrc.trim()) return;
    const item: DictionaryEntry = {
      id: newId(),
      src: newSrc.trim(),
      dst: newDst.trim(),
    };
    onChange([...entries, item]);
    setNewSrc("");
    setNewDst("");
  };

  const handleRemove = (id: string) => {
    onChange(entries.filter((item) => item.id !== id));
  };

  const handleUpdate = (id: string, field: "src" | "dst", val: string) => {
    onChange(
      entries.map((item) => (item.id === id ? { ...item, [field]: val } : item))
    );
  };

  const handleExportTxt = () => {
    const lines = entries.map((item) => `${item.src} | ${item.dst}`);
    const blob = new Blob([lines.join("\n")], { type: "text/plain;charset=utf-8" });
    downloadBlob(blob, labels.filename);
  };

  const handleImportTxt = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = (evt) => {
      const text = evt.target?.result as string;
      if (!text) return;
      const imported: DictionaryEntry[] = [];
      const lines = text.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) continue;
        let parts: string[] = [];
        if (trimmed.includes("|")) {
          parts = trimmed.split("|").map((p) => p.trim());
        } else {
          parts = trimmed.split(/\s+/);
        }
        if (parts.length >= 2) {
          imported.push({
            id: newId(),
            src: parts[0],
            dst: parts[1],
          });
        }
      }
      if (imported.length > 0) {
        onChange([...entries, ...imported]);
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const filtered = entries.filter(
    (item) =>
      item.src.toLowerCase().includes(search.toLowerCase()) ||
      item.dst.toLowerCase().includes(search.toLowerCase())
  );

  return (
    <div className="space-y-4">
      <div className={`flex items-center justify-between text-xs text-ink ${isPre ? "bg-warn-soft/70" : "bg-main-soft/70"} p-3 rounded-xl border ${isPre ? "border-warn/30" : "border-main/30"}`}>
        <div>
          <span className={`font-bold ${isPre ? "text-warn" : "text-main"} block mb-0.5`}>
            {pick(labels.title)}
          </span>
          <span>
            {pick(labels.description)}
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <label className="cursor-pointer px-2.5 py-1.5 rounded-lg border border-line bg-panel hover:bg-sunk font-semibold text-ink flex items-center gap-1 transition">
            <Icon icon="carbon:upload" className="w-3.5 h-3.5" />
            {l("导入 TXT", "Import TXT")}
            <input
              type="file"
              accept=".txt"
              onChange={handleImportTxt}
              className="hidden"
            />
          </label>
          <button
            type="button"
            onClick={handleExportTxt}
            disabled={entries.length === 0}
            className="px-2.5 py-1.5 rounded-lg border border-line bg-panel hover:bg-sunk font-semibold text-ink flex items-center gap-1 transition disabled:opacity-50"
          >
            <Icon icon="carbon:download" className="w-3.5 h-3.5" />
            {l("导出 TXT", "Export TXT")}
          </button>
        </div>
      </div>

      {/* Quick Add Bar */}
      <form
        onSubmit={handleAdd}
        className="flex items-center gap-2 p-2.5 bg-sunk border border-line rounded-xl"
      >
        <input
          type="text"
          placeholder={pick(labels.sourcePlaceholder)}
          value={newSrc}
          onChange={(e) => setNewSrc(e.target.value)}
          className={`flex-1 bg-panel border border-line rounded-lg px-3 py-1.5 text-xs text-ink focus:outline-hidden focus:ring-2 ${isPre ? "focus:ring-warn" : "focus:ring-main"}`}
        />
        <Icon icon="carbon:arrow-right" className="w-4 h-4 text-ink2 shrink-0" />
        <input
          type="text"
          placeholder={pick(labels.targetPlaceholder)}
          value={newDst}
          onChange={(e) => setNewDst(e.target.value)}
          className={`flex-1 bg-panel border border-line rounded-lg px-3 py-1.5 text-xs text-ink focus:outline-hidden focus:ring-2 ${isPre ? "focus:ring-warn" : "focus:ring-main"}`}
        />
        <button
          type="submit"
          disabled={!newSrc.trim()}
          className={`px-3 py-1.5 rounded-lg ${isPre ? "bg-warn" : "bg-main"} text-white font-semibold text-xs ${isPre ? "hover:bg-warn" : "hover:bg-main"} disabled:opacity-50 transition flex items-center gap-1 shrink-0`}
        >
          <Icon icon="carbon:add" className="w-3.5 h-3.5" />
          {l("添加规则", "Add rule")}
        </button>
      </form>

      {/* Search & List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs text-ink2">
          <span>{l("共 {count} 条{rule}", "{count} {rule}", { count: entries.length, rule: ruleLabel })}</span>
          {entries.length > 5 && (
            <input
              type="search"
              placeholder={l("搜索词条...", "Search entries...")}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="bg-panel border border-line rounded px-2 py-1 text-xs w-48"
            />
          )}
        </div>

        <div className="max-h-60 overflow-y-auto border border-line rounded-xl divide-y divide-line bg-panel">
          {filtered.length === 0 ? (
            <div className="p-8 text-center text-xs text-ink2">
              {entries.length === 0
                ? l("暂无{rule}，可在上方直接添加", "No {rule} yet — add one above", { rule: ruleLabel.trim() })
                : l("未找到匹配项", "No matching entries")}
            </div>
          ) : (
            filtered.map((item) => (
              <div
                key={item.id}
                className="flex items-center gap-2 p-2 px-3 hover:bg-sunk text-xs"
              >
                <input
                  type="text"
                  value={item.src}
                  onChange={(e) => handleUpdate(item.id, "src", e.target.value)}
                  className="flex-1 font-mono text-ink bg-transparent hover:bg-panel focus:bg-panel border border-transparent focus:border-line rounded px-2 py-1"
                />
                <Icon icon="carbon:arrow-right" className="w-3.5 h-3.5 text-ink2 shrink-0" />
                <input
                  type="text"
                  value={item.dst}
                  onChange={(e) => handleUpdate(item.id, "dst", e.target.value)}
                  className={`flex-1 font-medium ${isPre ? "text-warn" : "text-ok"} bg-transparent hover:bg-panel focus:bg-panel border border-transparent focus:border-line rounded px-2 py-1`}
                />
                <button
                  type="button"
                  onClick={() => handleRemove(item.id)}
                  title={l("删除此规则", "Delete rule")}
                  className="p-1 hover:bg-accent-soft text-ink2 hover:text-accent-ink rounded transition"
                >
                  <Icon icon="carbon:trash-can" className="w-3.5 h-3.5" />
                </button>
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
