from __future__ import annotations

import asyncio
import contextlib
import io
import json
import logging
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable

from server.credentials import Credential
from server.pipeline_limits import derive_pipeline_limits, load_spec
from server.scheduler import StageScheduler, is_oom


# The optional metadata channel is intentionally internal to the pipeline.  It
# lets the job manager distinguish a stage's execution from time spent waiting
# in its bounded queue without turning timing updates into visible phases.
ProgressHook = Callable[[str, float | None, dict[str, Any] | None], Awaitable[None]]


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
        self.gpu_lock = asyncio.Lock()
        # Model status/download and idle-model reclamation must not overlap:
        # they both mutate process-global model wrappers.
        self.model_lock = asyncio.Lock()
        self._model_warmup_lock = asyncio.Lock()
        self._prepared_model_sets: set[str] = set()
        self._engine: PipelineEngine | None = None
        self._engine_lock = asyncio.Lock()

    @staticmethod
    def _model_set_key(payload: dict[str, Any]) -> str:
        """Identify model-affecting configuration without retaining credentials."""
        relevant = {
            name: payload.get(name)
            for name in ("detector", "ocr", "inpainter", "upscale", "colorizer", "translator")
        }
        translator = dict(relevant.get("translator") or {})
        translator.pop("api_key", None)
        translator.pop("credential_handle", None)
        relevant["translator"] = translator
        return json.dumps(relevant, sort_keys=True, default=str, ensure_ascii=False)

    async def _prepare_models_once(self, translator: Any, core_config: Any, payload: dict[str, Any]) -> None:
        """Warm shared model wrappers once, serializing only the first load."""
        key = self._model_set_key(payload)
        async with self._model_warmup_lock:
            if key in self._prepared_model_sets:
                return
            async with self.gpu_lock:
                await translator.prepare_models(core_config)
            self._prepared_model_sets.add(key)

    async def translate(
        self,
        source: bytes,
        config: JobConfig,
        credential: Credential | None,
        progress: ProgressHook,
        cancellation: asyncio.Event,
        resume_gate: asyncio.Event,
    ) -> bytes:
        session = await self.open_session(config.payload)
        return await session.translate(source, config, credential, progress, cancellation, resume_gate)

    async def open_session(self, payload: dict[str, Any]) -> "PipelineSession":
        await self.start()
        assert self._engine is not None
        return PipelineSession(self._engine, PipelinePolicy.from_payload(payload))

    async def start(self) -> None:
        async with self._engine_lock:
            if self._engine is None:
                self._engine = PipelineEngine(self)
                await self._engine.start()

    async def close(self) -> None:
        async with self._engine_lock:
            if self._engine is not None:
                await self._engine.close()
                self._engine = None

    async def model_status(self, **selection: Any) -> dict[str, Any]:
        await self.start()
        assert self._engine is not None
        core = self._engine.core
        async with self.model_lock:
            return await asyncio.to_thread(core.get_model_status, **selection)

    async def download_model(self, component: str, key: str) -> AsyncIterator[dict[str, Any]]:
        await self.start()
        assert self._engine is not None
        core = self._engine.core
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()

        async def hook(state: str, _finished: bool) -> None:
            if state.startswith("model_download|"):
                queue.put_nowait({"type": "progress", "progress": state})

        async with self.model_lock:
            core.add_progress_hook(hook)

            async def run() -> None:
                try:
                    queue.put_nowait({"type": "done", "status": await core.download_model(component, key)})
                except Exception as error:
                    queue.put_nowait({"type": "error", "message": str(error)})

            task = asyncio.create_task(run(), name=f"model-download:{component}:{key}")
            try:
                while True:
                    event = await queue.get()
                    yield event
                    if event["type"] in {"done", "error"}:
                        break
                await task
            finally:
                core.remove_progress_hook(hook)
                if not task.done():
                    task.cancel()
                    with contextlib.suppress(asyncio.CancelledError):
                        await task


@dataclass(frozen=True, slots=True)
class PipelinePolicy:
    """Execution limits carried in the immutable persisted job snapshot."""
    max_concurrency: int
    batch_size: int
    worker_concurrency: int
    vram_profile: str
    in_flight: int

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> "PipelinePolicy":
        limits = derive_pipeline_limits(payload)
        return cls(
            max_concurrency=limits.concurrency,
            batch_size=limits.batch_size,
            worker_concurrency=limits.worker_concurrency,
            vram_profile=limits.vram_profile,
            in_flight=limits.in_flight,
        )


@dataclass(slots=True)
class PageWork:
    source: bytes
    job_config: JobConfig
    credential: Credential | None
    progress: ProgressHook
    cancellation: asyncio.Event
    resume_gate: asyncio.Event
    policy: "PipelinePolicy | None" = None
    image: Any = None
    core_config: Any = None
    translator: Any = None
    context: Any = None
    completed_early: bool = False
    execution_breakdown: dict[str, int] = field(default_factory=dict)
    queue_breakdown: dict[str, int] = field(default_factory=dict)

    async def checkpoint(self, phase: str) -> None:
        if self.cancellation.is_set():
            raise asyncio.CancelledError
        # The gate wait lives in the job's progress callback: that is the only
        # place that can account a parked page towards pause quiescence.
        await self.progress(phase, None)
        if self.cancellation.is_set():
            raise asyncio.CancelledError

    def record_stage_timing(self, phase: str, queue_ms: int, execution_ms: int) -> None:
        self.queue_breakdown[phase] = self.queue_breakdown.get(phase, 0) + queue_ms
        self.execution_breakdown[phase] = self.execution_breakdown.get(phase, 0) + execution_ms


class PipelineEngine:
    """The process-wide owner of queues, model lifetime and GPU access."""

    def __init__(self, runner: PipelineRunner) -> None:
        self.runner = runner
        self.gpu = runner.gpu_lock
        self.core: Any = None
        self.stages: dict[str, StageScheduler[PageWork, PageWork]] = {}
        self.started = False
        self.model_idle_seconds = 15 * 60
        self._reaper: asyncio.Task[None] | None = None

    async def start(self) -> None:
        if self.started:
            return
        from manga_translator import MangaTranslator
        from manga_translator.stage_api import StageApi
        # Page history in the legacy core is mutable process state.  The
        # scheduler deliberately disables that legacy cross-page cache: job
        # ordering/context belongs to a future explicit job-scoped service,
        # never to a shared model worker where it could leak across projects.
        params: dict[str, Any] = {"model_dir": str(self.runner.model_dir), "preload_models": False,
                                  "setup_log_file": False, "context_size": 0,
                                  "defer_cuda_empty_cache": True}
        if self.runner.device_mode in {"gpu", "limited"}:
            params["use_gpu"] = True
        if self.runner.device_mode == "limited":
            params["use_gpu_limited"] = True
        self.core = StageApi(MangaTranslator(params))
        spec = load_spec()
        definitions = {
            "decode": (self._decode, spec.cpu_stage_workers, False),
            "preprocess": (self._preprocess, spec.cpu_stage_workers, False),
            "detection": (self._detect, spec.gpu_stage_workers, True),
            "ocr": (self._ocr, spec.gpu_stage_workers, True),
            "merge": (self._merge, spec.cpu_stage_workers, False),
            "translation": (self._translate, spec.translation_stage_workers, True),
            "mask": (self._mask, spec.cpu_stage_workers, False),
            "inpainting": (self._inpaint, spec.gpu_stage_workers, True),
            "render": (self._render, spec.cpu_stage_workers, False),
        }
        self.stages = {
            name: StageScheduler(
                name,
                handler,
                queue_size=spec.stage_queue_size,
                worker_concurrency=workers,
                batch_size=spec.stage_batch_ceiling,
                batch_wait_ms=spec.batch_wait_ms if batchable else 0,
                supports_batch=batchable,
                empty_cache=self._empty_cuda_cache,
            )
            for name, (handler, workers, batchable) in definitions.items()
        }
        await asyncio.gather(*(stage.start() for stage in self.stages.values()))
        self.started = True
        self._reaper = asyncio.create_task(self._reap_idle_models(), name="pipeline:model-reaper")

    async def close(self) -> None:
        if not self.started:
            return
        if self._reaper:
            self._reaper.cancel()
            try:
                await self._reaper
            except asyncio.CancelledError:
                pass
            self._reaper = None
        await asyncio.gather(*(stage.close() for stage in self.stages.values()))
        self.stages.clear()
        self.started = False

    async def _reap_once(self) -> None:
        """One sweep. Snapshot the timestamps: live stages mutate them."""
        import time
        now = time.time()
        idle = [key for key, used in list(self.core.model_usage.items())
                if now - used >= self.model_idle_seconds]
        for tool, model in idle:
            async with self.runner.model_lock, self.gpu:
                await self.core.unload_model(tool, model)
            self.core.model_usage.pop((tool, model), None)

    async def _reap_idle_models(self) -> None:
        """Unload only idle process-owned models; page work never owns cleanup."""
        while True:
            await asyncio.sleep(60)
            try:
                await self._reap_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                # Nobody awaits this task, so an escaping exception would
                # silently stop all model reclamation for the rest of the
                # process lifetime. The next sweep retries.
                logging.getLogger(__name__).warning(
                    "idle model reaper sweep failed", exc_info=True
                )

    async def _empty_cuda_cache(self) -> None:
        try:
            import torch
            if torch.cuda.is_available():
                torch.cuda.empty_cache()
        except Exception:
            pass

    def _key(self, stage: str, work: PageWork) -> str:
        config = work.core_config
        if stage == "detection":
            detail: Any = config.detector.model_dump(mode="json")
        elif stage == "ocr":
            detail = config.ocr.model_dump(mode="json")
        elif stage == "inpainting":
            detail = config.inpainter.model_dump(mode="json")
        elif stage == "translation":
            detail = {"translator": config.translator.model_dump(mode="json"), "credential": work.job_config.credential_handle}
        else:
            detail = self.runner._model_set_key(work.job_config.payload)
        shape = tuple(work.context.img_rgb.shape[:2]) if (stage != "translation" and work.context is not None and work.context.img_rgb is not None) else None
        return json.dumps({"stage": stage, "detail": detail, "shape": shape}, sort_keys=True, default=str)

    def _can_batch(self, stage: str, work: PageWork) -> bool:
        if not work.policy or work.policy.batch_size <= 1:
            return False
        if stage == "detection":
            from manga_translator.detection import supports_page_batch
            d = work.core_config.detector
            return supports_page_batch(d.detector) and not any((d.det_invert, d.det_gamma_correct, d.det_rotate, d.det_auto_rotate))
        if stage == "ocr":
            from manga_translator.ocr import supports_page_batch
            return supports_page_batch(work.core_config.ocr.ocr)
        if stage == "inpainting":
            from manga_translator.inpainting import supports_page_batch
            return supports_page_batch(work.core_config.inpainter.inpainter)
        return stage == "translation"

    async def _submit(self, stage: str, work: PageWork) -> PageWork:
        phase = {"preprocess": "preprocessing", "merge": "text_merge", "render": "rendering"}.get(stage, stage)
        await work.checkpoint(phase)
        return await self.stages[stage].submit(work, self._key(stage, work),
                                               batch_limit=work.policy.batch_size if self._can_batch(stage, work) else 1,
                                               on_timing=lambda queued, execution: work.record_stage_timing(phase, queued, execution))

    async def execute(self, work: PageWork) -> bytes:
        # This is the page business workflow.  It has no locks, semaphores,
        # model references or batch decisions.
        for stage in ("decode", "preprocess", "detection", "ocr", "merge", "translation", "mask", "inpainting", "render"):
            work = await self._submit(stage, work)
        if work.cancellation.is_set():
            raise asyncio.CancelledError
        if work.context is None or work.context.result is None:
            raise RuntimeError("translation pipeline returned no image")
        output = io.BytesIO()
        await asyncio.to_thread(work.context.result.save, output, "PNG")
        return output.getvalue()

    async def _decode(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from PIL import Image
        from manga_translator import Config
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                work.core_config = Config.model_validate(work.job_config.materialize(work.credential))
                work.image = await asyncio.to_thread(lambda source=work.source: Image.open(io.BytesIO(source)).copy())
                from manga_translator.utils import Context
                work.context = Context(input=work.image, result=None, verbose=False)
                await self.runner._prepare_models_once(self.core, work.core_config, work.job_config.payload)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _preprocess(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator import Colorizer
        from manga_translator.utils import load_image
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                c, ctx = work.core_config, work.context
                async with self.gpu:
                    ctx.img_colorized = await self.core.colorize(c, ctx) if c.colorizer.colorizer != Colorizer.none else ctx.input
                    ctx.upscaled = await self.core.upscale(c, ctx) if c.upscale.upscale_ratio else ctx.img_colorized
                ctx.img_rgb, ctx.img_alpha = load_image(ctx.upscaled)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _detect(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.detection import dispatch_batch
        try:
            async with self.gpu:
                if len(works) > 1:
                    d = works[0].core_config.detector
                    results = await dispatch_batch(d.detector, [(w.context.img_rgb, d.detection_size, d.text_threshold, d.box_threshold, d.unclip_ratio) for w in works], self.core.device)
                else:
                    results = [await self.core.detect(works[0].core_config, works[0].context)]
            for work, result in zip(works, results):
                work.context.textlines, work.context.mask_raw, work.context.mask = result
                if not work.context.textlines:
                    work.context.result, work.completed_early = work.context.upscaled, True
            return works
        except Exception as error:
            raise error

    async def _ocr(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.ocr import dispatch_batch
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        async with self.gpu:
            if len(active) > 1:
                c = active[0].core_config.ocr
                recognized = await dispatch_batch(c.ocr, [(w.context.img_rgb, w.context.textlines, w.core_config.ocr) for w in active], self.core.device)
                for work, textlines in zip(active, recognized):
                    work.context.textlines = [line for line in textlines if line.text.strip()]
            else:
                work = active[0]
                work.context.textlines = await self.core.ocr(work.core_config, work.context)
        for work in active:
            if not work.context.textlines:
                work.context.result, work.completed_early = work.context.upscaled, True
        return works

    async def _merge(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.manga_translator import apply_dictionary, load_dictionary
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                if not work.completed_early:
                    ctx, c = work.context, work.core_config
                    ctx.text_regions = await self.core.merge_textlines(c, ctx)
                    dictionary = load_dictionary(c.translator.pre_dict if c.translator.pre_dict is not None else self.core.pre_dict)
                    for region in ctx.text_regions:
                        region.text = apply_dictionary(region.text, dictionary)
                    if not ctx.text_regions:
                        ctx.result, work.completed_early = ctx.upscaled, True
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _translate(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        try:
            contexts = [(work.context, work.core_config) for work in active]
            from manga_translator.translators import OFFLINE_TRANSLATORS
            from manga_translator import Translator
            translator = active[0].core_config.translator.translator
            is_offline = translator in OFFLINE_TRANSLATORS or translator == Translator.sakura
            if is_offline and self.core.using_gpu:
                async with self.gpu:
                    translated = await self.core.translate_contexts(contexts, len(active))
            else:
                translated = await self.core.translate_contexts(contexts, len(active))
            for work, (context, _) in zip(active, translated):
                work.context = context
            return works
        except Exception as batch_error:
            if is_oom(batch_error):
                raise
            output: list[PageWork | BaseException] = []
            for work in works:
                if work.completed_early:
                    output.append(work); continue
                try:
                    work.context = (await self.core.translate_contexts([(work.context, work.core_config)], 1))[0][0]
                    output.append(work)
                except Exception as error:
                    output.append(error)
            return output

    async def _mask(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                if not work.completed_early and work.context.mask is None:
                    work.context.mask = await self.core.refine_mask(work.core_config, work.context)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _inpaint(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.inpainting import dispatch_batch
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        async with self.gpu:
            if len(active) > 1:
                c = active[0].core_config.inpainter
                images = await dispatch_batch(c.inpainter, [(w.context.img_rgb, w.context.mask, w.core_config.inpainter, c.inpainting_size) for w in active], self.core.device)
                for work, image in zip(active, images):
                    work.context.img_inpainted = image
            else:
                work = active[0]
                work.context.img_inpainted = await self.core.inpaint(work.core_config, work.context)
        return works

    async def _render(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.manga_translator import dump_image
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                ctx, c = work.context, work.core_config
                if not work.completed_early:
                    ctx.img_rendered = await self.core.render(c, ctx)
                    ctx.result = dump_image(ctx.input, ctx.img_rendered, ctx.img_alpha)
                await self.core.revert_upscale(c, ctx)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output


class PipelineSession:
    """Job-scoped policy view over the process-wide pipeline engine."""

    def __init__(self, engine: PipelineEngine, policy: PipelinePolicy) -> None:
        self.engine, self.policy = engine, policy

    async def start(self) -> None:
        await self.engine.start()

    async def close(self) -> None:
        # Workers and models are intentionally process-owned, not job-owned.
        return None

    async def translate(self, source: bytes, config: JobConfig, credential: Credential | None, progress: ProgressHook,
                        cancellation: asyncio.Event, resume_gate: asyncio.Event) -> bytes:
        work = PageWork(source, config, credential, progress, cancellation, resume_gate, policy=self.policy)
        try:
            result = await self.engine.execute(work)
            await progress("_stage_timing", None, {
                "executionBreakdown": work.execution_breakdown,
                "queueBreakdown": work.queue_breakdown,
            })
            return result
        finally:
            if self.policy.vram_profile == "low":
                await self.engine._empty_cuda_cache()
