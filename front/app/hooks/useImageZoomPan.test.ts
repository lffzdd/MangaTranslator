import { describe, expect, it } from "vitest";
import {
  BUTTON_ZOOM_STEP,
  MAX_ZOOM_SCALE,
  MIN_ZOOM_SCALE,
  WHEEL_ZOOM_STEP,
  clampZoomScale,
  stepZoomScale,
} from "./useImageZoomPan";

describe("useImageZoomPan zoom math", () => {
  it("clamps zoom scale within [MIN_ZOOM_SCALE, MAX_ZOOM_SCALE]", () => {
    expect(clampZoomScale(0.25)).toBe(MIN_ZOOM_SCALE);
    expect(clampZoomScale(-3)).toBe(MIN_ZOOM_SCALE);
    expect(clampZoomScale(1)).toBe(1);
    expect(clampZoomScale(2.5)).toBe(2.5);
    expect(clampZoomScale(9.9)).toBe(MAX_ZOOM_SCALE);
  });

  it("steps cleanly without floating point drift", () => {
    let scale = MIN_ZOOM_SCALE;
    scale = stepZoomScale(scale, WHEEL_ZOOM_STEP);
    expect(scale).toBe(1.25);
    scale = stepZoomScale(scale, BUTTON_ZOOM_STEP);
    expect(scale).toBe(1.75);
    scale = stepZoomScale(scale, -BUTTON_ZOOM_STEP);
    expect(scale).toBe(1.25);
    scale = stepZoomScale(scale, -BUTTON_ZOOM_STEP);
    expect(scale).toBe(MIN_ZOOM_SCALE);
  });
});
