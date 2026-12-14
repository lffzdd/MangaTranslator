"""The explicit stage contract between the desktop engine and the translation core.

`server/pipeline.py` depends only on this facade. Every method is one named,
stable operation, so the core can change internally without the engine reaching
into its private members. Imports stay under TYPE_CHECKING because importing
the core pulls in torch.
"""
from __future__ import annotations

import time
from typing import TYPE_CHECKING, Any, Awaitable, Callable, Sequence

if TYPE_CHECKING:  # pragma: no cover - typing only
    from manga_translator import MangaTranslator
    from manga_translator.config import Config
    from manga_translator.utils import Context


class StageApi:
    """A thin, explicit facade over exactly one MangaTranslator instance."""

    def __init__(self, core: MangaTranslator) -> None:
        self._core = core

    # --- shared read-only state ------------------------------------------

    @property
    def device(self) -> str:
        return self._core.device

    @property
    def using_gpu(self) -> bool:
        return self._core.using_gpu

    @property
    def pre_dict(self) -> Any:
        return self._core.pre_dict

    @property
    def model_usage(self) -> dict[tuple[str, str], float]:
        """Last-use timestamps keyed by (tool, model). Owned by the core."""
        return self._core._model_usage_timestamps

    def touch_model_usage(self, tool: str, model: Any) -> None:
        """Record model activity (used by batched paths that bypass single-page core helpers)."""
        self._core._model_usage_timestamps[(tool, model)] = time.time()

    # --- model lifecycle --------------------------------------------------

    async def download_models(self, config: Config) -> None:
        await self._core.download_models(config)

    async def prepare_models(self, config: Config) -> None:
        await self._core.prepare_models(config)

    async def unload_model(self, tool: str, model: str) -> None:
        await self._core._unload_model(tool, model)

    def get_model_status(self, **selection: Any) -> dict[str, Any]:
        return self._core.get_model_status(**selection)

    async def download_model(self, component: str, key: str) -> Any:
        return await self._core.download_model(component=component, key=key)

    def add_progress_hook(self, hook: Callable[[str, bool], Awaitable[None]]) -> None:
        self._core.add_progress_hook(hook)

    def remove_progress_hook(self, hook: Callable[[str, bool], Awaitable[None]]) -> None:
        self._core.remove_progress_hook(hook)

    # --- per-page stages --------------------------------------------------

    async def colorize(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_colorizer(config, ctx)

    async def upscale(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_upscaling(config, ctx)

    async def revert_upscale(self, config: Config, ctx: Context) -> Any:
        return await self._core._revert_upscale(config, ctx)

    async def detect(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_detection(config, ctx)

    def detection_trace(self, config: Config) -> Any:
        """The last detection's probability map and candidate regions, when
        the configured detector keeps them (see CommonDetector.detect)."""
        from .detection import detector_cache
        return getattr(detector_cache.get(config.detector.detector), "last_trace", None)

    async def ocr(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_ocr(config, ctx)

    async def merge_textlines(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_textline_merge(config, ctx)

    async def translate_contexts(self, contexts: Sequence[tuple], batch_size: int) -> Any:
        return await self._core._batch_translate_contexts(list(contexts), batch_size)

    async def refine_mask(self, config: Config, ctx: Context, trace: dict | None = None) -> Any:
        return await self._core._run_mask_refinement(config, ctx, trace)

    async def inpaint(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_inpainting(config, ctx)

    async def render(self, config: Config, ctx: Context) -> Any:
        return await self._core._run_text_rendering(config, ctx)
