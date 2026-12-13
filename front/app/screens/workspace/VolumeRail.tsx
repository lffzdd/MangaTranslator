import React from "react";
import type { ProjectVolume } from "@/types";
import { volumeLabel } from "@/utils/volumeLabel";

export interface VolumeRailProps {
  volumes: ProjectVolume[];
  activeVolumeId: string | null;
  /** Live counters of the open volume; stored ones lag behind a running job. */
  activeStats: { finished: number; total: number };
  runningVolumeId: string | null;
  runningPaused: boolean;
  /** A job is running, so switching volumes is not possible right now. */
  locked: boolean;
  onSelect: (volumeId: string) => void;
  onAppend: () => void;
}

export const VolumeRail: React.FC<VolumeRailProps> = ({
  volumes,
  activeVolumeId,
  activeStats,
  runningVolumeId,
  runningPaused,
  locked,
  onSelect,
  onAppend,
}) => (
  <div className="flex w-[210px] flex-none flex-col gap-1.5 overflow-y-auto border-r border-line px-3 py-4">
    <div className="flex items-center justify-between px-2 pb-1.5">
      <span className="text-sm font-bold text-ink2">卷</span>
      <button type="button" onClick={onAppend} className="text-sm font-bold text-main hover:underline">
        ＋ 追加
      </button>
    </div>
    {volumes.map((volume, index) => {
      const active = volume.id === activeVolumeId;
      const done = active ? activeStats.finished : volume.finishedCount;
      const total = active ? activeStats.total : volume.pageCount;
      const pct = total > 0 ? Math.round((done / total) * 100) : 0;
      const running = volume.id === runningVolumeId;
      const complete = total > 0 && done >= total;
      const sub = running
        ? `${runningPaused ? "已暂停" : "翻译中"} ${done} / ${total}`
        : complete
        ? `${total} 页 · 已完成`
        : done > 0
        ? `${done} / ${total}`
        : `${total} 页`;
      const subTone = running ? (runningPaused ? "text-warn" : "text-main") : complete ? "text-ok" : "text-ink2";
      return (
        <button
          key={volume.id}
          type="button"
          aria-current={active ? "true" : undefined}
          disabled={locked && !active}
          title={locked && !active ? "翻译进行中，暂停或结束后才能切换卷" : volume.name}
          onClick={() => !active && onSelect(volume.id)}
          className={`flex flex-col gap-1 rounded-[10px] p-2.5 text-left transition disabled:cursor-not-allowed disabled:opacity-60 ${
            active ? "bg-main-soft" : "hover:bg-sunk"
          }`}
        >
          <span className="truncate text-[15px] font-bold">{volumeLabel(volume.name, index)}</span>
          <span className="truncate text-xs text-ink2">{volume.name}</span>
          <span className={`text-[13px] ${subTone}`}>{sub}</span>
          <span className="h-1 overflow-hidden rounded-full bg-sunk">
            <span className={`block h-full rounded-full ${complete ? "bg-ok" : "bg-main"}`} style={{ width: `${pct}%` }} />
          </span>
        </button>
      );
    })}
  </div>
);
