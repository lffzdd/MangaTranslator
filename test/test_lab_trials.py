import asyncio
import tempfile
import unittest
from pathlib import Path

import numpy as np
from PIL import Image

from manga_translator.utils import Context, Quadrilateral
from server.lab_trials import TrialMissing, TrialStore
from server.pipeline import JobConfig, PageOutput, PageWork, PipelineEngine


def _page() -> Image.Image:
    return Image.fromarray(np.random.default_rng(1).integers(0, 255, (300, 240, 3), dtype=np.uint8))


class TrialStoreTest(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(tempfile.mkdtemp())
        self.store = TrialStore(self.root, max_trials=3)

    def test_state_round_trips_with_pictures_stored_once(self) -> None:
        page = _page()
        rgb = np.asarray(page).copy()
        mask = (rgb[..., 0] > 128).astype(np.uint8) * 255
        soft = rgb[..., 1].astype(np.float32) / 255
        context = Context(input=page, img_rgb=rgb, mask_raw=mask, soft=soft, textlines=["a"], lab_steps={"db": b"png"})

        self.store.save("t1", "detection", context)
        self.store.save("t1", "ocr", Context(**{**context, "textlines": ["b"]}))
        state = self.store.load("t1", "detection")

        self.assertEqual(state["textlines"], ["a"])
        self.assertEqual(state["lab_steps"], {"db": b"png"})
        np.testing.assert_array_equal(state["img_rgb"], rgb)
        np.testing.assert_array_equal(state["mask_raw"], mask)
        np.testing.assert_array_equal(state["soft"], soft)
        self.assertEqual(state["input"].tobytes(), page.tobytes())
        self.assertEqual(self.store.load("t1", "ocr")["textlines"], ["b"])
        # the page (as PIL and as array), mask and soft map: the second step shares the first one's files
        self.assertEqual(len(list((self.root / "t1" / "blobs").iterdir())), 4)

    def test_missing_steps_and_bad_ids(self) -> None:
        with self.assertRaises(TrialMissing):
            self.store.load("nope", "ocr")
        with self.assertRaises(ValueError):
            self.store.load("../x", "ocr")
        with self.assertRaises(ValueError):
            self.store.save("t1", "render", Context())

    def test_fork_keeps_the_parents_steps_up_to_a_step(self) -> None:
        context = Context(img_rgb=np.asarray(_page()).copy())
        for stage in ("preprocess", "detection", "ocr"):
            self.store.save("parent", stage, Context(**{**context, "stage": stage}))

        self.store.fork("parent", "child", "detection")

        self.assertTrue(self.store.has("child", "detection"))
        self.assertFalse(self.store.has("child", "ocr"))
        self.assertEqual(self.store.load("child", "preprocess")["stage"], "preprocess")

    def test_only_the_newest_trials_are_kept(self) -> None:
        for index in range(5):
            self.store.save(f"t{index}", "detection", Context(n=index))
        kept = sorted(path.name for path in self.root.iterdir())
        self.assertEqual(len(kept), 3)
        self.assertIn("t4", kept)


class _Engine(PipelineEngine):
    """Runs the real stage order with stand-in steps."""

    def __init__(self, root: Path) -> None:
        self.trials = TrialStore(root)
        self.ran: list[str] = []

    async def _submit(self, stage: str, work: PageWork) -> PageWork:
        self.ran.append(stage)
        if stage == "decode":
            work.context = Context(input=_page(), result=None)
            work.core_config = _Config()
        elif stage == "preprocess":
            work.context.img_rgb, work.context.img_alpha = np.asarray(work.context.input).copy(), None
        elif stage == "detection":
            work.context.textlines = [Quadrilateral(np.array([[1, 1], [30, 1], [30, 9], [1, 9]]), "", 0.9)]
            work.context.mask = None
        elif stage == "ocr":
            work.context.textlines[0].text = f"ocr-{len(self.ran)}"
        elif stage == "render":
            work.context.result = work.context.input
        return work


class _Config:
    class render:
        @staticmethod
        def model_dump(mode: str):
            return {}


def _work(payload: dict) -> PageWork:
    async def progress(*_args, **_kwargs):
        return None

    return PageWork(b"", JobConfig(payload, None), None, progress, asyncio.Event(), asyncio.Event())


class StopAndContinueTest(unittest.TestCase):
    def test_stop_after_a_step_then_continue_from_the_next(self) -> None:
        engine = _Engine(Path(tempfile.mkdtemp()))

        output = asyncio.run(engine.execute(_work({"keepSteps": True, "trialId": "a", "stopAfter": "ocr"})))

        self.assertIsInstance(output, PageOutput)
        self.assertEqual(engine.ran, ["decode", "preprocess", "detection", "ocr"])
        self.assertEqual(output.regions["regions"][0]["sourceText"], "ocr-4")
        self.assertTrue(engine.trials.has("a", "ocr"))

        engine.ran.clear()
        asyncio.run(engine.execute(_work({"keepSteps": True, "trialId": "b", "resumeFrom": {"trialId": "a", "stage": "merge"}})))

        self.assertEqual(engine.ran[:2], ["decode", "merge"])
        self.assertTrue(engine.trials.has("b", "ocr"))
        self.assertNotIn("detection", engine.ran)

    def test_rerun_needs_the_kept_step(self) -> None:
        engine = _Engine(Path(tempfile.mkdtemp()))
        with self.assertRaisesRegex(RuntimeError, "no longer kept"):
            asyncio.run(engine.execute(_work({"keepSteps": True, "trialId": "b", "resumeFrom": {"trialId": "a", "stage": "ocr"}})))


if __name__ == "__main__":
    unittest.main()
