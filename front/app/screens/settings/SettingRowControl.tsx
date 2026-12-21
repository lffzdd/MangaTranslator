import React, { useState } from "react";
import type { FontItem } from "@/config";
import { useI18n } from "@/i18n";
import { Select } from "@/ui/Select";
import {
  localizedOptionLabel,
  localizedPlaceholder,
  localizedRowHelp,
  localizedRowHint,
  localizedRowLabel,
  localizedUnit,
  type SettingRow,
} from "./schema";

export interface SettingRowControlProps {
  row: SettingRow;
  value: unknown;
  changed: boolean;
  fonts: FontItem[];
  models?: { models: string[]; busy: boolean; error: string | null };
  onRefreshModels?: () => void;
  onChange: (value: unknown) => void;
  onReset: () => void;
  onManageKeys?: () => void;
  /** Label above the control, for narrow columns such as the lab. */
  stacked?: boolean;
  /** Keeps ids unique when two lists are on screen. */
  idPrefix?: string;
}

/** One parameter: label, ？ help, changed marker, 还原, and its control. */
export const SettingRowControl: React.FC<SettingRowControlProps> = ({
  row,
  value,
  changed,
  fonts,
  models,
  onRefreshModels,
  onChange,
  onReset,
  onManageKeys,
  stacked = false,
  idPrefix = "setting",
}) => {
  const { locale, l } = useI18n();
  const id = `${idPrefix}-${String(row.key)}`;
  const box = stacked ? "w-full" : "w-[200px]";
  const control = row.control;
  const label = localizedRowLabel(row, locale);
  const hint = localizedRowHint(row, locale);
  const help = localizedRowHelp(row, locale);
  const [helpOpen, setHelpOpen] = useState(false);
  const field = "h-[34px] rounded-lg border border-line bg-bg px-2.5 text-sm text-ink";
  let input: React.ReactNode;
  switch (control.type) {
    case "select": {
      const options =
        control.options === "fonts"
          ? fonts.map((f) => ({ value: f.path, label: f.name }))
          : control.options.map((o) => ({ value: String(o.value), label: localizedOptionLabel(o, locale) }));
      const current = value === undefined || value === null ? "" : String(value);
      input = (
        <div className={box}>
          <Select
            id={id}
            size="sm"
            aria-label={label}
            value={current}
            placeholder={l("（未设置）", "(Not set)")}
            onChange={(next) => onChange(control.numeric ? Number(next) : next)}
            options={options}
            className="bg-bg"
          />
        </div>
      );
      break;
    }
    case "toggle":
      input = (
        <button
          id={id}
          role="switch"
          aria-checked={!!value}
          onClick={() => onChange(!value)}
          className={`relative h-6 w-11 rounded-full transition-colors ${value ? "bg-main" : "bg-line"}`}
        >
          <span className={`absolute top-0.5 h-5 w-5 rounded-full bg-panel shadow transition-all ${value ? "left-[22px]" : "left-0.5"}`} />
        </button>
      );
      break;
    case "number": {
      const unit = localizedUnit(control, locale);
      input = (
        <span className={`flex items-center gap-2 ${stacked ? "w-full" : ""}`}>
          <input
            type="range"
            aria-hidden
            tabIndex={-1}
            min={control.min}
            max={control.max}
            step={control.step}
            value={Number(value ?? control.min)}
            onChange={(e) => onChange(Number(e.target.value))}
            className={`${stacked ? "min-w-0 flex-1" : "w-[110px]"} accent-[var(--c-main)]`}
          />
          <input
            id={id}
            type="number"
            min={control.min}
            max={control.max}
            step={control.step}
            value={value === undefined || value === null ? "" : Number(value)}
            onChange={(e) => {
              if (e.target.value === "") return;
              const n = Math.min(control.max, Math.max(control.min, Number(e.target.value)));
              if (!Number.isNaN(n)) onChange(n);
            }}
            className={`${field} w-[78px] text-right tabular-nums`}
          />
          {unit && <span className="text-xs text-ink2">{unit}</span>}
        </span>
      );
      break;
    }
    case "text":
      input = (
        <input
          id={id}
          value={String(value ?? "")}
          placeholder={localizedPlaceholder(control, locale)}
          onChange={(e) => onChange(e.target.value)}
          className={`${field} ${box} placeholder:text-ink2/70`}
        />
      );
      break;
    case "model": {
      // The provider's models, in the app's own dropdown: all of them on open,
      // narrowed by typing; a name not in the list can still be used.
      const current = String(value ?? "");
      const list = models?.models ?? [];
      input = (
        <span className={`flex ${box} flex-col items-end gap-1`}>
          <Select
            id={id}
            size="sm"
            aria-label={l("模型名", "Model name")}
            value={current}
            placeholder={l("还没有模型", "No models yet")}
            allowCustom
            onChange={(next) => onChange(next)}
            options={[
              ...(current && !list.includes(current)
                ? [{ value: current, label: current, hint: l("不在取到的列表里", "Not in fetched list") }]
                : []),
              ...list.map((m) => ({ value: m, label: m })),
            ]}
          />
          <button onClick={onRefreshModels} disabled={models?.busy} className="text-xs font-bold text-main hover:underline">
            {models?.busy
              ? l("正在获取…", "Fetching…")
              : models && models.models.length > 0
                ? l("刷新列表（{count} 个）", "Refresh list ({count})", { count: models.models.length })
                : l("获取模型列表", "Fetch model list")}
          </button>
          {models?.error && <span className="select-text text-right text-xs text-accent-ink">{models.error}</span>}
        </span>
      );
      break;
    }
    case "textarea":
      input = (
        <textarea
          id={id}
          value={String(value ?? "")}
          placeholder={localizedPlaceholder(control, locale)}
          onChange={(e) => onChange(e.target.value)}
          rows={3}
          className="w-full rounded-lg border border-line bg-bg px-2.5 py-2 text-sm text-ink placeholder:text-ink2/70"
        />
      );
      break;
  }

  const wide = control.type === "textarea" || (stacked && control.type !== "toggle");
  return (
    <div className={`flex border-b border-sunk ${stacked ? "gap-1.5 py-2" : "gap-3 py-2.5"} ${wide ? "flex-col" : "items-center"}`}>
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span aria-hidden className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${changed ? "bg-accent" : "bg-transparent"}`} />
        <div className="flex min-w-0 flex-col">
          <span className="flex items-center gap-1.5">
            <label htmlFor={id} className="text-sm">
              {label}
              {changed && <span className="sr-only">{l("（已改）", " (modified)")}</span>}
            </label>
            {help && (
              <button
                type="button"
                onClick={() => setHelpOpen((open) => !open)}
                aria-expanded={helpOpen}
                aria-label={l("{label}是什么", "What is {label}?", { label })}
                title={l("这个参数是什么、什么时候调", "What this setting does and when to adjust it")}
                className={`flex h-[18px] w-[18px] items-center justify-center rounded-full border text-[11px] leading-none ${
                  helpOpen ? "border-main bg-main text-on-main" : "border-line text-ink2 hover:border-main hover:text-main"
                }`}
              >
                ?
              </button>
            )}
          </span>
          {hint && !helpOpen && <span className="text-xs text-ink2">{hint}</span>}
          {helpOpen && help && (
            <span className="mt-1 rounded-md bg-sunk px-2.5 py-1.5 text-xs leading-relaxed text-ink">{help}</span>
          )}
          <span className="flex gap-3">
            {changed && (
              <button onClick={onReset} className="text-xs font-bold text-main hover:underline">
                {l("还原", "Reset")}
              </button>
            )}
            {onManageKeys && (
              <button onClick={onManageKeys} className="text-xs font-bold text-main hover:underline">
                {l("管理 Key", "Manage keys")}
              </button>
            )}
          </span>
        </div>
      </div>
      {input}
    </div>
  );
};
