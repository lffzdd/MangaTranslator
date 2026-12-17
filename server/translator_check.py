"""Check that a translation service answers with the settings a job would use.

The check builds the translator exactly as a job does (same config, same
credential handle), translates one short sentence and reports how long it
took. Offline translators are not checked: they need no key, and loading
their weights only to translate a sentence would take minutes.
"""
from __future__ import annotations

import asyncio
import time
from typing import Any

from server.credentials import CredentialHandleError, CredentialVault
from server.pipeline_types import JobConfig

SAMPLE_TEXT = "こんにちは、はじめまして。"
TIMEOUT_SECONDS = 45


class TranslatorCheckError(ValueError):
    """The request cannot be checked at all (bad config, offline translator)."""


def _translator_key(config: dict[str, Any]) -> str:
    translator = config.get("translator") or {}
    key = str(translator.get("translator") or "").strip()
    if not key:
        raise TranslatorCheckError("config has no translator")
    return key


async def check_translator(
    config: dict[str, Any],
    credential_handle: str | None,
    vault: CredentialVault,
    text: str = SAMPLE_TEXT,
) -> dict[str, Any]:
    from manga_translator import Config
    from manga_translator.translators import OFFLINE_TRANSLATORS, dispatch
    from manga_translator.config import Translator

    key = _translator_key(config)
    try:
        translator = Translator(key)
    except ValueError as error:
        raise TranslatorCheckError(f"unknown translator '{key}'") from error
    if translator in OFFLINE_TRANSLATORS or translator == Translator.none:
        raise TranslatorCheckError("offline translators need no connection check")

    try:
        credential = vault.resolve(credential_handle, key)
    except CredentialHandleError as error:
        return {"ok": False, "translator": key, "error": vault.diagnostic(error), "latencyMs": None, "sample": None}

    payload = JobConfig(config, credential_handle).materialize(credential)
    try:
        core = Config.model_validate(payload)
    except Exception as error:  # pydantic validation
        raise TranslatorCheckError(f"invalid config: {vault.diagnostic(error)}") from error

    started = time.perf_counter()
    try:
        result = await asyncio.wait_for(
            dispatch(core.translator.translator_gen, [text], core.translator),
            timeout=TIMEOUT_SECONDS,
        )
    except asyncio.TimeoutError:
        return {
            "ok": False,
            "translator": key,
            "error": f"翻译服务 {TIMEOUT_SECONDS} 秒内没有响应",
            "latencyMs": None,
            "sample": None,
        }
    except Exception as error:  # the provider's own error, shown to the user
        return {"ok": False, "translator": key, "error": vault.diagnostic(error), "latencyMs": None, "sample": None}
    latency = round((time.perf_counter() - started) * 1000)
    translated = (result or [""])[0] if isinstance(result, list) else str(result or "")
    if not str(translated).strip():
        return {"ok": False, "translator": key, "error": "翻译服务返回了空结果", "latencyMs": latency, "sample": None}
    return {
        "ok": True,
        "translator": key,
        "error": None,
        "latencyMs": latency,
        "sample": {"source": text, "translation": str(translated)},
    }
