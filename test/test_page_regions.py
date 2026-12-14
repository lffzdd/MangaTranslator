from __future__ import annotations

import asyncio
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

import httpx
import numpy as np
from PIL import Image

from server.api import create_app
from server.pipeline import JobConfig, PageOutput, PipelineEngine, PipelineRunner
from server.regions import (
    RegionError,
    RevisionConflict,
    apply_patch,
    build_document,
    decode_base,
    encode_base,
    public_view,
    rerender_config,
    to_text_blocks,
)


def text_block(translation: str = "你好，世界", **overrides):
    from manga_translator.utils.textblock import TextBlock

    options = dict(
        lines=[[[40, 40], [360, 40], [360, 120], [40, 120]]],
        texts=["こんにちは"],
        font_size=36,
        translation=translation,
        fg_color=(0, 0, 0),
        bg_color=(255, 255, 255),
        source_lang="JPN",
        target_lang="CHS",
    )
    options.update(overrides)
    return TextBlock(**options)


def render_settings() -> dict:
    from manga_translator import Config

    return Config().render.model_dump(mode="json")


def png(size=(400, 300), color=(255, 255, 255), mode="RGB") -> bytes:
    output = io.BytesIO()
    Image.new(mode, size, color).save(output, "PNG")
    return output.getvalue()


def dark_pixels(data: bytes) -> int:
    with Image.open(io.BytesIO(data)) as image:
        return int((np.array(image.convert("L")) < 128).sum())


class RegionDocumentTests(unittest.TestCase):
    def test_round_trip_keeps_what_the_renderer_needs(self) -> None:
        block = text_block(direction="v", alignment="center", angle=3.0)
        document = build_document([block], render_settings(), (400, 300), (200, 150))

        self.assertEqual(document["canvas"], {"width": 400, "height": 300})
        self.assertEqual(document["output"], {"width": 200, "height": 150})
        region = document["regions"][0]
        self.assertEqual(region["id"], "r0")
        self.assertEqual(region["bbox"], [40, 40, 320, 80])
        self.assertEqual(region["sourceText"], "こんにちは")
        self.assertEqual(region["machineTranslation"], "你好，世界")
        json.dumps(document)  # must be plain JSON

        rebuilt = to_text_blocks(document)[0]
        self.assertEqual(rebuilt.translation, block.translation)
        self.assertEqual(rebuilt.text, block.text)
        self.assertEqual(rebuilt.font_size, block.font_size)
        self.assertEqual(rebuilt.direction, "v")
        self.assertEqual(rebuilt.alignment, "center")
        self.assertEqual(rebuilt.target_lang, "CHS")
        np.testing.assert_array_equal(rebuilt.lines, block.lines)
        np.testing.assert_array_equal(np.array(rebuilt.fg_colors), np.array(block.fg_colors))

    def test_patch_changes_one_region_and_bumps_revision(self) -> None:
        document = build_document([text_block(), text_block("第二句")], render_settings(), (400, 300), (400, 300))

        updated = apply_patch(document, "r1", {"translation": "改过的", "fontSize": 20, "direction": "h", "alignment": "left"})

        self.assertEqual(document["revision"], 0, "the input document must not be mutated")
        self.assertEqual(updated["revision"], 1)
        self.assertFalse(updated["regions"][0]["edited"])
        changed = updated["regions"][1]
        self.assertEqual((changed["translation"], changed["fontSize"], changed["direction"], changed["alignment"]), ("改过的", 20, "h", "left"))
        self.assertEqual(changed["machineTranslation"], "第二句")
        self.assertTrue(changed["edited"])
        self.assertTrue(public_view(updated, has_base=True)["needsRender"])

    def test_patch_rejects_bad_input(self) -> None:
        document = build_document([text_block()], render_settings(), (400, 300), (400, 300))
        with self.assertRaises(KeyError):
            apply_patch(document, "r9", {"translation": "x"})
        with self.assertRaises(RevisionConflict):
            apply_patch(document, "r0", {"translation": "x"}, revision=3)
        with self.assertRaises(RegionError):
            apply_patch(document, "r0", {"direction": "diagonal"})
        with self.assertRaises(RegionError):
            apply_patch(document, "r0", {"fontSize": 0})

    def test_rerender_turns_off_page_wide_overrides(self) -> None:
        settings = dict(render_settings(), direction="vertical", alignment="left", uppercase=True, font_color="FF0000")
        config = rerender_config(build_document([], settings, None, (10, 10)))["render"]
        self.assertEqual((config["direction"], config["alignment"], config["uppercase"], config["font_color"]), ("auto", "auto", False, None))

    def test_base_image_keeps_alpha(self) -> None:
        alpha = Image.new("L", (40, 30), 77)
        rgb, restored = decode_base(encode_base(np.full((30, 40, 3), 200, np.uint8), alpha))
        self.assertEqual(rgb.shape, (30, 40, 3))
        self.assertEqual(restored.getpixel((5, 5)), 77)
        _, none = decode_base(encode_base(np.zeros((30, 40, 3), np.uint8)))
        self.assertIsNone(none)


class CaptureTests(unittest.TestCase):
    def test_capture_records_regions_and_inpainted_canvas(self) -> None:
        from manga_translator import Config
        from manga_translator.utils import Context

        inpainted = np.full((300, 400, 3), 250, np.uint8)
        work = SimpleNamespace(
            completed_early=False,
            core_config=Config(),
            context=Context(text_regions=[text_block()], img_inpainted=inpainted, img_alpha=None,
                            result=Image.new("RGB", (400, 300))),
        )
        document, base = PipelineEngine._capture_regions(work, inpainted)
        self.assertEqual(len(document["regions"]), 1)
        self.assertEqual(document["canvas"], {"width": 400, "height": 300})
        np.testing.assert_array_equal(decode_base(base)[0], inpainted)

    def test_page_without_text_has_no_canvas(self) -> None:
        from manga_translator import Config
        from manga_translator.utils import Context

        work = SimpleNamespace(completed_early=True, core_config=Config(),
                               context=Context(result=Image.new("RGB", (64, 96))))
        document, base = PipelineEngine._capture_regions(work, None)
        self.assertEqual(document["regions"], [])
        self.assertIsNone(document["canvas"])
        self.assertIsNone(base)
        self.assertFalse(public_view(document, has_base=False)["editable"])


class RenderStageCaptureTests(unittest.IsolatedAsyncioTestCase):
    async def test_saved_canvas_is_the_one_before_text_was_drawn(self) -> None:
        from manga_translator import Config
        from manga_translator.utils import Context

        class DrawingCore:
            """Draws into img_inpainted in place, as the real renderer does."""

            async def render(self, config, ctx):
                ctx.img_inpainted[:] = 0
                return ctx.img_inpainted

            async def revert_upscale(self, config, ctx):
                return None

        engine = PipelineEngine(PipelineRunner(Path("models")))
        engine.core = DrawingCore()
        clean = np.full((300, 400, 3), 255, np.uint8)
        work = SimpleNamespace(
            completed_early=False,
            core_config=Config(),
            context=Context(input=Image.new("RGB", (400, 300)), text_regions=[text_block()],
                            img_inpainted=clean.copy(), img_alpha=None),
            job_config=JobConfig({}, None),
            regions=None,
            base=None,
            steps=None,
        )

        [done] = await engine._render([work])

        self.assertIs(done, work)
        np.testing.assert_array_equal(decode_base(work.base)[0], clean)
        self.assertEqual(len(work.regions["regions"]), 1)


class RenderOnlyTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.runner = PipelineRunner(Path("models"))

    async def asyncTearDown(self) -> None:
        await self.runner.close()

    async def test_render_draws_the_edited_translation(self) -> None:
        document = build_document([text_block()], render_settings(), (400, 300), (400, 300))
        base = encode_base(np.full((300, 400, 3), 255, np.uint8))

        first = await self.runner.render_page(document, base)
        edited = await self.runner.render_page(apply_patch(document, "r0", {"translation": "完全不同的一句话"}), base)

        self.assertGreater(dark_pixels(first), 0)
        self.assertNotEqual(first, edited)

    async def test_render_restores_output_size_and_alpha(self) -> None:
        document = build_document([text_block()], render_settings(), (400, 300), (200, 150))
        base = encode_base(np.full((300, 400, 3), 255, np.uint8), Image.new("L", (400, 300), 255))

        result = await self.runner.render_page(document, base)

        with Image.open(io.BytesIO(result)) as image:
            self.assertEqual(image.size, (200, 150))
            self.assertEqual(image.mode, "RGBA")


class EditingPipeline:
    """Fake pipeline that returns editable output and records render calls."""

    def __init__(self) -> None:
        self.release = asyncio.Event()
        self.release.set()
        self.renders: list[dict] = []
        self.with_regions = True

    async def translate(self, source, config, credential, progress, cancellation, resume_gate):
        await progress("detection", 0.5)
        await self.release.wait()
        if not self.with_regions:
            return png(color=(0, 0, 255))
        document = build_document([text_block(), text_block("第二句")], render_settings(), (400, 300), (400, 300))
        return PageOutput(png(color=(0, 255, 0)), document, encode_base(np.full((300, 400, 3), 255, np.uint8)))

    async def render_page(self, document, base):
        self.renders.append(document)
        return png(color=(255, 0, 0))

    async def close(self) -> None:
        return None


class RegionApiTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.pipeline = EditingPipeline()
        self.app = create_app(data_dir=Path(self.temporary.name), nonce="nonce", pipeline=self.pipeline)
        self.storage = self.app.state.storage
        self.client = httpx.AsyncClient(transport=httpx.ASGITransport(app=self.app), base_url="http://engine",
                                        headers={"X-Manga-Translator-Nonce": "nonce"})
        self.storage.upsert_project({"id": "p", "title": "Book"})
        self.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, png())

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        self.storage.close()
        self.temporary.cleanup()

    async def translate_page(self) -> str:
        job = await self.client.post("/v1/jobs", json={"projectId": "p", "pageIds": ["pg"], "config": {}})
        self.assertEqual(job.status_code, 202, job.text)
        job_id = job.json()["id"]
        for _ in range(200):
            state = (await self.client.get(f"/v1/jobs/{job_id}")).json()["state"]
            if state in {"completed", "failed"}:
                self.assertEqual(state, "completed")
                return job_id
            await asyncio.sleep(0.01)
        self.fail("job did not finish")

    async def test_edit_then_render_only_this_page(self) -> None:
        await self.translate_page()

        regions = await self.client.get("/v1/pages/pg/regions")
        self.assertEqual(regions.status_code, 200, regions.text)
        body = regions.json()
        self.assertTrue(body["editable"])
        self.assertFalse(body["needsRender"])
        self.assertEqual([r["translation"] for r in body["regions"]], ["你好，世界", "第二句"])
        self.assertNotIn("render", body)

        patched = await self.client.patch("/v1/pages/pg/regions/r1", json={"translation": "改好了", "revision": 0})
        self.assertEqual(patched.status_code, 200, patched.text)
        self.assertEqual(patched.json()["revision"], 1)
        self.assertTrue(patched.json()["needsRender"])

        rendered = await self.client.post("/v1/pages/pg/render")
        self.assertEqual(rendered.status_code, 200, rendered.text)
        self.assertFalse(rendered.json()["regions"]["needsRender"])
        self.assertEqual(self.pipeline.renders[-1]["regions"][1]["translation"], "改好了")
        result = await self.client.get("/v1/pages/pg/result")
        self.assertEqual(result.content, png(color=(255, 0, 0)))

    async def test_stale_or_invalid_edits_are_refused(self) -> None:
        await self.translate_page()
        self.assertEqual((await self.client.patch("/v1/pages/pg/regions/r0", json={"translation": "a", "revision": 0})).status_code, 200)

        stale = await self.client.patch("/v1/pages/pg/regions/r0", json={"translation": "b", "revision": 0})
        self.assertEqual(stale.status_code, 409)
        self.assertEqual((await self.client.patch("/v1/pages/pg/regions/r7", json={"translation": "b"})).status_code, 404)
        self.assertEqual((await self.client.patch("/v1/pages/pg/regions/r0", json={"direction": "up"})).status_code, 422)
        self.assertEqual((await self.client.patch("/v1/pages/pg/regions/r0", json={"color": "red"})).status_code, 422)
        self.assertEqual((await self.client.patch("/v1/pages/nope/regions/r0", json={"translation": "b"})).status_code, 404)

    async def test_page_without_regions_says_how_to_get_them(self) -> None:
        response = await self.client.get("/v1/pages/pg/regions")
        self.assertEqual(response.status_code, 404)
        self.assertIn("translate it again", response.json()["detail"])
        self.assertEqual((await self.client.post("/v1/pages/pg/render")).status_code, 404)

    async def test_retranslating_without_regions_drops_stale_ones(self) -> None:
        await self.translate_page()
        self.pipeline.with_regions = False
        await self.translate_page()
        self.assertEqual((await self.client.get("/v1/pages/pg/regions")).status_code, 404)

    async def test_uploaded_result_drops_regions(self) -> None:
        await self.translate_page()
        response = await self.client.patch("/v1/pages/pg", data={"metadata": "{}"},
                                           files={"result": ("r.png", png(color=(9, 9, 9)), "image/png")})
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual((await self.client.get("/v1/pages/pg/regions")).status_code, 404)

    async def test_page_in_an_active_job_cannot_be_edited(self) -> None:
        await self.translate_page()
        self.pipeline.release.clear()
        job = await self.client.post("/v1/jobs", json={"projectId": "p", "pageIds": ["pg"], "config": {}})
        self.assertEqual(job.status_code, 202)
        try:
            await asyncio.sleep(0.05)
            self.assertEqual((await self.client.patch("/v1/pages/pg/regions/r0", json={"translation": "x"})).status_code, 409)
            self.assertEqual((await self.client.post("/v1/pages/pg/render")).status_code, 409)
        finally:
            self.pipeline.release.set()

    async def test_deleting_the_page_removes_region_files(self) -> None:
        await self.translate_page()
        data_dir = Path(self.temporary.name)
        self.assertEqual(len(list(data_dir.rglob("pg.json"))) + len(list((data_dir / "projects/p/base").glob("pg.png"))), 2)
        self.assertEqual((await self.client.delete("/v1/pages/pg")).status_code, 204)
        self.assertEqual(list(data_dir.rglob("regions/pg.json")), [])
        self.assertEqual(list(data_dir.rglob("base/pg.png")), [])


if __name__ == "__main__":
    unittest.main()
