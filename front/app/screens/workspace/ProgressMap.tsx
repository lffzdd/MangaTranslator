import React, { useState } from "react";
import { KIND_BG, kindLabel, type PageKind } from "./pageKind";
import { useI18n, type Locale } from "@/i18n";

export interface MapRow {
  volumeId: string;
  label: string;
  kinds: PageKind[];
  /** The volume has no job: its waiting pages are "not translated", not "queued". */
  idle: boolean;
}

export interface ProgressMapProps {
  rows: MapRow[];
  activeVolumeId: string | null;
  onPick: (volumeId: string, pageIndex: number) => void;
}

const LEGEND: PageKind[] = ["done", "run", "pause", "fail", "queue"];

function labelFor(kind: PageKind, idle: boolean, l: (zh: string, en: string) => string, locale: Locale): string {
  return kind === "queue" && idle ? l("未翻译", "Untranslated") : kindLabel(kind, locale);
}

function summarize(kinds: PageKind[], idle: boolean, l: (zh: string, en: string) => string, locale: Locale): string {
  const counts: Partial<Record<PageKind, number>> = {};
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return LEGEND.filter((kind) => counts[kind])
    .map((kind) => `${labelFor(kind, idle, l, locale)} ${counts[kind]}`)
    .join(l("，", ", "));
}

/** One square per page, one row per volume. Clicking a square jumps to it. */
export const ProgressMap: React.FC<ProgressMapProps> = ({ rows, activeVolumeId, onPick }) => {
  const { l, locale } = useI18n();
  const [picked, setPicked] = useState<{ volumeId: string; index: number; kind: PageKind; label: string; idle: boolean } | null>(null);
  const allIdle = rows.every((row) => row.idle);

  return (
    <div className="flex flex-col gap-[5px] rounded-xl border border-line bg-panel px-3.5 py-2.5">
      {rows.map((row) => (
        <div key={row.volumeId} className="flex items-start gap-2.5">
          <span
            className={`w-14 flex-none truncate text-xs leading-tight ${row.volumeId === activeVolumeId ? "font-bold text-ink" : "text-ink2"}`}
            title={row.label}
          >
            {row.label}
          </span>
          <div
            role="img"
            aria-label={l("{label}：{summary}", "{label}: {summary}", {
              label: row.label,
              summary: summarize(row.kinds, row.idle, l, locale),
            })}
            className="flex flex-1 cursor-pointer flex-wrap gap-px"
            onClick={(e) => {
              const target = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
              if (!target) return;
              const index = Number(target.dataset.i);
              setPicked({ volumeId: row.volumeId, index, kind: row.kinds[index], label: row.label, idle: row.idle });
              onPick(row.volumeId, index);
            }}
          >
            {row.kinds.map((kind, index) => {
              const on = picked?.volumeId === row.volumeId && picked.index === index;
              return (
                <span
                  key={index}
                  data-i={index}
                  aria-hidden="true"
                  title={l("{label} 第 {n} 页 · {state}", "{label} Page {n} · {state}", {
                    label: row.label,
                    n: index + 1,
                    state: labelFor(kind, row.idle, l, locale),
                  })}
                  className={`h-1.5 w-1.5 rounded-[1px] ${KIND_BG[kind]} ${on ? "outline-2 outline-offset-1 outline-ink" : ""}`}
                />
              );
            })}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3.5 pt-0.5 text-xs text-ink2">
        {LEGEND.map((kind) => (
          <span key={kind} className="flex items-center gap-[5px] whitespace-nowrap">
            <span className={`h-2.5 w-2.5 rounded-[2px] ${KIND_BG[kind]}`} />
            {labelFor(kind, allIdle, l, locale)}
          </span>
        ))}
        <span className="flex-1" />
        <span className="text-ink">
          {picked
            ? picked.volumeId === activeVolumeId
              ? l("{label} 第 {n} 页 · {state} · 下方网格已定位", "{label} Page {n} · {state} · Located below", {
                  label: picked.label,
                  n: picked.index + 1,
                  state: labelFor(picked.kind, picked.idle, l, locale),
                })
              : l("{label} 第 {n} 页 · {state}", "{label} Page {n} · {state}", {
                  label: picked.label,
                  n: picked.index + 1,
                  state: labelFor(picked.kind, picked.idle, l, locale),
                })
            : l("一格一页，点格子定位到那一页", "One square per page — click to jump")}
        </span>
      </div>
    </div>
  );
};
