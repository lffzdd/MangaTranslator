import React, { useCallback, useEffect, useState } from "react";
import { useI18n } from "@/i18n";

/**
 * A side panel whose width the user sets by dragging its edge, and which can be
 * collapsed. Both are remembered under `storageKey`. The volume list uses the
 * same rules: drag the edge, double-click it for the default width, drag far
 * enough past the minimum to collapse.
 */
export interface PanelOptions {
  storageKey: string;
  defaultWidth: number;
  min: number;
  max: number;
  /** Which side of the panel the draggable edge is on. */
  edge: "left" | "right";
  /** Dragging this far below `min` collapses the panel; omit for panels that cannot collapse. */
  collapseBelow?: number;
}

export interface PanelState {
  width: number;
  collapsed: boolean;
  setCollapsed: (collapsed: boolean) => void;
  resizing: boolean;
  /** Spread on <ResizeEdge>. */
  edgeProps: ResizeEdgeProps;
}

function read(key: string, fallback: number, min: number, max: number): { width: number; collapsed: boolean } {
  try {
    const raw = JSON.parse(localStorage.getItem(key) ?? "null");
    const width = Number(raw?.width);
    return {
      width: Number.isFinite(width) ? Math.min(max, Math.max(min, width)) : fallback,
      collapsed: raw?.collapsed === true,
    };
  } catch {
    return { width: fallback, collapsed: false };
  }
}

export function useResizablePanel(options: PanelOptions): PanelState {
  const { storageKey, defaultWidth, min, max, edge, collapseBelow } = options;
  const [state, setState] = useState(() => read(storageKey, defaultWidth, min, max));
  const [resizing, setResizing] = useState(false);

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state));
    } catch {
      /* not remembered, nothing else breaks */
    }
  }, [storageKey, state]);

  const onPointerDown = useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      const startX = event.clientX;
      const startWidth = state.width;
      setResizing(true);
      document.body.style.cursor = "col-resize";
      document.body.style.userSelect = "none";
      const onMove = (move: PointerEvent) => {
        const delta = edge === "right" ? move.clientX - startX : startX - move.clientX;
        const next = startWidth + delta;
        if (collapseBelow !== undefined && next < collapseBelow) {
          setState((prev) => ({ ...prev, collapsed: true }));
          return;
        }
        setState({ width: Math.round(Math.min(max, Math.max(min, next))), collapsed: false });
      };
      const onUp = () => {
        setResizing(false);
        document.body.style.cursor = "";
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
    },
    [state.width, edge, min, max, collapseBelow],
  );

  return {
    width: state.width,
    collapsed: state.collapsed,
    setCollapsed: (collapsed) => setState((prev) => ({ ...prev, collapsed })),
    resizing,
    edgeProps: {
      edge,
      active: resizing,
      onPointerDown,
      onDoubleClick: () => setState({ width: defaultWidth, collapsed: false }),
    },
  };
}

export interface ResizeEdgeProps {
  edge: "left" | "right";
  active: boolean;
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void;
  onDoubleClick: () => void;
  label?: string;
  /** Keep the strip inside the panel, for panels that clip their overflow. */
  inside?: boolean;
}

/** Thin grab strip on a panel's edge. The panel needs `position: relative`. */
export const ResizeEdge: React.FC<ResizeEdgeProps> = ({ edge, active, onPointerDown, onDoubleClick, label, inside = false }) => {
  const { l } = useI18n();
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label ?? l("调整宽度", "Resize panel")}
      title={l("拖动调整宽度，双击恢复默认", "Drag to resize, double-click to reset")}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      className={`absolute top-0 z-30 h-full w-[6px] cursor-col-resize transition-colors hover:bg-main/30 ${
        edge === "right" ? (inside ? "right-0" : "-right-[3px]") : inside ? "left-0" : "-left-[3px]"
      } ${active ? "bg-main/40" : ""}`}
    />
  );
};
