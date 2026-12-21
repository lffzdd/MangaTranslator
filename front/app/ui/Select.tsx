import React, { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "@/i18n";

export interface SelectOption {
  value: string;
  label: string;
  /** Small second line, e.g. what a choice is good for. */
  hint?: string;
  disabled?: boolean;
}

export interface SelectProps {
  value: string;
  options: SelectOption[];
  onChange: (value: string) => void;
  disabled?: boolean;
  /** Read by screen readers; also the trigger's tooltip when the label is cut off. */
  "aria-label"?: string;
  id?: string;
  /** Shown when the value is not one of the options. */
  placeholder?: string;
  size?: "sm" | "md";
  className?: string;
  /** Adds a search box. On by default for long lists. */
  searchable?: boolean;
  /** With the search box: what is typed can be used as is, even when it is not an option. */
  allowCustom?: boolean;
  /** Label of the choice that uses the typed text as is. */
  customLabel?: (typed: string) => string;
}

const MENU_MAX_HEIGHT = 320;

/** A dropdown in the app's own look, replacing the system one. Keyboard: ↑ ↓ Enter Esc, type to search in long lists. */
export const Select: React.FC<SelectProps> = ({
  value,
  options,
  onChange,
  disabled,
  id,
  placeholder,
  size = "md",
  className = "",
  searchable,
  allowCustom,
  customLabel,
  ...rest
}) => {
  const { l, locale } = useI18n();
  const effectivePlaceholder = placeholder ?? l("请选择", "Select…");
  const ariaLabel = rest["aria-label"];
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const [place, setPlace] = useState<{ left: number; top: number; width: number; up: boolean; maxHeight: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  const current = options.find((option) => option.value === value);
  const withSearch = allowCustom || (searchable ?? options.length > 10);
  const shown = useMemo(() => {
    const typed = query.trim();
    const q = typed.toLowerCase();
    const matching = q ? options.filter((o) => `${o.label} ${o.hint ?? ""} ${o.value}`.toLowerCase().includes(q)) : options;
    const formatCustom = customLabel ?? ((v: string) => l("使用「{typed}」", 'Use "{typed}"', { typed: v }));
    // Typed text that is no option yet can be used as is.
    return allowCustom && typed && !options.some((o) => o.value === typed)
      ? [{ value: typed, label: formatCustom(typed), hint: l("列表里没有，直接用这个名字", "Not in list — use this value") }, ...matching]
      : matching;
  }, [options, query, allowCustom, locale]); // eslint-disable-line react-hooks/exhaustive-deps

  const place_ = () => {
    const rect = triggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const below = window.innerHeight - rect.bottom - 8;
    const above = rect.top - 8;
    const up = below < Math.min(MENU_MAX_HEIGHT, 200) && above > below;
    setPlace({
      left: rect.left,
      top: up ? rect.top - 4 : rect.bottom + 4,
      width: Math.max(rect.width, 180),
      up,
      maxHeight: Math.min(MENU_MAX_HEIGHT, (up ? above : below) - 4),
    });
  };

  const openMenu = () => {
    if (disabled) return;
    setQuery("");
    const at = options.findIndex((o) => o.value === value);
    setActive(at >= 0 ? at : options.findIndex((o) => !o.disabled));
    place_();
    setOpen(true);
  };
  const close = (refocus = true) => {
    setOpen(false);
    if (refocus) triggerRef.current?.focus();
  };
  const choose = (option: SelectOption | undefined) => {
    if (!option || option.disabled) return;
    if (option.value !== value) onChange(option.value);
    close();
  };

  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => place_();
    const onDown = (event: MouseEvent) => {
      const target = event.target as Node;
      if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) close(false);
    };
    const onScroll = (event: Event) => {
      if (!menuRef.current?.contains(event.target as Node)) reposition();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    document.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
      document.removeEventListener("mousedown", onDown);
    };
  }, [open]);

  useEffect(() => {
    if (open && !withSearch) menuRef.current?.focus();
  }, [open, withSearch]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active, open]);

  useEffect(() => setActive(shown.findIndex((o) => !o.disabled)), [query]); // eslint-disable-line react-hooks/exhaustive-deps

  const step = (delta: number) => {
    if (shown.length === 0) return;
    let next = active;
    for (let i = 0; i < shown.length; i++) {
      next = (next + delta + shown.length) % shown.length;
      if (!shown[next].disabled) break;
    }
    setActive(next);
  };

  const onMenuKey = (event: React.KeyboardEvent) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      step(1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      step(-1);
    } else if (event.key === "Enter") {
      event.preventDefault();
      choose(shown[active]);
    } else if (event.key === "Escape") {
      // Close only the menu, not the drawer or dialog around it.
      event.preventDefault();
      event.stopPropagation();
      close();
    } else if (event.key === "Tab") {
      close(false);
    } else if (!withSearch && event.key.length === 1) {
      const at = shown.findIndex((o) => !o.disabled && o.label.toLowerCase().startsWith(event.key.toLowerCase()));
      if (at >= 0) setActive(at);
    }
  };

  const pad = size === "sm" ? "h-8 px-2.5 text-[13px]" : "h-[42px] px-3 text-[15px]";

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-label={ariaLabel}
        title={current?.label}
        disabled={disabled}
        onClick={() => (open ? close() : openMenu())}
        onKeyDown={(event) => {
          if (!open && (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Enter" || event.key === " ")) {
            event.preventDefault();
            openMenu();
          }
        }}
        className={`flex w-full min-w-0 items-center gap-2 rounded-[10px] border bg-panel text-left text-ink transition-colors disabled:cursor-not-allowed disabled:opacity-55 ${
          open ? "border-main" : "border-line hover:border-ink2"
        } ${pad} ${className}`}
      >
        <span className={`min-w-0 flex-1 truncate ${current ? "" : "text-ink2"}`}>{current?.label ?? (value || effectivePlaceholder)}</span>
        <svg
          width="12"
          height="12"
          viewBox="0 0 12 12"
          aria-hidden
          className={`flex-none text-ink2 transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M3 4.5 6 7.5 9 4.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open &&
        place &&
        createPortal(
          <div
            ref={menuRef}
            tabIndex={-1}
            onKeyDown={onMenuKey}
            style={{
              left: place.left,
              width: place.width,
              ...(place.up ? { bottom: window.innerHeight - place.top } : { top: place.top }),
              maxHeight: place.maxHeight,
            }}
            className="fixed z-[100] flex flex-col overflow-hidden rounded-xl border border-line bg-panel text-ink shadow-xl outline-none"
          >
            {withSearch && (
              <div className="flex-none border-b border-line p-1.5">
                <input
                  autoFocus
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder={allowCustom ? l("搜索，或输入一个名字…", "Search or enter a custom name…") : l("搜索…", "Search…")}
                  aria-label={l("搜索选项", "Search options")}
                  className="h-8 w-full rounded-lg bg-sunk px-2.5 text-[13px] text-ink outline-none"
                />
              </div>
            )}
            <div ref={listRef} id={listId} role="listbox" aria-label={ariaLabel} className="min-h-0 flex-1 overflow-y-auto p-1">
              {shown.length === 0 && <div className="px-3 py-2 text-[13px] text-ink2">{l("没有符合的选项", "No matching options")}</div>}
              {shown.map((option, i) => {
                const selected = option.value === value;
                return (
                  <div
                    key={option.value}
                    data-index={i}
                    role="option"
                    aria-selected={selected}
                    aria-disabled={option.disabled || undefined}
                    title={option.label}
                    onMouseEnter={() => !option.disabled && setActive(i)}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => choose(option)}
                    className={`flex cursor-default items-start gap-2 rounded-lg px-2.5 py-1.5 text-[13px] ${
                      option.disabled ? "opacity-45" : i === active ? "bg-sunk" : ""
                    }`}
                  >
                    <span className={`mt-px w-3.5 flex-none text-main ${selected ? "" : "invisible"}`}>✓</span>
                    <span className="flex min-w-0 flex-col">
                      <span className={`truncate ${selected ? "font-bold" : ""}`}>{option.label}</span>
                      {option.hint && <span className="text-xs leading-snug text-ink2">{option.hint}</span>}
                    </span>
                  </div>
                );
              })}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
};
