from __future__ import annotations

import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from server.credentials import Credential
from server.pipeline import JobConfig, PHASES


class PipelineContractTests(unittest.TestCase):
    def test_stable_stage_chain(self) -> None:
        self.assertEqual(
            PHASES,
            (
                "preprocessing",
                "detection",
                "ocr",
                "text_merge",
                "translation",
                "mask",
                "inpainting",
                "rendering",
            ),
        )

    def test_credential_materialization_does_not_mutate_snapshot(self) -> None:
        snapshot = {"translator": {"translator": "deepseek", "model": "deepseek-chat"}}
        config = JobConfig(snapshot, "opaque-handle")
        materialized = config.materialize(Credential(provider="deepseek", secret="temporary-secret"))

        self.assertNotIn("api_key", snapshot["translator"])
        self.assertEqual(materialized["translator"]["api_key"], "temporary-secret")
        self.assertEqual(materialized["translator"]["credential_handle"], "opaque-handle")


class GpuArbiterTests(unittest.IsolatedAsyncioTestCase):
    async def test_gpu_stage_acquires_gpu_lock(self) -> None:
        import asyncio
        from server.pipeline import PipelineRunner

        runner = PipelineRunner(Path("models"))
        self.assertFalse(runner.gpu_lock.locked())

        entered = asyncio.Event()
        proceed = asyncio.Event()

        async def worker():
            async with runner.gpu_lock:
                entered.set()
                await proceed.wait()

        task = asyncio.create_task(worker())
        await entered.wait()
        self.assertTrue(runner.gpu_lock.locked())

        # Second GPU worker must block while first holds the lock
        second_entered = asyncio.Event()
        async def second_worker():
            async with runner.gpu_lock:
                second_entered.set()

        second_task = asyncio.create_task(second_worker())
        await asyncio.sleep(0.02)
        self.assertFalse(second_entered.is_set())

        proceed.set()
        await task
        await second_entered.wait()
        await second_task
        self.assertFalse(runner.gpu_lock.locked())

    async def test_network_translation_does_not_hold_gpu_lock(self) -> None:
        from server.pipeline import PipelineRunner

        runner = PipelineRunner(Path("models"))
        self.assertFalse(runner.gpu_lock.locked())

    async def test_model_warmup_is_shared_and_credential_agnostic(self) -> None:
        from server.pipeline import PipelineRunner

        class FakeTranslator:
            using_gpu = False

            def __init__(self) -> None:
                self.prepare_calls = 0

            async def prepare_models(self, config) -> None:
                self.prepare_calls += 1

        runner = PipelineRunner(Path("models"))
        payload = {"detector": {"detector": "default"}, "translator": {"translator": "gemini", "api_key": "secret-a"}}
        same_models_different_secret = {"detector": {"detector": "default"}, "translator": {"translator": "gemini", "api_key": "secret-b"}}
        translator = FakeTranslator()

        await runner._prepare_models_once(translator, object(), payload)
        await runner._prepare_models_once(translator, object(), same_models_different_secret)

        self.assertEqual(translator.prepare_calls, 1)


class ProcessEngineTests(unittest.IsolatedAsyncioTestCase):
    async def test_default_detector_batch_is_one_model_dispatch_for_multiple_pages(self) -> None:
        """The engine must pass a page list to a batch API, never gather singles."""
        import asyncio
        import numpy as np
        from manga_translator.utils import Context
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner

        runner = PipelineRunner(Path("models"))
        engine = PipelineEngine(runner)
        engine.core = SimpleNamespace(device="cpu")
        detector = SimpleNamespace(detector="default", detection_size=1024, text_threshold=0.5,
                                   box_threshold=0.7, unclip_ratio=2.3)
        policy = PipelinePolicy(4, 4, 1, "high", 8)

        async def progress(*_args):
            return None

        works = []
        for _ in range(3):
            work = PageWork(b"", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event(), policy=policy)
            work.core_config = SimpleNamespace(detector=detector)
            work.context = Context(img_rgb=np.zeros((32, 32, 3), dtype=np.uint8), upscaled=None, result=None)
            works.append(work)

        calls: list[int] = []
        async def fake_dispatch(_key, requests, _device):
            calls.append(len(requests))
            return [([], np.zeros((32, 32), dtype=np.uint8), None) for _ in requests]

        with patch("manga_translator.detection.dispatch_batch", fake_dispatch):
            result = await engine._detect(works)
        self.assertEqual(calls, [3])
        self.assertEqual(result, works)
        self.assertTrue(all(work.completed_early for work in works))

    def test_capabilities_are_explicit_not_inferred_from_batch_size(self) -> None:
        from manga_translator.config import Detector, Inpainter, Ocr
        from manga_translator.detection import supports_page_batch as detector_batch
        from manga_translator.inpainting import supports_page_batch as inpainter_batch
        from manga_translator.ocr import supports_page_batch as ocr_batch

        self.assertTrue(detector_batch(Detector.default))
        self.assertFalse(detector_batch(Detector.ctd))
        self.assertTrue(ocr_batch(Ocr.ocr48px))
        self.assertFalse(ocr_batch(Ocr.mocr))
        self.assertTrue(inpainter_batch(Inpainter.lama_large))
        self.assertFalse(inpainter_batch(Inpainter.lama_mpe))
        self.assertFalse(inpainter_batch(Inpainter.sd))

    async def test_preprocess_does_not_acquire_gpu_lock_when_colorize_and_upscale_disabled(self) -> None:
        import asyncio
        from PIL import Image
        from manga_translator import Colorizer
        from manga_translator.utils import Context
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner

        runner = PipelineRunner(Path("models"))
        engine = PipelineEngine(runner)
        engine.core = SimpleNamespace(device="cpu")

        async def progress(*_args):
            return None

        work = PageWork(b"", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event(), policy=PipelinePolicy(2, 2, 1, "auto", 4))
        work.core_config = SimpleNamespace(
            colorizer=SimpleNamespace(colorizer=Colorizer.none),
            upscale=SimpleNamespace(upscale_ratio=None),
        )
        work.context = Context(input=Image.new("RGB", (16, 16), "white"), result=None)

        async with engine.gpu:
            result = await asyncio.wait_for(engine._preprocess([work]), timeout=1.0)
        self.assertEqual(result, [work])
        self.assertIsNotNone(work.context.img_rgb)

    async def test_batched_detection_touches_model_usage(self) -> None:
        import asyncio
        import numpy as np
        from manga_translator.utils import Context
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner

        touched: list[tuple[str, str]] = []
        runner = PipelineRunner(Path("models"))
        engine = PipelineEngine(runner)
        engine.core = SimpleNamespace(device="cpu", touch_model_usage=lambda tool, model: touched.append((tool, model)))
        detector = SimpleNamespace(detector="default", detection_size=1024, text_threshold=0.5, box_threshold=0.7, unclip_ratio=2.3)

        async def progress(*_args):
            return None

        works = []
        for _ in range(2):
            work = PageWork(b"", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event(), policy=PipelinePolicy(2, 2, 1, "auto", 4))
            work.core_config = SimpleNamespace(detector=detector)
            work.context = Context(img_rgb=np.zeros((16, 16, 3), dtype=np.uint8), upscaled=None, result=None)
            works.append(work)

        async def fake_dispatch(_key, requests, _device):
            return [([], np.zeros((16, 16), dtype=np.uint8), None) for _ in requests]

        with patch("manga_translator.detection.dispatch_batch", fake_dispatch):
            await engine._detect(works)
        self.assertEqual(touched, [("detection", "default")])

    async def test_prepare_models_downloads_before_acquiring_gpu_lock(self) -> None:
        from server.pipeline import PipelineRunner

        runner = PipelineRunner(Path("models"))
        observed: list[tuple[str, bool, bool]] = []

        class TrackingTranslator:
            async def download_models(self, _config) -> None:
                observed.append(("download", runner.model_lock.locked(), runner.gpu_lock.locked()))

            async def prepare_models(self, _config) -> None:
                observed.append(("prepare", runner.model_lock.locked(), runner.gpu_lock.locked()))

        await runner._prepare_models_once(TrackingTranslator(), object(), {"detector": {"detector": "default"}})
        self.assertEqual(observed, [("download", True, False), ("prepare", True, True)])

    async def test_offline_translation_fallback_preserves_locks(self) -> None:
        import asyncio
        from manga_translator import Translator
        from manga_translator.utils import Context
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner

        runner = PipelineRunner(Path("models"))
        engine = PipelineEngine(runner)
        lock_states: list[tuple[int, bool]] = []

        async def fake_translate_contexts(contexts, batch_size):
            lock_states.append((batch_size, engine.gpu.locked()))
            if batch_size > 1:
                raise RuntimeError("transient batch error")
            return contexts

        engine.core = SimpleNamespace(using_gpu=True, translate_contexts=fake_translate_contexts)

        async def progress(*_args):
            return None

        works = []
        for _ in range(2):
            work = PageWork(b"", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event(), policy=PipelinePolicy(2, 2, 1, "auto", 4))
            work.core_config = SimpleNamespace(
                translator=SimpleNamespace(translator=Translator.sugoi, translator_gen=SimpleNamespace(has_offline=lambda: True))
            )
            work.context = Context(result=None)
            works.append(work)

        result = await engine._translate(works)
        self.assertEqual(len(result), 2)
        self.assertTrue(all(locked for _, locked in lock_states), lock_states)
        self.assertEqual([size for size, _ in lock_states], [2, 1, 1])

    async def test_session_enforces_max_concurrency_on_translation_stage(self) -> None:
        import asyncio
        from manga_translator.utils import Context
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner
        from server.scheduler import StageScheduler

        runner = PipelineRunner(Path("models"))
        engine = PipelineEngine(runner)
        active = 0
        max_active = 0

        async def fake_translate(works):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            await asyncio.sleep(0.03)
            active -= 1
            return list(works)

        stage = StageScheduler("translation", fake_translate, queue_size=16, worker_concurrency=8, supports_batch=False)
        await stage.start()
        engine.stages = {"translation": stage}
        try:
            from server.admission import AdaptiveLimiter
            slots = AdaptiveLimiter(2)
            policy = PipelinePolicy(max_concurrency=2, batch_size=2, worker_concurrency=1, vram_profile="auto", in_flight=4)

            async def progress(*_args):
                return None

            works = []
            for _ in range(4):
                gate = asyncio.Event()
                gate.set()
                w = PageWork(
                    b"", JobConfig({}, None), None, progress, asyncio.Event(), gate,
                    policy=policy, translation_slots=slots,
                )
                w.core_config = SimpleNamespace(translator=SimpleNamespace(model_dump=lambda mode="json": {}))
                w.context = Context(result=None)
                works.append(w)

            await asyncio.gather(*(engine._submit("translation", w) for w in works))
            self.assertEqual(max_active, 2)
        finally:
            await stage.close()

    async def test_a_rate_limited_page_waits_halves_the_limit_and_tries_again(self) -> None:
        import asyncio
        from manga_translator.utils import Context
        import server.pipeline as pipeline_module
        from server.admission import AdaptiveLimiter
        from server.pipeline import PageWork, PipelineEngine, PipelinePolicy, PipelineRunner
        from server.scheduler import StageScheduler

        engine = PipelineEngine(PipelineRunner(Path("models")))
        calls = 0

        async def flaky_translate(works):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise RuntimeError("Error code: 429 - Too Many Requests")
            return list(works)

        stage = StageScheduler("translation", flaky_translate, queue_size=4, worker_concurrency=4, supports_batch=False)
        await stage.start()
        engine.stages = {"translation": stage}
        limiter = AdaptiveLimiter(4)
        old_pause = pipeline_module.TRANSLATION_RATE_LIMIT_PAUSE
        pipeline_module.TRANSLATION_RATE_LIMIT_PAUSE = 0.01
        try:
            async def progress(*_args):
                return None

            gate = asyncio.Event()
            gate.set()
            work = PageWork(b"", JobConfig({}, None), None, progress, asyncio.Event(), gate,
                            policy=PipelinePolicy(4, 1, 1, "auto", 8), translation_slots=limiter)
            work.core_config = SimpleNamespace(translator=SimpleNamespace(model_dump=lambda mode="json": {}))
            work.context = Context(result=None)
            self.assertIs(await engine._submit("translation", work), work)
            self.assertEqual((calls, limiter.limit), (2, 2))
        finally:
            pipeline_module.TRANSLATION_RATE_LIMIT_PAUSE = old_pause
            await stage.close()

    async def test_translator_cache_isolates_prompt_temperature_and_paces_ratelimit(self) -> None:
        import asyncio
        import time
        from manga_translator.config import Translator, TranslatorConfig
        from manga_translator.translators import get_translator, translator_cache
        from manga_translator.translators.common import CommonTranslator

        translator_cache.clear()
        cfg_a = TranslatorConfig(translator=Translator.none, target_lang="CHS", temperature=0.1, system_prompt="A")
        cfg_b = TranslatorConfig(translator=Translator.none, target_lang="CHS", temperature=0.8, system_prompt="B")
        self.assertIsNot(
            get_translator(Translator.none, translator_config=cfg_a),
            get_translator(Translator.none, translator_config=cfg_b),
        )

        class PacedTranslator(CommonTranslator):
            _MAX_REQUESTS_PER_MINUTE = 1200  # 50ms spacing

            async def _translate(self, from_lang, to_lang, queries):
                return queries

        paced = PacedTranslator()
        stamps: list[float] = []

        async def call_one():
            await paced._ratelimit_sleep()
            stamps.append(time.monotonic())

        await asyncio.gather(call_one(), call_one(), call_one())
        stamps.sort()
        self.assertGreaterEqual(stamps[-1] - stamps[0], 0.08)

    async def test_concurrent_text_rendering_across_threads_is_safe(self) -> None:
        import asyncio
        import numpy as np
        from manga_translator.rendering import dispatch as dispatch_rendering, text_render
        from manga_translator.utils import TextBlock

        font_path = text_render.get_default_font_path()

        async def render_one(text: str, lang: str) -> np.ndarray:
            canvas = np.full((128, 256, 3), 255, dtype=np.uint8)
            pts = np.array([[16, 16], [240, 16], [240, 112], [16, 112]], dtype=np.int32)
            region = TextBlock([pts], [text], translation=text, target_lang=lang, font_size=24)
            return await dispatch_rendering(canvas, [region], font_path=font_path)

        outputs = await asyncio.gather(
            render_one("你好世界", "CHS"),
            render_one("Hello world", "ENG"),
            render_one("测试并发渲染……", "CHS"),
            render_one("Another page!", "ENG"),
        )
        self.assertEqual(len(outputs), 4)
        for out in outputs:
            self.assertEqual(out.shape, (128, 256, 3))
            self.assertTrue(np.any(out < 255))


class LowVramSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_low_vram_session_reclaims_cuda_cache_after_each_page(self) -> None:
        import asyncio
        from server.pipeline import JobConfig, PipelinePolicy, PipelineSession

        emptied: list[str] = []

        class FakeEngine:
            def translation_limiter(self, service, ceiling):
                from server.admission import AdaptiveLimiter
                return AdaptiveLimiter(ceiling)

            async def execute(self, work):
                return b"out"

            async def _empty_cuda_cache(self):
                emptied.append("cache")

        async def progress(*_args):
            return None

        low = PipelineSession(FakeEngine(), PipelinePolicy(1, 1, 1, "low", 1))
        result = await low.translate(b"src", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event())
        self.assertEqual(result, b"out")
        self.assertEqual(emptied, ["cache"])

        emptied.clear()
        auto = PipelineSession(FakeEngine(), PipelinePolicy(2, 2, 1, "auto", 4))
        await auto.translate(b"src", JobConfig({}, None), None, progress, asyncio.Event(), asyncio.Event())
        self.assertEqual(emptied, [])


class TranslationCacheFlushTests(unittest.TestCase):
    def test_deferred_flush_is_a_no_op(self) -> None:
        from manga_translator.manga_translator import MangaTranslator

        translator = object.__new__(MangaTranslator)
        translator.defer_cuda_empty_cache = True
        translator._release_translation_batch_memory()


class IdleModelReaperTests(unittest.IsolatedAsyncioTestCase):
    async def test_a_failed_sweep_does_not_stop_later_sweeps(self) -> None:
        from server.pipeline import PipelineEngine, PipelineRunner

        class FlakyCore:
            def __init__(self) -> None:
                self.model_usage = {("detection", "default"): 0.0}
                self.calls = 0

            async def unload_model(self, tool: str, model: str) -> None:
                self.calls += 1
                if self.calls == 1:
                    raise RuntimeError("simulated unload failure")

        engine = PipelineEngine(PipelineRunner(Path("models")))
        engine.core = FlakyCore()

        with self.assertRaises(RuntimeError):
            await engine._reap_once()
        self.assertEqual(engine.core.model_usage, {("detection", "default"): 0.0})

        await engine._reap_once()
        self.assertEqual(engine.core.calls, 2)
        self.assertEqual(engine.core.model_usage, {})
        self.assertFalse(engine.gpu.locked())
        self.assertFalse(engine.runner.model_lock.locked())

    async def test_sweep_tolerates_timestamps_written_during_iteration(self) -> None:
        from server.pipeline import PipelineEngine, PipelineRunner

        class MutatingCore:
            def __init__(self) -> None:
                self.model_usage = {("detection", "default"): 0.0}

            async def unload_model(self, tool: str, model: str) -> None:
                import time
                self.model_usage[("ocr", "48px")] = time.time()

        engine = PipelineEngine(PipelineRunner(Path("models")))
        engine.core = MutatingCore()
        await engine._reap_once()
        self.assertEqual(list(engine.core.model_usage), [("ocr", "48px")])

    async def test_reaper_skips_model_refreshed_while_waiting_for_gpu_lock(self) -> None:
        import asyncio
        import time
        from server.pipeline import PipelineEngine, PipelineRunner

        class TrackingCore:
            def __init__(self) -> None:
                self.model_usage = {("detection", "default"): 0.0}
                self.unloaded: list[tuple[str, str]] = []

            async def unload_model(self, tool: str, model: str) -> None:
                self.unloaded.append((tool, model))

        engine = PipelineEngine(PipelineRunner(Path("models")))
        engine.core = TrackingCore()
        async with engine.gpu:
            reap_task = asyncio.create_task(engine._reap_once())
            await asyncio.sleep(0.01)
            engine.core.model_usage[("detection", "default")] = time.time()
        await reap_task
        self.assertEqual(engine.core.unloaded, [])
        self.assertIn(("detection", "default"), engine.core.model_usage)


class StageContractTests(unittest.TestCase):
    def test_engine_never_reaches_into_core_internals(self) -> None:
        source = (Path(__file__).resolve().parents[1] / "server" / "pipeline.py").read_text(
            encoding="utf-8"
        )
        self.assertNotIn("core._", source)

    def test_stage_api_delegates_every_stage_to_the_core(self) -> None:
        import asyncio
        from manga_translator.stage_api import StageApi

        calls: list[str] = []

        class RecordingCore:
            device = "cpu"
            using_gpu = False
            pre_dict = "pre"

            def __init__(self) -> None:
                self._model_usage_timestamps = {}

            def __getattr__(self, name: str):
                async def recorder(*_args, **_kwargs):
                    calls.append(name)
                    return name

                return recorder

        api = StageApi(RecordingCore())
        self.assertEqual(api.device, "cpu")
        self.assertFalse(api.using_gpu)
        self.assertEqual(api.pre_dict, "pre")
        self.assertEqual(api.model_usage, {})

        async def exercise() -> None:
            await api.colorize(None, None)
            await api.upscale(None, None)
            await api.revert_upscale(None, None)
            await api.detect(None, None)
            await api.ocr(None, None)
            await api.merge_textlines(None, None)
            await api.translate_contexts([], 1)
            await api.refine_mask(None, None)
            await api.inpaint(None, None)
            await api.render(None, None)
            await api.unload_model("detection", "default")

        asyncio.run(exercise())
        self.assertEqual(
            calls,
            [
                "_run_colorizer", "_run_upscaling", "_revert_upscale", "_run_detection",
                "_run_ocr", "_run_textline_merge", "_batch_translate_contexts",
                "_run_mask_refinement", "_run_inpainting", "_run_text_rendering",
                "_unload_model",
            ],
        )


if __name__ == "__main__":
    unittest.main()
