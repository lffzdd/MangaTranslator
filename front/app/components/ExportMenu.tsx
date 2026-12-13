import React, { useEffect, useRef, useState } from "react";
import { Icon } from "@iconify/react";
import type { OutputFormat } from "@/types";

const FORMATS: Array<{ value: OutputFormat; label: string; hint: string }> = [
  { value: "cbz", label: "CBZ", hint: "漫画阅读器通用" },
  { value: "epub", label: "EPUB", hint: "电子书阅读器" },
  { value: "zip", label: "ZIP", hint: "纯图片压缩包" },
];

export interface ExportMenuProps {
  /** What is exported, e.g. "整部作品" or "本卷". */
  scopeLabel: string;
  finishedCount: number;
  totalCount: number;
  /** The project's remembered format; picking another one updates it. */
  format: OutputFormat;
  onChangeFormat: (format: OutputFormat) => void;
  onExport: (format: OutputFormat) => void;
  disabled?: boolean;
}

/**
 * The single export control. The format is chosen at export time and
 * remembered on the project, instead of being a separate setting elsewhere.
 */
export const ExportMenu: React.FC<ExportMenuProps> = ({
  scopeLabel,
  finishedCount,
  totalCount,
  format,
  onChangeFormat,
  onExport,
  disabled = false,
}) => {
  const [isOpen, setIsOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const isEmpty = finishedCount === 0;
  const isDisabled = disabled || isEmpty;

  useEffect(() => {
    if (!isOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!rootRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setIsOpen(false);
    };
    window.addEventListener("pointerdown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isOpen]);

  const partial = finishedCount < totalCount;
  const title = isEmpty
    ? "还没有翻译完成的页面"
    : partial
    ? `导出${scopeLabel}已完成的 ${finishedCount}/${totalCount} 页（未完成页不包含在内）`
    : `导出${scopeLabel}（${totalCount} 页）`;

  return (
    <div ref={rootRef} className="relative inline-flex">
      <button
        type="button"
        disabled={isDisabled}
        onClick={() => onExport(format)}
        title={title}
        className="flex items-center gap-1.5 rounded-l-lg border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-semibold text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Icon icon="carbon:download" className="h-3.5 w-3.5" />
        <span>
          导出{scopeLabel}
          {partial && !isEmpty ? ` (${finishedCount}/${totalCount})` : ""}
        </span>
        <span className="rounded bg-white/80 px-1 font-mono text-[10px] text-indigo-600">
          {format.toUpperCase()}
        </span>
      </button>
      <button
        type="button"
        disabled={isDisabled}
        onClick={() => setIsOpen((open) => !open)}
        aria-haspopup="menu"
        aria-expanded={isOpen}
        aria-label="选择导出格式"
        title="选择导出格式"
        className="flex items-center rounded-r-lg border border-l-0 border-indigo-200 bg-indigo-50 px-1.5 text-indigo-700 transition hover:bg-indigo-100 disabled:cursor-not-allowed disabled:opacity-50"
      >
        <Icon icon="carbon:chevron-down" className="h-3.5 w-3.5" />
      </button>
      {isOpen && (
        <div
          role="menu"
          className="absolute right-0 top-full z-40 mt-1 w-52 overflow-hidden rounded-lg border border-slate-200 bg-white py-1 text-xs shadow-lg"
        >
          {FORMATS.map((option) => (
            <button
              key={option.value}
              type="button"
              role="menuitem"
              onClick={() => {
                setIsOpen(false);
                if (option.value !== format) onChangeFormat(option.value);
                onExport(option.value);
              }}
              className="flex w-full items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-indigo-50"
            >
              <span>
                <span className="font-semibold text-slate-800">导出为 {option.label}</span>
                <span className="ml-1.5 text-[11px] text-slate-500">{option.hint}</span>
              </span>
              {option.value === format && (
                <Icon icon="carbon:checkmark" className="h-3.5 w-3.5 text-indigo-600" />
              )}
            </button>
          ))}
        </div>
      )}
    </div>
  );
};

export default ExportMenu;
