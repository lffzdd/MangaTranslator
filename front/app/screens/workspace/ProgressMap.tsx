import React, { useState } from "react";
import { KIND_BG, KIND_LABEL, type PageKind } from "./pageKind";

export interface MapRow {
  volumeId: string;
  label: string;
  kinds: PageKind[];
}

export interface ProgressMapProps {
  rows: MapRow[];
  activeVolumeId: string | null;
  onPick: (volumeId: string, pageIndex: number) => void;
  /** No job is running: waiting pages are "not translated", not "queued". */
  idle: boolean;
}

const LEGEND: PageKind[] = ["done", "run", "pause", "fail", "queue"];

function labelFor(kind: PageKind, idle: boolean): string {
  return kind === "queue" && idle ? "未翻译" : KIND_LABEL[kind];
}

function summarize(kinds: PageKind[], idle: boolean): string {
  const counts: Partial<Record<PageKind, number>> = {};
  for (const kind of kinds) counts[kind] = (counts[kind] ?? 0) + 1;
  return LEGEND.filter((kind) => counts[kind]).map((kind) => `${labelFor(kind, idle)} ${counts[kind]}`).join("，");
}

/** One square per page, one row per volume. Clicking a square jumps to it. */
export const ProgressMap: React.FC<ProgressMapProps> = ({ rows, activeVolumeId, onPick, idle }) => {
  const [picked, setPicked] = useState<{ volumeId: string; index: number; kind: PageKind; label: string } | null>(null);

  return (
    <div className="flex flex-col gap-[5px] rounded-xl border border-line bg-panel px-3.5 py-2.5">
      {rows.map((row) => (
        <div key={row.volumeId} className="flex items-start gap-2.5">
          <span
            className={`w-12 flex-none truncate text-xs leading-tight ${row.volumeId === activeVolumeId ? "font-bold text-ink" : "text-ink2"}`}
            title={row.label}
          >
            {row.label}
          </span>
          <div
            role="img"
            aria-label={`${row.label}：${summarize(row.kinds, idle)}`}
            className="flex flex-1 cursor-pointer flex-wrap gap-px"
            onClick={(e) => {
              const target = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
              if (!target) return;
              const index = Number(target.dataset.i);
              setPicked({ volumeId: row.volumeId, index, kind: row.kinds[index], label: row.label });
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
                  title={`${row.label} 第 ${index + 1} 页 · ${labelFor(kind, idle)}`}
                  className={`h-1.5 w-1.5 rounded-[1px] ${KIND_BG[kind]} ${on ? "outline-2 outline-offset-1 outline-ink" : ""}`}
                />
              );
            })}
          </div>
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3.5 pt-0.5 text-xs text-ink2">
        {LEGEND.map((kind) => (
          <span key={kind} className="flex items-center gap-[5px]">
            <span className={`h-2.5 w-2.5 rounded-[2px] ${KIND_BG[kind]}`} />
            {labelFor(kind, idle)}
          </span>
        ))}
        <span className="flex-1" />
        <span className="text-ink">
          {picked
            ? `${picked.label} 第 ${picked.index + 1} 页 · ${labelFor(picked.kind, idle)}${
                picked.volumeId === activeVolumeId ? " · 下方网格已定位" : ""
              }`
            : "一格一页，点格子定位到那一页"}
        </span>
      </div>
    </div>
  );
};
