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
ACTIVE_JOB_STATES = frozenset({"queued", "running", "pausing", "paused", "canceling"})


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
                    last_translator TEXT,
                    last_model TEXT,
                    last_job_id TEXT,
                    last_usage_json TEXT,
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
                    kind TEXT NOT NULL DEFAULT 'batch',
                    volume_id TEXT,
                    config_json TEXT NOT NULL,
                    credential_handle TEXT,
                    error TEXT,
                    finished_at INTEGER,
                    active_duration_ms INTEGER,
                    summary_json TEXT,
                    created_at INTEGER NOT NULL,
                    updated_at INTEGER NOT NULL
                );
                CREATE INDEX IF NOT EXISTS jobs_created_at
                    ON jobs(created_at DESC);
                CREATE INDEX IF NOT EXISTS jobs_project_created
                    ON jobs(project_id, created_at DESC);
                CREATE TABLE IF NOT EXISTS job_pages (
                    job_id TEXT NOT NULL REFERENCES jobs(id) ON DELETE CASCADE,
                    page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
                    position INTEGER NOT NULL,
                    state TEXT NOT NULL,
                    error TEXT,
                    duration_ms INTEGER,
                    phase_breakdown_json TEXT,
                    usage_json TEXT,
                    finished_at INTEGER,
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
            if "last_translator" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN last_translator TEXT")
            if "last_model" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN last_model TEXT")
            if "last_job_id" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN last_job_id TEXT")
            if "last_usage_json" not in page_cols:
                self._connection.execute("ALTER TABLE pages ADD COLUMN last_usage_json TEXT")
            job_cols = {row[1] for row in self._connection.execute("PRAGMA table_info(jobs)").fetchall()}
            if "kind" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'batch'")
            if "volume_id" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN volume_id TEXT")
            if "finished_at" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN finished_at INTEGER")
            if "active_duration_ms" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN active_duration_ms INTEGER")
            if "summary_json" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN summary_json TEXT")
            if "queue_position" not in job_cols:
                self._connection.execute("ALTER TABLE jobs ADD COLUMN queue_position INTEGER")
            job_page_cols = {row[1] for row in self._connection.execute("PRAGMA table_info(job_pages)").fetchall()}
            if "duration_ms" not in job_page_cols:
                self._connection.execute("ALTER TABLE job_pages ADD COLUMN duration_ms INTEGER")
            if "phase_breakdown_json" not in job_page_cols:
                self._connection.execute("ALTER TABLE job_pages ADD COLUMN phase_breakdown_json TEXT")
            if "usage_json" not in job_page_cols:
                self._connection.execute("ALTER TABLE job_pages ADD COLUMN usage_json TEXT")
            if "finished_at" not in job_page_cols:
                self._connection.execute("ALTER TABLE job_pages ADD COLUMN finished_at INTEGER")
            event_cols = {row[1] for row in self._connection.execute("PRAGMA table_info(job_events)").fetchall()}
            if "extra_json" not in event_cols:
                self._connection.execute("ALTER TABLE job_events ADD COLUMN extra_json TEXT")

            self._connection.execute(
                "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                (SCHEMA_VERSION, now_ms()),
            )
        self._repair_interrupted_job_durations_once()

    @staticmethod
    def _last_job_activity_ms(connection: sqlite3.Connection, job_id: str, created_at: int) -> int:
        row = connection.execute(
            """
            SELECT MAX(ts) AS last_ts FROM (
                SELECT created_at AS ts FROM job_events WHERE job_id = ? AND phase != 'interrupted'
                UNION ALL
                SELECT finished_at AS ts FROM job_pages WHERE job_id = ? AND finished_at IS NOT NULL
                UNION ALL
                SELECT ? AS ts
            )
            """,
            (job_id, job_id, created_at),
        ).fetchone()
        last_ts = int(row["last_ts"]) if row is not None and row["last_ts"] is not None else int(created_at)
        return max(int(created_at), last_ts)

    def _repair_interrupted_job_durations_once(self) -> None:
        """One-time repair for interrupted runs whose finished_at was stamped at a much later restart."""
        marker = "repair_interrupted_job_durations_v1"
        if self.get_migration(marker) is not None:
            return
        repaired = 0
        with self.transaction() as connection:
            rows = connection.execute(
                "SELECT id, created_at, finished_at, active_duration_ms FROM jobs WHERE state = 'interrupted'"
            ).fetchall()
            for row in rows:
                job_id = row["id"]
                created_at = int(row["created_at"] or 0)
                last_ts = self._last_job_activity_ms(connection, job_id, created_at)
                stored_finished = row["finished_at"]
                stored_active = row["active_duration_ms"]
                # Repair when active_duration_ms was never recorded or finished_at overshot last event by >60s.
                if stored_active is None or (stored_finished is not None and int(stored_finished) - last_ts > 60_000):
                    active_ms = max(0, last_ts - created_at)
                    connection.execute(
                        "UPDATE jobs SET finished_at = ?, active_duration_ms = ? WHERE id = ?",
                        (last_ts, active_ms, job_id),
                    )
                    self._refresh_job_summary_in_tx(connection, job_id)
                    repaired += 1
            connection.execute(
                "INSERT OR REPLACE INTO migration_markers(name, payload_json, completed_at) VALUES (?, ?, ?)",
                (marker, json.dumps({"repaired": repaired}, sort_keys=True), now_ms()),
            )

    def save_queue_order(self, job_ids: Sequence[str]) -> None:
        with self.transaction() as connection:
            connection.executemany(
                "UPDATE jobs SET queue_position=? WHERE id=?",
                [(index, job_id) for index, job_id in enumerate(job_ids)],
            )

    def set_job_credential(self, job_id: str, handle: str) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE jobs SET credential_handle=? WHERE id=?", (handle, job_id))

    def list_active_jobs(self) -> list[dict[str, Any]]:
        """Unfinished jobs outside the lab, with what the queue shows of each."""
        rows = self._query(
            """
            SELECT j.id, j.project_id, j.kind, j.state, j.volume_id, j.config_json,
                   p.title AS project_title, v.name AS volume_name,
                   (SELECT COUNT(*) FROM volumes o WHERE o.project_id = j.project_id AND o.sort_order < v.sort_order) AS volume_index,
                   (SELECT COUNT(*) FROM volumes o WHERE o.project_id = j.project_id) AS volume_count,
                   (SELECT COUNT(*) FROM job_pages jp WHERE jp.job_id = j.id) AS total,
                   (SELECT COUNT(*) FROM job_pages jp WHERE jp.job_id = j.id AND jp.state = 'completed') AS done,
                   (SELECT COUNT(*) FROM job_pages jp WHERE jp.job_id = j.id AND jp.state IN ('failed', 'interrupted')) AS failed
            FROM jobs j
            JOIN projects p ON p.id = j.project_id
            LEFT JOIN volumes v ON v.id = j.volume_id
            WHERE j.state IN ('queued', 'running', 'pausing', 'paused', 'canceling') AND j.project_id != ?
            ORDER BY j.created_at
            """,
            (LAB_PROJECT_ID,),
        )
        return [
            {
                "id": row["id"],
                "projectId": row["project_id"],
                "projectTitle": row["project_title"],
                "volumeId": row["volume_id"],
                "volumeName": row["volume_name"],
                "volumeIndex": row["volume_index"],
                "volumeCount": row["volume_count"],
                "kind": row["kind"],
                "state": row["state"],
                "translator": str((json.loads(row["config_json"] or "{}").get("translator") or {}).get("translator") or ""),
                "donePages": row["done"],
                "failedPages": row["failed"],
                "totalPages": row["total"],
            }
            for row in rows
        ]

    @staticmethod
    def _requeue_job_in_tx(connection: sqlite3.Connection, job_id: str, active_ms: int) -> None:
        timestamp = now_ms()
        page_ids = [row[0] for row in connection.execute(
            "SELECT page_id FROM job_pages WHERE job_id=? AND state IN ('queued', 'running')", (job_id,)
        ).fetchall()]
        connection.execute("UPDATE job_pages SET state='queued' WHERE job_id=? AND state='running'", (job_id,))
        connection.executemany(
            """
            UPDATE pages
            SET status = CASE WHEN result_path IS NOT NULL THEN 'finished' ELSE NULL END,
                progress = NULL,
                updated_at = ?
            WHERE id = ? AND (status IS NULL OR status NOT IN ('finished', 'error'))
            """,
            [(timestamp, page_id) for page_id in page_ids],
        )
        connection.execute(
            "UPDATE jobs SET state='queued', active_duration_ms=?, updated_at=? WHERE id=?",
            (active_ms or None, timestamp, job_id),
        )

    def requeue_job(self, job_id: str, active_ms: int) -> None:
        """Back into the queue: finished pages stay done, the one under way starts over."""
        with self.transaction() as connection:
            self._requeue_job_in_tx(connection, job_id, active_ms)

    def restore_queue(self) -> list[str]:
        """The jobs of the queue an earlier session left, in order, ready to go on.

        Covers a clean close as well as a crash. What it does not return
        (single pages, lab trials) is for recover_interrupted_jobs().
        """
        with self.transaction() as connection:
            rows = connection.execute(
                """
                SELECT id, project_id, state, created_at, active_duration_ms FROM jobs j
                WHERE state IN ('queued', 'running', 'pausing', 'paused')
                  AND queue_position IS NOT NULL
                  AND EXISTS (SELECT 1 FROM job_pages jp WHERE jp.job_id = j.id AND jp.state IN ('queued', 'running'))
                ORDER BY queue_position, created_at
                """
            ).fetchall()
            for row in rows:
                active_ms = int(row["active_duration_ms"] or 0)
                if row["state"] != "queued":
                    # Crashed on the way: count from when it last began to its last sign of life.
                    began = connection.execute(
                        "SELECT MAX(created_at) FROM job_events WHERE job_id=? AND page_id IS NULL AND phase='running'",
                        (row["id"],),
                    ).fetchone()[0]
                    if began is not None:
                        active_ms += max(0, self._last_job_activity_ms(connection, row["id"], row["created_at"]) - int(began))
                self._requeue_job_in_tx(connection, row["id"], active_ms)
                connection.execute(
                    "UPDATE projects SET status='idle' WHERE id=? AND status IN ('translating', 'paused')",
                    (row["project_id"],),
                )
            return [row["id"] for row in rows]

    def recover_interrupted_jobs(self, keep: Sequence[str] = ()) -> int:
        """End what an earlier session left unfinished, except the jobs to keep."""
        with self.transaction() as connection:
            timestamp = now_ms()
            active_rows = connection.execute(
                "SELECT id, created_at FROM jobs WHERE state IN ('queued', 'running', 'pausing', 'paused', 'canceling')"
            ).fetchall()
            active_rows = [row for row in active_rows if row["id"] not in keep]
            job_ids = [row["id"] for row in active_rows]
            for row in active_rows:
                job_id = row["id"]
                created_at = int(row["created_at"] or timestamp)
                last_ts = self._last_job_activity_ms(connection, job_id, created_at)
                active_ms = max(0, last_ts - created_at)
                connection.execute(
                    """
                    UPDATE jobs
                    SET state = 'interrupted',
                        finished_at = COALESCE(finished_at, ?),
                        active_duration_ms = COALESCE(active_duration_ms, ?),
                        updated_at = ?
                    WHERE id = ?
                    """,
                    (last_ts, active_ms, timestamp, job_id),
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
                for interrupted_id in job_ids:
                    self._refresh_job_summary_in_tx(connection, interrupted_id)
            return len(job_ids)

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
        last_translator: str | None = None,
        last_model: str | None = None,
        last_job_id: str | None = None,
        last_usage: dict[str, Any] | None = None,
    ) -> None:
        with self.transaction() as connection:
            if any(
                v is not None
                for v in (duration_ms, phase_breakdown, last_translator, last_model, last_job_id, last_usage)
            ):
                connection.execute(
                    """
                    UPDATE pages SET status=?, progress=?, error=?,
                        duration_ms=COALESCE(?, duration_ms),
                        phase_breakdown_json=COALESCE(?, phase_breakdown_json),
                        last_translator=COALESCE(?, last_translator),
                        last_model=COALESCE(?, last_model),
                        last_job_id=COALESCE(?, last_job_id),
                        last_usage_json=COALESCE(?, last_usage_json),
                        updated_at=?
                    WHERE id=?
                    """,
                    (
                        status,
                        progress,
                        error,
                        duration_ms,
                        json.dumps(phase_breakdown) if phase_breakdown is not None else None,
                        last_translator,
                        last_model,
                        last_job_id,
                        json.dumps(last_usage, ensure_ascii=False) if last_usage is not None else None,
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
        last_usage = None
        if "last_usage_json" in keys and row["last_usage_json"]:
            try:
                last_usage = json.loads(row["last_usage_json"])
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
                "phaseBreakdown": phase_breakdown,
                "lastTranslator": row["last_translator"] if "last_translator" in keys else None,
                "lastModel": row["last_model"] if "last_model" in keys else None,
                "lastJobId": row["last_job_id"] if "last_job_id" in keys else None,
                "lastUsage": last_usage}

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

    @staticmethod
    def _empty_usage_totals() -> dict[str, int]:
        return {
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheReadTokens": 0,
            "thinkingTokens": 0,
            "requests": 0,
            "retries": 0,
            "splits": 0,
            "textBlocks": 0,
            "sourceChars": 0,
        }

    @staticmethod
    def _infer_pipeline_mode(config: dict[str, Any]) -> str:
        t_cfg = config.get("translator") if isinstance(config.get("translator"), dict) else {}
        translator = str(t_cfg.get("translator") or "").strip().lower()
        if translator and translator != "none":
            return "translate"
        d_cfg = config.get("detector") if isinstance(config.get("detector"), dict) else {}
        i_cfg = config.get("inpainter") if isinstance(config.get("inpainter"), dict) else {}
        c_cfg = config.get("colorizer") if isinstance(config.get("colorizer"), dict) else {}
        u_cfg = config.get("upscale") if isinstance(config.get("upscale"), dict) else {}
        if c_cfg.get("colorizer") and str(c_cfg.get("colorizer")).lower() != "none":
            return "colorize"
        if u_cfg.get("upscale_ratio"):
            return "upscale"
        if str(d_cfg.get("detector") or "").lower() == "none" and str(i_cfg.get("inpainter") or "").lower() == "none":
            return "upscale"
        return "raw"

    @classmethod
    def _build_job_summary(
        cls,
        *,
        config: dict[str, Any],
        kind: str,
        volume_id: str | None,
        volume_name: str | None,
        created_at: int,
        finished_at: int | None,
        active_duration_ms: int | None,
        page_rows: Sequence[sqlite3.Row],
    ) -> dict[str, Any]:
        t_cfg = config.get("translator") if isinstance(config.get("translator"), dict) else {}
        cfg_translator = str(t_cfg.get("translator") or "").strip() or None
        cfg_model = str(t_cfg.get("model") or "").strip() or None
        target_lang = str(t_cfg.get("target_lang") or "").strip() or None
        pipeline_mode = cls._infer_pipeline_mode(config)

        usage_totals = cls._empty_usage_totals()
        observed_translator: str | None = None
        observed_model: str | None = None
        completed_pages = 0
        failed_pages = 0
        canceled_pages = 0
        interrupted_pages = 0
        duration_sum = 0
        duration_count = 0
        exec_duration_sum = 0
        exec_duration_count = 0
        phase_sums: dict[str, int] = {}
        phase_counts: dict[str, int] = {}

        for p in page_rows:
            p_keys = p.keys()
            state = p["state"]
            if state == "completed":
                completed_pages += 1
            elif state == "failed":
                failed_pages += 1
            elif state == "canceled":
                canceled_pages += 1
            elif state == "interrupted":
                interrupted_pages += 1

            dur = p["duration_ms"] if "duration_ms" in p_keys else None
            if dur is not None and dur > 0 and state == "completed":
                duration_sum += int(dur)
                duration_count += 1

            pb_raw = p["phase_breakdown_json"] if "phase_breakdown_json" in p_keys else None
            if pb_raw and state == "completed":
                try:
                    pb = json.loads(pb_raw)
                except Exception:
                    pb = None
                if isinstance(pb, dict):
                    page_exec_sum = 0
                    for phase_name, ms in pb.items():
                        if isinstance(ms, (int, float)) and ms >= 0:
                            ms_int = int(ms)
                            phase_sums[phase_name] = phase_sums.get(phase_name, 0) + ms_int
                            phase_counts[phase_name] = phase_counts.get(phase_name, 0) + 1
                            page_exec_sum += ms_int
                    if page_exec_sum > 0:
                        exec_duration_sum += page_exec_sum
                        exec_duration_count += 1

            u_raw = p["usage_json"] if "usage_json" in p_keys else None
            if u_raw:
                try:
                    u = json.loads(u_raw)
                except Exception:
                    u = None
                if isinstance(u, dict):
                    for key in usage_totals:
                        val = u.get(key)
                        if isinstance(val, (int, float)) and val > 0:
                            usage_totals[key] += int(val)
                    if not observed_translator and u.get("translator"):
                        observed_translator = str(u["translator"])
                    if not observed_model and u.get("model"):
                        observed_model = str(u["model"])

        phase_avg = {
            name: round(phase_sums[name] / phase_counts[name])
            for name in phase_sums
            if phase_counts.get(name)
        }
        effective_duration = active_duration_ms
        if effective_duration is None and finished_at is not None and created_at:
            effective_duration = max(0, int(finished_at) - int(created_at))

        avg_exec_ms = (
            round(exec_duration_sum / exec_duration_count)
            if exec_duration_count > 0
            else (sum(phase_avg.values()) if phase_avg else None)
        )
        throughput_ms = (
            round(effective_duration / completed_pages)
            if effective_duration and effective_duration > 0 and completed_pages > 0
            else None
        )

        return {
            "kind": kind or ("single" if len(page_rows) == 1 else "batch"),
            "pipelineMode": pipeline_mode,
            "translator": observed_translator or cfg_translator,
            "model": observed_model or cfg_model,
            "targetLanguage": target_lang,
            "volumeId": volume_id,
            "volumeName": volume_name,
            "totalPages": len(page_rows),
            "completedPages": completed_pages,
            "failedPages": failed_pages,
            "canceledPages": canceled_pages,
            "interruptedPages": interrupted_pages,
            "activeDurationMs": effective_duration,
            "avgPageDurationMs": round(duration_sum / duration_count) if duration_count > 0 else None,
            "avgExecDurationMs": avg_exec_ms,
            "throughputMsPerPage": throughput_ms,
            "phaseBreakdownAvg": phase_avg,
            "usage": usage_totals,
            "quota": None,
        }

    def _refresh_job_summary_in_tx(
        self,
        connection: sqlite3.Connection,
        job_id: str,
        *,
        quota: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        row = connection.execute(
            """
            SELECT j.*, v.name AS volume_name
            FROM jobs j
            LEFT JOIN volumes v ON v.id = j.volume_id
            WHERE j.id = ?
            """,
            (job_id,),
        ).fetchone()
        if row is None:
            return None
        existing_quota: dict[str, Any] | None = None
        if quota is None and "summary_json" in row.keys() and row["summary_json"]:
            try:
                prev_summary = json.loads(row["summary_json"])
                if isinstance(prev_summary, dict) and isinstance(prev_summary.get("quota"), dict):
                    existing_quota = prev_summary["quota"]
            except Exception:
                pass
        page_rows = connection.execute(
            "SELECT page_id, position, state, error, duration_ms, phase_breakdown_json, usage_json, finished_at FROM job_pages WHERE job_id=? ORDER BY position",
            (job_id,),
        ).fetchall()
        config = json.loads(row["config_json"])
        summary = self._build_job_summary(
            config=config,
            kind=row["kind"] if "kind" in row.keys() and row["kind"] else ("single" if len(page_rows) == 1 else "batch"),
            volume_id=row["volume_id"] if "volume_id" in row.keys() else None,
            volume_name=row["volume_name"] if "volume_name" in row.keys() else None,
            created_at=row["created_at"],
            finished_at=row["finished_at"] if "finished_at" in row.keys() else None,
            active_duration_ms=row["active_duration_ms"] if "active_duration_ms" in row.keys() else None,
            page_rows=page_rows,
        )
        summary["quota"] = quota if quota is not None else existing_quota
        connection.execute(
            "UPDATE jobs SET summary_json=? WHERE id=?",
            (json.dumps(summary, ensure_ascii=False, separators=(",", ":")), job_id),
        )
        return summary

    def patch_job_summary(self, job_id: str, patch: dict[str, Any]) -> dict[str, Any] | None:
        with self.transaction() as connection:
            rows = connection.execute(
                """
                SELECT j.*, v.name AS volume_name
                FROM jobs j
                LEFT JOIN volumes v ON v.id = j.volume_id
                WHERE j.id = ?
                """,
                (job_id,),
            ).fetchall()
            if not rows:
                return None
            summary = self._job_summary_from_row(rows[0])
            summary.update(patch)
            connection.execute(
                "UPDATE jobs SET summary_json=?, updated_at=? WHERE id=?",
                (json.dumps(summary, ensure_ascii=False, separators=(",", ":")), now_ms(), job_id),
            )
            return summary

    def create_job(
        self,
        job_id: str,
        project_id: str | None,
        page_ids: Sequence[str],
        config: dict[str, Any],
        credential_handle: str | None,
        *,
        kind: str | None = None,
    ) -> dict[str, Any]:
        timestamp = now_ms()
        config_json = json.dumps(config, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        resolved_kind = kind if kind in ("batch", "retry", "single") else ("single" if len(page_ids) == 1 else "batch")
        with self.transaction() as connection:
            volume_id: str | None = None
            if page_ids:
                placeholders = ",".join("?" for _ in page_ids)
                vol_rows = connection.execute(
                    f"SELECT DISTINCT volume_id FROM pages WHERE id IN ({placeholders})",
                    tuple(page_ids),
                ).fetchall()
                distinct_vols = [r[0] for r in vol_rows if r[0]]
                if len(distinct_vols) == 1:
                    volume_id = str(distinct_vols[0])
            connection.execute(
                """
                INSERT INTO jobs(id, project_id, state, kind, volume_id, config_json, credential_handle, created_at, updated_at)
                VALUES (?, ?, 'queued', ?, ?, ?, ?, ?, ?)
                """,
                (job_id, project_id, resolved_kind, volume_id, config_json, credential_handle, timestamp, timestamp),
            )
            for position, page_id in enumerate(page_ids):
                connection.execute(
                    "INSERT INTO job_pages(job_id, page_id, position, state) VALUES (?, ?, ?, 'queued')",
                    (job_id, page_id, position),
                )
            self._refresh_job_summary_in_tx(connection, job_id)
        return self.get_job(job_id)

    def _job_summary_from_row(
        self,
        row: sqlite3.Row,
        page_rows: Sequence[sqlite3.Row] | None = None,
        *,
        live_active_duration_ms: int | None = None,
    ) -> dict[str, Any]:
        keys = row.keys()
        is_active = row["state"] in ACTIVE_JOB_STATES
        raw = row["summary_json"] if "summary_json" in keys else None
        cached_quota: dict[str, Any] | None = None
        if raw:
            try:
                parsed = json.loads(raw)
                if isinstance(parsed, dict):
                    if isinstance(parsed.get("quota"), dict):
                        cached_quota = parsed["quota"]
                    if not is_active:
                        # Backfill derived execution & throughput metrics for rows saved earlier.
                        if parsed.get("avgExecDurationMs") is None:
                            pb = parsed.get("phaseBreakdownAvg")
                            if isinstance(pb, dict) and pb:
                                exec_sum = sum(int(v) for v in pb.values() if isinstance(v, (int, float)) and v > 0)
                                parsed["avgExecDurationMs"] = exec_sum if exec_sum > 0 else None
                        if parsed.get("throughputMsPerPage") is None:
                            dur = parsed.get("activeDurationMs")
                            done = parsed.get("completedPages")
                            if isinstance(dur, (int, float)) and dur > 0 and isinstance(done, int) and done > 0:
                                parsed["throughputMsPerPage"] = round(dur / done)
                        parsed.setdefault("quota", None)
                        return parsed
            except Exception:
                pass
        if page_rows is None:
            page_rows = self._query(
                "SELECT page_id, position, state, error, duration_ms, phase_breakdown_json, usage_json, finished_at FROM job_pages WHERE job_id=? ORDER BY position",
                (row["id"],),
            )
        vol_name = row["volume_name"] if "volume_name" in keys else None
        active_dur = live_active_duration_ms
        if active_dur is None:
            active_dur = row["active_duration_ms"] if "active_duration_ms" in keys else None
        if active_dur is None and is_active and row["created_at"]:
            active_dur = max(0, now_ms() - int(row["created_at"]))
        summary = self._build_job_summary(
            config=json.loads(row["config_json"]),
            kind=row["kind"] if "kind" in keys and row["kind"] else ("single" if len(page_rows) == 1 else "batch"),
            volume_id=row["volume_id"] if "volume_id" in keys else None,
            volume_name=vol_name,
            created_at=row["created_at"],
            finished_at=row["finished_at"] if "finished_at" in keys else None,
            active_duration_ms=active_dur,
            page_rows=page_rows,
        )
        if cached_quota is not None:
            summary["quota"] = cached_quota
        return summary

    def get_job(self, job_id: str) -> dict[str, Any]:
        rows = self._query(
            """
            SELECT j.*, p.title AS project_title, v.name AS volume_name
            FROM jobs j
            LEFT JOIN projects p ON p.id = j.project_id
            LEFT JOIN volumes v ON v.id = j.volume_id
            WHERE j.id=?
            """,
            (job_id,),
        )
        if not rows:
            raise KeyError(job_id)
        row = rows[0]
        pages = self._query(
            "SELECT page_id, position, state, error, duration_ms, phase_breakdown_json, usage_json, finished_at FROM job_pages WHERE job_id=? ORDER BY position",
            (job_id,),
        )
        keys = row.keys()
        summary = self._job_summary_from_row(row, pages)
        return {
            "id": row["id"],
            "projectId": row["project_id"],
            "projectTitle": row["project_title"] if "project_title" in keys else None,
            "volumeId": row["volume_id"] if "volume_id" in keys else None,
            "kind": row["kind"] if "kind" in keys and row["kind"] else summary["kind"],
            "state": row["state"],
            "config": json.loads(row["config_json"]),
            "credentialHandle": row["credential_handle"],
            "error": row["error"],
            "createdAt": row["created_at"],
            "updatedAt": row["updated_at"],
            "finishedAt": row["finished_at"] if "finished_at" in keys else None,
            "activeDurationMs": row["active_duration_ms"] if "active_duration_ms" in keys else None,
            "summary": summary,
            "pages": [
                {
                    "pageId": p["page_id"],
                    "position": p["position"],
                    "state": p["state"],
                    "error": p["error"],
                    "durationMs": p["duration_ms"],
                    "usage": json.loads(p["usage_json"]) if p["usage_json"] else None,
                }
                for p in pages
            ],
        }

    def get_job_detail(self, job_id: str) -> dict[str, Any]:
        base = self.get_job(job_id)
        rows = self._query(
            """
            SELECT jp.page_id, jp.position, jp.state, jp.error,
                   jp.duration_ms, jp.phase_breakdown_json, jp.usage_json, jp.finished_at,
                   pg.id AS existing_page_id, pg.page_index, pg.name AS page_name,
                   pg.volume_id, pg.last_job_id, v.name AS volume_name
            FROM job_pages jp
            LEFT JOIN pages pg ON pg.id = jp.page_id
            LEFT JOIN volumes v ON v.id = pg.volume_id
            WHERE jp.job_id=?
            ORDER BY jp.position
            """,
            (job_id,),
        )
        detailed_pages: list[dict[str, Any]] = []
        for r in rows:
            pb = None
            if r["phase_breakdown_json"]:
                try:
                    pb = json.loads(r["phase_breakdown_json"])
                except Exception:
                    pb = None
            usage = None
            if r["usage_json"]:
                try:
                    usage = json.loads(r["usage_json"])
                except Exception:
                    usage = None
            page_exists = r["existing_page_id"] is not None
            last_job_id = r["last_job_id"]
            superseded = bool(page_exists and last_job_id and last_job_id != job_id)
            detailed_pages.append({
                "pageId": r["page_id"],
                "position": r["position"],
                "pageIndex": r["page_index"],
                "pageName": r["page_name"],
                "volumeId": r["volume_id"],
                "volumeName": r["volume_name"],
                "state": r["state"],
                "error": r["error"],
                "durationMs": r["duration_ms"],
                "phaseBreakdown": pb,
                "usage": usage,
                "finishedAt": r["finished_at"],
                "superseded": superseded,
                "pageExists": page_exists,
            })
        base["pages"] = detailed_pages
        return base

    def list_project_jobs(self, project_id: str, active_only: bool = False) -> list[dict[str, Any]]:
        if active_only:
            rows = self._query(
                "SELECT id FROM jobs WHERE project_id=? AND state IN ('queued', 'running', 'pausing', 'paused', 'canceling') ORDER BY created_at DESC",
                (project_id,),
            )
        else:
            rows = self._query("SELECT id FROM jobs WHERE project_id=? ORDER BY created_at DESC", (project_id,))
        return [self.get_job(row["id"]) for row in rows]

    def list_runs(
        self,
        *,
        project_id: str | None = None,
        kind: str | None = None,
        since_ms: int | None = None,
        days: int | None = None,
        limit: int = 50,
        offset: int = 0,
    ) -> dict[str, Any]:
        clauses = ["j.project_id IS NOT NULL", "j.project_id != ?"]
        params: list[Any] = [LAB_PROJECT_ID]
        if project_id:
            clauses.append("j.project_id = ?")
            params.append(project_id)
        if kind in ("batch", "retry", "single"):
            clauses.append("j.kind = ?")
            params.append(kind)
        cutoff = since_ms
        if cutoff is None and days is not None and days > 0:
            cutoff = now_ms() - int(days) * 86_400_000
        if cutoff is not None:
            clauses.append("j.created_at >= ?")
            params.append(int(cutoff))
        where_sql = " AND ".join(clauses)
        total = int(
            self._query(f"SELECT COUNT(*) AS c FROM jobs j WHERE {where_sql}", tuple(params))[0]["c"]
        )
        rows = self._query(
            f"""
            SELECT j.*, p.title AS project_title, v.name AS volume_name
            FROM jobs j
            LEFT JOIN projects p ON p.id = j.project_id
            LEFT JOIN volumes v ON v.id = j.volume_id
            WHERE {where_sql}
            ORDER BY j.created_at DESC
            LIMIT ? OFFSET ?
            """,
            (*params, max(1, min(200, int(limit))), max(0, int(offset))),
        )
        runs: list[dict[str, Any]] = []
        for row in rows:
            summary = self._job_summary_from_row(row)
            runs.append({
                "id": row["id"],
                "projectId": row["project_id"],
                "projectTitle": row["project_title"],
                "volumeId": row["volume_id"],
                "kind": row["kind"] or summary["kind"],
                "state": row["state"],
                "error": row["error"],
                "createdAt": row["created_at"],
                "updatedAt": row["updated_at"],
                "finishedAt": row["finished_at"],
                "activeDurationMs": row["active_duration_ms"],
                "config": json.loads(row["config_json"]),
                "summary": summary,
            })
        return {"runs": runs, "total": total}

    def get_run_stats(
        self,
        *,
        project_id: str | None = None,
        since_ms: int | None = None,
        days: int | None = None,
        live_durations: dict[str, int] | None = None,
    ) -> dict[str, Any]:
        clauses = ["j.project_id IS NOT NULL", "j.project_id != ?"]
        params: list[Any] = [LAB_PROJECT_ID]
        if project_id:
            clauses.append("j.project_id = ?")
            params.append(project_id)
        cutoff = since_ms
        if cutoff is None and days is not None and days > 0:
            cutoff = now_ms() - int(days) * 86_400_000
        if cutoff is not None:
            clauses.append("j.created_at >= ?")
            params.append(int(cutoff))
        where_sql = " AND ".join(clauses)
        rows = self._query(
            f"""
            SELECT j.*, v.name AS volume_name
            FROM jobs j
            LEFT JOIN volumes v ON v.id = j.volume_id
            WHERE {where_sql}
            ORDER BY j.created_at DESC
            """,
            tuple(params),
        )
        totals_usage = self._empty_usage_totals()
        total_runs = 0
        batch_runs = 0
        retry_runs = 0
        single_runs = 0
        total_pages = 0
        completed_pages = 0
        failed_pages = 0
        active_duration_ms = 0

        provider_buckets: dict[str, dict[str, Any]] = {}
        model_buckets: dict[tuple[str, str], dict[str, Any]] = {}

        for row in rows:
            live_dur = live_durations.get(row["id"]) if live_durations else None
            summary = self._job_summary_from_row(row, live_active_duration_ms=live_dur)
            total_runs += 1
            kind = str(summary.get("kind") or row["kind"] or "batch")
            if kind == "retry":
                retry_runs += 1
            elif kind == "single":
                single_runs += 1
            else:
                batch_runs += 1

            t_pages = int(summary.get("totalPages") or 0)
            c_pages = int(summary.get("completedPages") or 0)
            f_pages = int(summary.get("failedPages") or 0)
            dur = int(summary.get("activeDurationMs") or 0)
            usage = summary.get("usage") if isinstance(summary.get("usage"), dict) else {}

            total_pages += t_pages
            completed_pages += c_pages
            failed_pages += f_pages
            active_duration_ms += dur
            for key in totals_usage:
                totals_usage[key] += int(usage.get(key) or 0)

            translator = str(summary.get("translator") or "none")
            model = str(summary.get("model") or "")
            p_bucket = provider_buckets.setdefault(
                translator,
                {
                    "translator": translator,
                    "models": set(),
                    "runs": 0,
                    "completedPages": 0,
                    "failedPages": 0,
                    "activeDurationMs": 0,
                    "pageDurWeightedSum": 0,
                    "pageDurCount": 0,
                    "usage": self._empty_usage_totals(),
                },
            )
            if model:
                p_bucket["models"].add(model)
            p_bucket["runs"] += 1
            p_bucket["completedPages"] += c_pages
            p_bucket["failedPages"] += f_pages
            p_bucket["activeDurationMs"] += dur
            if summary.get("avgPageDurationMs") and c_pages > 0:
                p_bucket["pageDurWeightedSum"] += int(summary["avgPageDurationMs"]) * c_pages
                p_bucket["pageDurCount"] += c_pages
            for key in totals_usage:
                p_bucket["usage"][key] += int(usage.get(key) or 0)

            m_key = (translator, model)
            m_bucket = model_buckets.setdefault(
                m_key,
                {
                    "translator": translator,
                    "model": model or None,
                    "runs": 0,
                    "completedPages": 0,
                    "failedPages": 0,
                    "activeDurationMs": 0,
                    "pageDurWeightedSum": 0,
                    "pageDurCount": 0,
                    "usage": self._empty_usage_totals(),
                },
            )
            m_bucket["runs"] += 1
            m_bucket["completedPages"] += c_pages
            m_bucket["failedPages"] += f_pages
            m_bucket["activeDurationMs"] += dur
            if summary.get("avgPageDurationMs") and c_pages > 0:
                m_bucket["pageDurWeightedSum"] += int(summary["avgPageDurationMs"]) * c_pages
                m_bucket["pageDurCount"] += c_pages
            for key in totals_usage:
                m_bucket["usage"][key] += int(usage.get(key) or 0)

        by_provider = []
        for bucket in sorted(provider_buckets.values(), key=lambda b: (-b["completedPages"], -b["runs"], b["translator"])):
            throughput = (
                round(bucket["activeDurationMs"] / bucket["completedPages"])
                if bucket["completedPages"] > 0 and bucket["activeDurationMs"] > 0
                else (round(bucket["pageDurWeightedSum"] / bucket["pageDurCount"]) if bucket["pageDurCount"] > 0 else None)
            )
            by_provider.append({
                "translator": bucket["translator"],
                "models": sorted(bucket["models"]),
                "runs": bucket["runs"],
                "completedPages": bucket["completedPages"],
                "failedPages": bucket["failedPages"],
                "activeDurationMs": bucket["activeDurationMs"],
                "avgPageDurationMs": throughput,
                "usage": bucket["usage"],
            })

        by_model = []
        for bucket in sorted(model_buckets.values(), key=lambda b: (-b["completedPages"], -b["runs"], b["translator"])):
            throughput = (
                round(bucket["activeDurationMs"] / bucket["completedPages"])
                if bucket["completedPages"] > 0 and bucket["activeDurationMs"] > 0
                else (round(bucket["pageDurWeightedSum"] / bucket["pageDurCount"]) if bucket["pageDurCount"] > 0 else None)
            )
            by_model.append({
                "translator": bucket["translator"],
                "model": bucket["model"],
                "runs": bucket["runs"],
                "completedPages": bucket["completedPages"],
                "failedPages": bucket["failedPages"],
                "activeDurationMs": bucket["activeDurationMs"],
                "avgPageDurationMs": throughput,
                "usage": bucket["usage"],
            })

        return {
            "totalRuns": total_runs,
            "batchRuns": batch_runs,
            "retryRuns": retry_runs,
            "singleRuns": single_runs,
            "totalPages": total_pages,
            "completedPages": completed_pages,
            "failedPages": failed_pages,
            "activeDurationMs": active_duration_ms,
            "usage": totals_usage,
            "byProvider": by_provider,
            "byModel": by_model,
        }

    def update_job_state(self, job_id: str, state: str, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE jobs SET state=?, error=?, updated_at=? WHERE id=?", (state, error, now_ms(), job_id))

    def finalize_job(
        self,
        job_id: str,
        state: str,
        *,
        error: str | None = None,
        active_duration_ms: int | None = None,
        finished_at: int | None = None,
        quota: dict[str, Any] | None = None,
    ) -> dict[str, Any] | None:
        ts = int(finished_at or now_ms())
        with self.transaction() as connection:
            connection.execute(
                """
                UPDATE jobs
                SET state=?, error=?, finished_at=?, active_duration_ms=?, updated_at=?
                WHERE id=?
                """,
                (state, error, ts, active_duration_ms, ts, job_id),
            )
            return self._refresh_job_summary_in_tx(connection, job_id, quota=quota)

    def update_job_page(
        self,
        job_id: str,
        page_id: str,
        state: str,
        error: str | None = None,
        *,
        duration_ms: int | None = None,
        phase_breakdown: dict[str, Any] | None = None,
        usage: dict[str, Any] | None = None,
        finished_at: int | None = None,
    ) -> None:
        with self.transaction() as connection:
            if any(v is not None for v in (duration_ms, phase_breakdown, usage, finished_at)):
                connection.execute(
                    """
                    UPDATE job_pages
                    SET state=?, error=?,
                        duration_ms=COALESCE(?, duration_ms),
                        phase_breakdown_json=COALESCE(?, phase_breakdown_json),
                        usage_json=COALESCE(?, usage_json),
                        finished_at=COALESCE(?, finished_at)
                    WHERE job_id=? AND page_id=?
                    """,
                    (
                        state,
                        error,
                        duration_ms,
                        json.dumps(phase_breakdown) if phase_breakdown is not None else None,
                        json.dumps(usage, ensure_ascii=False) if usage is not None else None,
                        finished_at,
                        job_id,
                        page_id,
                    ),
                )
            else:
                connection.execute(
                    "UPDATE job_pages SET state=?, error=? WHERE job_id=? AND page_id=?",
                    (state, error, job_id, page_id),
                )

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
