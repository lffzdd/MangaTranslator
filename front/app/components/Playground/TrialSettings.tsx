import React, { useEffect, useRef, useState } from "react";
import { FALLBACK_FONTS, isExternalCliProvider, type FontItem } from "@/config";
import type { TranslationSettings } from "@/types";
import type { StageId } from "@/pipeline/stages";
import { ALL_ROWS, SETTING_GROUPS, changedKeys, type SettingRow } from "@/screens/settings/schema";
import { SettingRowControl } from "@/screens/settings/SettingRowControl";
import { backendHeaders, type BackendState } from "@/utils/backend";
import { getAvailableModels, refreshExternalCliModels } from "@/utils/modelService";
import { L, useI18n } from "@/i18n";

export interface SettingChange {
  label: string;
  from: string;
  to: string;
}

/** A value as the settings list shows it: the option's label, 开/关, or the number. */
export function displayValue(row: SettingRow, value: unknown, fonts: FontItem[] = FALLBACK_FONTS): string {
  const control = row.control;
  if (control.type === "toggle") return value ? L("开", "On") : L("关", "Off");
  if (control.type === "select") {
    const options = control.options === "fonts" ? fonts.map((f) => ({ value: f.path, label: f.name })) : control.options;
    const hit = options.find((o) => String(o.value) === String(value));
    if (hit) return hit.label;
  }
  if (value === undefined || value === null || value === "") return L("（空）", "(Empty)");
  const text = String(value);
  return text.length > 16 ? `${text.slice(0, 15)}…` : text;
}

/** What a trial changed relative to where it started, in the settings' own words. */
export function describeChanges(settings: TranslationSettings, baseline: TranslationSettings): SettingChange[] {
  const changed = changedKeys(settings, baseline);
  return ALL_ROWS.filter((row) => changed.has(row.key)).map((row) => ({
    label: row.label,
    from: displayValue(row, baseline[row.key]),
    to: displayValue(row, settings[row.key]),
  }));
}

interface TrialSettingsProps {
  backend: BackendState;
  value: TranslationSettings;
  baseline: TranslationSettings;
  onChange: (key: keyof TranslationSettings, value: unknown) => void;
  /** Scrolls to this step's group and opens it; nonce re-triggers the same step. */
  focus: { stage: StageId; nonce: number } | null;
  /** Key picker for the chosen translator, rendered under its row. */
  keyPicker?: React.ReactNode;
  disabled?: boolean;
}

/** Every setting of one trial, grouped by pipeline step, each group folded until opened. */
export const TrialSettings: React.FC<TrialSettingsProps> = ({ backend, value, baseline, onChange, focus, keyPicker, disabled }) => {
  const { l } = useI18n();
  const [open, setOpen] = useState<Set<string>>(() => new Set(["translate"]));
  /** The group of the step on view in the middle, marked while it stays there. */
  const [focused, setFocused] = useState<string | null>(null);
  const [fonts, setFonts] = useState<FontItem[]>(FALLBACK_FONTS);
  const [cliModels, setCliModels] = useState<{ provider: string; models: string[]; busy: boolean; error: string | null }>(() => ({
    provider: value.translator,
    models: getAvailableModels(value.translator).models,
    busy: false,
    error: null,
  }));
  const rootRef = useRef<HTMLDivElement>(null);
  const changed = changedKeys(value, baseline);

  useEffect(() => {
    setCliModels({
      provider: value.translator,
      models: getAvailableModels(value.translator).models,
      busy: false,
      error: null,
    });
  }, [value.translator]);

  const refreshCliModels = async () => {
    if (!isExternalCliProvider(value.translator) || backend.status !== "ready") return;
    setCliModels((prev) => ({ ...prev, busy: true, error: null }));
    try {
      const { status, models } = await refreshExternalCliModels(backend, value.translator, true);
      setCliModels({
        provider: value.translator,
        models,
        busy: false,
        error: status.loggedIn ? null : status.hint ?? l("本机 CLI 未就绪", "Local CLI not ready"),
      });
      if (models.length > 0 && !models.includes(value.llmModel ?? "")) {
        const preferred = status.defaultModel && models.includes(status.defaultModel) ? status.defaultModel : models[0];
        onChange("llmModel", preferred);
      }
    } catch (error) {
      setCliModels((prev) => ({ ...prev, busy: false, error: error instanceof Error ? error.message : String(error) }));
    }
  };

  useEffect(() => {
    if (backend.status !== "ready") return;
    let alive = true;
    fetch(`${backend.baseUrl}/v1/fonts`, { headers: backendHeaders(backend) })
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (alive && data && Array.isArray(data.fonts) && data.fonts.length > 0) setFonts(data.fonts);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [backend]);

  useEffect(() => {
    if (!focus) return;
    const group = SETTING_GROUPS.find((g) => g.stage === focus.stage);
    if (!group) return;
    // Only the step on view stays open: it is the one being tuned.
    setOpen(new Set([group.id]));
    setFocused(group.id);
    requestAnimationFrame(() => {
      rootRef.current?.querySelector(`[data-trial-group="${group.id}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
    });
  }, [focus]);

  const toggle = (id: string) =>
    setOpen((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  return (
    <div ref={rootRef} className={`flex flex-col gap-1.5 ${disabled ? "pointer-events-none opacity-60" : ""}`}>
      {SETTING_GROUPS.map((group) => {
        const rows = group.rows.filter((row) => !row.visible || row.visible(value));
        const groupChanged = group.rows.filter((row) => changed.has(row.key)).length;
        const isOpen = open.has(group.id);
        return (
          <section
            key={group.id}
            data-trial-group={group.id}
            className={`scroll-mt-2 rounded-lg border bg-panel transition-shadow ${
              focused === group.id ? "border-main shadow-xs ring-1 ring-main" : "border-line"
            }`}
          >
            <button
              type="button"
              onClick={() => toggle(group.id)}
              aria-expanded={isOpen}
              className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left hover:bg-line/40"
            >
              <span className={`text-[10px] text-ink2 transition-transform ${isOpen ? "rotate-90" : ""}`}>▶</span>
              <span className="text-[13px] font-bold text-ink">{group.name}</span>
              <span className="min-w-0 flex-1 truncate text-xs text-ink2">{group.note}</span>
              {focused === group.id && (
                <span className="shrink-0 rounded-full bg-main px-1.5 text-[11px] font-bold text-on-main" title={l("中间正在看这一步", "Currently inspecting this step")}>
                  {l("正在看", "Viewing")}
                </span>
              )}
              {groupChanged > 0 && (
                <span className="shrink-0 rounded-full bg-accent-soft px-1.5 text-[11px] font-bold text-accent-ink">
                  {l("改 {n}", "{n} changed", { n: groupChanged })}
                </span>
              )}
            </button>
            {isOpen && (
              <div className="border-t border-sunk px-2.5 pb-1">
                {rows.map((row) => (
                  <React.Fragment key={row.key}>
                    <SettingRowControl
                      row={row}
                      stacked
                      idPrefix="trial"
                      value={value[row.key]}
                      changed={changed.has(row.key)}
                      fonts={fonts}
                      models={
                        row.key === "llmModel"
                          ? isExternalCliProvider(value.translator)
                            ? cliModels
                            : { models: getAvailableModels(value.translator).models, busy: false, error: null }
                          : undefined
                      }
                      onRefreshModels={
                        row.key === "llmModel" && isExternalCliProvider(value.translator) && backend.status === "ready"
                          ? () => void refreshCliModels()
                          : undefined
                      }
                      onChange={(next) => onChange(row.key, next)}
                      onReset={() => onChange(row.key, baseline[row.key])}
                    />
                    {row.key === "translator" && keyPicker && <div className="border-b border-sunk py-2">{keyPicker}</div>}
                  </React.Fragment>
                ))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
};
