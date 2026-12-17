"""Ordered literal replacements for OCR and translation, plus optional regex filters."""

import logging
from pathlib import Path
import regex as re
from typing import Any

from .utils import BASE_PATH

logger = logging.getLogger(__name__)
Dictionary = list[tuple[str, str]]


def load_dictionary(source: Any) -> Dictionary:
    """Read desktop entries or legacy text files. An empty destination deletes a match."""
    rules: Dictionary = []
    if not source:
        return rules

    if isinstance(source, list):
        for item in source:
            if isinstance(item, dict):
                src = item.get("src") or item.get("from") or ""
                dst = item.get("dst", item.get("to", ""))
            elif isinstance(item, (tuple, list)) and len(item) >= 2:
                src, dst = item[:2]
            else:
                continue
            if src:
                rules.append((str(src), "" if dst is None else str(dst)))
        return rules

    path = Path(str(source))
    if not path.is_absolute() and not path.exists():
        path = Path(BASE_PATH) / path
    if not path.is_file():
        return rules

    with path.open(encoding="utf-8-sig") as file:
        for number, line in enumerate(file, 1):
            line = line.partition("#")[0].partition("//")[0].strip()
            if not line:
                continue
            parts = (
                [part.strip() for part in line.split("|", 1)]
                if "|" in line
                else line.split()
            )
            if not parts[0] or len(parts) > 2:
                logger.warning("Invalid dictionary entry at line %d", number)
                continue
            rules.append((parts[0], parts[1] if len(parts) == 2 else ""))
    return rules


def apply_dictionary(text: str, dictionary: Dictionary) -> str:
    if not text:
        return text
    for source, target in dictionary:
        text = text.replace(source, target)
    return text


def matches_filter_text(filter_pat: str | re.Pattern | None, text: str) -> bool:
    if not filter_pat or not text:
        return False
    try:
        if hasattr(filter_pat, "search"):
            return bool(filter_pat.search(text))
        return bool(re.search(filter_pat, text))
    except (TypeError, re.error):
        return False
