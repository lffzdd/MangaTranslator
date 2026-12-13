"""Editable text regions of a finished page.

When the pipeline renders a page it also keeps what it needs to render that
page again without re-running detection, OCR, translation or inpainting: the
text regions as they were handed to the renderer, the inpainted base image, and
the render configuration. A user can then change a region's translation or
layout and re-render only that page.

The region document is plain JSON so the desktop UI can read and patch it.
Coordinates are in canvas space (the image the renderer drew on, which is the
upscaled image when upscaling is on); ``output`` gives the size of the final
result so the UI can scale boxes onto the result image.
"""
from __future__ import annotations

import copy
import io
from enum import Enum
from typing import Any

DOCUMENT_VERSION = 1
DIRECTIONS = ("auto", "h", "v", "hr", "vr")
ALIGNMENTS = ("auto", "left", "center", "right")
MAX_TRANSLATION_LENGTH = 4000
MAX_FONT_SIZE = 1000

# Config.render switches that the core applies to every region inside
# _run_text_rendering. Their effect is already baked into the saved regions,
# so a re-render must turn them off or they would override a user's edit.
_RENDER_OVERRIDES_OFF = {
    "direction": "auto",
    "alignment": "auto",
    "uppercase": False,
    "lowercase": False,
    "font_color": None,
}


class RegionError(ValueError):
    """A region edit that cannot be applied."""


class RevisionConflict(RegionError):
    """The document changed since the caller read it."""


def _plain(value: Any) -> Any:
    if isinstance(value, Enum):
        return value.value
    if hasattr(value, "tolist"):
        return value.tolist()
    if isinstance(value, (list, tuple)):
        return [_plain(item) for item in value]
    return value


def _region_to_dict(index: int, region: Any) -> dict[str, Any]:
    lines = _plain(region.lines)
    xs = [point[0] for line in lines for point in line]
    ys = [point[1] for line in lines for point in line]
    bbox = [min(xs), min(ys), max(xs) - min(xs), max(ys) - min(ys)] if xs else [0, 0, 0, 0]
    texts = [str(text) for text in (region.texts or [region.text or ""])]
    direction = _plain(getattr(region, "_direction", "auto")) or "auto"
    alignment = _plain(getattr(region, "_alignment", "auto")) or "auto"
    translation = region.translation or ""
    return {
        "id": f"r{index}",
        "lines": lines,
        "bbox": bbox,
        "sourceText": region.text or "",
        "texts": texts,
        "translation": translation,
        "machineTranslation": translation,
        "edited": False,
        "fontSize": int(region.font_size),
        "direction": direction if direction in DIRECTIONS else "auto",
        "alignment": alignment if alignment in ALIGNMENTS else "auto",
        "angle": float(region.angle or 0),
        "fgColor": _plain(region.fg_colors),
        "bgColor": _plain(region.bg_colors),
        "language": region.language,
        "sourceLang": getattr(region, "_source_lang", "") or "",
        "targetLang": region.target_lang or "",
        "lineSpacing": float(region.line_spacing),
        "letterSpacing": float(region.letter_spacing),
        "fontFamily": region.font_family or "",
        "bold": bool(region.bold),
        "italic": bool(region.italic),
        "underline": bool(region.underline),
        "fontWeight": region.font_weight,
        "defaultStrokeWidth": float(region.default_stroke_width),
        "opacity": float(region.opacity),
        "adjustBgColor": bool(getattr(region, "adjust_bg_color", True)),
        "prob": float(region.prob),
    }


def build_document(
    text_regions: list[Any] | None,
    render_config: dict[str, Any],
    canvas_size: tuple[int, int] | None,
    output_size: tuple[int, int],
) -> dict[str, Any]:
    """Describe a rendered page's regions. ``canvas_size`` is None for a page
    that finished early (no text found), which has no base image to draw on."""
    return {
        "version": DOCUMENT_VERSION,
        "revision": 0,
        "renderedRevision": 0,
        "canvas": {"width": canvas_size[0], "height": canvas_size[1]} if canvas_size else None,
        "output": {"width": output_size[0], "height": output_size[1]},
        "render": render_config,
        "regions": [_region_to_dict(index, region) for index, region in enumerate(text_regions or [])],
    }


def public_view(document: dict[str, Any], *, has_base: bool) -> dict[str, Any]:
    """The document as the API returns it: no render config, plus derived flags."""
    view = {key: value for key, value in document.items() if key != "render"}
    view["editable"] = has_base and document.get("canvas") is not None
    view["needsRender"] = document.get("revision", 0) != document.get("renderedRevision", 0)
    return view


def apply_patch(document: dict[str, Any], region_id: str, patch: dict[str, Any], revision: int | None = None) -> dict[str, Any]:
    """Return a new document with one region changed. Raises KeyError for an
    unknown region, RevisionConflict for a stale revision, RegionError for an
    invalid value."""
    current = int(document.get("revision", 0))
    if revision is not None and revision != current:
        raise RevisionConflict(f"page regions are at revision {current}, not {revision}")
    updated = copy.deepcopy(document)
    region = next((item for item in updated["regions"] if item["id"] == region_id), None)
    if region is None:
        raise KeyError(region_id)
    if "translation" in patch and patch["translation"] is not None:
        text = str(patch["translation"])
        if len(text) > MAX_TRANSLATION_LENGTH:
            raise RegionError(f"translation is longer than {MAX_TRANSLATION_LENGTH} characters")
        region["translation"] = text
    if "fontSize" in patch and patch["fontSize"] is not None:
        size = int(patch["fontSize"])
        if size != -1 and not 1 <= size <= MAX_FONT_SIZE:
            raise RegionError(f"fontSize must be -1 (automatic) or between 1 and {MAX_FONT_SIZE}")
        region["fontSize"] = size
    if "direction" in patch and patch["direction"] is not None:
        if patch["direction"] not in DIRECTIONS:
            raise RegionError(f"direction must be one of {', '.join(DIRECTIONS)}")
        region["direction"] = patch["direction"]
    if "alignment" in patch and patch["alignment"] is not None:
        if patch["alignment"] not in ALIGNMENTS:
            raise RegionError(f"alignment must be one of {', '.join(ALIGNMENTS)}")
        region["alignment"] = patch["alignment"]
    region["edited"] = True
    updated["revision"] = current + 1
    return updated


def to_text_blocks(document: dict[str, Any]) -> list[Any]:
    """Rebuild the core's TextBlock objects from a region document."""
    from manga_translator.utils.textblock import TextBlock

    blocks = []
    for region in document["regions"]:
        block = TextBlock(
            lines=region["lines"],
            texts=region["texts"] or [region["sourceText"]],
            language=region["language"],
            font_size=region["fontSize"],
            angle=region["angle"],
            translation=region["translation"],
            fg_color=tuple(region["fgColor"]),
            bg_color=tuple(region["bgColor"]),
            line_spacing=region["lineSpacing"],
            letter_spacing=region["letterSpacing"],
            font_family=region["fontFamily"],
            bold=region["bold"],
            underline=region["underline"],
            italic=region["italic"],
            direction=region["direction"],
            alignment=region["alignment"],
            source_lang=region["sourceLang"],
            target_lang=region["targetLang"],
            default_stroke_width=region["defaultStrokeWidth"],
            font_weight=region["fontWeight"],
            opacity=region["opacity"],
            prob=region["prob"],
        )
        block.adjust_bg_color = region["adjustBgColor"]
        blocks.append(block)
    return blocks


def rerender_config(document: dict[str, Any]) -> dict[str, Any]:
    """The core config for a render-only pass: the page's own render settings
    with the per-region overrides switched off (they are baked into regions)."""
    render = dict(document.get("render") or {})
    render.update(_RENDER_OVERRIDES_OFF)
    return {"render": render}


def encode_base(image_rgb: Any, alpha: Any = None) -> bytes:
    """PNG of the inpainted canvas, with the page's alpha channel if it has one."""
    from PIL import Image

    base = Image.fromarray(image_rgb.astype("uint8"), mode="RGB")
    if alpha is not None:
        if alpha.size != base.size:
            alpha = alpha.resize(base.size, Image.Resampling.BILINEAR)
        base.putalpha(alpha)
    output = io.BytesIO()
    base.save(output, "PNG")
    return output.getvalue()


def decode_base(data: bytes) -> tuple[Any, Any]:
    """Inverse of encode_base: (RGB array, alpha image or None)."""
    import numpy as np
    from PIL import Image

    with Image.open(io.BytesIO(data)) as opened:
        opened.load()
        if opened.mode == "RGBA":
            alpha = opened.getchannel("A")
            return np.array(opened.convert("RGB")), alpha
        return np.array(opened.convert("RGB")), None
