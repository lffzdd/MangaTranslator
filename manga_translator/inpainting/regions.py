"""Inpaint text region by region instead of the whole page at once.

Shrinking a whole page to the model's size blurs every repair and costs memory
for the whole page, though most text sits on a plain speech bubble. Here each
patch of text is looked at on its own:

* on a plain background (the ring of pixels around it is one colour, as in a
  white bubble) it is filled with that colour, with no model at all;
* anywhere else a crop around it, with margin for context, goes to the model at
  the page's own resolution (shrunk only past ``inpainting_size``) and only the
  masked pixels are pasted back.

The image processing is plain numpy/OpenCV so it can be tested without a model.
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Awaitable, Callable

import cv2
import numpy as np

#: Text strokes this close (as a share of the page's long side) are one patch.
MERGE_SHARE = 0.006
#: Ring of background examined around a patch: from INNER to OUTER pixels out.
RING_INNER = 3
RING_OUTER = 9
#: A ring is plain when this share of it is within TOLERANCE of its median colour.
PLAIN_SHARE = 0.97
TOLERANCE = 18
MIN_RING_PIXELS = 24
#: Context kept around a patch sent to the model, in pixels.
CROP_MARGIN = 192
#: Crop sides are rounded up to a multiple of this: on Apple GPUs every new
#: input shape compiles its own kernels, so a few sizes are reused instead.
CROP_STEP = 64

Model = Callable[[np.ndarray, np.ndarray], Awaitable[np.ndarray]]


@dataclass
class Patch:
    mask: np.ndarray  # bool, page-sized: this patch's own text pixels
    box: tuple[int, int, int, int]  # x0, y0, x1, y1 (exclusive)


@dataclass
class Plan:
    fills: list[tuple[Patch, np.ndarray]]  # patch and its background colour
    crops: list[tuple[int, int, int, int]]  # boxes for the model, non-overlapping


def find_patches(mask: np.ndarray) -> list[Patch]:
    """Group the mask's text pixels into patches, one per cluster of strokes."""
    text = mask > 127
    if not text.any():
        return []
    height, width = text.shape
    reach = max(3, round(MERGE_SHARE * max(height, width)))
    kernel = cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * reach + 1, 2 * reach + 1))
    grouped = cv2.dilate(text.astype(np.uint8), kernel)
    count, labels, stats, _ = cv2.connectedComponentsWithStats(grouped, connectivity=8)
    patches = []
    for label in range(1, count):
        x, y, w, h, _area = stats[label]
        own = (labels == label) & text
        if own.any():
            patches.append(Patch(own, (int(x), int(y), int(x + w), int(y + h))))
    return patches


def plain_colour(image: np.ndarray, patch: Patch, all_text: np.ndarray) -> np.ndarray | None:
    """The background colour around a patch, or None when it is not one colour."""
    x0, y0, x1, y1 = patch.box
    height, width = all_text.shape
    pad = RING_OUTER + 1
    sx0, sy0, sx1, sy1 = max(0, x0 - pad), max(0, y0 - pad), min(width, x1 + pad), min(height, y1 + pad)
    own = patch.mask[sy0:sy1, sx0:sx1].astype(np.uint8)

    def grow(r: int) -> np.ndarray:
        return cv2.dilate(own, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1))) > 0

    ring = grow(RING_OUTER) & ~grow(RING_INNER) & ~all_text[sy0:sy1, sx0:sx1]
    pixels = image[sy0:sy1, sx0:sx1][ring]
    if len(pixels) < MIN_RING_PIXELS:
        return None
    median = np.median(pixels, axis=0)
    close = np.abs(pixels.astype(np.int16) - median.astype(np.int16)).max(axis=1) <= TOLERANCE
    if close.mean() < PLAIN_SHARE:
        return None
    return median.astype(image.dtype)


def merge_boxes(boxes: list[tuple[int, int, int, int]]) -> list[tuple[int, int, int, int]]:
    """Join overlapping boxes until none overlap."""
    merged = list(boxes)
    changed = True
    while changed:
        changed = False
        out: list[tuple[int, int, int, int]] = []
        for box in merged:
            for i, other in enumerate(out):
                if box[0] < other[2] and other[0] < box[2] and box[1] < other[3] and other[1] < box[3]:
                    out[i] = (min(box[0], other[0]), min(box[1], other[1]), max(box[2], other[2]), max(box[3], other[3]))
                    changed = True
                    break
            else:
                out.append(box)
        merged = out
    return merged


def round_box(box: tuple[int, int, int, int], width: int, height: int) -> tuple[int, int, int, int]:
    """Grow a box to sides that are multiples of CROP_STEP, staying on the page."""
    x0, y0, x1, y1 = box

    def side(lo: int, hi: int, limit: int) -> tuple[int, int]:
        want = min(limit, -(-(hi - lo) // CROP_STEP) * CROP_STEP)
        lo = max(0, min(lo, limit - want))
        return lo, lo + want

    x0, x1 = side(x0, x1, width)
    y0, y1 = side(y0, y1, height)
    return x0, y0, x1, y1


def plan(image: np.ndarray, mask: np.ndarray) -> Plan:
    """Decide, patch by patch, what is filled and which crops go to the model."""
    all_text = mask > 127
    height, width = all_text.shape
    fills: list[tuple[Patch, np.ndarray]] = []
    boxes: list[tuple[int, int, int, int]] = []
    for patch in find_patches(mask):
        colour = plain_colour(image, patch, all_text)
        if colour is not None:
            fills.append((patch, colour))
            continue
        x0, y0, x1, y1 = patch.box
        boxes.append((max(0, x0 - CROP_MARGIN), max(0, y0 - CROP_MARGIN), min(width, x1 + CROP_MARGIN), min(height, y1 + CROP_MARGIN)))
    # Rounding can make neighbours overlap again: merge, round, until stable.
    crops = merge_boxes(boxes)
    while True:
        rounded = merge_boxes([round_box(box, width, height) for box in crops])
        if rounded == crops:
            return Plan(fills, crops)
        crops = rounded


async def inpaint_by_regions(image: np.ndarray, mask: np.ndarray, model: Model, plan_: Plan | None = None) -> np.ndarray:
    """Fill plain patches, send the rest to `model` crop by crop; untouched pixels stay as they were.

    `model(crop, crop_mask)` returns the crop inpainted, the same size.
    """
    plan_ = plan_ if plan_ is not None else plan(image, mask)
    out = image.copy()
    all_text = mask > 127
    for patch, colour in plan_.fills:
        out[patch.mask] = colour
    for x0, y0, x1, y1 in plan_.crops:
        crop_mask = np.where(all_text[y0:y1, x0:x1], 255, 0).astype(np.uint8)
        # Patches filled above are inside the mask too; the model sees them filled.
        repaired = await model(out[y0:y1, x0:x1].copy(), crop_mask)
        inside = crop_mask > 127
        out[y0:y1, x0:x1][inside] = repaired[inside]
    return out
