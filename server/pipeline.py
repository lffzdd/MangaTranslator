from __future__ import annotations

import asyncio
import contextlib
import io
import json
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, AsyncIterator, Awaitable, Callable, Sequence

from server.credentials import Credential
from server.lab_trials import TrialMissing, TrialStore
from server.pipeline_limits import derive_pipeline_limits, load_spec
from server.redaction import redact
from server.scheduler import DeviceArbiter, StageScheduler, is_oom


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
        array = np.clip(array * (255 if array.max() <= 1 else 1), 0, 255).astype(np.uint8)
    return _encode_gray(cv2.resize(array, (width, height), interpolation=cv2.INTER_LINEAR))


def _encode_rgb(image: Any) -> bytes | None:
    import cv2
    import numpy as np

    ok, encoded = cv2.imencode(".png", cv2.cvtColor(np.asarray(image), cv2.COLOR_RGB2BGR))
    return encoded.tobytes() if ok else None


@dataclass(frozen=True, slots=True)
class PageOutput:
    """A translated page plus what is needed to re-render it after edits.

    ``regions`` is the region document (see server.regions) and ``base`` the
    inpainted canvas PNG; either may be None when it could not be captured.
    """
    result: bytes
    regions: dict[str, Any] | None = None
    base: bytes | None = None
    #: Intermediate files of a lab trial, kept only when the job config asks
    #: for ``keepSteps``; names are Storage.STEP_FILES:
    #: ``mask`` the final inpainting mask (white = repainted);
    #: ``prepared`` the page after colorizing/upscaling, when that ran;
    #: ``db`` the detector's text probability map; ``candidates`` the regions
    #: detection considered (JSON); ``fragments`` the detector's text pixels
    #: (255 kept for a text line, 128 dropped); ``crf`` the kept pixels
    #: snapped to the page's strokes, before widening; ``textmap`` the
    #: detector's text pixels with how sure it is of each (grey PNG).
    steps: dict[str, bytes] | None = None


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


@dataclass(slots=True)
class _ActiveDownload:
    subscribers: set[asyncio.Queue[dict[str, Any]]] = field(default_factory=set)
    last_event: dict[str, Any] | None = None
    terminal: dict[str, Any] | None = None
    task: asyncio.Task[None] | None = None


#: A page the translation service rate-limits tries again this many times,
#: pausing longer each time, before it fails.
TRANSLATION_RATE_LIMIT_RETRIES = 3
TRANSLATION_RATE_LIMIT_PAUSE = 5.0


class PipelineRunner:
    """One explicit stage-aware adapter around the existing translation core."""

    def __init__(self, model_dir: Path, device_mode: str = "auto", trials_dir: Path | None = None) -> None:
        self.model_dir = model_dir
        self.device_mode = device_mode
        #: Lab trials' state after each step (see server.lab_trials).
        self.trials = TrialStore(trials_dir)
        # Strict lock acquisition order across the engine:
        # _model_warmup_lock -> model_lock -> gpu_lock
        # One owner for the GPU: stages ask it for turns (see DeviceArbiter).
        self.gpu_lock = DeviceArbiter()
        # Model status/download, warmup, and idle-model reclamation must not
        # overlap: they all mutate process-global model wrappers.
        self.model_lock = asyncio.Lock()
        self._model_warmup_lock = asyncio.Lock()
        self._prepared_model_sets: set[str] = set()
        from server.memory import default_model_idle_seconds
        #: How long an unused model stays loaded; the app may change it.
        self.model_idle_seconds = default_model_idle_seconds()
        self._engine: PipelineEngine | None = None
        self._engine_lock = asyncio.Lock()
        self._active_downloads: dict[tuple[str, str], _ActiveDownload] = {}
        self._downloads_lock = asyncio.Lock()

    def invalidate_prepared_models(self) -> None:
        self._prepared_model_sets.clear()

    def set_model_idle_seconds(self, seconds: int) -> None:
        self.model_idle_seconds = max(60, int(seconds))
        if self._engine is not None:
            self._engine.model_idle_seconds = self.model_idle_seconds

    async def release_memory(self, *, models: bool = False, reason: str = "") -> dict[str, Any]:
        """Give back the GPU cache, and with models=True every loaded model too."""
        from server.memory import engine_memory
        if self._engine is None or not self._engine.started:
            return {"before": engine_memory(), "after": engine_memory(), "unloaded": []}
        return await self._engine.release_memory(models_idle_for=0 if models else None, reason=reason)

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
        """Warm shared model wrappers once without holding gpu_lock during network downloads."""
        key = self._model_set_key(payload)
        async with self._model_warmup_lock:
            if key in self._prepared_model_sets:
                return
            async with self.model_lock:
                # Download missing files before taking gpu_lock so other jobs
                # using already-loaded models can keep running GPU inference.
                if hasattr(translator, "download_models"):
                    await translator.download_models(core_config)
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
    ) -> PageOutput:
        session = await self.open_session(config.payload)
        return await session.translate(source, config, credential, progress, cancellation, resume_gate)

    async def open_session(self, payload: dict[str, Any]) -> "PipelineSession":
        await self.start()
        assert self._engine is not None
        service = str((payload.get("translator") or {}).get("translator", "")) if isinstance(payload.get("translator"), dict) else ""
        return PipelineSession(self._engine, PipelinePolicy.from_payload(payload), service)

    async def render_page(self, document: dict[str, Any], base: bytes) -> bytes:
        """Run only the rendering stage for an edited page; no models needed."""
        await self.start()
        assert self._engine is not None
        return await self._engine.rerender(document, base)

    async def start(self) -> None:
        async with self._engine_lock:
            if self._engine is None:
                engine = PipelineEngine(self)
                try:
                    await engine.start()
                except BaseException:
                    with contextlib.suppress(Exception):
                        await engine.close()
                    raise
                self._engine = engine

    async def close(self) -> None:
        async with self._downloads_lock:
            downloads = list(self._active_downloads.values())
            self._active_downloads.clear()
        for dl in downloads:
            if dl.task and not dl.task.done():
                dl.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await dl.task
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
        dl_key = (component, key)

        def _broadcast(dl: _ActiveDownload, event: dict[str, Any], *, is_terminal: bool = False) -> None:
            if is_terminal:
                dl.terminal = event
            else:
                dl.last_event = event
            for sub in tuple(dl.subscribers):
                sub.put_nowait(event)

        async with self._downloads_lock:
            dl = self._active_downloads.get(dl_key)
            if dl is None or dl.terminal is not None:
                dl = _ActiveDownload()
                dl.subscribers.add(queue)
                self._active_downloads[dl_key] = dl

                async def _run_download(active_dl: _ActiveDownload) -> None:
                    async def hook(state: str, _finished: bool) -> None:
                        if state.startswith("model_download|"):
                            _broadcast(active_dl, {"type": "progress", "progress": state})

                    try:
                        async with self.model_lock:
                            core.add_progress_hook(hook)
                            try:
                                status = await core.download_model(component, key)
                            finally:
                                core.remove_progress_hook(hook)
                        _broadcast(active_dl, {"type": "done", "status": status}, is_terminal=True)
                    except asyncio.CancelledError:
                        _broadcast(active_dl, {"type": "error", "message": "download canceled"}, is_terminal=True)
                        raise
                    except Exception as error:
                        _broadcast(active_dl, {"type": "error", "message": redact(str(error))}, is_terminal=True)
                    finally:
                        async with self._downloads_lock:
                            if self._active_downloads.get(dl_key) is active_dl:
                                self._active_downloads.pop(dl_key, None)

                dl.task = asyncio.create_task(_run_download(dl), name=f"model-download:{component}:{key}")
            else:
                # Re-attach to the already running download without starting a
                # duplicate concurrent writer on the same `.part` file.
                dl.subscribers.add(queue)
                if dl.last_event is not None:
                    queue.put_nowait(dl.last_event)

        try:
            while True:
                event = await queue.get()
                yield event
                if event["type"] in {"done", "error"}:
                    break
        finally:
            dl.subscribers.discard(queue)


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
    translation_slots: Any = None  # server.admission.AdaptiveLimiter
    image: Any = None
    core_config: Any = None
    translator: Any = None
    context: Any = None
    completed_early: bool = False
    regions: dict[str, Any] | None = None
    base: bytes | None = None
    steps: dict[str, bytes] | None = None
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
        # Protects offline local translators when running on CPU (gpu_lock is
        # not taken when using_gpu is False, but local PyTorch models are not
        # safe for concurrent forward passes across translation workers).
        self._offline_translator_lock = asyncio.Lock()
        self.core: Any = None
        self.stages: dict[str, StageScheduler[PageWork, PageWork]] = {}
        self.started = False
        self.trials: TrialStore = getattr(runner, "trials", None) or TrialStore()
        self.model_idle_seconds = getattr(runner, "model_idle_seconds", 15 * 60)
        self._reaper: asyncio.Task[None] | None = None
        self._pressure_watch: asyncio.Task[None] | None = None
        self._last_release = 0.0
        self._translation_limiters: dict[str, Any] = {}
        from server.memory_budget import MemoryBudget
        #: What each GPU step needs per page, and how many pages fit at once.
        self.budget = MemoryBudget()

    @staticmethod
    def _preprocess_needs_gpu(works: Sequence[PageWork]) -> bool:
        from manga_translator import Colorizer
        return any(
            w.core_config is not None
            and (
                w.core_config.colorizer.colorizer != Colorizer.none
                or bool(w.core_config.upscale.upscale_ratio)
            )
            for w in works
        )

    @staticmethod
    def _is_offline_translator_config(core_config: Any) -> bool:
        from manga_translator import Translator
        from manga_translator.translators import OFFLINE_TRANSLATORS
        translator = core_config.translator.translator
        if translator in OFFLINE_TRANSLATORS or translator == Translator.sakura:
            return True
        translator_gen = getattr(core_config.translator, "translator_gen", None)
        return bool(translator_gen is not None and translator_gen.has_offline())

    def _translation_needs_gpu(self, works: Sequence[PageWork]) -> bool:
        if self.core is None or not self.core.using_gpu:
            return False
        return any(
            not w.completed_early
            and w.core_config is not None
            and self._is_offline_translator_config(w.core_config)
            for w in works
        )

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
        # The core treats use_gpu as a hard requirement. Limited mode already
        # selects an available accelerator and can fall back to CPU on its own.
        if self.runner.device_mode == "gpu":
            params["use_gpu"] = True
        elif self.runner.device_mode == "limited":
            params["use_gpu_limited"] = True
        self.core = StageApi(MangaTranslator(params))
        spec = load_spec()
        definitions: dict[str, tuple[Any, int, bool, asyncio.Lock | None, Any]] = {
            "decode": (self._decode, spec.cpu_stage_workers, False, None, None),
            "preprocess": (self._preprocess_unlocked, spec.cpu_stage_workers, False, self.gpu, self._preprocess_needs_gpu),
            "detection": (self._detect_unlocked, spec.gpu_stage_workers, True, self.gpu, lambda works: bool(works)),
            "ocr": (self._ocr_unlocked, spec.gpu_stage_workers, True, self.gpu, lambda works: any(not w.completed_early for w in works)),
            "merge": (self._merge, spec.cpu_stage_workers, False, None, None),
            # Translation runs one page per concurrent worker (bounded per job
            # by policy.max_concurrency) instead of cross-page LLM prompt
            # batching, avoiding worker stealing and wasted batchWaitMs stalls.
            "translation": (self._translate_unlocked, spec.translation_stage_workers, False, self.gpu, self._translation_needs_gpu),
            "mask": (self._mask, spec.cpu_stage_workers, False, None, None),
            "inpainting": (self._inpaint_unlocked, spec.gpu_stage_workers, True, self.gpu, lambda works: any(not w.completed_early for w in works)),
            "render": (self._render, spec.cpu_stage_workers, False, None, None),
        }
        self.stages = {
            name: StageScheduler(
                name,
                self._measured(name, handler) if batchable else handler,
                queue_size=spec.stage_queue_size,
                worker_concurrency=workers,
                batch_size=spec.stage_batch_ceiling,
                batch_wait_ms=spec.batch_wait_ms if batchable else 0,
                supports_batch=batchable,
                empty_cache=self._empty_cuda_cache,
                execution_lock=lock,
                needs_lock=needs_lock,
                batch_cap=self._batch_cap(name) if batchable else None,
                # Later in the pipeline goes first on the GPU; the GPU-only steps
                # take their turn before choosing their batch.
                priority=list(definitions).index(name),
                claim_device_first=batchable,
            )
            for name, (handler, workers, batchable, lock, needs_lock) in definitions.items()
        }
        await asyncio.gather(*(stage.start() for stage in self.stages.values()))
        self.started = True
        self._reaper = asyncio.create_task(self._reap_idle_models(), name="pipeline:model-reaper")
        self._pressure_watch = asyncio.create_task(self._watch_memory_pressure(), name="pipeline:memory-pressure")

    def translation_limiter(self, service: str, ceiling: int) -> Any:
        from server.admission import AdaptiveLimiter
        limiter = self._translation_limiters.get(service)
        if limiter is None:
            limiter = self._translation_limiters[service] = AdaptiveLimiter(ceiling)
        else:
            limiter.set_ceiling(ceiling)
        return limiter

    async def release_memory(self, *, models_idle_for: float | None = None, reason: str = "") -> dict[str, Any]:
        """Empty the GPU cache; also unload models unused for models_idle_for seconds.

        Waits for the GPU lock, so it never cuts into a page being worked on.
        """
        import gc
        from server.memory import describe_bytes, engine_memory
        before = engine_memory()
        unloaded: list[str] = []
        if models_idle_for is not None and self.core is not None:
            now = time.time()
            for tool, model in [key for key, used in list(self.core.model_usage.items()) if now - used >= models_idle_for]:
                async with self.runner.model_lock, self.gpu:
                    used = self.core.model_usage.get((tool, model))
                    if used is None or time.time() - used < models_idle_for:
                        continue
                    await self.core.unload_model(tool, model)
                    self.core.model_usage.pop((tool, model), None)
                    self.runner.invalidate_prepared_models()
                    unloaded.append(f"{tool}:{model}")
        async with self.gpu:
            gc.collect()
            await self._empty_cuda_cache()
        self._last_release = time.time()
        after = engine_memory()
        freed = (before["total"] or 0) - (after["total"] or 0)
        if reason and (freed > 256 * 1024**2 or unloaded):
            logging.getLogger(__name__).warning(
                "%s，释放了 %s%s", reason, describe_bytes(max(0, freed)), f"，卸下 {len(unloaded)} 个模型" if unloaded else ""
            )
        return {"before": before, "after": after, "unloaded": unloaded}

    async def _watch_memory_pressure(self) -> None:
        """When the machine runs short, give back cache first, then idle models."""
        from server.memory import GB, current_pressure, gpu_memory
        while True:
            await asyncio.sleep(5)
            try:
                level = await asyncio.to_thread(current_pressure)
                if level == "normal" or time.time() - self._last_release < 30:
                    continue
                cached = gpu_memory()["cached"] or 0
                if level == "critical":
                    await self.release_memory(models_idle_for=60, reason="电脑内存很紧张")
                elif cached > GB // 2:
                    await self.release_memory(reason="电脑内存紧张")
            except asyncio.CancelledError:
                raise
            except Exception:
                logging.getLogger(__name__).warning("memory pressure check failed", exc_info=True)

    async def close(self) -> None:
        if self._pressure_watch:
            self._pressure_watch.cancel()
            try:
                await self._pressure_watch
            except asyncio.CancelledError:
                pass
            self._pressure_watch = None
        if self._reaper:
            self._reaper.cancel()
            try:
                await self._reaper
            except asyncio.CancelledError:
                pass
            self._reaper = None
        if self.stages:
            await asyncio.gather(*(stage.close() for stage in self.stages.values()), return_exceptions=True)
            self.stages.clear()
        self.started = False

    async def _reap_once(self) -> None:
        """One sweep. Snapshot candidates, then re-verify timestamps under lock."""
        now = time.time()
        idle = [
            key
            for key, used in list(self.core.model_usage.items())
            if now - used >= self.model_idle_seconds
        ]
        for tool, model in idle:
            async with self.runner.model_lock, self.gpu:
                used = self.core.model_usage.get((tool, model))
                if used is None or time.time() - used < self.model_idle_seconds:
                    continue
                await self.core.unload_model(tool, model)
                self.core.model_usage.pop((tool, model), None)
                self.runner.invalidate_prepared_models()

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
            from manga_translator.utils.inference import run_in_gpu_thread
            if torch.cuda.is_available():
                await run_in_gpu_thread(torch.cuda.empty_cache)
            elif hasattr(torch, "xpu") and torch.xpu.is_available():
                await run_in_gpu_thread(torch.xpu.empty_cache)
            elif hasattr(torch, "mps") and hasattr(torch.backends, "mps") and torch.backends.mps.is_available():
                await run_in_gpu_thread(torch.mps.empty_cache)
        except Exception:
            pass

    def _measured(self, stage: str, handler: Callable[[list[PageWork]], Awaitable[list[Any]]]) -> Callable[[list[PageWork]], Awaitable[list[Any]]]:
        """Runs a GPU step and records how much memory its pages needed."""
        async def run(works: list[PageWork]) -> list[Any]:
            active = [w for w in works if not w.completed_early and w.core_config is not None]
            if not active:
                return await handler(works)
            result = await self.budget.measure(
                self._profile_key(stage, active[0]), len(active), lambda: handler(works), empty_cache=self._empty_cuda_cache
            )
            # Runs under the GPU lock, between two steps: nothing is mid-computation.
            if self.budget.cache_over_limit():
                await self._empty_cuda_cache()
            return result
        return run

    def _batch_cap(self, stage: str) -> Callable[[PageWork, int], int]:
        def cap(work: PageWork, wanted: int) -> int:
            if work.core_config is None:
                return wanted
            from server.memory_budget import share_for
            share = share_for(work.policy.vram_profile if work.policy else None)
            return self.budget.pages_that_fit(self._profile_key(stage, work), wanted, share)
        return cap

    def _profile_key(self, stage: str, work: PageWork) -> str:
        """A step and the settings that decide its memory, not the page's own size."""
        return self._key(stage, work, with_shape=False)

    def _key(self, stage: str, work: PageWork, *, with_shape: bool = True) -> str:
        config = work.core_config
        if stage == "detection":
            detail: Any = config.detector.model_dump(mode="json")
        elif stage == "ocr":
            detail = config.ocr.model_dump(mode="json")
        elif stage == "inpainting":
            detail = config.inpainter.model_dump(mode="json")
        elif stage == "translation":
            translator_dump = config.translator.model_dump(mode="json")
            translator_dump.pop("api_key", None)
            detail = {"translator": translator_dump, "credential": work.job_config.credential_handle}
        else:
            detail = self.runner._model_set_key(work.job_config.payload)
        shape = (
            tuple(work.context.img_rgb.shape[:2])
            if (with_shape and stage != "translation" and work.context is not None and work.context.img_rgb is not None)
            else None
        )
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
            # Region by region, each page's crops differ: they are not batched.
            if getattr(work.core_config.inpainter, "inpainting_strategy", "page") == "regions":
                return False
            return supports_page_batch(work.core_config.inpainter.inpainter)
        return False

    async def _submit(self, stage: str, work: PageWork) -> PageWork:
        phase = {"preprocess": "preprocessing", "merge": "text_merge", "render": "rendering"}.get(stage, stage)
        await work.checkpoint(phase)
        if stage == "translation" and work.translation_slots is not None and not work.completed_early:
            return await self._submit_translation(work, phase)
        return await self.stages[stage].submit(
            work,
            self._key(stage, work),
            batch_limit=work.policy.batch_size if self._can_batch(stage, work) else 1,
            on_timing=lambda queued, execution: work.record_stage_timing(phase, queued, execution),
        )

    async def _submit_translation(self, work: PageWork, phase: str) -> PageWork:
        """One request per page, as many at once as the service's limiter allows.

        When the service rate-limits, the limiter halves and the page tries
        again after a pause; only a page refused every time fails.
        """
        from server.admission import is_rate_limited

        limiter = work.translation_slots
        for attempt in range(TRANSLATION_RATE_LIMIT_RETRIES + 1):
            while True:
                slot_wait_start = time.perf_counter()
                need_repark = False
                async with limiter:
                    slot_wait_ms = max(0, round((time.perf_counter() - slot_wait_start) * 1000))
                    if slot_wait_ms > 0:
                        work.record_stage_timing(phase, slot_wait_ms, 0)
                    if work.cancellation.is_set():
                        raise asyncio.CancelledError
                    if not work.resume_gate.is_set():
                        # Release the slot before parking so paused pages
                        # neither dispatch new requests nor starve others.
                        need_repark = True
                    else:
                        try:
                            result = await self.stages["translation"].submit(
                                work,
                                self._key("translation", work),
                                batch_limit=1,
                                on_timing=lambda queued, execution: work.record_stage_timing(phase, queued, execution),
                            )
                        except Exception as error:
                            if not is_rate_limited(error) or attempt == TRANSLATION_RATE_LIMIT_RETRIES:
                                raise
                            limiter.rate_limited()
                            break  # pause outside the slot, then try again
                        limiter.succeeded()
                        return result
                if need_repark:
                    await work.checkpoint(phase)
                    if not work.resume_gate.is_set():
                        # A progress hook that does not gate on resume_gate:
                        # proceed rather than busy-loop.
                        await work.resume_gate.wait()
                    continue
            await asyncio.sleep(TRANSLATION_RATE_LIMIT_PAUSE * (attempt + 1))
        raise RuntimeError("unreachable")

    @staticmethod
    def _encode_png(image: Any) -> bytes:
        # CMYK / YCbCr / LAB images cannot be saved directly as PNG when a page
        # completes early with zero text regions.
        export_img = image if image.mode in ("RGB", "RGBA", "L", "LA") else image.convert("RGB")
        output = io.BytesIO()
        export_img.save(output, "PNG")
        return output.getvalue()

    STAGES = ("decode", "preprocess", "detection", "ocr", "merge", "translation", "mask", "inpainting", "render")
    #: Steps a lab trial can be rerun from: the steps before them are reused.
    RESUMABLE_STAGES = STAGES[2:]
    #: Steps a lab trial can stop after; it can be continued later.
    STOPPABLE_STAGES = STAGES[2:-1]

    async def execute(self, work: PageWork) -> PageOutput:
        # This is the page business workflow.  It has no locks, semaphores,
        # model references or batch decisions.
        stages = self.STAGES
        payload = work.job_config.payload
        trial_id = str(payload.get("trialId") or "") if payload.get("keepSteps") else ""
        if trial_id and not self.trials.valid_id(trial_id):
            raise ValueError("bad trialId")
        stop_after = payload.get("stopAfter") if trial_id else None
        if stop_after is not None and stop_after not in self.STOPPABLE_STAGES:
            raise ValueError(f"cannot stop after '{stop_after}'")
        resume = payload.get("resumeFrom") if isinstance(payload.get("resumeFrom"), dict) else None
        if resume:
            stage = resume.get("stage")
            parent = str(resume.get("trialId") or "")
            if stage not in self.RESUMABLE_STAGES or not self.trials.valid_id(parent):
                raise ValueError(f"cannot rerun from '{stage}'")
            before = stages[stages.index(stage) - 1]
            work = await self._submit("decode", work)
            try:
                state = await asyncio.to_thread(self.trials.load, parent, before)
            except TrialMissing as error:
                raise RuntimeError("this trial's earlier steps are no longer kept; run the whole page again") from error
            work.context.update(state)
            # The rerun is a trial of its own: it starts with its parent's
            # steps and keeps its own from here on.
            if trial_id and trial_id != parent:
                await asyncio.to_thread(self.trials.fork, parent, trial_id, before)
            stages = stages[stages.index(stage):]
        for stage in stages:
            work = await self._submit(stage, work)
            if not trial_id or work.completed_early or stage not in self.STAGES[1:-1]:
                continue
            try:
                await asyncio.to_thread(self.trials.save, trial_id, stage, work.context)
            except Exception:
                # Keeping a trial's steps is a convenience: never fail the run.
                logging.getLogger(__name__).warning("could not keep the trial's state after %s", stage, exc_info=True)
            if stage == stop_after:
                return await asyncio.to_thread(self._partial_output, work)
        if work.cancellation.is_set():
            raise asyncio.CancelledError
        if work.context is None or work.context.result is None:
            raise RuntimeError("translation pipeline returned no image")
        result = await asyncio.to_thread(self._encode_png, work.context.result)
        return PageOutput(result, work.regions, work.base, work.steps)

    def _partial_output(self, work: PageWork) -> PageOutput:
        """A lab trial stopped after some step: the source page stands in for
        the result, with what the steps so far found and kept."""
        import numpy as np
        from manga_translator.utils import TextBlock
        from server.regions import build_document, encode_base

        ctx, payload = work.context, work.job_config.payload
        steps = dict(ctx.get("lab_steps") or {})
        if ctx.get("mask") is not None:
            steps["mask"] = _encode_mask(ctx.mask)
        if (payload.get("colorizer") or payload.get("upscale")) and ctx.get("img_rgb") is not None:
            steps["prepared"] = _encode_rgb(ctx.img_rgb)
        regions = ctx.get("text_regions")
        if regions is None:
            # Before lines are merged, show every line as a region of its own.
            regions = [
                TextBlock([np.asarray(line.pts)], texts=[line.text or ""], font_size=getattr(line, "font_size", -1), prob=line.prob)
                for line in ctx.get("textlines") or []
            ]
        height, width = ctx.img_rgb.shape[:2]
        document = build_document(regions, work.core_config.render.model_dump(mode="json"), (width, height), tuple(ctx.input.size))
        inpainted = ctx.get("img_inpainted")
        base = encode_base(inpainted, ctx.img_alpha) if inpainted is not None else None
        return PageOutput(self._encode_png(ctx.input), document, base, {k: v for k, v in steps.items() if v is not None})

    @staticmethod
    def _capture_regions(work: PageWork, inpainted: Any) -> tuple[dict[str, Any], bytes | None]:
        """``inpainted`` must be the canvas as it was before rendering: the
        renderer draws into ctx.img_inpainted in place."""
        from server.regions import build_document, encode_base
        ctx, config = work.context, work.core_config
        render_config = config.render.model_dump(mode="json")
        output_size = tuple(ctx.result.size)
        if work.completed_early or inpainted is None:
            return build_document([], render_config, None, output_size), None
        height, width = inpainted.shape[:2]
        document = build_document(ctx.text_regions, render_config, (width, height), output_size)
        return document, encode_base(inpainted, ctx.img_alpha)

    async def rerender(self, document: dict[str, Any], base: bytes) -> bytes:
        """Render saved regions onto the saved inpainted canvas."""
        from PIL import Image
        from manga_translator import Config
        from manga_translator.manga_translator import dump_image
        from manga_translator.utils import Context
        from server.regions import decode_base, rerender_config, to_text_blocks

        config = Config.model_validate(rerender_config(document))
        image_rgb, alpha = await asyncio.to_thread(decode_base, base)
        ctx = Context(
            text_regions=to_text_blocks(document),
            img_inpainted=image_rgb,
            img_rgb=image_rgb,
            render_mask=None,
        )
        rendered = await self.core.render(config, ctx)
        result = await asyncio.to_thread(dump_image, None, rendered, alpha)
        output = document.get("output") or {}
        size = (int(output.get("width") or result.width), int(output.get("height") or result.height))
        if result.size != size:
            result = await asyncio.to_thread(result.resize, size, Image.Resampling.LANCZOS)
        return await asyncio.to_thread(self._encode_png, result)

    @staticmethod
    def _decode_image_bytes(source: bytes) -> Any:
        from PIL import Image, ImageOps
        with Image.open(io.BytesIO(source)) as opened:
            transposed = ImageOps.exif_transpose(opened)
            return transposed.copy()

    async def _decode(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator import Config
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                work.core_config = Config.model_validate(work.job_config.materialize(work.credential))
                work.image = await asyncio.to_thread(self._decode_image_bytes, work.source)
                from manga_translator.utils import Context
                work.context = Context(input=work.image, result=None, verbose=False)
                await self.runner._prepare_models_once(self.core, work.core_config, work.job_config.payload)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _preprocess(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        if self._preprocess_needs_gpu(works):
            async with self.gpu:
                return await self._preprocess_unlocked(works)
        return await self._preprocess_unlocked(works)

    async def _preprocess_unlocked(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator import Colorizer
        from manga_translator.utils import load_image
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                c, ctx = work.core_config, work.context
                ctx.img_colorized = await self.core.colorize(c, ctx) if c.colorizer.colorizer != Colorizer.none else ctx.input
                ctx.upscaled = await self.core.upscale(c, ctx) if c.upscale.upscale_ratio else ctx.img_colorized
                ctx.img_rgb, ctx.img_alpha = await asyncio.to_thread(load_image, ctx.upscaled)
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _detect(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        async with self.gpu:
            return await self._detect_unlocked(works)

    async def _detect_unlocked(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.detection import dispatch_batch
        if len(works) > 1:
            d = works[0].core_config.detector
            if hasattr(self.core, "touch_model_usage"):
                self.core.touch_model_usage("detection", d.detector)
            results = await dispatch_batch(
                d.detector,
                [(w.context.img_rgb, d.detection_size, d.text_threshold, d.box_threshold, d.unclip_ratio) for w in works],
                self.core.device,
            )
        else:
            results = [await self.core.detect(works[0].core_config, works[0].context)]
            work = works[0]
            trace = self.core.detection_trace(work.core_config) if hasattr(self.core, "detection_trace") else None
            if work.job_config.payload.get("keepSteps") and trace is not None:
                try:
                    work.context.lab_steps = await asyncio.to_thread(
                        _detection_steps, trace, work.context.img_rgb, work.core_config.detector)
                except Exception:
                    logging.getLogger(__name__).warning("could not keep the detection steps", exc_info=True)
        for work, result in zip(works, results):
            work.context.textlines, work.context.mask_raw, work.context.mask = result
            if work.job_config.payload.get("keepSteps") and work.context.mask_raw is not None:
                try:
                    textmap = await asyncio.to_thread(_text_map, work.context.mask_raw, work.context.img_rgb)
                    if textmap is not None:
                        work.context.lab_steps = {**(work.context.get("lab_steps") or {}), "textmap": textmap}
                except Exception:
                    logging.getLogger(__name__).warning("could not keep the text pixel map", exc_info=True)
            if not work.context.textlines:
                work.context.result, work.completed_early = work.context.upscaled, True
        return works

    async def _ocr(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        async with self.gpu:
            return await self._ocr_unlocked(works)

    async def _ocr_unlocked(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.ocr import dispatch_batch
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        if len(active) > 1:
            c = active[0].core_config.ocr
            if hasattr(self.core, "touch_model_usage"):
                self.core.touch_model_usage("ocr", c.ocr)
            recognized = await dispatch_batch(
                c.ocr,
                [(w.context.img_rgb, w.context.textlines, w.core_config.ocr) for w in active],
                self.core.device,
            )
            for work, textlines in zip(active, recognized):
                filtered = []
                for line in textlines:
                    if line.text.strip():
                        if work.core_config.render.font_color_fg:
                            line.fg_r, line.fg_g, line.fg_b = work.core_config.render.font_color_fg
                        if work.core_config.render.font_color_bg:
                            line.bg_r, line.bg_g, line.bg_b = work.core_config.render.font_color_bg
                        filtered.append(line)
                work.context.textlines = filtered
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
        if self._translation_needs_gpu(works):
            async with self.gpu:
                return await self._translate_unlocked(works)
        return await self._translate_unlocked(works)

    async def _translate_unlocked(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        is_offline = any(self._is_offline_translator_config(w.core_config) for w in active)
        use_cpu_offline_lock = is_offline and not self.core.using_gpu

        async def run_translate(contexts: list[tuple[Any, Any]], batch_size: int) -> Any:
            if use_cpu_offline_lock:
                async with self._offline_translator_lock:
                    return await self.core.translate_contexts(contexts, batch_size)
            return await self.core.translate_contexts(contexts, batch_size)

        try:
            contexts = [(work.context, work.core_config) for work in active]
            translated = await run_translate(contexts, len(active))
            for work, (context, _) in zip(active, translated):
                work.context = context
            return works
        except Exception as batch_error:
            if is_oom(batch_error):
                raise
            if len(works) == 1:
                return [batch_error]
            output: list[PageWork | BaseException] = []
            for work in works:
                if work.completed_early:
                    output.append(work)
                    continue
                try:
                    work.context = (await run_translate([(work.context, work.core_config)], 1))[0][0]
                    output.append(work)
                except Exception as error:
                    output.append(error)
            return output

    async def _mask(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        output: list[PageWork | BaseException] = []
        for work in works:
            try:
                if not work.completed_early and work.context.mask is None:
                    keep = bool(work.job_config.payload.get("keepSteps"))
                    trace: dict[str, Any] | None = {} if keep else None
                    work.context.mask = await self.core.refine_mask(work.core_config, work.context, trace)
                    if keep:
                        steps = {k: v for k, v in (work.context.get("lab_steps") or {}).items() if k not in ("fragments", "crf")}
                        for name, image in (trace or {}).items():
                            encoded = await asyncio.to_thread(_encode_gray, image)
                            if encoded is not None:
                                steps[name] = encoded
                        work.context.lab_steps = steps
                output.append(work)
            except Exception as error:
                output.append(error)
        return output

    async def _inpaint(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        async with self.gpu:
            return await self._inpaint_unlocked(works)

    async def _inpaint_unlocked(self, works: list[PageWork]) -> list[PageWork | BaseException]:
        from manga_translator.inpainting import dispatch_batch
        active = [work for work in works if not work.completed_early]
        if not active:
            return works
        if len(active) > 1:
            c = active[0].core_config.inpainter
            if hasattr(self.core, "touch_model_usage"):
                self.core.touch_model_usage("inpainting", c.inpainter)
            images = await dispatch_batch(
                c.inpainter,
                [(w.context.img_rgb, w.context.mask, w.core_config.inpainter, c.inpainting_size) for w in active],
                self.core.device,
            )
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
                inpainted = None
                if not work.completed_early:
                    # The renderer draws into img_inpainted in place; keep the
                    # clean canvas so the page can be re-rendered after edits.
                    if ctx.img_inpainted is not None:
                        inpainted = ctx.img_inpainted.copy()
                    payload = work.job_config.payload
                    if payload.get("keepSteps"):
                        steps = dict(ctx.get("lab_steps") or {})
                        if getattr(ctx, "mask", None) is not None:
                            steps["mask"] = await asyncio.to_thread(_encode_mask, ctx.mask)
                        if (payload.get("colorizer") or payload.get("upscale")) and getattr(ctx, "img_rgb", None) is not None:
                            steps["prepared"] = await asyncio.to_thread(_encode_rgb, ctx.img_rgb)
                        work.steps = {k: v for k, v in steps.items() if v is not None}
                    ctx.img_rendered = await self.core.render(c, ctx)
                    ctx.result = await asyncio.to_thread(dump_image, ctx.input, ctx.img_rendered, ctx.img_alpha)
                await self.core.revert_upscale(c, ctx)
                try:
                    work.regions, work.base = await asyncio.to_thread(self._capture_regions, work, inpainted)
                except Exception:
                    # Editing is a convenience on top of a finished page; a
                    # capture failure must never fail the translation itself.
                    logging.getLogger(__name__).warning("could not capture editable regions", exc_info=True)
                    work.regions, work.base = None, None
                output.append(work)
            except Exception as error:
                output.append(error)
        return output


class PipelineSession:
    """Job-scoped policy view over the process-wide pipeline engine."""

    def __init__(self, engine: PipelineEngine, policy: PipelinePolicy, service: str = "") -> None:
        self.engine, self.policy = engine, policy
        # Per service and process-wide: what one job learns about a service's
        # rate limit, the next job starts from.
        self._translation_slots = engine.translation_limiter(service, policy.max_concurrency)

    async def start(self) -> None:
        await self.engine.start()

    async def close(self) -> None:
        # Workers and models are intentionally process-owned, not job-owned.
        return None

    async def translate(
        self,
        source: bytes,
        config: JobConfig,
        credential: Credential | None,
        progress: ProgressHook,
        cancellation: asyncio.Event,
        resume_gate: asyncio.Event,
    ) -> PageOutput:
        work = PageWork(
            source,
            config,
            credential,
            progress,
            cancellation,
            resume_gate,
            policy=self.policy,
            translation_slots=self._translation_slots,
        )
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
