"""Per-page concurrency-safe translation telemetry capture.

Online LLM translators are cached and reused across concurrent page tasks, so
mutating attributes like ``self.token_count_last`` on the translator instance is
not safe for per-page accounting.  Instead, the pipeline binds a fresh
``TranslationUsage`` instance to the current asyncio task via a ``ContextVar``
while executing a page's translation stage.
"""

from __future__ import annotations

import contextlib
import contextvars
from dataclasses import dataclass
from typing import Any, Iterator


@dataclass(slots=True)
class TranslationUsage:
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_tokens: int = 0
    thinking_tokens: int = 0
    requests: int = 0
    retries: int = 0
    splits: int = 0
    text_blocks: int = 0
    source_chars: int = 0
    translator: str | None = None
    model: str | None = None

    def add(
        self,
        *,
        input_tokens: int = 0,
        output_tokens: int = 0,
        cache_read_tokens: int = 0,
        thinking_tokens: int = 0,
        requests: int = 1,
        retries: int = 0,
        splits: int = 0,
        model: str | None = None,
        translator: str | None = None,
    ) -> None:
        in_tok = max(0, int(input_tokens))
        out_tok = max(0, int(output_tokens))
        cache_tok = max(0, min(int(cache_read_tokens), in_tok))
        think_tok = max(0, int(thinking_tokens))
        self.input_tokens += in_tok
        self.output_tokens += out_tok
        self.cache_read_tokens += cache_tok
        self.thinking_tokens += think_tok
        self.requests += max(0, int(requests))
        self.retries += max(0, int(retries))
        self.splits += max(0, int(splits))
        if translator:
            self.translator = str(translator)
        if model:
            self.model = str(model)

    def has_metrics(self) -> bool:
        return bool(
            self.input_tokens
            or self.output_tokens
            or self.cache_read_tokens
            or self.thinking_tokens
            or self.requests
            or self.retries
            or self.splits
            or self.text_blocks
            or self.source_chars
            or self.translator
            or self.model
        )

    def to_api_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "inputTokens": int(self.input_tokens),
            "outputTokens": int(self.output_tokens),
            "cacheReadTokens": int(self.cache_read_tokens),
            "thinkingTokens": int(self.thinking_tokens),
            "requests": int(self.requests),
            "retries": int(self.retries),
            "splits": int(self.splits),
            "textBlocks": int(self.text_blocks),
            "sourceChars": int(self.source_chars),
        }
        if self.translator:
            payload["translator"] = self.translator
        if self.model:
            payload["model"] = self.model
        return payload


_CURRENT_USAGE: contextvars.ContextVar[TranslationUsage | None] = contextvars.ContextVar(
    "manga_translator_current_translation_usage",
    default=None,
)


def current_translation_usage() -> TranslationUsage | None:
    return _CURRENT_USAGE.get()


@contextlib.contextmanager
def capture_translation_usage(target: TranslationUsage | None = None) -> Iterator[TranslationUsage]:
    usage = target if target is not None else TranslationUsage()
    token = _CURRENT_USAGE.set(usage)
    try:
        yield usage
    finally:
        _CURRENT_USAGE.reset(token)


def record_translation_usage(
    *,
    input_tokens: int = 0,
    output_tokens: int = 0,
    cache_read_tokens: int = 0,
    thinking_tokens: int = 0,
    requests: int = 1,
    retries: int = 0,
    splits: int = 0,
    model: str | None = None,
    translator: str | None = None,
) -> None:
    usage = _CURRENT_USAGE.get()
    if usage is None:
        return
    usage.add(
        input_tokens=input_tokens,
        output_tokens=output_tokens,
        cache_read_tokens=cache_read_tokens,
        thinking_tokens=thinking_tokens,
        requests=requests,
        retries=retries,
        splits=splits,
        model=model,
        translator=translator,
    )


def record_translation_retry(count: int = 1) -> None:
    usage = _CURRENT_USAGE.get()
    if usage is not None:
        usage.retries += max(0, int(count))


def record_translation_split(count: int = 1) -> None:
    usage = _CURRENT_USAGE.get()
    if usage is not None:
        usage.splits += max(0, int(count))


def record_openai_usage(
    usage_obj: Any,
    *,
    model: str | None = None,
    translator: str | None = None,
) -> None:
    """Extract normalized token stats from OpenAI / DeepSeek / OpenAI-compatible usage objects."""
    if usage_obj is None:
        record_translation_usage(requests=1, model=model, translator=translator)
        return
    prompt = int(getattr(usage_obj, "prompt_tokens", None) or 0)
    completion = int(getattr(usage_obj, "completion_tokens", None) or 0)
    total = int(getattr(usage_obj, "total_tokens", None) or 0)
    if prompt == 0 and completion == 0 and total > 0:
        prompt = total

    cache_read = int(getattr(usage_obj, "prompt_cache_hit_tokens", None) or 0)
    if cache_read == 0:
        prompt_details = getattr(usage_obj, "prompt_tokens_details", None)
        if prompt_details is not None:
            cache_read = int(getattr(prompt_details, "cached_tokens", None) or 0)

    thinking = 0
    comp_details = getattr(usage_obj, "completion_tokens_details", None)
    if comp_details is not None:
        thinking = int(getattr(comp_details, "reasoning_tokens", None) or 0)

    record_translation_usage(
        input_tokens=prompt,
        output_tokens=completion,
        cache_read_tokens=cache_read,
        thinking_tokens=thinking,
        requests=1,
        model=model,
        translator=translator,
    )


def record_gemini_usage(
    usage_metadata: Any,
    *,
    model: str | None = None,
    translator: str = "gemini",
) -> None:
    """Extract normalized token stats from google-genai ``usage_metadata``."""
    if usage_metadata is None:
        record_translation_usage(requests=1, model=model, translator=translator)
        return
    prompt = int(getattr(usage_metadata, "prompt_token_count", None) or 0)
    candidates = int(getattr(usage_metadata, "candidates_token_count", None) or 0)
    thinking = int(getattr(usage_metadata, "thoughts_token_count", None) or 0)
    cache_read = int(getattr(usage_metadata, "cached_content_token_count", None) or 0)
    total = int(getattr(usage_metadata, "total_token_count", None) or 0)
    output = candidates + thinking if (candidates > 0 or thinking > 0) else max(0, total - prompt)
    record_translation_usage(
        input_tokens=prompt,
        output_tokens=output,
        cache_read_tokens=cache_read,
        thinking_tokens=thinking,
        requests=1,
        model=model,
        translator=translator,
    )
