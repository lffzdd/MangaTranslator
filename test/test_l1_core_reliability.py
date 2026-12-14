from __future__ import annotations

import asyncio
import logging
import tempfile
import unittest
from io import BytesIO
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

import numpy as np
from PIL import Image

from manga_translator.config import Config, Translator, TranslatorConfig
from manga_translator.detection.common import CommonDetector
from manga_translator.rendering import dispatch as dispatch_rendering, text_render
from manga_translator.translators.common import InvalidServerResponse
from manga_translator.utils import Quadrilateral, TextBlock
from manga_translator.utils.generic import download_url_with_progressbar, dump_image, load_image
from server.pipeline import PipelineEngine, PipelineRunner


class CoreL1ReliabilityTests(unittest.IsolatedAsyncioTestCase):
    def test_load_image_scales_16bit_preserves_la_and_pipeline_encodes_cmyk_and_exif(self) -> None:
        # 16-bit grayscale mid-gray (~32768 -> 128) must not be blown out to 255.
        arr16 = np.full((16, 16), 32768, dtype=np.uint16)
        img16 = Image.fromarray(arr16, mode="I;16")
        rgb16, alpha16 = load_image(img16)
        self.assertIsNone(alpha16)
        self.assertEqual(int(rgb16[0, 0, 0]), 128)

        # LA image with transparent pixel must composite onto white, not black.
        la = Image.new("LA", (8, 8), (0, 0))
        rgb_la, alpha_la = load_image(la)
        self.assertIsNotNone(alpha_la)
        self.assertEqual(tuple(rgb_la[0, 0].tolist()), (255, 255, 255))

        # dump_image resizes mismatched alpha cleanly without crashing.
        upscaled_rgb = np.full((16, 16, 3), 200, dtype=np.uint8)
        dumped = dump_image(la, upscaled_rgb, alpha_la)
        self.assertEqual(dumped.size, (16, 16))
        self.assertEqual(dumped.mode, "RGBA")

        # CMYK result encodes cleanly to PNG in PipelineEngine._encode_png.
        cmyk = Image.new("CMYK", (16, 16), (0, 255, 0, 0))
        png_bytes = PipelineEngine._encode_png(cmyk)
        with Image.open(BytesIO(png_bytes)) as decoded:
            self.assertEqual(decoded.format, "PNG")
            self.assertEqual(decoded.mode, "RGB")

        # EXIF orientation=6 (90 deg CW) on 20x10 landscape becomes 10x20 upright.
        raw = Image.new("RGB", (20, 10), "white")
        exif = raw.getexif()
        exif[0x0112] = 6
        buf = BytesIO()
        raw.save(buf, format="JPEG", exif=exif)
        decoded_exif = PipelineEngine._decode_image_bytes(buf.getvalue())
        self.assertEqual(decoded_exif.size, (10, 20))

    async def test_disable_font_border_and_negative_edge_coords_do_not_crash_or_drop_text(self) -> None:
        font_path = text_render.get_default_font_path()
        canvas = np.full((128, 256, 3), 255, dtype=np.uint8)
        # Region hugging top-left corner (0, 0) so scaling produces negative dst_points.
        pts = np.array([[0, 0], [120, 0], [120, 48], [0, 48]], dtype=np.int32)
        region = TextBlock([pts], ["测试无描边"], translation="测试无描边", target_lang="CHS", font_size=24)

        rendered = await dispatch_rendering(
            canvas,
            [region],
            font_path=font_path,
            disable_font_border=True,
        )
        self.assertEqual(rendered.shape, (128, 256, 3))
        # Text must actually be drawn onto the top-left region rather than dropped by negative slicing.
        self.assertTrue(np.any(rendered[:64, :140] < 255))

    def test_remove_border_drops_side_padding_and_degenerate_quad_is_safe(self) -> None:
        class DummyDetector(CommonDetector):
            async def _detect(self, *args, **kwargs):
                return [], None, None

        detector = DummyDetector()
        img = np.zeros((400, 400, 3), dtype=np.uint8)
        raw_mask = np.zeros((400, 400), dtype=np.uint8)
        # Box inside right padding: x1 >= old_w (200), y1 < old_h (200)
        pad_box = Quadrilateral(np.array([[220, 10], [260, 10], [260, 50], [220, 50]], dtype=np.int32), "", 0.9)
        kept, _, _ = detector._remove_border(img, 200, 200, [pad_box], raw_mask, None)
        self.assertEqual(kept, [])

        # Degenerate zero-width quadrilateral must not raise in get_transformed_region.
        zero_quad = Quadrilateral(np.array([[10, 10], [10, 10], [10, 50], [10, 50]], dtype=np.int32), "", 0.9)
        patch_img = zero_quad.get_transformed_region(img, "h", 48)
        self.assertEqual(patch_img.ndim, 3)

    def test_download_range_resume_handles_200_and_416_without_corrupting(self) -> None:
        class FakeResponse:
            def __init__(self, status_code: int, payload: bytes, headers: dict[str, str] | None = None):
                self.status_code = status_code
                self._payload = payload
                self.headers = headers or {"content-length": str(len(payload)), "Accept-Ranges": "bytes"}
                self.ok = 200 <= status_code < 300

            def iter_content(self, chunk_size: int = 1024):
                for i in range(0, len(self._payload), chunk_size):
                    yield self._payload[i : i + chunk_size]

            def close(self) -> None:
                pass

        with tempfile.TemporaryDirectory() as tmp:
            dest = Path(tmp) / "model.bin.part"
            # Case 1: Server ignores Range and returns 200 OK while still advertising Accept-Ranges: bytes.
            dest.write_bytes(b"stale-prefix")
            with patch("manga_translator.utils.generic.requests.get", return_value=FakeResponse(200, b"FRESH_BODY")):
                download_url_with_progressbar("https://example.invalid/model.bin", str(dest))
            self.assertEqual(dest.read_bytes(), b"FRESH_BODY")

            # Case 2: Stale oversized partial triggers 416 Range Not Satisfiable -> unlink and restart cleanly.
            dest.write_bytes(b"oversized-corrupt-partial-file")
            calls = [FakeResponse(416, b""), FakeResponse(200, b"CLEAN_RETRY")]
            with patch("manga_translator.utils.generic.requests.get", side_effect=calls):
                download_url_with_progressbar("https://example.invalid/model.bin", str(dest))
            self.assertEqual(dest.read_bytes(), b"CLEAN_RETRY")

    async def test_deepseek_iterates_all_chunks_and_raises_on_split_exhaustion(self) -> None:
        from manga_translator.translators.deepseek import DeepseekTranslator

        translator = object.__new__(DeepseekTranslator)
        translator.logger = SimpleNamespace(debug=lambda *a: None, info=lambda *a: None, warning=lambda *a: None, error=lambda *a: None)
        translator._RETRY_ATTEMPTS = 1
        translator._TIMEOUT = 5
        translator._TIMEOUT_RETRY_ATTEMPTS = 0
        translator.token_count = 0
        translator.token_count_last = 0
        translator._custom_temperature = 0.3
        translator.config = {}
        translator._config_key = "deepseek"
        translator._ensure_client = lambda: None
        translator._format_prompt_log = lambda lang, prompt: prompt

        # Force two prompt chunks for 2 queries.
        def two_chunks(_from, _to, queries):
            if len(queries) > 1:
                yield "<|1|>" + queries[0], 1
                yield "<|1|>" + queries[1], 1
            else:
                yield "<|1|>" + queries[0], 1

        translator._assemble_prompts = two_chunks
        translator._request_translation = lambda _to, prompt: asyncio.sleep(0, result="<|1|>TR:" + prompt.split("<|1|>", 1)[1])

        result = await translator._translate("auto", "CHS", ["hello", "world"])
        self.assertEqual(result, ["TR:hello", "TR:world"])

        # Persistent malformed response must raise InvalidServerResponse instead of returning [''].
        translator._request_translation = lambda _to, _prompt: asyncio.sleep(0, result="no-prefix-at-all")
        with self.assertRaises(InvalidServerResponse):
            await translator._translate("auto", "CHS", ["hello"])

    async def test_gemini_translator_raises_structured_error_when_response_text_is_none(self) -> None:
        from types import SimpleNamespace
        from manga_translator.translators.gemini import GeminiTranslator

        translator = object.__new__(GeminiTranslator)
        translator.logger = logging.getLogger("test.gemini")
        translator.model = "gemini-2.5-flash"
        translator.token_count = 0
        translator.token_count_last = 0
        translator.safety_settings = []
        translator.config = None
        translator._config_key = "gemini"
        translator._custom_temperature = 0.3
        translator._custom_system_prompt = None
        translator.formatLog = lambda _vals: "prompt"
        translator._ensure_context_cache = lambda _lang: asyncio.sleep(0, result=False)
        translator.get_chat_sample = lambda _lang: None

        class FakeModels:
            async def generate_content(self, **_kwargs):
                return SimpleNamespace(
                    usage_metadata=SimpleNamespace(prompt_token_count=10, total_token_count=10),
                    text=None,
                    candidates=[SimpleNamespace(finish_reason="SAFETY")],
                )

        translator.client = SimpleNamespace(aio=SimpleNamespace(models=FakeModels()))
        with self.assertRaises(InvalidServerResponse) as ctx:
            await translator._request_translation("CHS", "<|1|>hello")
        self.assertIn("safety filter", str(ctx.exception).lower())

    async def test_gemini_request_gives_up_when_the_server_never_answers(self) -> None:
        from types import SimpleNamespace
        from manga_translator.translators.gemini import GeminiTranslator

        translator = object.__new__(GeminiTranslator)
        translator._TIMEOUT = 0.05

        class SilentModels:
            async def generate_content(self, **_kwargs):
                await asyncio.sleep(3600)

        translator.client = SimpleNamespace(aio=SimpleNamespace(models=SilentModels()))
        with self.assertRaises(asyncio.TimeoutError):
            await translator._generate(model="m", contents=[], config=None)

    async def test_gemini_retries_timeouts_then_fails_the_batch(self) -> None:
        from manga_translator.translators.gemini import GeminiTranslator

        translator = object.__new__(GeminiTranslator)
        translator.logger = logging.getLogger("test.gemini")
        translator.model = "gemini-2.5-flash"
        translator.config = None
        translator._config_key = "gemini"
        translator._custom_temperature = 0.3
        translator._capabilities_model = translator.model
        translator._TIMEOUT = 0.05
        translator._TIMEOUT_RETRY_PAUSE = 0
        translator._cooldown_until = 0
        translator._ensure_client = lambda: None
        translator._assemble_prompts = lambda _f, _t, queries: iter([("<|1|>" + queries[0], 1)])
        calls = 0

        async def never_answers(_to, _prompt):
            nonlocal calls
            calls += 1
            raise asyncio.TimeoutError()

        translator._request_translation = never_answers
        with self.assertRaises(TimeoutError) as ctx:
            await translator._translate("auto", "CHS", ["hello"])
        self.assertEqual(calls, translator._TIMEOUT_RETRY_ATTEMPTS)
        self.assertIn("没有回应", str(ctx.exception))

    def test_complete_mask_returns_none_when_textlines_empty(self) -> None:
        from manga_translator.mask_refinement.text_mask_utils import complete_mask

        img = np.zeros((128, 128, 3), dtype=np.uint8)
        raw_mask = np.zeros((128, 128), dtype=np.uint8)
        # Non-empty raw mask with 0 surviving textlines used to crash with
        # ValueError: attempt to get argmax of an empty sequence.
        raw_mask[20:60, 20:60] = 255
        self.assertIsNone(complete_mask(img, raw_mask, []))

    async def test_openai_translator_raises_when_batch_fails(self) -> None:
        from manga_translator.translators.chatgpt import OpenAITranslator

        translator = object.__new__(OpenAITranslator)
        translator._assemble_prompts = lambda _f, _t, q: iter([("<|1|>hi", len(q))])

        async def failing_batch(*_args, **_kwargs):
            return False, ["hi"]

        translator._translate_batch = failing_batch
        with self.assertRaises(InvalidServerResponse):
            await translator._translate("auto", "CHS", ["hi"])

    async def test_runner_start_failure_does_not_poison_engine(self) -> None:
        runner = PipelineRunner(Path("models"))
        attempts = 0

        async def flaky_start(self_engine):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("transient init failure")
            self_engine.started = True

        with patch.object(PipelineEngine, "start", flaky_start):
            with self.assertRaises(RuntimeError):
                await runner.start()
            self.assertIsNone(runner._engine)
            await runner.start()
            self.assertIsNotNone(runner._engine)
            self.assertTrue(runner._engine.started)

    def test_prompt_index_tags_strip_malformed_variants_without_corrupting_dialogue(self) -> None:
        from manga_translator.translators.common_gpt import strip_prompt_index_tags
        from manga_translator.translators.gemini import GeminiTranslator

        translator = object.__new__(GeminiTranslator)
        raw = "<|1|>无论对手是谁\n<|7|+>作为女仆来说，这些话有些越权了\n<|3%|>人家能来到这里真是太好了\n<|9才>哥哥虽然总说我只是个小孩子\n<|5|>伤害 < 100 > 防御"
        parsed = translator._parse_response(raw, ["a", "b", "c", "d", "e"])
        cleaned = [strip_prompt_index_tags(item) for item in parsed]
        self.assertEqual(
            cleaned,
            [
                "无论对手是谁",
                "作为女仆来说，这些话有些越权了",
                "人家能来到这里真是太好了",
                "哥哥虽然总说我只是个小孩子",
                "伤害 < 100 > 防御",
            ],
        )

    def test_gemini_error_classification_separates_rpm_429_from_daily_and_404(self) -> None:
        from manga_translator.translators.gemini import _classify_gemini_api_error

        # 1. Retired model 404 must fast-fail (never retry 3 times).
        err_404 = RuntimeError("404 NOT_FOUND. This model models/gemini-2.5-flash-lite is no longer available.")
        self.assertEqual(_classify_gemini_api_error(err_404), ("fatal_client", None))

        # 2. Free Tier Per-Minute 429 carries "Quota exceeded" AND "requests per minute" + retryDelay:
        #    must be classified as retryable rate_limit with parsed delay!
        err_rpm = RuntimeError(
            "429 RESOURCE_EXHAUSTED. * Quota exceeded for metric: "
            "generativelanguage.googleapis.com/generate_content_free_tier_requests, limit: 15, "
            "description: Generate content requests per minute limit exceeded on Free Tier.\n"
            "Please retry in 35.27s."
        )
        action, delay = _classify_gemini_api_error(err_rpm)
        self.assertEqual(action, "rate_limit")
        self.assertAlmostEqual(delay, 35.27, places=2)

        # 3. Daily quota or limit: 0 must fail fast as fatal_quota.
        err_daily = RuntimeError("429 RESOURCE_EXHAUSTED. GenerateRequestsPerDayPerProjectPerModel-FreeTier exceeded.")
        self.assertEqual(_classify_gemini_api_error(err_daily), ("fatal_quota", None))

        err_zero = RuntimeError("429 RESOURCE_EXHAUSTED. Quota exceeded for metric, limit: 0")
        self.assertEqual(_classify_gemini_api_error(err_zero), ("fatal_quota", None))

        # 4. 503 UNAVAILABLE is transient.
        err_503 = RuntimeError("503 UNAVAILABLE. Service temporarily unavailable.")
        self.assertEqual(_classify_gemini_api_error(err_503), ("transient", None))

    def test_gemini_extract_response_text_skips_thought_parts_and_avoids_text_property(self) -> None:
        from manga_translator.translators.gemini import _extract_response_text

        class StrictResponse:
            def __init__(self):
                self.candidates = [
                    SimpleNamespace(
                        content=SimpleNamespace(
                            parts=[
                                SimpleNamespace(text="internal reasoning", thought=True),
                                SimpleNamespace(text=None, thought_signature=b"sig"),
                                SimpleNamespace(text="<|1|>你好世界", thought=False),
                            ]
                        )
                    )
                ]

            @property
            def text(self):
                raise AssertionError("Should extract directly from parts without touching .text")

        self.assertEqual(_extract_response_text(StrictResponse()), "<|1|>你好世界")


if __name__ == "__main__":
    unittest.main()
