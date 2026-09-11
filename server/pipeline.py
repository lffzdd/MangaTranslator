from __future__ import annotations

import asyncio
import io
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

from server.credentials import Credential


ProgressHook = Callable[[str, float | None], Awaitable[None]]


PHASES = (
    "preprocessing", "detection", "ocr", "text_merge", "translation",
    "mask", "inpainting", "rendering",
)

_CORE_PHASE_MAP = {
    "running_pre_translation_hooks": "preprocessing",
    "colorizing": "preprocessing",
    "upscaling": "preprocessing",
    "detection": "detection",
    "ocr": "ocr",
    "textline_merge": "text_merge",
    "translating": "translation",
    "after-translating": "translation",
    "mask-generation": "mask",
    "inpainting": "inpainting",
    "rendering": "rendering",
    "finished": "rendering",
}


@dataclass(frozen=True, slots=True)
class JobConfig:
    payload: dict[str, Any]
    credential_handle: str | None

    def materialize(self, credential: Credential | None) -> dict[str, Any]:
        # The persisted payload never contains a credential. A short-lived copy
        # is made for the core translator and discarded with the job.
        payload = dict(self.payload)
        translator = dict(payload.get("translator") or {})
        translator.pop("api_key", None)
        translator["credential_handle"] = self.credential_handle
        if credential is not None:
            translator["api_key"] = credential.secret
        payload["translator"] = translator
        return payload


class PipelineRunner:
    """One explicit stage-aware adapter around the existing translation core."""

    def __init__(self, model_dir: Path, device_mode: str = "auto") -> None:
        self.model_dir = model_dir
        self.device_mode = device_mode

    async def translate(
        self,
        source: bytes,
        config: JobConfig,
        credential: Credential | None,
        progress: ProgressHook,
        cancellation: asyncio.Event,
        resume_gate: asyncio.Event,
    ) -> bytes:
        # Heavy ML imports remain lazy so startup, migrations, and tests do not
        # load torch or allocate device memory.
        from PIL import Image
        from manga_translator import Config, MangaTranslator, TranslationInterrupt

        await progress("preprocessing", 0.0)
        core_config = Config.model_validate(config.materialize(credential))
        params: dict[str, Any] = {"model_dir": str(self.model_dir)}
        if self.device_mode in {"gpu", "limited"}:
            params["use_gpu"] = True
        if self.device_mode == "limited":
            params["use_gpu_limited"] = True
        translator = MangaTranslator(params)

        async def hook(state: str, finished: bool) -> None:
            if cancellation.is_set():
                raise TranslationInterrupt("translation canceled")
            await resume_gate.wait()
            phase = _CORE_PHASE_MAP.get(state.split(":", 1)[0])
            if phase:
                index = PHASES.index(phase)
                await progress(phase, 1.0 if finished else index / len(PHASES))

        translator.add_progress_hook(hook)
        image = await asyncio.to_thread(lambda: Image.open(io.BytesIO(source)).copy())
        context = await translator.translate(image, core_config)
        if cancellation.is_set():
            raise asyncio.CancelledError
        if context.result is None:
            raise RuntimeError("translation pipeline returned no image")
        output = io.BytesIO()
        await asyncio.to_thread(context.result.save, output, "PNG")
        return output.getvalue()
