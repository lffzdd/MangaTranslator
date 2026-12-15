import unittest

import numpy as np

from manga_translator.inpainting.regions import CROP_STEP, inpaint_by_regions, merge_boxes, plan, round_box


def page(width=800, height=600, background=255):
    return np.full((height, width, 3), background, dtype=np.uint8)


def text_at(mask, x, y, w=60, h=20):
    mask[y:y + h, x:x + w] = 255


class Recorder:
    """Stands in for the model: paints what it is given grey and remembers the crops."""

    def __init__(self):
        self.crops = []

    async def __call__(self, crop, crop_mask):
        self.crops.append(crop.shape[:2])
        out = crop.copy()
        out[crop_mask > 127] = 128
        return out


class RegionInpaintingTest(unittest.IsolatedAsyncioTestCase):
    async def test_text_on_a_white_bubble_is_filled_white_without_the_model(self) -> None:
        image, mask = page(), np.zeros((600, 800), np.uint8)
        image[100:120, 100:160] = 0  # black text strokes
        text_at(mask, 100, 100)
        model = Recorder()
        out = await inpaint_by_regions(image, mask, model)
        self.assertEqual(model.crops, [])
        self.assertTrue((out[100:120, 100:160] == 255).all())

    async def test_text_on_a_busy_background_goes_to_the_model_as_a_crop(self) -> None:
        rng = np.random.default_rng(0)
        image = rng.integers(0, 255, (600, 800, 3), dtype=np.uint8)  # screentone-like noise
        mask = np.zeros((600, 800), np.uint8)
        text_at(mask, 300, 300)
        model = Recorder()
        out = await inpaint_by_regions(image, mask, model)
        self.assertEqual(len(model.crops), 1)
        h, w = model.crops[0]
        self.assertLess(h * w, 600 * 800)  # a crop, not the page
        self.assertEqual((h % CROP_STEP, w % CROP_STEP), (0, 0))
        self.assertTrue((out[300:320, 300:360] == 128).all())

    async def test_pixels_outside_the_mask_are_never_changed(self) -> None:
        rng = np.random.default_rng(1)
        image = rng.integers(0, 255, (600, 800, 3), dtype=np.uint8)
        image[50:250, 50:350] = 255  # a white bubble on a busy page
        mask = np.zeros((600, 800), np.uint8)
        text_at(mask, 100, 100)  # inside the bubble
        text_at(mask, 500, 400)  # on the busy part
        out = await inpaint_by_regions(image, mask, Recorder())
        outside = mask <= 127
        self.assertTrue((out[outside] == image[outside]).all())

    def test_strokes_close_together_are_one_patch_far_apart_are_two(self) -> None:
        image, mask = page(), np.zeros((600, 800), np.uint8)
        text_at(mask, 100, 100, w=10)
        text_at(mask, 112, 100, w=10)  # two pixels away: the same line of text
        text_at(mask, 600, 400)
        self.assertEqual(len(plan(image, mask).fills), 2)

    def test_crops_that_overlap_are_merged_and_stay_on_the_page(self) -> None:
        self.assertEqual(merge_boxes([(0, 0, 50, 50), (40, 40, 90, 90), (200, 200, 210, 210)]),
                         [(0, 0, 90, 90), (200, 200, 210, 210)])
        x0, y0, x1, y1 = round_box((770, 10, 800, 30), 800, 600)
        self.assertEqual((x1 - x0, y1 - y0), (CROP_STEP, CROP_STEP))
        self.assertTrue(0 <= x0 and x1 <= 800)


if __name__ == "__main__":
    unittest.main()
