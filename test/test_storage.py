from __future__ import annotations

import os
import tempfile
import unittest
from pathlib import Path

from server.storage import Storage


def seed(storage: Storage) -> None:
    storage.upsert_project({"id": "p1", "title": "Book", "sourceKind": "folder", "outputFormat": "cbz"})
    storage.upsert_volume({"id": "v1", "projectId": "p1", "name": "Volume", "order": 0})
    storage.save_page(
        {"id": "pg1", "projectId": "p1", "volumeId": "v1", "name": "1.png", "pageIndex": 0, "globalOrder": 0},
        b"original",
        b"result",
    )


class StorageTests(unittest.TestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.storage = Storage(Path(self.temporary.name))

    def tearDown(self) -> None:
        self.storage.close()
        self.temporary.cleanup()

    @unittest.skipUnless(os.name == "nt", "Windows path normalization")
    def test_sibling_creates_import_directory_during_resolution(self) -> None:
        import ntpath
        from unittest.mock import patch

        relative = "projects/p1/original/page.png"
        target = self.storage.data_dir / relative
        lookup = ntpath._getfinalpathname

        def create_parent_on_miss(name):
            try:
                return lookup(name)
            except FileNotFoundError as error:
                if error.winerror == 3 and name == str(target):
                    target.parent.mkdir(parents=True, exist_ok=True)
                raise

        with patch.object(ntpath, "_getfinalpathname", create_parent_on_miss):
            self.assertEqual(self.storage.resolve_file(relative), target)
        self.assertTrue(target.parent.is_dir())

    def test_outside_paths_remain_rejected(self) -> None:
        for path in ("../outside.png", str(self.storage.data_dir.parent / "outside.png"), "."):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "unsafe relative path"):
                self.storage.resolve_file(path)

    def test_wal_checksums_and_aggregate_counts(self) -> None:
        seed(self.storage)
        self.assertEqual(self.storage._query("PRAGMA journal_mode")[0][0], "wal")
        project = self.storage.get_project("p1")
        page = self.storage.get_page("pg1")
        self.assertEqual((project["volumeCount"], project["pageCount"], project["finishedCount"]), (1, 1, 1))
        self.assertEqual(len(page["originalSha256"]), 64)
        self.assertEqual(len(page["resultSha256"]), 64)

    def test_foreign_key_cascade_removes_rows_and_files(self) -> None:
        seed(self.storage)
        paths = [self.storage.read_page_file("pg1", variant) for variant in ("original", "result")]
        self.storage.delete_project("p1")
        self.assertEqual(self.storage.list_projects(), [])
        self.assertTrue(all(not path.exists() for path in paths))

    def test_volume_cascade_removes_page_files(self) -> None:
        seed(self.storage)
        paths = [self.storage.read_page_file("pg1", variant) for variant in ("original", "result")]
        self.storage.delete_volume("v1")
        self.assertEqual(self.storage.list_pages("p1"), [])
        self.assertTrue(all(not path.exists() for path in paths))

    def test_interrupted_job_recovery_is_idempotent(self) -> None:
        seed(self.storage)
        self.storage.create_job("j1", "p1", ["pg1"], {}, None)
        self.storage.update_job_state("j1", "running")
        self.assertEqual(self.storage.recover_interrupted_jobs(), 1)
        self.assertEqual(self.storage.get_job("j1")["state"], "interrupted")
        self.assertEqual(self.storage.recover_interrupted_jobs(), 0)

    def test_migration_marker_is_idempotent(self) -> None:
        self.storage.complete_migration("indexeddb-v4", {"pageCount": 0})
        first = self.storage.get_migration("indexeddb-v4")
        self.storage.complete_migration("indexeddb-v4", {"pageCount": 0})
        self.assertEqual(first["payload"], self.storage.get_migration("indexeddb-v4")["payload"])

    def test_lab_workspace_is_hidden_from_project_list(self) -> None:
        page = self.storage.save_page({"id": "lab-page", "name": "page.png"}, b"original")
        self.assertEqual(page["projectId"], "__lab__")
        self.assertEqual(self.storage.list_projects(), [])
        clones = self.storage.clone_pages_to_lab(["lab-page"])
        self.assertEqual(len(clones), 1)
        self.assertNotEqual(clones[0]["id"], "lab-page")
        self.assertIsNone(clones[0]["resultPath"])

    def test_concurrent_result_writes_and_thumbnail_generation_are_safe(self) -> None:
        from concurrent.futures import ThreadPoolExecutor
        from io import BytesIO
        from PIL import Image

        seed(self.storage)
        buf = BytesIO()
        Image.new("RGB", (600, 400), "green").save(buf, format="PNG")
        png_bytes = buf.getvalue()
        self.storage.save_page_result("pg1", png_bytes)

        with ThreadPoolExecutor(max_workers=6) as pool:
            write_futs = [pool.submit(self.storage.save_page_result, "pg1", png_bytes) for _ in range(6)]
            thumb_futs = [pool.submit(self.storage.ensure_page_thumbnail, "pg1", "result") for _ in range(6)]
            for fut in write_futs:
                fut.result()
            paths = [fut.result() for fut in thumb_futs]

        self.assertTrue(all(path.exists() for path in paths))
        self.assertEqual(len({path.name for path in paths}), 1)
        self.storage.warm_thumbnails_for_pages(["pg1"])
        self.storage.close()
        self.storage = Storage(Path(self.temporary.name))

    def test_recover_interrupted_jobs_includes_paused_and_queued_and_preserves_completed_projects(self) -> None:
        seed(self.storage)
        self.storage.save_page(
            {"id": "pg-pending", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"orig2",
            None,
        )
        self.storage.create_job("j-paused", "p1", ["pg-pending"], {}, None)
        self.storage.update_job_state("j-paused", "paused")
        self.storage.create_job("j-queued", "p1", ["pg-pending"], {}, None)

        self.assertEqual(self.storage.recover_interrupted_jobs(), 2)
        self.assertEqual(self.storage.get_job("j-paused")["state"], "interrupted")
        self.assertEqual(self.storage.get_job("j-queued")["state"], "interrupted")
        self.assertEqual(self.storage.get_project("p1")["status"], "error")

        # Once the user finishes the project later, a subsequent restart must
        # not clobber it back to 'error' because of old interrupted job rows.
        self.storage.update_project_status("p1", "completed")
        self.assertEqual(self.storage.recover_interrupted_jobs(), 0)
        self.assertEqual(self.storage.get_project("p1")["status"], "completed")

    def test_recover_interrupted_jobs_never_clobbers_already_finished_pages(self) -> None:
        seed(self.storage)
        # Simulate an older paused job whose page was later finished by a newer job.
        self.storage.create_job("j-old-paused", "p1", ["pg1"], {}, None)
        self.storage.update_job_state("j-old-paused", "paused")
        self.storage.save_page_result("pg1", b"translated-png")
        self.storage.update_project_status("p1", "completed")

        self.assertEqual(self.storage.recover_interrupted_jobs(), 1)
        self.assertEqual(self.storage.get_job("j-old-paused")["state"], "interrupted")
        page = self.storage.list_pages("p1")[0]
        self.assertEqual(page["status"], "finished")
        self.assertEqual(self.storage.get_project("p1")["status"], "completed")

    def test_save_page_sanitizes_extension_and_rejects_partial_project_volume(self) -> None:
        seed(self.storage)
        page = self.storage.save_page(
            {"id": "weird-ext", "projectId": "p1", "volumeId": "v1", "name": "Vol.1: raw? "},
            b"img-bytes",
        )
        self.assertTrue(page["originalPath"].endswith(".bin"))
        with self.assertRaises(ValueError):
            self.storage.save_page({"id": "half-linked", "projectId": "p1", "name": "1.png"}, b"x")


if __name__ == "__main__":
    unittest.main()
