"""Local Antigravity CLI (`agy`) translator adapter.

Delegates process lifecycle, minimal custom-agent sandboxing, and stream-json
session pooling to `antigravity_runtime`, while reusing `CommonGPTTranslator`
for chunking, retries, and batch splitting.
"""

from __future__ import annotations

import asyncio
import json
import re
from typing import List

from .antigravity_runtime import (
    AntigravityAuthError,
    AntigravityCliUnavailableError,
    AntigravityRateLimitError,
    AntigravityWorkerPool,
    get_antigravity_pool,
)
from .usage import record_translation_retry, record_translation_split, record_translation_usage
from .common import InvalidServerResponse, VALID_LANGUAGES
from .common_gpt import CommonGPTTranslator, _CommonGPTTranslator_JSON
from .keys import ANTIGRAVITY_MODEL

_FENCED_JSON_RE = re.compile(r"```(?:json)?\s*([\s\S]*?)```", re.IGNORECASE)


def extract_json_object(raw_text: str) -> str:
    """Extract a JSON object payload from raw or markdown-fenced model output."""
    text = (raw_text or "").strip()
    if not text:
        raise InvalidServerResponse("Antigravity CLI returned empty translation content")

    fenced = _FENCED_JSON_RE.search(text)
    if fenced:
        candidate = fenced.group(1).strip()
        if candidate.startswith("{") and candidate.endswith("}"):
            return candidate

    if text.startswith("{") and text.endswith("}"):
        return text

    start = text.find("{")
    end = text.rfind("}")
    if start != -1 and end > start:
        return text[start : end + 1]

    raise ValueError("Antigravity CLI response did not contain a JSON object")


def parse_translation_json(raw_text: str, queries: List[str]) -> List[str]:
    """Parse and strictly validate a `TextList` JSON response."""
    payload = extract_json_object(raw_text)
    data = json.loads(payload)
    if not isinstance(data, dict) or "TextList" not in data:
        raise ValueError("Invalid JSON structure: missing 'TextList' key")
    items = data["TextList"]
    if not isinstance(items, list) or not items:
        raise ValueError("Invalid JSON structure: 'TextList' must be a non-empty list")

    expected_count = len(queries)
    ids = []
    for item in items:
        if not isinstance(item, dict) or "ID" not in item or "text" not in item:
            raise ValueError("Invalid translation item: missing 'ID' or 'text'")
        ids.append(int(item["ID"]))

    range_offset = min(ids)
    expected_max = range_offset + expected_count - 1
    translations: list[str | None] = [None] * expected_count

    for item in items:
        id_num = int(item["ID"])
        if id_num < range_offset or id_num > expected_max:
            raise ValueError(f"ID {id_num} out of range (expected {range_offset}..{expected_max})")
        translated = str(item["text"]).strip()
        if not translated:
            raise ValueError(f"Empty translation returned for ID {id_num}")
        translations[id_num - range_offset] = translated

    if any(value is None for value in translations):
        missing = [idx for idx, value in enumerate(translations) if value is None]
        raise ValueError(f"Incomplete translation response: missing indices {missing}")

    return [value or "" for value in translations]


class AntigravityTranslator(CommonGPTTranslator):
    _INVALID_REPEAT_COUNT = 0
    _MAX_REQUESTS_PER_MINUTE = 9999
    _TIMEOUT = 90
    _RETRY_ATTEMPTS = 2
    _MAX_TOKENS = 8192
    _MAX_TOKENS_IN = _MAX_TOKENS // 2

    def __init__(self, *, pool: AntigravityWorkerPool | None = None):
        self.model = (ANTIGRAVITY_MODEL or "gemini-helium-low").strip()
        super().__init__(config_key="antigravity." + self.model)
        self._json_mode = _CommonGPTTranslator_JSON(self)
        self._pool_override = pool
        self.token_count = 0
        self.token_count_last = 0
        self.config = None

    def _pool(self) -> AntigravityWorkerPool:
        return self._pool_override if self._pool_override is not None else get_antigravity_pool()

    def parse_args(self, args):
        super().parse_args(args)
        req_model = getattr(args, "model", None)
        if req_model and str(req_model).strip():
            self.model = str(req_model).strip()
        elif not getattr(self, "model", None):
            self.model = (ANTIGRAVITY_MODEL or "gemini-helium-low").strip()

    def count_tokens(self, text: str) -> int:
        # Conservative UTF-8 byte estimate; avoids heavy tokenizer downloads.
        return len(text.encode("utf-8"))

    def _build_system_prompt(self, to_lang: str) -> str:
        target_name = VALID_LANGUAGES.get(to_lang, to_lang)
        lines = [
            "You are a professional manga translator.",
            f"Translate every item in the user's JSON `TextList` into natural, idiomatic {target_name}.",
            "Rules:",
            "- Preserve character voice, emotion, and dialogue conciseness suitable for manga speech bubbles.",
            "- Keep every `ID` aligned 1-to-1 with the input. Never merge, skip, reorder, or leave any item empty.",
            '- Output ONLY valid JSON in the exact shape: {"TextList":[{"ID":0,"text":"..."}]}.',
            "- Do not add commentary, notes, or explanations.",
        ]
        custom = getattr(self, "_custom_system_prompt", None)
        if custom:
            lines.append("")
            lines.append("Additional user instructions:")
            lines.append(custom)
        return "\n".join(lines)

    async def unload(self, device: str | None = None):
        pool = self._pool_override
        if pool is not None:
            await pool.close_key(self.model)
            return
        try:
            await get_antigravity_pool().close_key(self.model)
        except RuntimeError:
            # No running event loop
            pass

    async def _translate(self, from_lang: str, to_lang: str, queries: List[str]) -> List[str]:
        if not queries:
            return []

        translations = [""] * len(queries)
        system_prompt = self._build_system_prompt(to_lang)
        max_split_attempts = 4

        async def translate_batch(batch_queries: List[str], batch_indices: List[int], split_level: int = 0) -> bool:
            chunks = list(self._json_mode._assemble_prompts(from_lang, to_lang, batch_queries))
            if len(chunks) > 1:
                offset = 0
                for _, chunk_size in chunks:
                    sub_queries = batch_queries[offset : offset + chunk_size]
                    sub_indices = batch_indices[offset : offset + chunk_size]
                    offset += chunk_size
                    if not await translate_batch(sub_queries, sub_indices, split_level):
                        return False
                return True

            prompt_json, _ = chunks[0]
            last_error: Exception | None = None

            for attempt in range(self._RETRY_ATTEMPTS):
                if attempt > 0:
                    record_translation_retry()
                try:
                    result, parsed = await self._pool().run_turn(
                        model=self.model,
                        system_prompt=system_prompt,
                        prompt=prompt_json,
                        timeout=float(self._TIMEOUT),
                        validator=lambda raw: parse_translation_json(raw, batch_queries),
                    )
                    turn_out = result.turn_output_tokens or result.output_tokens
                    turn_cache = result.turn_cache_read_tokens if result.turn_cache_read_tokens or result.turn_output_tokens else result.cache_read_tokens
                    turn_thinking = result.turn_thinking_tokens
                    self.token_count_last = result.turn_input_tokens + turn_out
                    self.token_count += self.token_count_last
                    record_translation_usage(
                        input_tokens=result.turn_input_tokens,
                        output_tokens=turn_out,
                        cache_read_tokens=turn_cache,
                        thinking_tokens=turn_thinking,
                        requests=1,
                        model=self.model,
                        translator="antigravity",
                    )
                    for idx, translated in zip(batch_indices, parsed):
                        translations[idx] = translated
                    return True
                except (AntigravityCliUnavailableError, AntigravityAuthError, AntigravityRateLimitError):
                    # Fatal environment/auth issues or rate-limits must propagate
                    # immediately so the pipeline's AdaptiveLimiter / UI reacts.
                    raise
                except asyncio.CancelledError:
                    raise
                except Exception as exc:
                    last_error = exc
                    self.logger.warning(
                        "Antigravity translation attempt %d/%d failed: %s",
                        attempt + 1,
                        self._RETRY_ATTEMPTS,
                        exc,
                    )
                    if attempt + 1 < self._RETRY_ATTEMPTS:
                        await asyncio.sleep(0.5)

            if split_level < max_split_attempts and len(batch_queries) > 1:
                record_translation_split()
                mid = len(batch_queries) // 2
                left_ok = await translate_batch(batch_queries[:mid], batch_indices[:mid], split_level + 1)
                right_ok = await translate_batch(batch_queries[mid:], batch_indices[mid:], split_level + 1)
                return left_ok and right_ok

            if last_error is not None:
                raise last_error
            return False

        await translate_batch(queries, list(range(len(queries))))
        return translations
