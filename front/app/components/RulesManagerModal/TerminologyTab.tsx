import React, { useState } from "react";
import { Icon } from "@iconify/react";
import type { DictionaryEntry } from "@/types";

interface TerminologyTabProps {
  entries: DictionaryEntry[];
  onChange: (entries: DictionaryEntry[]) => void;
}

export const TerminologyTab: React.FC<TerminologyTabProps> = ({
  entries,
  onChange,
}) => {
  const [newSrc, setNewSrc] = useState("");
  const [newDst, setNewDst] = useState("");
  const [search, setSearch] = useState("");

  const handleAdd = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (!newSrc.trim()) return;
    const item: DictionaryEntry = {
      id: `post-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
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
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "manga_terminology_post_dict.txt";
    a.click();
    URL.revokeObjectURL(url);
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
            id: `post-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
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
      <div className="flex items-center justify-between text-xs text-slate-600 bg-indigo-50/70 p-3 rounded-xl border border-indigo-100">
        <div>
          <span className="font-bold text-indigo-900 block mb-0.5">
            译后专有名词映射表 (Post-Translation Dictionary)
          </span>
          <span>
            在大模型/翻译引擎输出后执行精确替换，用于统一主角人名、招式、术语与地名翻译。
          </span>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <label className="cursor-pointer px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1 transition">
            <Icon icon="carbon:upload" className="w-3.5 h-3.5" />
            导入 TXT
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
            className="px-2.5 py-1.5 rounded-lg border border-slate-300 bg-white hover:bg-slate-50 font-semibold text-slate-700 flex items-center gap-1 transition disabled:opacity-50"
          >
            <Icon icon="carbon:download" className="w-3.5 h-3.5" />
            导出 TXT
          </button>
        </div>
      </div>

      {/* Quick Add Bar */}
      <form
        onSubmit={handleAdd}
        className="flex items-center gap-2 p-2.5 bg-slate-50 border border-slate-200 rounded-xl"
      >
        <input
          type="text"
          placeholder="原文匹配词 (如: ルフィ)"
          value={newSrc}
          onChange={(e) => setNewSrc(e.target.value)}
          className="flex-1 bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
        />
        <Icon icon="carbon:arrow-right" className="w-4 h-4 text-slate-400 shrink-0" />
        <input
          type="text"
          placeholder="统一目标译名 (如: 路飞)"
          value={newDst}
          onChange={(e) => setNewDst(e.target.value)}
          className="flex-1 bg-white border border-slate-300 rounded-lg px-3 py-1.5 text-xs text-slate-800 focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
        />
        <button
          type="submit"
          disabled={!newSrc.trim()}
          className="px-3 py-1.5 rounded-lg bg-indigo-600 text-white font-semibold text-xs hover:bg-indigo-700 disabled:opacity-50 transition flex items-center gap-1 shrink-0"
        >
          <Icon icon="carbon:add" className="w-3.5 h-3.5" />
          添加规则
        </button>
      </form>

      {/* Search & List */}
      <div className="space-y-2">
        <div className="flex items-center justify-between text-xs text-slate-500">
          <span>共 {entries.length} 条专有名词规则</span>
          {entries.length > 5 && (
            <input
              type="search"
              placeholder="搜索词条..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="bg-white border border-slate-200 rounded px-2 py-1 text-xs w-48"
            />
          )}
        </div>

        <div className="max-h-60 overflow-y-auto border border-slate-200 rounded-xl divide-y divide-slate-100 bg-white">
          {filtered.length === 0 ? (
            <div className="p-8 text-center text-xs text-slate-400">
              {entries.length === 0 ? "暂无专有名词规则，可在上方直接添加" : "未找到匹配项"}
            </div>
          ) : (
            filtered.map((item) => (
              <div
                key={item.id}
                className="flex items-center gap-2 p-2 px-3 hover:bg-slate-50 text-xs"
              >
                <input
                  type="text"
                  value={item.src}
                  onChange={(e) => handleUpdate(item.id, "src", e.target.value)}
                  className="flex-1 font-mono text-slate-800 bg-transparent hover:bg-white focus:bg-white border border-transparent focus:border-slate-300 rounded px-2 py-1"
                />
                <Icon icon="carbon:arrow-right" className="w-3.5 h-3.5 text-slate-400 shrink-0" />
                <input
                  type="text"
                  value={item.dst}
                  onChange={(e) => handleUpdate(item.id, "dst", e.target.value)}
                  className="flex-1 font-medium text-emerald-700 bg-transparent hover:bg-white focus:bg-white border border-transparent focus:border-slate-300 rounded px-2 py-1"
                />
                <button
                  type="button"
                  onClick={() => handleRemove(item.id)}
                  title="删除此规则"
                  className="p-1 hover:bg-red-50 text-slate-400 hover:text-red-600 rounded transition"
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
