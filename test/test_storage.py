from __future__ import annotations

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


if __name__ == "__main__":
    unittest.main()
