import React, { useEffect, useMemo, useRef, useState } from "react";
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

interface DragState {
  id: string;
  from: number;
  /** Index the volume would land on if released now. */
  to: number;
  /** How far the lifted card has moved from its own place, in px. */
  dy: number;
  /** Distance between the tops of two neighbouring cards. */
  step: number;
  /** Released: the card glides into its slot before the order is saved. */
  settling: boolean;
}

export const VolumeRail: React.FC<VolumeRailProps> = ({
  volumes: volumesProp,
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
  // Card beside the list with a volume's full original name, shown on hover.
  const [hover, setHover] = useState<{ volumeId: string; top: number; left: number } | null>(null);
  const hoverTimer = useRef(0);
  const showHover = (volumeId: string, element: HTMLElement) => {
    window.clearTimeout(hoverTimer.current);
    hoverTimer.current = window.setTimeout(() => {
      const box = element.getBoundingClientRect();
      setHover({ volumeId, top: box.top, left: box.right + 8 });
    }, 350);
  };
  const hideHover = () => {
    window.clearTimeout(hoverTimer.current);
    setHover(null);
  };
  useEffect(() => () => window.clearTimeout(hoverTimer.current), []);
  const [drag, setDrag] = useState<DragState | null>(null);
  // Order shown right after a drop, until the saved order comes back in props.
  const [pendingOrder, setPendingOrder] = useState<string[] | null>(null);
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

  const volumes = useMemo(() => {
    if (!pendingOrder) return volumesProp;
    const rank = new Map(pendingOrder.map((id, index) => [id, index]));
    return [...volumesProp].sort((a, b) => (rank.get(a.id) ?? 1e9) - (rank.get(b.id) ?? 1e9));
  }, [volumesProp, pendingOrder]);

  useEffect(() => {
    if (!pendingOrder) return;
    if (volumesProp.map((volume) => volume.id).join() === pendingOrder.join()) {
      setPendingOrder(null);
      return;
    }
    // Saving failed or was refused: fall back to what the store says.
    const timer = window.setTimeout(() => setPendingOrder(null), 4000);
    return () => window.clearTimeout(timer);
  }, [volumesProp, pendingOrder]);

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
   * reaches the page there. The card lifts and follows the pointer, the others slide
   * aside to show where it will land.
   */
  const startReorder = (event: React.PointerEvent<HTMLDivElement>, volumeId: string) => {
    if (event.button !== 0 || locked || renamingId || drag) return;
    const list = listRef.current;
    if (!list) return;
    const rows = Array.from(list.querySelectorAll<HTMLElement>("[data-volume-row]"));
    const from = volumes.findIndex((volume) => volume.id === volumeId);
    if (from < 0 || rows.length !== volumes.length) return;

    const scroll0 = list.scrollTop;
    // Midpoints in list-content coordinates, so scrolling while dragging keeps them valid.
    const mids = rows.map((row) => {
      const box = row.getBoundingClientRect();
      return box.top + box.height / 2 + scroll0;
    });
    const tops = rows.map((row) => row.getBoundingClientRect().top);
    const step =
      rows.length < 2 ? 0 : from < rows.length - 1 ? tops[from + 1] - tops[from] : tops[from] - tops[from - 1];
    const startY = event.clientY;
    let lastY = startY;
    let state: DragState | null = null;
    let scrollTimer = 0;

    const update = () => {
      if (!state) return;
      const dy = lastY + list.scrollTop - (startY + scroll0);
      const center = mids[from] + dy;
      const to = mids.reduce((count, mid, j) => (j !== from && mid < center ? count + 1 : count), 0);
      state = { ...state, dy, to };
      setDrag(state);
    };
    // Keep scrolling while the pointer rests near the top or bottom edge.
    const autoScroll = () => {
      const box = list.getBoundingClientRect();
      const delta = lastY < box.top + 28 ? -6 : lastY > box.bottom - 28 ? 6 : 0;
      if (delta) {
        list.scrollTop += delta;
        update();
      }
      scrollTimer = window.requestAnimationFrame(autoScroll);
    };

    const onMove = (move: PointerEvent) => {
      lastY = move.clientY;
      if (!state) {
        if (Math.abs(lastY - startY) < 4) return;
        state = { id: volumeId, from, to: from, dy: 0, step, settling: false };
        document.body.style.cursor = "grabbing";
        document.body.style.userSelect = "none";
        scrollTimer = window.requestAnimationFrame(autoScroll);
      }
      update();
    };
    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      window.removeEventListener("keydown", onKey);
      window.cancelAnimationFrame(scrollTimer);
      document.body.style.cursor = "";
      document.body.style.userSelect = "";
    };
    const onUp = () => {
      cleanup();
      if (!state) return;
      const done = state;
      // The click that follows the release must not open the volume.
      suppressClick.current = true;
      window.setTimeout(() => (suppressClick.current = false), 0);
      // Glide into the slot, then show the new order and save it.
      setDrag({ ...done, dy: (done.to - done.from) * done.step - (list.scrollTop - scroll0), settling: true });
      window.setTimeout(() => {
        if (done.to !== done.from) {
          const ids = volumes.map((volume) => volume.id);
          ids.splice(done.from, 1);
          ids.splice(done.to, 0, done.id);
          setPendingOrder(ids);
          onReorder(done.id, done.to);
        }
        setDrag(null);
      }, 160);
    };
    const onCancel = () => {
      cleanup();
      if (state) setDrag({ ...state, to: state.from, dy: 0, settling: true });
      window.setTimeout(() => setDrag(null), 160);
    };
    const onKey = (key: KeyboardEvent) => key.key === "Escape" && onCancel();
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    window.addEventListener("keydown", onKey);
  };

  /** Where each card sits while one is being dragged. */
  const rowShift = (index: number): number => {
    if (!drag || index === drag.from) return 0;
    if (drag.from < drag.to && index > drag.from && index <= drag.to) return -drag.step;
    if (drag.to < drag.from && index >= drag.to && index < drag.from) return drag.step;
    return 0;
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
              className={`relative ${
                drag?.id === volume.id
                  ? `z-20 ${drag.settling ? "transition-transform duration-150 ease-out" : ""}`
                  : drag
                  ? "transition-transform duration-150 ease-out"
                  : ""
              }`}
              style={
                drag
                  ? { transform: `translateY(${drag.id === volume.id ? drag.dy : rowShift(index)}px)` }
                  : undefined
              }
            >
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
                  onPointerDown={(event) => {
                    hideHover();
                    startReorder(event, volume.id);
                  }}
                  onMouseEnter={(event) => !drag && !menu && showHover(volume.id, event.currentTarget)}
                  onMouseLeave={hideHover}
                  onClick={() => !suppressClick.current && canSwitch && !active && onSelect(volume.id)}
                  onKeyDown={(event) => {
                    if ((event.key === "Enter" || event.key === " ") && canSwitch && !active) {
                      event.preventDefault();
                      onSelect(volume.id);
                    }
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    hideHover();
                    setMenu({ volumeId: volume.id, x: event.clientX, y: event.clientY });
                  }}
                  className={`group my-0.5 flex items-start gap-1.5 rounded-[10px] py-2.5 pl-1.5 pr-2.5 text-left outline-none transition focus-visible:ring-2 focus-visible:ring-main ${
                    active ? "bg-main-soft" : canSwitch ? `${locked ? "cursor-pointer" : ""} hover:bg-sunk` : "cursor-not-allowed opacity-60"
                  } ${
                    drag?.id === volume.id
                      ? `${active ? "" : "bg-panel"} ${
                          drag.settling ? "" : "scale-[1.02] shadow-[0_10px_28px_rgba(0,0,0,.18)] ring-1 ring-line"
                        }`
                      : ""
                  } ${!locked && !drag ? "cursor-grab active:cursor-grabbing" : ""}`}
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
                        className={`block h-full rounded-full bg-ok ${state.running && !runningPaused ? "animate-pulse" : ""}`}
                        style={{ width: `${state.pct}%` }}
                      />
                    </span>
                  </span>
                </div>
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

      {hover &&
        !drag &&
        !menu &&
        (() => {
          const index = volumes.findIndex((volume) => volume.id === hover.volumeId);
          const volume = volumes[index];
          if (!volume) return null;
          const state = stateOf(volume);
          const blocked = locked && volume.id !== activeVolumeId;
          return (
            <div
              role="tooltip"
              style={{ top: hover.top, left: hover.left }}
              className="pointer-events-none fixed z-50 flex w-72 flex-col gap-1 rounded-lg border border-line bg-panel px-3 py-2.5 text-ink shadow-[0_8px_24px_rgba(0,0,0,.18)]"
            >
              <span className="text-xs text-ink2">原名</span>
              <span className="break-all text-sm font-bold leading-snug">{volume.name}</span>
              <span className={`text-[13px] ${state.tone}`}>{state.text}</span>
              <span className="text-xs text-ink2">{blocked ? LOCK_HINT : "右键可以改名、移动或删除"}</span>
            </div>
          );
        })()}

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
