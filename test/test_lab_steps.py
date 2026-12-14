"""What a lab trial keeps of detection and mask refinement."""

import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import cv2
import numpy as np

from manga_translator.detection.default import _trace
from manga_translator.detection.default_utils.dbnet_utils import SegDetectorRepresenter
from manga_translator.mask_refinement.text_mask_utils import complete_mask, complete_mask_fill
from manga_translator.utils import Quadrilateral
from server.pipeline import _detection_steps
from server.storage import Storage


def probability_map() -> np.ndarray:
    """Two confident text lines and one faint blob, in a 64x64 map."""
    prob = np.zeros((64, 64), np.float32)
    prob[8:14, 6:40] = 0.95
    prob[30:36, 6:40] = 0.9
    prob[50:56, 44:58] = 0.55
    return prob


class DetectionTraceTests(unittest.TestCase):
    def test_every_candidate_is_recorded_with_why_it_was_dropped(self) -> None:
        candidates: list[dict] = []
        representer = SegDetectorRepresenter(thresh=0.5, box_thresh=0.7, unclip_ratio=2.3)
        boxes, scores = representer({"shape": [(64, 64)]}, probability_map()[None, None], trace=candidates)

        kept = [c for c in candidates if "box" in c]
        dropped = [c for c in candidates if c.get("dropped")]
        self.assertEqual(len(kept), 2)
        self.assertEqual([c["dropped"] for c in dropped], ["score"])
        self.assertAlmostEqual(dropped[0]["score"], 0.55, places=2)
        kept_boxes = sorted(tuple(map(tuple, c["box"])) for c in kept)
        real_boxes = sorted(tuple(map(tuple, b)) for b in boxes[0] if b.sum() > 0)
        self.assertEqual(kept_boxes, real_boxes)

    def test_trace_is_scaled_to_the_image(self) -> None:
        candidates = [{"contour": [[6, 8], [39, 8], [39, 13], [6, 13]], "rect": [[6, 8], [39, 8], [39, 13], [6, 13]],
                       "score": 0.9512, "box": [[12, 14], [80, 14], [80, 28], [12, 28]]},
                      {"contour": [[1, 1], [2, 2]], "rect": [[1, 1], [2, 2]], "score": 0.2, "dropped": "score"}]
        # A 64x64 map for a 128x128 detection canvas holding a 200x100 image
        # scaled by 0.64 (ratio = 1 / 0.64).
        trace = _trace((100, 200), probability_map(), (128, 128), 1 / 0.64, 1 / 0.64, candidates)

        self.assertEqual(trace["probability"].shape, (100, 200))
        self.assertEqual(trace["probability"].dtype, np.uint8)
        first, second = trace["candidates"]
        self.assertEqual(first["contour"][0], [round(6 * 2 / 0.64), round(8 * 2 / 0.64)])
        self.assertEqual(first["box"][0], [round(12 / 0.64), round(14 / 0.64)])
        self.assertEqual(first["score"], 0.951)
        self.assertNotIn("dropped", first)
        self.assertEqual(second["dropped"], "score")
        self.assertNotIn("box", second)

    def test_detection_steps_are_cropped_to_the_page(self) -> None:
        trace = {"probability": np.full((120, 220), 200, np.uint8), "candidates": []}
        detector = SimpleNamespace(text_threshold=0.5, box_threshold=0.7, unclip_ratio=2.3)
        steps = _detection_steps(trace, np.zeros((100, 200, 3), np.uint8), detector)

        heat = cv2.imdecode(np.frombuffer(steps["db"], np.uint8), cv2.IMREAD_UNCHANGED)
        self.assertEqual(heat.shape, (100, 200))
        document = json.loads(steps["candidates"])
        self.assertEqual((document["width"], document["height"]), (200, 100))
        self.assertEqual(document["boxThreshold"], 0.7)


class MaskTraceTests(unittest.TestCase):
    def test_fragments_outside_every_text_line_are_dropped(self) -> None:
        image = np.full((120, 160, 3), 255, np.uint8)
        mask = np.zeros((120, 160), np.uint8)
        mask[20:30, 20:30] = 255  # a stroke inside the text line
        mask[90:100, 120:130] = 255  # a speck far from any text line
        cv2.rectangle(image, (20, 20), (30, 30), (0, 0, 0), -1)
        line = Quadrilateral(np.array([[15, 15], [60, 15], [60, 35], [15, 35]]), "", 1.0)
        trace: dict = {}

        final = complete_mask(image, mask, [line], dilation_offset=0, trace=trace)

        fragments = trace["fragments"]
        self.assertEqual(fragments[25, 25], 255)
        self.assertEqual(fragments[95, 125], 128)
        self.assertEqual(fragments[5, 5], 0)
        self.assertEqual(trace["crf"].shape, mask.shape)
        self.assertGreater(final[25, 25], 0)
        self.assertEqual(final[95, 125], 0)

    def test_unsure_pixels_on_the_background_are_dropped(self) -> None:
        # Dense text: the detector's coarse mask covers the whole line, but it
        # is only sure about the strokes. The CRF must keep to the strokes
        # instead of filling the line box.
        from manga_translator.mask_refinement.text_mask_utils import refine_mask

        image = np.full((24, 120, 3), 255, np.uint8)
        for x in range(6, 114, 12):
            cv2.rectangle(image, (x, 5), (x + 3, 18), (0, 0, 0), -1)
        coarse = np.full((24, 120), 255, np.uint8)
        confidence = np.where(image[..., 0] < 128, 240, 90).astype(np.uint8)

        refined = refine_mask(image, coarse, confidence)

        strokes = image[..., 0] < 128
        self.assertGreater((refined[strokes] > 0).mean(), 0.95)
        self.assertLess((refined[~strokes] > 0).mean(), 0.2)

    def test_fill_erases_whole_boxes(self) -> None:
        filled = complete_mask_fill([(10, 10, 20, 5)], (40, 50))
        self.assertEqual(filled.shape, (40, 50))
        self.assertEqual(int(filled[12, 20]), 255)
        self.assertEqual(int(filled[30, 40]), 0)


class StepFileTests(unittest.TestCase):
    def test_step_files_round_trip_and_are_removed_with_the_page(self) -> None:
        with tempfile.TemporaryDirectory() as temporary:
            storage = Storage(Path(temporary))
            try:
                storage.upsert_project({"id": "p", "title": "Book"})
                storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
                ok, png = cv2.imencode(".png", np.zeros((4, 4), np.uint8))
                storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, png.tobytes())
                storage.save_page_step("pg", "candidates", b'{"candidates":[]}')
                storage.save_page_step("pg", "db", png.tobytes())

                self.assertEqual(storage.read_page_step("pg", "candidates"), b'{"candidates":[]}')
                self.assertTrue(storage.resolve_file("projects/p/steps/pg.candidates.json").is_file())
                with self.assertRaises(ValueError):
                    storage.save_page_step("pg", "nonsense", b"")

                storage.save_page_step("pg", "db", None)
                self.assertIsNone(storage.read_page_step("pg", "db"))
                storage.delete_page("pg")
                self.assertFalse(storage.resolve_file("projects/p/steps/pg.candidates.json").is_file())
            finally:
                storage.close()


if __name__ == "__main__":
    unittest.main()
