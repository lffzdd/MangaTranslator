from __future__ import annotations

import tempfile
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

import httpx
from PIL import Image

from server.api import create_app
from server.exporter import export_project_archive
from test.test_jobs import FakePipeline


class ExporterTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.temporary.name)
        self.app = create_app(data_dir=self.data_dir, nonce="nonce", pipeline=FakePipeline())
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://engine",
            headers={"X-Manga-Translator-Nonce": "nonce"},
        )

        # Create dummy project and pages
        self.app.state.storage.upsert_project({"id": "proj-1", "title": "Test Comic"})
        self.app.state.storage.upsert_volume({"id": "vol-1", "projectId": "proj-1", "name": "Chapter 1"})

        img = Image.new("RGB", (200, 300), color="blue")
        buf = BytesIO()
        img.save(buf, format="PNG")
        png_bytes = buf.getvalue()

        # Save 2 pages with results
        self.app.state.storage.save_page(
            {"id": "p1", "projectId": "proj-1", "volumeId": "vol-1", "pageIndex": 0, "name": "01.png"},
            png_bytes,
            result=png_bytes,
        )
        self.app.state.storage.update_page_state("p1", "finished")

        self.app.state.storage.save_page(
            {"id": "p2", "projectId": "proj-1", "volumeId": "vol-1", "pageIndex": 1, "name": "02.png"},
            png_bytes,
            result=png_bytes,
        )
        self.app.state.storage.update_page_state("p2", "finished")

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        self.app.state.credentials.clear()
        self.app.state.storage.close()
        self.temporary.cleanup()

    def test_export_cbz_direct(self) -> None:
        target = self.data_dir / "out" / "test.cbz"
        out_path, count, size = export_project_archive(
            storage=self.app.state.storage,
            project_id="proj-1",
            volume_id="vol-1",
            format="cbz",
            target_path=str(target),
        )
        self.assertTrue(out_path.is_file())
        self.assertEqual(count, 2)
        self.assertGreater(size, 0)

        # Verify zip contents
        with zipfile.ZipFile(out_path, "r") as zf:
            namelist = zf.namelist()
            self.assertIn("images/0001.png", namelist)
            self.assertIn("images/0002.png", namelist)

    def test_export_epub_direct(self) -> None:
        target = self.data_dir / "out" / "test.epub"
        out_path, count, size = export_project_archive(
            storage=self.app.state.storage,
            project_id="proj-1",
            format="epub",
            target_path=str(target),
        )
        self.assertTrue(out_path.is_file())
        self.assertEqual(count, 2)

        # Verify epub structure
        with zipfile.ZipFile(out_path, "r") as zf:
            namelist = zf.namelist()
            self.assertEqual(namelist[0], "mimetype")
            self.assertIn("META-INF/container.xml", namelist)
            self.assertIn("OEBPS/content.opf", namelist)
            self.assertIn("OEBPS/nav.xhtml", namelist)
            self.assertIn("OEBPS/images/0001.png", namelist)
            self.assertIn("OEBPS/pages/0001.xhtml", namelist)

    async def test_export_api_with_target_path(self) -> None:
        target = self.data_dir / "export_api.cbz"
        response = await self.client.post(
            "/v1/projects/proj-1/export",
            json={"format": "cbz", "targetPath": str(target)},
        )
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "ok")
        self.assertEqual(data["pageCount"], 2)
        self.assertTrue(target.is_file())

    async def test_export_api_without_target_path_returns_file(self) -> None:
        response = await self.client.post(
            "/v1/projects/proj-1/export",
            json={"format": "cbz"},
        )
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.headers["content-type"], "application/vnd.comicbook+zip")
        self.assertGreater(len(response.content), 0)

    def test_export_respects_volume_sort_order_and_is_atomic_on_failure(self) -> None:
        # Add a second volume with earlier sort_order=0 while moving vol-1 to sort_order=1.
        self.app.state.storage.upsert_volume({"id": "vol-1", "projectId": "proj-1", "name": "Chapter 2", "order": 1})
        self.app.state.storage.upsert_volume({"id": "vol-0", "projectId": "proj-1", "name": "Chapter 1", "order": 0})
        red = BytesIO()
        Image.new("RGB", (64, 64), color="red").save(red, format="PNG")
        red_bytes = red.getvalue()
        self.app.state.storage.save_page(
            {"id": "p0", "projectId": "proj-1", "volumeId": "vol-0", "pageIndex": 0, "globalOrder": 99, "name": "00.png"},
            red_bytes,
            result=red_bytes,
        )
        self.app.state.storage.update_page_state("p0", "finished")

        target = self.data_dir / "ordered.cbz"
        _, count, _ = export_project_archive(
            storage=self.app.state.storage,
            project_id="proj-1",
            format="cbz",
            target_path=str(target),
        )
        self.assertEqual(count, 3)
        with zipfile.ZipFile(target, "r") as zf:
            # First page in archive must come from vol-0 (red), despite globalOrder=99.
            self.assertEqual(zf.read("images/0001.png"), red_bytes)

        # Atomic replacement: if writing fails mid-archive, pre-existing target file stays intact.
        sentinel = b"existing-valid-archive"
        target.write_bytes(sentinel)
        # Corrupt the second page's path so packaging fails mid-write.
        self.app.state.storage.resolve_file(self.app.state.storage.get_page("p1")["resultPath"]).unlink()
        original_resolve = self.app.state.storage.resolve_file
        call_count = 0

        def fail_on_write(rel: str) -> Path:
            nonlocal call_count
            call_count += 1
            if call_count > 3:
                raise OSError("simulated disk full")
            return original_resolve(rel)

        self.app.state.storage.resolve_file = fail_on_write
        try:
            with self.assertRaises(OSError):
                export_project_archive(
                    storage=self.app.state.storage,
                    project_id="proj-1",
                    format="cbz",
                    target_path=str(target),
                )
        finally:
            self.app.state.storage.resolve_file = original_resolve
        self.assertEqual(target.read_bytes(), sentinel)
        self.assertEqual(list(self.data_dir.glob("*.part")), [])
