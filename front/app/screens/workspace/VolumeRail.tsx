import React, { useEffect, useRef, useState } from "react";
import type { ProjectVolume } from "@/types";
import { ConfirmDialog } from "@/ui/ConfirmDialog";
import { parseVolumeNumber, volumeLabel } from "@/utils/volumeLabel";

export interface VolumeRailProps {
  volumes: ProjectVolume[];
  activeVolumeId: string | null;
  /** Live counters of the open volume; stored ones lag behind a running job. */
  activeStats: { finished: number; total: number; failed: number };
  runningVolumeId: string | null;
  runningPaused: boolean;
  /** A job is running, so switching or changing volumes is not possible right now. */
  locked: boolean;
  /** The window is too narrow for the open view: show the narrow strip unless asked open. */
  autoCollapse: boolean;
  onSelect: (volumeId: string) => void;
  onAppend: () => void;
  onRename: (volumeId: string, name: string) => void;
  onReorder: (volumeId: string, toIndex: number) => void;
  onDelete: (volumeId: string) => void;
}

const STORE_KEY = "manga_studio_volume_rail";
const DEFAULT_WIDTH = 210;
const MIN_WIDTH = 160;
const MAX_WIDTH = 320;
/** Dragging the edge below this collapses the rail. */
const COLLAPSE_AT = 120;
const LOCK_HINT = "翻译进行中，暂停或结束后才能切换或调整卷";

interface Layout {
  width: number;
  collapsed: boolean;
}

function readLayout(): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? "null");
    const width = Number(raw?.width);
    return {
      width: Number.isFinite(width) ? Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width)) : DEFAULT_WIDTH,
      collapsed: raw?.collapsed === true,
    };
  } catch {
    return { width: DEFAULT_WIDTH, collapsed: false };
  }
}

/** Title in the rail: "第 6 卷" when the name carries a number, else the name itself. */
function railTitle(volume: ProjectVolume, index: number): string {
  return parseVolumeNumber(volume.name) !== null ? volumeLabel(volume.name, index) : volume.name || volumeLabel("", index);
}

/** What goes in the collapsed strip: the volume number, or its position. */
function shortMark(volume: ProjectVolume, index: number): string {
  return String(parseVolumeNumber(volume.name) ?? index + 1);
}

interface VolumeState {
  done: number;
  total: number;
  pct: number;
  complete: boolean;
  running: boolean;
  failed: number;
  text: string;
  tone: string;
}

export const VolumeRail: React.FC<VolumeRailProps> = ({
  volumes,
  activeVolumeId,
  activeStats,
  runningVolumeId,
  runningPaused,
  locked,
  autoCollapse,
  onSelect,
  onAppend,
  onRename,
  onReorder,
  onDelete,
}) => {
  const [layout, setLayout] = useState<Layout>(readLayout);
  // Opened by hand while the window is too narrow; forgotten once it is wide again.
  const [peek, setPeek] = useState(false);
  const [resizing, setResizing] = useState(false);
  const [menu, setMenu] = useState<{ volumeId: string; x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [deleting, setDeleting] = useState<ProjectVolume | null>(null);
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIndex, setDropIndex] = useState<number | null>(null);
  const railRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const suppressClick = useRef(false);
  // Escape unmounts the field, which still fires its blur; that blur must not save.
  const renameDone = useRef(false);

  useEffect(() => {
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(layout));
    } catch {
      /* storage full or blocked: the layout just isn't remembered */
    }
  }, [layout]);

  useEffect(() => {
    if (!autoCollapse) setPeek(false);
  }, [autoCollapse]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenu(null);
    const onKey = (event: KeyboardEvent) => event.key === "Escape" && close();
    window.addEventListener("mousedown", close);
    window.addEventListener("blur", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("mousedown", close);
      window.removeEventListener("blur", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  const collapsed = layout.collapsed || (autoCollapse && !peek);

  const expand = () => {
    if (layout.collapsed) setLayout((prev) => ({ ...prev, collapsed: false }));
    else setPeek(true);
  };
  const collapse = () => {
    if (autoCollapse) setPeek(false);
    else setLayout((prev) => ({ ...prev, collapsed: true }));
  };

  const startResize = (event: React.PointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const left = railRef.current?.getBoundingClientRect().left ?? 0;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    setResizing(true);
    const onMove = (move: PointerEvent) => {
      const width = move.clientX - left;
      if (width < COLLAPSE_AT) {
        setPeek(false);
        setLayout((prev) => ({ ...prev, collapsed: true }));
        return;
      }
      setLayout({ width: Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, width))), collapsed: false });
    };
    const onUp = () => {
      setResizing(false);
      target.removeEventListener("pointermove", onMove);
      target.removeEventListener("pointerup", onUp);
      target.removeEventListener("pointercancel", onUp);
    };
    target.addEventListener("pointermove", onMove);
    target.addEventListener("pointerup", onUp);
    target.addEventListener("pointercancel", onUp);
  };

  const stateOf = (volume: ProjectVolume): VolumeState => {
    const active = volume.id === activeVolumeId;
    const done = active ? activeStats.finished : volume.finishedCount;
    const total = active ? activeStats.total : volume.pageCount;
    const pct = total > 0 ? Math.round((done / total) * 100) : 0;
    const running = volume.id === runningVolumeId;
    const complete = total > 0 && done >= total;
    const failed = active && !running ? activeStats.failed : 0;
    const text = running
      ? `${runningPaused ? "已暂停" : "翻译中"} ${done} / ${total}`
      : complete
      ? `${total} 页 · 全部完成`
      : failed > 0
      ? `${done} / ${total} · ${failed} 页失败`
      : done > 0
      ? `${done} / ${total} 页 · 未完成`
      : `${total} 页 · 未开始`;
    const tone = running
      ? runningPaused
        ? "text-warn"
        : "text-main"
      : complete
      ? "text-ok"
      : failed > 0
      ? "text-accent-ink"
      : "text-ink2";
    return { done, total, pct, complete, running, failed, text, tone };
  };

  const startRename = (volume: ProjectVolume) => {
    renameDone.current = false;
    setNameDraft(volume.name);
    setRenamingId(volume.id);
  };
  const commitRename = () => {
    if (renameDone.current) return;
    renameDone.current = true;
    if (renamingId && nameDraft.trim()) onRename(renamingId, nameDraft);
    setRenamingId(null);
  };
  const cancelRename = () => {
    renameDone.current = true;
    setRenamingId(null);
  };

  const menuVolume = menu ? volumes.find((volume) => volume.id === menu.volumeId) ?? null : null;
  const menuIndex = menuVolume ? volumes.indexOf(menuVolume) : -1;

  /**
   * Reordering follows the pointer instead of using HTML drag and drop: the desktop
   * window takes drags for itself (to receive dropped files), so a drop event never
   * reaches the page there.
   */
  const startReorder = (event: React.PointerEvent<HTMLDivElement>, volumeId: string) => {
    if (event.button !== 0 || locked || renamingId) return;
    const startY = event.clientY;
    let dragging = false;
    let gap: number | null = null;

    const gapAt = (clientY: number): number => {
      const rows = listRef.current?.querySelectorAll<HTMLElement>("[data-volume-row]") ?? [];
      for (let i = 0; i < rows.length; i++) {
        const box = rows[i].getBoundingClientRect();
        if (clientY < box.top + box.height / 2) return i;
      }
      return rows.length;
    };
    const onMove = (move: PointerEvent) => {
      if (!dragging) {
        if (Math.abs(move.clientY - startY) < 5) return;
        dragging = true;
        setDragId(volumeId);
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
      }
      const list = listRef.current;
      if (list) {
        const box = list.getBoundingClientRect();
        if (move.clientY < box.top + 24) list.scrollTop -= 8;
        else if (move.clientY > box.bottom - 24) list.scrollTop += 8;
      }
      gap = gapAt(move.clientY);
      setDropIndex(gap);
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      if (!dragging) return;
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
      // The click that follows the release must not open the volume.
      suppressClick.current = true;
      window.setTimeout(() => (suppressClick.current = false), 0);
      const from = volumes.findIndex((volume) => volume.id === volumeId);
      if (gap !== null && from >= 0) {
        // gap counts the spaces between rows; once the row leaves its place the later ones shift by one.
        const to = gap > from ? gap - 1 : gap;
        if (to !== from) onReorder(volumeId, to);
      }
      setDragId(null);
      setDropIndex(null);
    };
    const onCancel = () => {
      gap = null;
      onUp();
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  if (collapsed) {
    return (
      <div
        aria-label="卷"
        className="flex w-11 flex-none flex-col items-center gap-1 overflow-y-auto border-r border-line py-3"
      >
        <button
          type="button"
          onClick={expand}
          title="展开卷列表"
          aria-label="展开卷列表"
          className="mb-1 flex h-8 w-8 items-center justify-center rounded-lg text-ink2 hover:bg-sunk hover:text-ink"
        >
          »
        </button>
        {volumes.map((volume, index) => {
          const active = volume.id === activeVolumeId;
          const state = stateOf(volume);
          return (
            <button
              key={volume.id}
              type="button"
              aria-current={active ? "true" : undefined}
              disabled={locked && !active}
              onClick={() => !active && onSelect(volume.id)}
              title={`${railTitle(volume, index)} · ${state.text}${locked && !active ? `\n${LOCK_HINT}` : ""}`}
              className={`relative flex h-8 w-8 flex-none items-center justify-center rounded-lg text-[13px] font-bold transition disabled:cursor-not-allowed disabled:opacity-50 ${
                active ? "bg-main-soft text-ink" : state.complete ? "text-ok hover:bg-sunk" : "text-ink2 hover:bg-sunk"
              }`}
            >
              {shortMark(volume, index)}
              {(state.running || state.failed > 0) && (
                <span
                  className={`absolute right-0.5 top-0.5 h-1.5 w-1.5 rounded-full ${
                    state.running ? (runningPaused ? "bg-warn" : "animate-pulse bg-main") : "bg-accent"
                  }`}
                />
              )}
            </button>
          );
        })}
        <button
          type="button"
          onClick={onAppend}
          title="追加卷"
          aria-label="追加卷"
          className="mt-1 flex h-8 w-8 flex-none items-center justify-center rounded-lg text-main hover:bg-sunk"
        >
          ＋
        </button>
      </div>
    );
  }

  return (
    <div
      ref={railRef}
      aria-label="卷"
      style={{ width: layout.width }}
      className={`relative flex flex-none flex-col border-r border-line ${resizing ? "select-none" : ""}`}
    >
      <div className="flex items-center justify-between px-5 pb-1.5 pt-4">
        <span className="text-sm font-bold text-ink2">卷</span>
        <div className="flex items-center gap-1">
          <button type="button" onClick={onAppend} className="rounded px-1 text-sm font-bold text-main hover:underline">
            ＋ 追加
          </button>
          <button
            type="button"
            onClick={collapse}
            title="收起卷列表"
            aria-label="收起卷列表"
            className="flex h-7 w-7 items-center justify-center rounded-lg text-ink2 hover:bg-sunk hover:text-ink"
          >
            «
          </button>
        </div>
      </div>

      <div ref={listRef} className="flex min-h-0 flex-1 flex-col overflow-y-auto px-3 pb-4">
        {volumes.map((volume, index) => {
          const active = volume.id === activeVolumeId;
          const state = stateOf(volume);
          const title = railTitle(volume, index);
          const canSwitch = !(locked && !active);
          return (
            <div
              key={volume.id}
              data-volume-row
              className="relative"
            >
              {dropIndex === index && dragId && (
                <span className="pointer-events-none absolute -top-[3px] left-2 right-2 h-[2px] rounded-full bg-main" />
              )}
              {renamingId === volume.id ? (
                <div className="my-0.5 flex flex-col gap-1 rounded-[10px] bg-sunk p-2.5">
                  <input
                    autoFocus
                    value={nameDraft}
                    onChange={(event) => setNameDraft(event.target.value)}
                    onFocus={(event) => event.currentTarget.select()}
                    onBlur={commitRename}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") commitRename();
                      if (event.key === "Escape") cancelRename();
                    }}
                    aria-label="卷名"
                    className="w-full rounded-md border border-main bg-panel px-2 py-1 text-sm text-ink outline-none"
                  />
                  <span className="text-xs text-ink2">回车保存，Esc 取消。名字里的数字会当作卷号。</span>
                </div>
              ) : (
                <div
                  role="button"
                  tabIndex={0}
                  aria-current={active ? "true" : undefined}
                  aria-disabled={!canSwitch || undefined}
                  onPointerDown={(event) => startReorder(event, volume.id)}
                  onClick={() => !suppressClick.current && canSwitch && !active && onSelect(volume.id)}
                  onKeyDown={(event) => {
                    if ((event.key === "Enter" || event.key === " ") && canSwitch && !active) {
                      event.preventDefault();
                      onSelect(volume.id);
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    setMenu({ volumeId: volume.id, x: event.clientX, y: event.clientY });
                  }}
                  title={canSwitch ? volume.name : `${volume.name}\n${LOCK_HINT}`}
                  className={`group my-0.5 flex items-start gap-1.5 rounded-[10px] py-2.5 pl-1.5 pr-2.5 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-main ${
                    active ? "bg-main-soft" : canSwitch ? "cursor-pointer hover:bg-sunk" : "cursor-not-allowed opacity-60"
                  } ${dragId === volume.id ? "opacity-40" : ""}`}
                >
                  <span
                    aria-hidden
                    className={`mt-0.5 w-3 flex-none text-center text-[13px] leading-5 text-ink2/50 ${
                      locked ? "invisible" : "cursor-grab group-hover:text-ink2"
                    }`}
                  >
                    ⠿
                  </span>
                  <span className="flex min-w-0 flex-1 flex-col gap-1">
                    <span className="truncate text-[15px] font-bold">{title}</span>
                    <span className={`truncate text-[13px] ${state.tone}`}>{state.text}</span>
                    <span className="h-1 overflow-hidden rounded-full bg-sunk">
                      <span
                        className={`block h-full rounded-full ${state.complete ? "bg-ok" : "bg-main"}`}
                        style={{ width: `${state.pct}%` }}
                      />
                    </span>
                  </span>
                </div>
              )}
              {index === volumes.length - 1 && dropIndex === volumes.length && dragId && (
                <span className="pointer-events-none absolute -bottom-[3px] left-2 right-2 h-[2px] rounded-full bg-main" />
              )}
            </div>
          );
        })}
        <p className="mt-3 px-2 text-[13px] leading-relaxed text-ink2">
          {locked ? "翻译进行中，结束后才能调整卷。" : "拖动排序，右键改名或删除。"}
        </p>
      </div>

      {/* Edge: drag to resize, double-click for the default width. */}
      <div
        role="separator"
        aria-orientation="vertical"
        aria-label="调整卷列表宽度"
        title="拖动调整宽度，双击恢复默认"
        onPointerDown={startResize}
        onDoubleClick={() => setLayout({ width: DEFAULT_WIDTH, collapsed: false })}
        className={`absolute -right-[3px] top-0 z-10 h-full w-[6px] cursor-col-resize transition-colors hover:bg-main/30 ${
          resizing ? "bg-main/40" : ""
        }`}
      />

      {menu && menuVolume && (
        <div
          role="menu"
          onMouseDown={(event) => event.stopPropagation()}
          style={{ left: menu.x, top: menu.y }}
          className="fixed z-50 flex min-w-[150px] flex-col rounded-lg border border-line bg-panel py-1 text-sm text-ink shadow-[0_8px_24px_rgba(0,0,0,.2)]"
        >
          {(
            [
              {
                label: "改名",
                disabled: false,
                run: () => startRename(menuVolume),
              },
              { label: "上移", disabled: locked || menuIndex <= 0, run: () => onReorder(menuVolume.id, menuIndex - 1) },
              {
                label: "下移",
                disabled: locked || menuIndex >= volumes.length - 1,
                run: () => onReorder(menuVolume.id, menuIndex + 1),
              },
              { label: "删除这一卷…", disabled: locked, danger: true, run: () => setDeleting(menuVolume) },
            ] as { label: string; disabled: boolean; danger?: boolean; run: () => void }[]
          ).map((item) => (
            <button
              key={item.label}
              type="button"
              role="menuitem"
              disabled={item.disabled}
              onClick={() => {
                setMenu(null);
                item.run();
              }}
              className={`px-3 py-1.5 text-left hover:bg-sunk disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent ${
                item.danger ? "text-accent-ink" : ""
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}

      {deleting && (
        <ConfirmDialog
          title={`删除「${railTitle(deleting, volumes.indexOf(deleting))}」？`}
          body={
            <>
              这一卷的 {deleting.id === activeVolumeId ? activeStats.total : deleting.pageCount} 页原图和已翻译的结果都会从本机删除，
              不能恢复。其他卷不受影响。
            </>
          }
          confirmLabel="删除"
          danger
          onCancel={() => setDeleting(null)}
          onConfirm={() => {
            const id = deleting.id;
            setDeleting(null);
            onDelete(id);
          }}
        />
      )}
    </div>
  );
};
