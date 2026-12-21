from __future__ import annotations

from types import SimpleNamespace
import unittest
from unittest.mock import AsyncMock, patch

import numpy as np
from pydantic import ValidationError

from manga_translator.config import Config
from manga_translator.manga_translator import MangaTranslator
from manga_translator.mask_refinement import dispatch


class MaskKernelTests(unittest.IsolatedAsyncioTestCase):
    async def test_missing_runtime_override_uses_job_config_default(self) -> None:
        translator = MangaTranslator.__new__(MangaTranslator)
        translator.kernel_size = None
        translator.verbose = False
        context = SimpleNamespace(text_regions=[], img_rgb=np.zeros((8, 8, 3), dtype=np.uint8),
                                  mask_raw=np.zeros((8, 8), dtype=np.uint8))

        with patch("manga_translator.manga_translator.dispatch_mask_refinement", new_callable=AsyncMock) as dispatch_mock:
            await translator._run_mask_refinement(Config(), context)

        self.assertEqual(dispatch_mock.await_args.args[-1], 3)

    async def test_retired_ignore_bubble_does_not_change_the_mask_request(self) -> None:
        # ignore_bubble used to delete text from the inpainting mask that OCR
        # still translated, so translations were drawn over un-erased text.
        translator = MangaTranslator.__new__(MangaTranslator)
        translator.kernel_size = None
        translator.verbose = False
        context = SimpleNamespace(text_regions=[], img_rgb=np.zeros((8, 8, 3), dtype=np.uint8),
                                  mask_raw=np.zeros((8, 8), dtype=np.uint8))

        calls = []
        for value in (0, 10):
            config = Config.model_validate({"ocr": {"ignore_bubble": value}})
            with patch("manga_translator.manga_translator.dispatch_mask_refinement", new_callable=AsyncMock) as dispatch_mock:
                await translator._run_mask_refinement(config, context)
            calls.append(dispatch_mock.await_args)

        self.assertEqual(calls[0], calls[1])

    async def test_mask_dispatch_rejects_invalid_kernel_before_opencv(self) -> None:
        image = np.zeros((8, 8, 3), dtype=np.uint8)
        mask = np.zeros((8, 8), dtype=np.uint8)

        with self.assertRaisesRegex(ValueError, "positive integer"):
            await dispatch([], image, mask, kernel_size=None)


class MaskKernelConfigTests(unittest.TestCase):
    def test_config_rejects_non_positive_kernel(self) -> None:
        with self.assertRaises(ValidationError):
            Config(kernel_size=0)


if __name__ == "__main__":
    unittest.main()
