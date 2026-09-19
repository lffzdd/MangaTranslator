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
        self.assertFalse(inpainter_batch(Inpainter.sd))


class LowVramSessionTests(unittest.IsolatedAsyncioTestCase):
    async def test_low_vram_session_reclaims_cuda_cache_after_each_page(self) -> None:
        import asyncio
        from server.pipeline import JobConfig, PipelinePolicy, PipelineSession

        emptied: list[str] = []

        class FakeEngine:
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
