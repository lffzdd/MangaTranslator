"""The OCR decoder keeps to a few tensor shapes, and that changes no result.

PyTorch keeps a compiled graph for every tensor shape it meets on Apple GPUs.
A decoder whose tensors grew with every character left gigabytes of them behind
after one volume, until pages were let into the pipeline one at a time.
"""
from __future__ import annotations

import unittest
from unittest.mock import patch

import torch

from manga_translator.ocr import model_48px
from manga_translator.ocr.model_48px import OCR, Model48pxOCR, _fixed_rows
from manga_translator.ocr.xpos_relative_position import XPOS


class OcrFixedShapeTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls) -> None:
        torch.manual_seed(7)
        cls.model = OCR([str(i) for i in range(40)], 64).eval()
        cls.image = torch.randn(3, 3, 48, 64)
        cls.widths = [30, 45, 60]

    def decode(self, image: torch.Tensor, widths: list[int], length: int = 40):
        with torch.inference_mode():
            return self.model.infer_beam_batch_tensor(image, widths, max_seq_length=length)

    def assert_same(self, first, second) -> None:
        self.assertEqual(len(first), len(second))
        for a, b in zip(first, second):
            self.assertEqual(a[0].tolist(), b[0].tolist())
            self.assertAlmostEqual(a[1], b[1], places=4)
            for x, y in zip(a[2:], b[2:]):
                count = len(a[0])
                torch.testing.assert_close(x[:count], y[:count], rtol=1e-3, atol=1e-3)

    def test_rows_are_filled_up_only_on_apple_gpus(self) -> None:
        self.assertEqual([_fixed_rows(n, "mps") for n in (1, 4, 5, 9, 16)], [4, 4, 8, 16, 16])
        self.assertEqual([_fixed_rows(n, "cpu") for n in (1, 5, 13)], [1, 5, 13])

    def test_line_widths_fall_into_few_steps(self) -> None:
        padded = {Model48pxOCR._padded_width(width) for width in range(1, 1025)}
        self.assertLessEqual(len(padded), 10)
        for width in (1, 60, 61, 380, 381, 1500):
            self.assertGreaterEqual(Model48pxOCR._padded_width(width), width + 4)

    def test_padding_leaves_positions_unchanged(self) -> None:
        xpos, x = XPOS(80, 320), torch.randn(2, 5, 80)
        padded = torch.cat([x, torch.zeros(2, 11, 80)], dim=1)
        torch.testing.assert_close(xpos(padded, downscale=True, valid_length=5)[:, :5], xpos(x, downscale=True))

    def test_room_for_the_sequence_does_not_change_the_result(self) -> None:
        with patch.object(OCR, "DECODE_ROOM", 40):
            whole = self.decode(self.image, self.widths)
        self.assert_same(self.decode(self.image, self.widths), whole)

    def test_filler_rows_do_not_change_the_result(self) -> None:
        plain = self.decode(self.image, self.widths)
        filled = torch.cat([self.image, torch.zeros(1, 3, 48, 64)])
        with patch.object(model_48px, "_fixed_rows", lambda count, device: _fixed_rows(count, "mps")):
            self.assert_same(self.decode(filled, self.widths), plain)

    def test_decoder_shapes_do_not_grow_with_the_text(self) -> None:
        shapes = set()
        forward = self.model.decoders.forward

        def record(embd, cache, memory, mask, step):
            shapes.add((tuple(embd.shape), tuple(cache.shape), tuple(memory.shape)))
            return forward(embd, cache, memory, mask, step)

        with patch.object(self.model.decoders, "forward", record):
            self.decode(self.image, self.widths)
        # The first step, then one per doubling of the room (16, 32, 40), each
        # with at most the row counts the batch shrinks through.
        self.assertLessEqual(len(shapes), 1 + 3 * len(self.widths))


if __name__ == "__main__":
    unittest.main()
