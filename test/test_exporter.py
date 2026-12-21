from __future__ import annotations

import tempfile
import unittest
import zipfile
from unittest import mock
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

    def _add_second_volume(self, name: str = "Vol: 2?") -> None:
        self.app.state.storage.upsert_volume({"id": "vol-2", "projectId": "proj-1", "name": name, "order": 1})
        red = BytesIO()
        Image.new("RGB", (64, 64), color="red").save(red, format="PNG")
        self.app.state.storage.save_page(
            {"id": "p9", "projectId": "proj-1", "volumeId": "vol-2", "pageIndex": 0, "name": "01.png"},
            red.getvalue(),
            result=red.getvalue(),
        )
        self.app.state.storage.update_page_state("p9", "finished")

    def test_whole_project_cbz_puts_each_volume_in_its_own_folder(self) -> None:
        self._add_second_volume()
        target = self.data_dir / "book.cbz"
        _, count, _ = export_project_archive(
            storage=self.app.state.storage, project_id="proj-1", format="cbz", target_path=str(target),
        )
        self.assertEqual(count, 3)
        with zipfile.ZipFile(target) as zf:
            images = sorted(n for n in zf.namelist() if n.startswith("images/"))
            self.assertEqual(images, [
                "images/01 Chapter 1/0001.png",
                "images/01 Chapter 1/0002.png",
                # ":" and "?" are not allowed in Windows file names.
                "images/02 Vol_ 2_/0001.png",
            ])
            info = zf.read("ComicInfo.xml").decode("utf-8")
        self.assertIn("<PageCount>3</PageCount>", info)
        self.assertIn('<Page Image="0" Bookmark="Chapter 1"/>', info)
        self.assertIn('<Page Image="2" Bookmark="Vol: 2?"/>', info)

    def test_whole_project_zip_has_folders_but_no_comic_info(self) -> None:
        self._add_second_volume()
        target = self.data_dir / "book.zip"
        export_project_archive(storage=self.app.state.storage, project_id="proj-1", format="zip", target_path=str(target))
        with zipfile.ZipFile(target) as zf:
            self.assertIn("images/02 Vol_ 2_/0001.png", zf.namelist())
            self.assertNotIn("ComicInfo.xml", zf.namelist())

    def test_whole_project_epub_lists_volumes_in_its_table_of_contents(self) -> None:
        self._add_second_volume("Vol <2>")
        target = self.data_dir / "book.epub"
        export_project_archive(storage=self.app.state.storage, project_id="proj-1", format="epub", target_path=str(target))
        with zipfile.ZipFile(target) as zf:
            nav = zf.read("OEBPS/nav.xhtml").decode("utf-8")
            third = zf.read("OEBPS/pages/0003.xhtml").decode("utf-8")
        self.assertIn('<li><a href="pages/0001.xhtml">Chapter 1</a></li>', nav)
        self.assertIn('<li><a href="pages/0003.xhtml">Vol &lt;2&gt;</a></li>', nav)
        self.assertEqual(nav.count("<li>"), 2)
        self.assertIn("<title>Vol &lt;2&gt; · 第 1 页</title>", third)

    def test_epub_documents_are_well_formed_xml(self) -> None:
        import xml.dom.minidom
        self._add_second_volume("A & B")
        target = self.data_dir / "book.epub"
        export_project_archive(storage=self.app.state.storage, project_id="proj-1", format="epub", target_path=str(target))
        with zipfile.ZipFile(target) as zf:
            for name in zf.namelist():
                if name.endswith((".xhtml", ".opf", ".xml")):
                    xml.dom.minidom.parseString(zf.read(name))

    def test_one_volume_export_stays_flat(self) -> None:
        self._add_second_volume()
        target = self.data_dir / "vol.cbz"
        export_project_archive(
            storage=self.app.state.storage, project_id="proj-1", volume_id="vol-2", format="cbz", target_path=str(target),
        )
        with zipfile.ZipFile(target) as zf:
            self.assertEqual(zf.namelist(), ["images/0001.png"])

    def _add_untranslated_jpeg_page(self) -> None:
        buf = BytesIO()
        Image.new("RGB", (200, 300), color="red").save(buf, format="JPEG")
        self.app.state.storage.save_page(
            {"id": "p3", "projectId": "proj-1", "volumeId": "vol-1", "pageIndex": 2, "name": "03.jpg"},
            buf.getvalue(),
        )

    def test_finished_only_skips_untranslated_pages(self) -> None:
        self._add_untranslated_jpeg_page()
        _, count, _ = export_project_archive(
            storage=self.app.state.storage, project_id="proj-1", target_path=str(self.data_dir / "o" / "a.cbz")
        )
        self.assertEqual(count, 2)

    def test_all_uses_the_original_as_placeholder_with_its_own_type(self) -> None:
        self._add_untranslated_jpeg_page()
        out_path, count, _ = export_project_archive(
            storage=self.app.state.storage,
            project_id="proj-1",
            target_path=str(self.data_dir / "o" / "all.cbz"),
            scope="all",
        )
        self.assertEqual(count, 3)
        with zipfile.ZipFile(out_path) as zf:
            self.assertEqual(zf.namelist(), ["images/0001.png", "images/0002.png", "images/0003.jpg"])

        epub, _, _ = export_project_archive(
            storage=self.app.state.storage,
            project_id="proj-1",
            format="epub",
            target_path=str(self.data_dir / "o" / "all.epub"),
            scope="all",
        )
        with zipfile.ZipFile(epub) as zf:
            opf = zf.read("OEBPS/content.opf").decode()
            self.assertIn('href="images/0003.jpg" media-type="image/jpeg"', opf)
            self.assertIn('src="../images/0003.jpg"', zf.read("OEBPS/pages/0003.xhtml").decode())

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
            self.assertEqual(zf.read("images/01 Chapter 1/0001.png"), red_bytes)

        # Atomic replacement: if writing fails mid-archive, pre-existing target file stays intact.
        sentinel = b"existing-valid-archive"
        target.write_bytes(sentinel)
        # Fail on the second image so packaging stops mid-write.
        original_write = zipfile.ZipFile.write
        call_count = 0

        def fail_on_write(self_zip, *args, **kwargs):
            nonlocal call_count
            call_count += 1
            if call_count > 1:
                raise OSError("simulated disk full")
            return original_write(self_zip, *args, **kwargs)

        with mock.patch.object(zipfile.ZipFile, "write", fail_on_write):
            with self.assertRaises(OSError):
                export_project_archive(
                    storage=self.app.state.storage,
                    project_id="proj-1",
                    format="cbz",
                    target_path=str(target),
                )
        self.assertEqual(target.read_bytes(), sentinel)
        self.assertEqual(list(self.data_dir.glob("*.part")), [])
