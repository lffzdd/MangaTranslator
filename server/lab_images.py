"""Encode optional lab artifacts without depending on scheduling or job state."""

import json
from typing import Any


def _encode_mask(mask: Any) -> bytes | None:
    import cv2
    import numpy as np

    array = np.asarray(mask)
    if array.ndim == 3:
        array = array[..., 0]
    ok, encoded = cv2.imencode(".png", np.where(array > 0, 255, 0).astype(np.uint8))
    return encoded.tobytes() if ok else None


def _encode_gray(image: Any) -> bytes | None:
    import cv2
    import numpy as np

    ok, encoded = cv2.imencode(".png", np.asarray(image, dtype=np.uint8))
    return encoded.tobytes() if ok else None


def _detection_steps(trace: Any, image: Any, detector: Any) -> dict[str, bytes]:
    """The lab's view of detection: the probability map (grey PNG, white =
    surely text) and every candidate region with why it was kept or dropped."""
    height, width = image.shape[:2]
    probability = trace["probability"][:height, :width]
    document = {
        "width": width,
        "height": height,
        "textThreshold": detector.text_threshold,
        "boxThreshold": detector.box_threshold,
        "unclipRatio": detector.unclip_ratio,
        "candidates": trace["candidates"],
    }
    steps = {"candidates": json.dumps(document, separators=(",", ":")).encode()}
    encoded = _encode_gray(probability)
    if encoded is not None:
        steps["db"] = encoded
    return steps


def _text_map(mask_raw: Any, image: Any) -> bytes | None:
    """The detector's text pixels as it saw them, at the page's size: how sure
    it is that each pixel belongs to a character (white = sure)."""
    import cv2
    import numpy as np

    height, width = image.shape[:2]
    array = np.asarray(mask_raw)
    if array.ndim == 3:
        array = array[..., 0]
    if array.dtype != np.uint8:
        array = np.clip(array * (255 if array.max() <= 1 else 1), 0, 255).astype(
            np.uint8
        )
    return _encode_gray(
        cv2.resize(array, (width, height), interpolation=cv2.INTER_LINEAR)
    )


def _encode_rgb(image: Any) -> bytes | None:
    import cv2
    import numpy as np

    ok, encoded = cv2.imencode(
        ".png", cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR)
    )
    return encoded.tobytes() if ok else None
