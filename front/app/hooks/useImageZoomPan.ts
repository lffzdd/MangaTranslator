import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";

export const MIN_ZOOM_SCALE = 1;
export const MAX_ZOOM_SCALE = 4;
export const BUTTON_ZOOM_STEP = 0.5;
export const WHEEL_ZOOM_STEP = 0.25;

export function clampZoomScale(scale: number): number {
  const clamped = Math.min(MAX_ZOOM_SCALE, Math.max(MIN_ZOOM_SCALE, scale));
  return Math.round(clamped * 100) / 100;
}

export function stepZoomScale(current: number, delta: number): number {
  return clampZoomScale(current + delta);
}

export interface ZoomPanState {
  scale: number;
  offset: { x: number; y: number };
  isDragging: boolean;
  zoomPercent: number;
  canZoomIn: boolean;
  canZoomOut: boolean;
  zoomIn: () => void;
  zoomOut: () => void;
  resetZoom: () => void;
  handleDoubleClick: () => void;
  handleWheel: (e: React.WheelEvent) => void;
  handlePointerDown: (e: React.PointerEvent) => void;
  handlePointerMove: (e: React.PointerEvent) => void;
  handlePointerUp: (e: React.PointerEvent) => void;
  imageStyle: React.CSSProperties;
  stageCursorClass: string;
}

/**
 * Lightweight zoom & drag-to-pan controller for manga review lightboxes.
 * Automatically resets whenever `resetKey` changes (e.g. turning pages).
 */
export function useImageZoomPan(resetKey: string | number | null | undefined): ZoomPanState {
  const [scale, setScale] = useState(MIN_ZOOM_SCALE);
  const [offset, setOffset] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);

  const dragOriginRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    baseX: number;
    baseY: number;
  } | null>(null);

  const resetZoom = useCallback(() => {
    setScale(MIN_ZOOM_SCALE);
    setOffset({ x: 0, y: 0 });
    setIsDragging(false);
    dragOriginRef.current = null;
  }, []);

  useEffect(() => {
    resetZoom();
  }, [resetKey, resetZoom]);

  const applyScale = useCallback((nextRaw: number) => {
    const next = clampZoomScale(nextRaw);
    setScale(next);
    if (next <= MIN_ZOOM_SCALE) {
      setOffset({ x: 0, y: 0 });
      setIsDragging(false);
      dragOriginRef.current = null;
    }
  }, []);

  const zoomIn = useCallback(() => {
    setScale((prev) => stepZoomScale(prev, BUTTON_ZOOM_STEP));
  }, []);

  const zoomOut = useCallback(() => {
    setScale((prev) => {
      const next = stepZoomScale(prev, -BUTTON_ZOOM_STEP);
      if (next <= MIN_ZOOM_SCALE) {
        setOffset({ x: 0, y: 0 });
        setIsDragging(false);
        dragOriginRef.current = null;
      }
      return next;
    });
  }, []);

  const handleDoubleClick = useCallback(() => {
    setScale((prev) => {
      if (prev > MIN_ZOOM_SCALE) {
        setOffset({ x: 0, y: 0 });
        setIsDragging(false);
        dragOriginRef.current = null;
        return MIN_ZOOM_SCALE;
      }
      setOffset({ x: 0, y: 0 });
      return 2;
    });
  }, []);

  const handleWheel = useCallback(
    (e: React.WheelEvent) => {
      if (e.deltaY === 0) return;
      const delta = e.deltaY < 0 ? WHEEL_ZOOM_STEP : -WHEEL_ZOOM_STEP;
      applyScale(scale + delta);
    },
    [applyScale, scale]
  );

  const handlePointerDown = useCallback(
    (e: React.PointerEvent) => {
      if (scale <= MIN_ZOOM_SCALE || e.button !== 0) return;
      e.preventDefault();
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // Ignore environments without pointer capture support
      }
      dragOriginRef.current = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseX: offset.x,
        baseY: offset.y,
      };
      setIsDragging(true);
    },
    [scale, offset.x, offset.y]
  );

  const handlePointerMove = useCallback((e: React.PointerEvent) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    setOffset({
      x: drag.baseX + (e.clientX - drag.startX),
      y: drag.baseY + (e.clientY - drag.startY),
    });
  }, []);

  const handlePointerUp = useCallback((e: React.PointerEvent) => {
    const drag = dragOriginRef.current;
    if (!drag || drag.pointerId !== e.pointerId) return;
    dragOriginRef.current = null;
    setIsDragging(false);
    try {
      if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore
    }
  }, []);

  const imageStyle: React.CSSProperties =
    scale === MIN_ZOOM_SCALE && offset.x === 0 && offset.y === 0
      ? {}
      : {
          transform: `translate3d(${offset.x}px, ${offset.y}px, 0) scale(${scale})`,
          transformOrigin: "center center",
          transition: isDragging ? "none" : "transform 120ms ease-out",
        };

  const stageCursorClass =
    scale > MIN_ZOOM_SCALE
      ? isDragging
        ? "cursor-grabbing"
        : "cursor-grab"
      : "cursor-zoom-in";

  return {
    scale,
    offset,
    isDragging,
    zoomPercent: Math.round(scale * 100),
    canZoomIn: scale < MAX_ZOOM_SCALE,
    canZoomOut: scale > MIN_ZOOM_SCALE,
    zoomIn,
    zoomOut,
    resetZoom,
    handleDoubleClick,
    handleWheel,
    handlePointerDown,
    handlePointerMove,
    handlePointerUp,
    imageStyle,
    stageCursorClass,
  };
}
