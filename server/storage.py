from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import sqlite3
import threading
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Sequence

from PIL import Image, ImageOps


SCHEMA_VERSION = 1
LAB_PROJECT_ID = "__lab__"
LAB_VOLUME_ID = "__lab_volume__"


def now_ms() -> int:
    return int(time.time() * 1000)


class Storage:
    """Transactional SQLite store and content-addressed project file layout."""

    def __init__(self, data_dir: Path):
        self.data_dir = data_dir.resolve()
        self.files_dir = self.data_dir / "projects"
        self.files_dir.mkdir(parents=True, exist_ok=True)
        self.data_dir.mkdir(parents=True, exist_ok=True)
        self._connection = sqlite3.connect(
            self.data_dir / "manga-translator.sqlite3",
            check_same_thread=False,
            isolation_level=None,
        )
        self._connection.row_factory = sqlite3.Row
        self._lock = threading.RLock()
        self._closed = False
        self._file_replace_lock = threading.Lock()
        self._thumb_state_lock = threading.Lock()
        self._thumb_inflight: set[tuple[str, str]] = set()
        self._thumb_executor = ThreadPoolExecutor(max_workers=2, thread_name_prefix="thumbnail-warmup")
        try:
            self._configure()
            self._migrate()
        except BaseException:
            self.close()
            raise

    def close(self) -> None:
        with self._thumb_state_lock:
            self._closed = True
            # Cancelled batches never reach their worker's finally block.
            self._thumb_inflight.clear()
        self._thumb_executor.shutdown(wait=True, cancel_futures=True)
        with self._lock:
            self._connection.close()

    def _configure(self) -> None:
        with self._lock:
            self._connection.execute("PRAGMA journal_mode=WAL")
            self._connection.execute("PRAGMA foreign_keys=ON")
            self._connection.execute("PRAGMA synchronous=NORMAL")

    @contextmanager
    def transaction(self) -> Iterator[sqlite3.Connection]:
        with self._lock:
            self._connection.execute("BEGIN IMMEDIATE")
            try:
                yield self._connection
            except BaseException:
                self._connection.execute("ROLLBACK")
                raise
            else:
                self._connection.execute("COMMIT")

    def _migrate(self) -> None:
        # sqlite3.executescript controls its own transaction boundary.
        with self._lock:
            self._connection.executescript(
                """
                CREATE TABLE IF NOT EXISTS schema_migrations (
                    version INTEGER PRIMARY KEY,
                    applied_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS projects (
                    id TEXT PRIMARY KEY,
                    title TEXT NOT NULL,
                    description TEXT NOT NULL DEFAULT '',
                    source_kind TEXT NOT NULL,
                    output_format TEXT NOT NULL,
                    status TEXT NOT NULL DEFAULT 'idle',
                    cover_thumbnail_url TEXT,
                    cover_thumbnail_version INTEGER,
                    volume_sort_mode TEXT NOT NULL DEFAULT 'auto',
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS volumes (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    name TEXT NOT NULL,
                    source_kind TEXT NOT NULL,
                    sort_order INTEGER NOT NULL,
                    cover_thumbnail_url TEXT,
                    cover_thumbnail_version INTEGER,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS volumes_project_order
                    ON volumes(project_id, sort_order);
                CREATE TABLE IF NOT EXISTS pages (
                    id TEXT PRIMARY KEY,
                    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
                    volume_id TEXT NOT NULL REFERENCES volumes(id) ON DELETE CASCADE,
                    page_index INTEGER NOT NULL,
                    global_order INTEGER NOT NULL,
                    name TEXT NOT NULL,
                    source_path TEXT NOT NULL DEFAULT '',
                    original_path TEXT NOT NULL,
                    original_sha256 TEXT NOT NULL,
                    original_size INTEGER NOT NULL,
                    result_path TEXT,
                    result_sha256 TEXT,
                    result_size INTEGER,
                    status TEXT,
                    progress TEXT,
                    error TEXT,
                    duration_ms INTEGER,
                    phase_breakdown_json TEXT,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS pages_project_order
                    ON pages(project_id, global_order);
                CREATE INDEX IF NOT EXISTS pages_volume_order
                    ON pages(volume_id, page_index);
                CREATE TABLE IF NOT EXISTS jobs (
                    id TEXT PRIMARY KEY,
                    project_id TEXT REFERENCES projects(id) ON DELETE SET NULL,
                    state TEXT NOT NULL,
                    config_json TEXT NOT NULL,
                    credential_handle TEXT,
                    error TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE TABLE IF NOT EXISTS job_pages (
                    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
                    position INTEGER NOT NULL,
                    state TEXT NOT NULL,
                    error TEXT,
                    PRIMARY KEY(job_id, page_id)
                );
                CREATE TABLE IF NOT EXISTS job_events (
                    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                    seq INTEGER NOT NULL,
                    page_id TEXT,
                    phase TEXT NOT NULL,
                    progress REAL,
                    error TEXT,
                    extra_json TEXT,
                    created_at INTEGER NOT NULL,
                    PRIMARY KEY(job_id, seq)
                );
                CREATE TABLE IF NOT EXISTS migration_markers (
                    name TEXT PRIMARY KEY,
                    payload_json TEXT NOT NULL,
                    completed_at INTEGER NOT NULL
                );
                """
            )
            page_cols = {row[1] for row in self._connection.execute("PRAGMA table_info(pages)").fetchall()}
            if "duration_ms" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN duration_ms INTEGER")
            if "phase_breakdown_json" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN phase_breakdown_json TEXT")
            event_cols = {row[1] for row in self._connection.execute("PRAGMA table_info(job_events)").fetchall()}
            if "extra_json" not in event_cols:
                self._connection.execute("ALTER TABLE job_events ADD COLUMN extra_json TEXT")

            self._connection.execute(
                "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                (SCHEMA_VERSION, now_ms()),
            )

    def recover_interrupted_jobs(self) -> int:
        with self.transaction() as connection:
            timestamp = now_ms()
            job_ids = [row[0] for row in connection.execute(
                "SELECT id FROM jobs WHERE state IN ('queued', 'running', 'pausing', 'paused', 'canceling')"
            ).fetchall()]
            cursor = connection.execute(
                """
                UPDATE jobs SET state = 'interrupted', updated_at = ?
                WHERE state IN ('queued', 'running', 'pausing', 'paused', 'canceling')
                """,
                (timestamp,),
            )
            if job_ids:
                placeholders = ",".join("?" for _ in job_ids)
                connection.execute(
                    f"UPDATE job_pages SET state='interrupted' WHERE job_id IN ({placeholders}) AND state IN ('queued', 'running')",
                    job_ids,
                )
                # Never overwrite pages that already finished (e.g. completed by a
                # subsequent job after an older paused job was left behind).
                connection.execute(
                    f"""
                    UPDATE pages SET status='interrupted', progress=NULL, updated_at=?
                    WHERE id IN (SELECT page_id FROM job_pages WHERE job_id IN ({placeholders}) AND state='interrupted')
                      AND (status IS NULL OR status != 'finished')
                      AND result_path IS NULL
                    """,
                    (timestamp, *job_ids),
                )
                connection.execute(
                    f"""
                    UPDATE projects SET status = 'error', updated_at = ?
                    WHERE id IN (
                        SELECT DISTINCT j.project_id
                        FROM jobs j
                        JOIN job_pages jp ON jp.job_id = j.id
                        JOIN pages p ON p.id = jp.page_id
                        WHERE j.id IN ({placeholders})
                          AND j.project_id IS NOT NULL
                          AND jp.state = 'interrupted'
                          AND p.status = 'interrupted'
                    )
                    """,
                    (timestamp, *job_ids),
                )
            return cursor.rowcount

    def cancel_unfinished_job_pages(self, job_id: str) -> None:
        """Mark unfinished job_pages canceled and unwind in-flight page statuses."""
        with self.transaction() as connection:
            timestamp = now_ms()
            page_ids = [row[0] for row in connection.execute(
                "SELECT page_id FROM job_pages WHERE job_id=? AND state IN ('queued', 'running')",
                (job_id,),
            ).fetchall()]
            connection.execute(
                "UPDATE job_pages SET state='canceled' WHERE job_id=? AND state IN ('queued', 'running')",
                (job_id,),
            )
            if page_ids:
                placeholders = ",".join("?" for _ in page_ids)
                # Preserve exportability of pages that already had a translated result on disk.
                connection.execute(
                    f"""
                    UPDATE pages
                    SET status = CASE WHEN result_path IS NOT NULL THEN 'finished' ELSE NULL END,
                        progress = NULL,
                        updated_at = ?
                    WHERE id IN ({placeholders})
                      AND (status IS NULL OR status NOT IN ('finished', 'error'))
                    """,
                    (timestamp, *page_ids),
                )

    def upsert_project(self, payload: dict[str, Any]) -> dict[str, Any]:
        timestamp = now_ms()
        created_at = int(payload.get("createdAt") or timestamp)
        with self.transaction() as connection:
            connection.execute(
                """
                INSERT INTO projects(id, title, description, source_kind, output_format, status,
                    cover_thumbnail_url, cover_thumbnail_version, volume_sort_mode, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET
                    title=excluded.title,
                    description=excluded.description,
                    source_kind=excluded.source_kind,
                    output_format=excluded.output_format,
                    status=excluded.status,
                    cover_thumbnail_url=excluded.cover_thumbnail_url,
                    cover_thumbnail_version=excluded.cover_thumbnail_version,
                    volume_sort_mode=excluded.volume_sort_mode,
                    updated_at=excluded.updated_at
                """,
                (
                    payload["id"], payload["title"], payload.get("description", ""),
                    payload.get("sourceKind", "folder"), payload.get("outputFormat", "cbz"),
                    payload.get("status", "idle"), payload.get("coverThumbnailUrl"),
                    payload.get("coverThumbnailVersion"), payload.get("volumeSortMode", "auto"), created_at,
                    int(payload.get("updatedAt") or timestamp),
                ),
            )
        return self.get_project(payload["id"])

    def list_projects(self) -> list[dict[str, Any]]:
        rows = self._query(
            """
            SELECT p.*,
                   (SELECT COUNT(*) FROM volumes v WHERE v.project_id=p.id) AS volume_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id) AS page_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status='finished') AS finished_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status LIKE 'error%') AS failed_count
            FROM projects p ORDER BY p.updated_at DESC
            """
        )
        return [self._project_dict(row) for row in rows if row["id"] != LAB_PROJECT_ID]

    def get_project(self, project_id: str) -> dict[str, Any]:
        rows = self._query(
            """
            SELECT p.*,
                   (SELECT COUNT(*) FROM volumes v WHERE v.project_id=p.id) AS volume_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id) AS page_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status='finished') AS finished_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status LIKE 'error%') AS failed_count
            FROM projects p WHERE p.id = ?
            """,
            (project_id,),
        )
        if not rows:
            raise KeyError(project_id)
        return self._project_dict(rows[0])

    @staticmethod
    def _project_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {
            "id": row["id"], "title": row["title"], "description": row["description"],
            "sourceKind": row["source_kind"], "outputFormat": row["output_format"],
            "status": row["status"], "createdAt": row["created_at"],
            "updatedAt": row["updated_at"], "volumeCount": row["volume_count"],
            "pageCount": row["page_count"], "finishedCount": row["finished_count"] or 0,
            "failedCount": row["failed_count"] or 0,
            "coverThumbnailUrl": row["cover_thumbnail_url"],
            "coverThumbnailVersion": row["cover_thumbnail_version"],
            "volumeSortMode": row["volume_sort_mode"],
        }

    def delete_project(self, project_id: str) -> None:
        paths = [row[0] for row in self._query(
            "SELECT original_path FROM pages WHERE project_id = ? UNION SELECT result_path FROM pages WHERE project_id = ?",
            (project_id, project_id),
        ) if row[0]]
        for row in self._query("SELECT id FROM pages WHERE project_id = ?", (project_id,)):
            paths.extend(self._region_paths(project_id, row["id"]))
        with self.transaction() as connection:
            cursor = connection.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            if not cursor.rowcount:
                raise KeyError(project_id)
        for relative in paths:
            path = self.resolve_file(relative)
            try:
                path.unlink(missing_ok=True)
            except OSError as error:
                logging.getLogger(__name__).warning("Unable to delete project file %s: %s", path, error)

    def update_project_status(self, project_id: str, status: str) -> None:
        with self.transaction() as connection:
            cursor = connection.execute(
                "UPDATE projects SET status=?, updated_at=? WHERE id=?",
                (status, now_ms(), project_id),
            )
            if not cursor.rowcount:
                raise KeyError(project_id)

    def upsert_volume(self, payload: dict[str, Any]) -> dict[str, Any]:
        timestamp = now_ms()
        with self.transaction() as connection:
            connection.execute(
                """
                INSERT INTO volumes(id, project_id, name, source_kind, sort_order,
                    cover_thumbnail_url, cover_thumbnail_version, created_at, updated_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                ON CONFLICT(id) DO UPDATE SET name=excluded.name, source_kind=excluded.source_kind,
                    sort_order=excluded.sort_order, cover_thumbnail_url=excluded.cover_thumbnail_url,
                    cover_thumbnail_version=excluded.cover_thumbnail_version, updated_at=excluded.updated_at
                """,
                (payload["id"], payload["projectId"], payload["name"],
                 payload.get("sourceKind", "folder"), int(payload.get("order") or 0),
                 payload.get("coverThumbnailUrl"), payload.get("coverThumbnailVersion"),
                 int(payload.get("createdAt") or timestamp), int(payload.get("updatedAt") or timestamp)),
            )
        return self.get_volume(payload["id"])

    def get_volume(self, volume_id: str) -> dict[str, Any]:
        rows = self._query(
            """
            SELECT v.*, COUNT(pg.id) page_count,
                   SUM(CASE WHEN pg.status = 'finished' THEN 1 ELSE 0 END) finished_count,
                   SUM(CASE WHEN pg.status LIKE 'error%' THEN 1 ELSE 0 END) failed_count
            FROM volumes v LEFT JOIN pages pg ON pg.volume_id = v.id
            WHERE v.id = ? GROUP BY v.id
            """,
            (volume_id,),
        )
        if not rows:
            raise KeyError(volume_id)
        row = rows[0]
        return {"id": row["id"], "projectId": row["project_id"], "name": row["name"],
                "sourceKind": row["source_kind"], "order": row["sort_order"],
                "pageCount": row["page_count"], "finishedCount": row["finished_count"] or 0,
                "failedCount": row["failed_count"] or 0,
                "coverThumbnailUrl": row["cover_thumbnail_url"],
                "coverThumbnailVersion": row["cover_thumbnail_version"],
                "createdAt": row["created_at"], "updatedAt": row["updated_at"]}

    def list_volumes(self, project_id: str) -> list[dict[str, Any]]:
        ids = self._query("SELECT id FROM volumes WHERE project_id = ? ORDER BY sort_order", (project_id,))
        return [self.get_volume(row["id"]) for row in ids]

    def delete_volume(self, volume_id: str) -> None:
        paths = [row[0] for row in self._query(
            "SELECT original_path FROM pages WHERE volume_id = ? UNION SELECT result_path FROM pages WHERE volume_id = ?",
            (volume_id, volume_id),
        ) if row[0]]
        for row in self._query("SELECT id, project_id FROM pages WHERE volume_id = ?", (volume_id,)):
            paths.extend(self._region_paths(row["project_id"], row["id"]))
        with self.transaction() as connection:
            cursor = connection.execute("DELETE FROM volumes WHERE id = ?", (volume_id,))
            if not cursor.rowcount:
                raise KeyError(volume_id)
        for relative in paths:
            path = self.resolve_file(relative)
            try:
                path.unlink(missing_ok=True)
            except OSError as error:
                logging.getLogger(__name__).warning("Unable to delete volume file %s: %s", path, error)

    def ensure_lab_workspace(self) -> tuple[str, str]:
        """Hidden scratch project used by Playground trials and benchmarks."""
        try:
            self.get_project(LAB_PROJECT_ID)
        except KeyError:
            self.upsert_project({
                "id": LAB_PROJECT_ID,
                "title": "Playground Lab",
                "sourceKind": "folder",
                "outputFormat": "cbz",
            })
        try:
            self.get_volume(LAB_VOLUME_ID)
        except KeyError:
            self.upsert_volume({
                "id": LAB_VOLUME_ID,
                "projectId": LAB_PROJECT_ID,
                "name": "Scratch",
                "order": 0,
            })
        return LAB_PROJECT_ID, LAB_VOLUME_ID

    def clone_pages_to_lab(self, page_ids: Sequence[str]) -> list[dict[str, Any]]:
        """Copy original page bytes into the lab workspace without results."""
        if not page_ids:
            raise ValueError("at least one page is required")
        project_id, volume_id = self.ensure_lab_workspace()
        cloned: list[dict[str, Any]] = []
        for index, page_id in enumerate(page_ids):
            source = self.get_page(page_id)
            original = self.read_page_file(page_id, "original").read_bytes()
            cloned.append(self.save_page({
                "id": f"lab-{uuid.uuid4().hex}",
                "projectId": project_id,
                "volumeId": volume_id,
                "pageIndex": index,
                "globalOrder": index,
                "name": source["name"],
            }, original))
        return cloned

    def save_page(self, metadata: dict[str, Any], data: bytes, result: bytes | None = None) -> dict[str, Any]:
        page_id = metadata["id"]
        project_id = metadata.get("projectId")
        volume_id = metadata.get("volumeId")
        if not project_id and not volume_id:
            project_id, volume_id = self.ensure_lab_workspace()
            metadata = {**metadata, "projectId": project_id, "volumeId": volume_id}
        elif not project_id or not volume_id:
            raise ValueError("both projectId and volumeId are required when saving a project page")
        raw_ext = Path(str(metadata.get("name", "page.png"))).suffix.lower()
        extension = raw_ext if re.fullmatch(r"\.[a-z0-9]{1,8}", raw_ext) else ".bin"
        original_relative = f"projects/{project_id}/original/{page_id}{extension}"
        original_existed = self.resolve_file(original_relative).exists()
        original_sha = self._write_verified(original_relative, data)
        result_relative = None
        result_sha = None
        result_existed = False
        if result is not None:
            result_relative = f"projects/{project_id}/result/{page_id}.png"
            result_existed = self.resolve_file(result_relative).exists()
            result_sha = self._write_verified(result_relative, result)
        timestamp = int(metadata.get("updatedAt") or now_ms())
        try:
            with self.transaction() as connection:
                connection.execute(
                    """
                    INSERT INTO pages(id, project_id, volume_id, page_index, global_order, name, source_path,
                        original_path, original_sha256, original_size, result_path, result_sha256, result_size,
                        status, progress, error, updated_at)
                    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                    ON CONFLICT(id) DO UPDATE SET
                        project_id=excluded.project_id, volume_id=excluded.volume_id,
                        page_index=excluded.page_index, global_order=excluded.global_order, name=excluded.name,
                        source_path=excluded.source_path, original_path=excluded.original_path,
                        original_sha256=excluded.original_sha256, original_size=excluded.original_size,
                        result_path=COALESCE(excluded.result_path, pages.result_path),
                        result_sha256=COALESCE(excluded.result_sha256, pages.result_sha256),
                        result_size=COALESCE(excluded.result_size, pages.result_size),
                        status=excluded.status, progress=excluded.progress, error=excluded.error,
                        updated_at=excluded.updated_at
                    """,
                    (page_id, project_id, metadata["volumeId"], int(metadata.get("pageIndex") or 0),
                     int(metadata.get("globalOrder") or 0), metadata.get("name", page_id),
                     metadata.get("sourcePath", ""), original_relative, original_sha, len(data),
                     result_relative, result_sha, len(result) if result is not None else None,
                     metadata.get("status") or ("finished" if result is not None else None),
                     metadata.get("progress"), metadata.get("error"), timestamp),
                )
                connection.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (timestamp, project_id))
        except Exception:
            if not original_existed:
                try:
                    self.resolve_file(original_relative).unlink(missing_ok=True)
                except OSError:
                    pass
            if result_relative and not result_existed:
                try:
                    self.resolve_file(result_relative).unlink(missing_ok=True)
                except OSError:
                    pass
            raise
        try:
            self.ensure_page_thumbnail(page_id, "original")
            if result is not None:
                self.ensure_page_thumbnail(page_id, "result")
        except Exception:
            pass
        return self.get_page(page_id)

    def save_page_result(self, page_id: str, data: bytes) -> dict[str, Any]:
        page = self.get_page(page_id)
        relative = f"projects/{page['projectId']}/result/{page_id}.png"
        digest = self._write_verified(relative, data)
        with self.transaction() as connection:
            connection.execute(
                """UPDATE pages SET result_path=?, result_sha256=?, result_size=?,
                    status='finished', progress=NULL, error=NULL, updated_at=? WHERE id=?""",
                (relative, digest, len(data), now_ms(), page_id),
            )
        try:
            self.ensure_page_thumbnail(page_id, "result")
        except Exception:
            pass
        return self.get_page(page_id)

    def update_page_state(
        self,
        page_id: str,
        status: str,
        progress: str | None = None,
        error: str | None = None,
        duration_ms: int | None = None,
        phase_breakdown: dict[str, Any] | None = None,
    ) -> None:
        with self.transaction() as connection:
            if duration_ms is not None or phase_breakdown is not None:
                connection.execute(
                    """
                    UPDATE pages SET status=?, progress=?, error=?,
                        duration_ms=COALESCE(?, duration_ms),
                        phase_breakdown_json=COALESCE(?, phase_breakdown_json),
                        updated_at=?
                    WHERE id=?
                    """,
                    (
                        status,
                        progress,
                        error,
                        duration_ms,
                        json.dumps(phase_breakdown) if phase_breakdown is not None else None,
                        now_ms(),
                        page_id,
                    ),
                )
            else:
                connection.execute(
                    "UPDATE pages SET status=?, progress=?, error=?, updated_at=? WHERE id=?",
                    (status, progress, error, now_ms(), page_id),
                )

    def patch_page(self, page_id: str, fields: dict[str, Any], result: bytes | None = None) -> dict[str, Any]:
        if result is not None:
            self.save_page_result(page_id, result)
            # A result produced outside the engine does not match the saved
            # regions, so editing it would silently bring back the old page.
            self.clear_page_regions(page_id)
        allowed = {
            "pageIndex": "page_index", "globalOrder": "global_order", "name": "name",
            "sourcePath": "source_path", "status": "status", "progress": "progress", "error": "error",
            "durationMs": "duration_ms",
        }
        updates = [(column, fields[key]) for key, column in allowed.items() if key in fields]
        if "phaseBreakdown" in fields:
            breakdown_val = json.dumps(fields["phaseBreakdown"]) if fields["phaseBreakdown"] is not None else None
            updates.append(("phase_breakdown_json", breakdown_val))
        if updates:
            assignments = ", ".join(f"{column}=?" for column, _ in updates)
            values = [value for _, value in updates]
            with self.transaction() as connection:
                connection.execute(
                    f"UPDATE pages SET {assignments}, updated_at=? WHERE id=?",
                    (*values, int(fields.get("updatedAt") or now_ms()), page_id),
                )
        return self.get_page(page_id)

    def get_page(self, page_id: str) -> dict[str, Any]:
        rows = self._query("SELECT * FROM pages WHERE id = ?", (page_id,))
        if not rows:
            raise KeyError(page_id)
        return self._page_dict(rows[0])

    def list_pages(self, project_id: str, volume_id: str | None = None) -> list[dict[str, Any]]:
        if volume_id:
            rows = self._query(
                "SELECT * FROM pages WHERE project_id=? AND volume_id=? ORDER BY page_index",
                (project_id, volume_id),
            )
        else:
            rows = self._query(
                """
                SELECT p.* FROM pages p
                LEFT JOIN volumes v ON v.id = p.volume_id
                WHERE p.project_id=?
                ORDER BY COALESCE(v.sort_order, 0) ASC, p.page_index ASC, p.global_order ASC
                """,
                (project_id,),
            )
        return [self._page_dict(row) for row in rows]

    @staticmethod
    def _page_dict(row: sqlite3.Row) -> dict[str, Any]:
        keys = row.keys()
        phase_breakdown = None
        if "phase_breakdown_json" in keys and row["phase_breakdown_json"]:
            try:
                phase_breakdown = json.loads(row["phase_breakdown_json"])
            except Exception:
                pass
        return {"id": row["id"], "projectId": row["project_id"], "volumeId": row["volume_id"],
                "pageIndex": row["page_index"], "globalOrder": row["global_order"], "name": row["name"],
                "sourcePath": row["source_path"], "originalPath": row["original_path"],
                "originalSha256": row["original_sha256"], "originalSize": row["original_size"],
                "resultPath": row["result_path"], "resultSha256": row["result_sha256"],
                "resultSize": row["result_size"], "status": row["status"], "progress": row["progress"],
                "error": row["error"], "updatedAt": row["updated_at"],
                "durationMs": row["duration_ms"] if "duration_ms" in keys else None,
                "phaseBreakdown": phase_breakdown}

    def delete_page(self, page_id: str) -> None:
        page = self.get_page(page_id)
        with self.transaction() as connection:
            connection.execute("DELETE FROM pages WHERE id=?", (page_id,))
        for relative in (
            page["originalPath"],
            page["resultPath"],
            *self._region_paths(page["projectId"], page_id),
            *(self._step_path(page["projectId"], page_id, step) for step in self.STEP_FILES),
        ):
            if relative:
                path = self.resolve_file(relative)
                try:
                    path.unlink(missing_ok=True)
                except OSError as error:
                    logging.getLogger(__name__).warning("Unable to delete page file %s: %s", path, error)

    @staticmethod
    def _region_paths(project_id: str, page_id: str) -> tuple[str, str]:
        return f"projects/{project_id}/regions/{page_id}.json", f"projects/{project_id}/base/{page_id}.png"

    #: Intermediate files a lab trial may keep (see PageOutput.steps), with
    #: their file type.
    STEP_FILES = {
        "mask": "png",
        "prepared": "png",
        "db": "png",
        "candidates": "json",
        "fragments": "png",
        "crf": "png",
        "textmap": "png",
    }

    @classmethod
    def _step_path(cls, project_id: str, page_id: str, step: str) -> str:
        return f"projects/{project_id}/steps/{page_id}.{step}.{cls.STEP_FILES[step]}"

    def save_page_step(self, page_id: str, step: str, data: bytes | None) -> None:
        """Keep an intermediate file of a trial that asked for it; drop any older one."""
        if step not in self.STEP_FILES:
            raise ValueError(f"unknown step file '{step}'")
        page = self.get_page(page_id)
        relative = self._step_path(page["projectId"], page_id, step)
        if data is None:
            self.resolve_file(relative).unlink(missing_ok=True)
        else:
            self._write_verified(relative, data)

    def read_page_step(self, page_id: str, step: str) -> bytes | None:
        if step not in self.STEP_FILES:
            raise ValueError(f"unknown step file '{step}'")
        page = self.get_page(page_id)
        path = self.resolve_file(self._step_path(page["projectId"], page_id, step))
        return path.read_bytes() if path.is_file() else None

    def save_page_regions(self, page_id: str, document: dict[str, Any], base: bytes | None) -> None:
        """Store a page's editable regions and inpainted canvas, replacing any earlier ones."""
        page = self.get_page(page_id)
        document_relative, base_relative = self._region_paths(page["projectId"], page_id)
        if base is not None:
            self._write_verified(base_relative, base)
        else:
            self.resolve_file(base_relative).unlink(missing_ok=True)
        self.write_page_regions(page_id, document)

    def write_page_regions(self, page_id: str, document: dict[str, Any]) -> None:
        page = self.get_page(page_id)
        document_relative, _ = self._region_paths(page["projectId"], page_id)
        self._write_verified(document_relative, json.dumps(document, ensure_ascii=False).encode("utf-8"))

    def read_page_regions(self, page_id: str) -> dict[str, Any]:
        page = self.get_page(page_id)
        path = self.resolve_file(self._region_paths(page["projectId"], page_id)[0])
        if not path.is_file():
            raise KeyError(f"{page_id}:regions")
        return json.loads(path.read_text("utf-8"))

    def read_page_base(self, page_id: str) -> bytes | None:
        page = self.get_page(page_id)
        path = self.resolve_file(self._region_paths(page["projectId"], page_id)[1])
        return path.read_bytes() if path.is_file() else None

    def read_page_base_exists(self, page_id: str) -> bool:
        page = self.get_page(page_id)
        return self.resolve_file(self._region_paths(page["projectId"], page_id)[1]).is_file()

    def clear_page_regions(self, page_id: str) -> None:
        page = self.get_page(page_id)
        for relative in self._region_paths(page["projectId"], page_id):
            self.resolve_file(relative).unlink(missing_ok=True)

    def read_page_file(self, page_id: str, variant: str) -> Path:
        page = self.get_page(page_id)
        relative = page["resultPath"] if variant == "result" else page["originalPath"]
        if not relative:
            raise KeyError(f"{page_id}:{variant}")
        path = self.resolve_file(relative)
        if not path.is_file():
            raise KeyError(f"{page_id}:{variant}")
        return path

    def _create_thumbnail(self, source: Path, destination: Path) -> None:
        destination.parent.mkdir(parents=True, exist_ok=True)
        temporary = destination.with_suffix(f".tmp.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}")
        try:
            with Image.open(source) as image:
                if getattr(image, "format", "").upper() in ("JPEG", "JPG"):
                    try:
                        image.draft("RGB", (360, 360))
                    except Exception:
                        pass
                rendered = ImageOps.exif_transpose(image).convert("RGB")
                w, h = rendered.size
                factor = min(w // 360, h // 360)
                if factor > 1:
                    rendered = rendered.reduce(factor)
                rendered.thumbnail((360, 360), Image.Resampling.BILINEAR)
                rendered.save(temporary, format="JPEG", quality=78)
            try:
                temporary.replace(destination)
            except PermissionError:
                # Thumbnails are content-addressed by SHA-256; on Windows another
                # reader/writer can hold the exact same destination open.
                if destination.is_file():
                    temporary.unlink(missing_ok=True)
                    return
                raise
        except Exception:
            temporary.unlink(missing_ok=True)
            raise

    def ensure_page_thumbnail(self, page_id: str, variant: str) -> Path:
        page = self.get_page(page_id)
        source = self.read_page_file(page_id, variant)
        digest = page["resultSha256"] if variant == "result" else page["originalSha256"]
        if not digest:
            raise KeyError(f"{page_id}:{variant}")
        directory = self.files_dir / page["projectId"] / "thumbnails"
        thumbnail = directory / f"{page_id}-{variant}-{digest[:16]}.jpg"
        if thumbnail.is_file():
            return thumbnail
        self._create_thumbnail(source, thumbnail)
        return thumbnail

    def read_page_thumbnail(self, page_id: str, variant: str) -> Path:
        """Return a disk-cached JPEG thumbnail without exposing the full page."""
        return self.ensure_page_thumbnail(page_id, variant)

    def warm_thumbnails_for_pages(self, page_ids: Sequence[str], variant: str = "original") -> None:
        """Deduplicated, bounded thumbnail preheat using a small worker pool."""
        if not page_ids:
            return
        to_submit: list[str] = []
        with self._thumb_state_lock:
            if self._closed:
                return
            for pid in page_ids:
                key = (pid, variant)
                if key not in self._thumb_inflight:
                    self._thumb_inflight.add(key)
                    to_submit.append(pid)
        if not to_submit:
            return

        def _worker(batch: list[str]) -> None:
            for pid in batch:
                try:
                    if self._closed:
                        break
                    self.ensure_page_thumbnail(pid, variant)
                except Exception:
                    continue
                finally:
                    with self._thumb_state_lock:
                        self._thumb_inflight.discard((pid, variant))

        try:
            self._thumb_executor.submit(_worker, to_submit)
        except RuntimeError:
            with self._thumb_state_lock:
                for pid in to_submit:
                    self._thumb_inflight.discard((pid, variant))

    def create_job(self, job_id: str, project_id: str | None, page_ids: Sequence[str], config: dict[str, Any], credential_handle: str | None) -> dict[str, Any]:
        timestamp = now_ms()
        config_json = json.dumps(config, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        with self.transaction() as connection:
            connection.execute(
                "INSERT INTO jobs(id, project_id, state, config_json, credential_handle, created_at, updated_at) VALUES (?, ?, 'queued', ?, ?, ?, ?)",
                (job_id, project_id, config_json, credential_handle, timestamp, timestamp),
            )
            for position, page_id in enumerate(page_ids):
                connection.execute(
                    "INSERT INTO job_pages(job_id, page_id, position, state) VALUES (?, ?, ?, 'queued')",
                    (job_id, page_id, position),
                )
        return self.get_job(job_id)

    def get_job(self, job_id: str) -> dict[str, Any]:
        rows = self._query("SELECT * FROM jobs WHERE id=?", (job_id,))
        if not rows:
            raise KeyError(job_id)
        row = rows[0]
        pages = self._query("SELECT page_id, position, state, error FROM job_pages WHERE job_id=? ORDER BY position", (job_id,))
        return {"id": row["id"], "projectId": row["project_id"], "state": row["state"],
                "config": json.loads(row["config_json"]), "credentialHandle": row["credential_handle"],
                "error": row["error"], "createdAt": row["created_at"], "updatedAt": row["updated_at"],
                "pages": [{"pageId": p["page_id"], "position": p["position"], "state": p["state"], "error": p["error"]} for p in pages]}

    def list_project_jobs(self, project_id: str, active_only: bool = False) -> list[dict[str, Any]]:
        if active_only:
            rows = self._query(
                "SELECT id FROM jobs WHERE project_id=? AND state IN ('queued', 'running', 'pausing', 'paused', 'canceling') ORDER BY created_at DESC",
                (project_id,),
            )
        else:
            rows = self._query("SELECT id FROM jobs WHERE project_id=? ORDER BY created_at DESC", (project_id,))
        return [self.get_job(row["id"]) for row in rows]

    def update_job_state(self, job_id: str, state: str, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE jobs SET state=?, error=?, updated_at=? WHERE id=?", (state, error, now_ms(), job_id))

    def update_job_page(self, job_id: str, page_id: str, state: str, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE job_pages SET state=?, error=? WHERE job_id=? AND page_id=?", (state, error, job_id, page_id))

    def append_event(self, job_id: str, page_id: str | None, phase: str, progress: float | None, error: str | None, extra: dict[str, Any] | None = None) -> dict[str, Any]:
        extra_json = json.dumps(extra, ensure_ascii=False) if extra else None
        at = now_ms()
        with self.transaction() as connection:
            seq = connection.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM job_events WHERE job_id=?", (job_id,)).fetchone()[0]
            connection.execute(
                "INSERT INTO job_events(job_id, seq, page_id, phase, progress, error, extra_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                (job_id, seq, page_id, phase, progress, error, extra_json, at),
            )
        # "at" (ms since the epoch) lets a client that replays events after
        # reconnecting still tell when each step began.
        event = {"seq": seq, "jobId": job_id, "pageId": page_id, "phase": phase, "progress": progress, "error": error, "at": at}
        if extra:
            event.update(extra)
        return event

    def list_events(self, job_id: str, after_seq: int = 0) -> list[dict[str, Any]]:
        rows = self._query("SELECT * FROM job_events WHERE job_id=? AND seq>? ORDER BY seq", (job_id, after_seq))
        events = []
        for row in rows:
            event = {"seq": row["seq"], "jobId": row["job_id"], "pageId": row["page_id"],
                     "phase": row["phase"], "progress": row["progress"], "error": row["error"],
                     "at": row["created_at"]}
            extra_json = row["extra_json"] if "extra_json" in row.keys() else None
            if extra_json:
                try:
                    extra = json.loads(extra_json)
                except json.JSONDecodeError:
                    extra = None
                if isinstance(extra, dict):
                    event.update(extra)
            events.append(event)
        return events

    def get_migration(self, name: str) -> dict[str, Any] | None:
        rows = self._query("SELECT payload_json, completed_at FROM migration_markers WHERE name=?", (name,))
        if not rows:
            return None
        return {"payload": json.loads(rows[0]["payload_json"]), "completedAt": rows[0]["completed_at"]}

    def complete_migration(self, name: str, payload: dict[str, Any]) -> None:
        with self.transaction() as connection:
            connection.execute(
                "INSERT OR REPLACE INTO migration_markers(name, payload_json, completed_at) VALUES (?, ?, ?)",
                (name, json.dumps(payload, ensure_ascii=False, sort_keys=True), now_ms()),
            )

    def resolve_file(self, relative: str) -> Path:
        path = self.data_dir / relative
        candidate = path.resolve()
        # During a parallel import a sibling can create the parent between
        # Windows' two path lookups. Python may then retain the extended path
        # prefix. Resolve the original spelling once more before checking it.
        if os.name == "nt" and candidate.drive.startswith("\\\\?\\") and candidate.drive != self.data_dir.drive:
            candidate = path.resolve()
        if self.data_dir not in candidate.parents:
            raise ValueError("unsafe relative path")
        return candidate

    def _replace_with_retry(self, temporary: Path, destination: Path) -> None:
        # On Windows, os.replace raises PermissionError when a concurrent reader
        # (e.g. thumbnail generation or HTTP FileResponse) briefly holds the
        # target file handle open. Serialize atomic swaps and retry briefly.
        for attempt in range(20):
            try:
                with self._file_replace_lock:
                    temporary.replace(destination)
                return
            except PermissionError:
                if attempt == 19:
                    raise
                time.sleep(min(0.05, 0.005 * (attempt + 1)))

    def _write_verified(self, relative: str, data: bytes) -> str:
        path = self.resolve_file(relative)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(f"{path.name}.{os.getpid()}.{threading.get_ident()}.{uuid.uuid4().hex[:8]}.part")
        try:
            temporary.write_bytes(data)
            digest = hashlib.sha256(data).hexdigest()
            if hashlib.sha256(temporary.read_bytes()).hexdigest() != digest:
                raise OSError("file checksum verification failed")
            self._replace_with_retry(temporary, path)
            return digest
        except Exception:
            temporary.unlink(missing_ok=True)
            raise

    def _query(self, sql: str, parameters: Sequence[Any] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return list(self._connection.execute(sql, parameters).fetchall())
