from __future__ import annotations

import hashlib
import json
import sqlite3
import threading
import time
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Iterator, Sequence


SCHEMA_VERSION = 1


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
        self._configure()
        self._migrate()

    def close(self) -> None:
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
            self._connection.execute(
                "INSERT OR IGNORE INTO schema_migrations(version, applied_at) VALUES (?, ?)",
                (SCHEMA_VERSION, now_ms()),
            )

    def recover_interrupted_jobs(self) -> int:
        with self.transaction() as connection:
            job_ids = [row[0] for row in connection.execute(
                "SELECT id FROM jobs WHERE state IN ('running', 'pausing', 'canceling')"
            ).fetchall()]
            cursor = connection.execute(
                """
                UPDATE jobs SET state = 'interrupted', updated_at = ?
                WHERE state IN ('running', 'pausing', 'canceling')
                """,
                (now_ms(),),
            )
            if job_ids:
                placeholders = ",".join("?" for _ in job_ids)
                connection.execute(
                    f"UPDATE job_pages SET state='interrupted' WHERE job_id IN ({placeholders}) AND state IN ('queued', 'running')",
                    job_ids,
                )
                connection.execute(
                    f"UPDATE pages SET status='interrupted', updated_at=? WHERE id IN (SELECT page_id FROM job_pages WHERE job_id IN ({placeholders}) AND state='interrupted')",
                    (now_ms(), *job_ids),
                )
            connection.execute(
                """
                UPDATE projects SET status = 'error', updated_at = ?
                WHERE id IN (SELECT project_id FROM jobs WHERE state = 'interrupted')
                """,
                (now_ms(),),
            )
            return cursor.rowcount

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
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status='finished') AS finished_count
            FROM projects p ORDER BY p.updated_at DESC
            """
        )
        return [self._project_dict(row) for row in rows]

    def get_project(self, project_id: str) -> dict[str, Any]:
        rows = self._query(
            """
            SELECT p.*,
                   (SELECT COUNT(*) FROM volumes v WHERE v.project_id=p.id) AS volume_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id) AS page_count,
                   (SELECT COUNT(*) FROM pages pg WHERE pg.project_id=p.id AND pg.status='finished') AS finished_count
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
            "coverThumbnailUrl": row["cover_thumbnail_url"],
            "coverThumbnailVersion": row["cover_thumbnail_version"],
            "volumeSortMode": row["volume_sort_mode"],
        }

    def delete_project(self, project_id: str) -> None:
        paths = [row[0] for row in self._query(
            "SELECT original_path FROM pages WHERE project_id = ? UNION SELECT result_path FROM pages WHERE project_id = ?",
            (project_id, project_id),
        ) if row[0]]
        with self.transaction() as connection:
            cursor = connection.execute("DELETE FROM projects WHERE id = ?", (project_id,))
            if not cursor.rowcount:
                raise KeyError(project_id)
        for relative in paths:
            path = self.resolve_file(relative)
            path.unlink(missing_ok=True)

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
                 payload.get("sourceKind", "folder"), int(payload.get("order", 0)),
                 payload.get("coverThumbnailUrl"), payload.get("coverThumbnailVersion"),
                 int(payload.get("createdAt") or timestamp), int(payload.get("updatedAt") or timestamp)),
            )
        return self.get_volume(payload["id"])

    def get_volume(self, volume_id: str) -> dict[str, Any]:
        rows = self._query(
            """
            SELECT v.*, COUNT(pg.id) page_count,
                   SUM(CASE WHEN pg.status = 'finished' THEN 1 ELSE 0 END) finished_count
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
        with self.transaction() as connection:
            cursor = connection.execute("DELETE FROM volumes WHERE id = ?", (volume_id,))
            if not cursor.rowcount:
                raise KeyError(volume_id)
        for relative in paths:
            self.resolve_file(relative).unlink(missing_ok=True)

    def save_page(self, metadata: dict[str, Any], data: bytes, result: bytes | None = None) -> dict[str, Any]:
        page_id = metadata["id"]
        project_id = metadata["projectId"]
        extension = Path(metadata.get("name", "page.png")).suffix.lower() or ".bin"
        original_relative = f"projects/{project_id}/original/{page_id}{extension}"
        original_sha = self._write_verified(original_relative, data)
        result_relative = None
        result_sha = None
        if result is not None:
            result_relative = f"projects/{project_id}/result/{page_id}.png"
            result_sha = self._write_verified(result_relative, result)
        timestamp = int(metadata.get("updatedAt") or now_ms())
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
                (page_id, project_id, metadata["volumeId"], int(metadata.get("pageIndex", 0)),
                 int(metadata.get("globalOrder", 0)), metadata.get("name", page_id),
                 metadata.get("sourcePath", ""), original_relative, original_sha, len(data),
                 result_relative, result_sha, len(result) if result is not None else None,
                 metadata.get("status") or ("finished" if result is not None else None),
                 metadata.get("progress"), metadata.get("error"), timestamp),
            )
            connection.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (timestamp, project_id))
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
        return self.get_page(page_id)

    def update_page_state(self, page_id: str, status: str, progress: str | None = None, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute(
                "UPDATE pages SET status=?, progress=?, error=?, updated_at=? WHERE id=?",
                (status, progress, error, now_ms(), page_id),
            )

    def patch_page(self, page_id: str, fields: dict[str, Any], result: bytes | None = None) -> dict[str, Any]:
        if result is not None:
            self.save_page_result(page_id, result)
        allowed = {
            "pageIndex": "page_index", "globalOrder": "global_order", "name": "name",
            "sourcePath": "source_path", "status": "status", "progress": "progress", "error": "error",
        }
        updates = [(column, fields[key]) for key, column in allowed.items() if key in fields]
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
            rows = self._query("SELECT * FROM pages WHERE project_id=? ORDER BY global_order", (project_id,))
        return [self._page_dict(row) for row in rows]

    @staticmethod
    def _page_dict(row: sqlite3.Row) -> dict[str, Any]:
        return {"id": row["id"], "projectId": row["project_id"], "volumeId": row["volume_id"],
                "pageIndex": row["page_index"], "globalOrder": row["global_order"], "name": row["name"],
                "sourcePath": row["source_path"], "originalPath": row["original_path"],
                "originalSha256": row["original_sha256"], "originalSize": row["original_size"],
                "resultPath": row["result_path"], "resultSha256": row["result_sha256"],
                "resultSize": row["result_size"], "status": row["status"], "progress": row["progress"],
                "error": row["error"], "updatedAt": row["updated_at"]}

    def delete_page(self, page_id: str) -> None:
        page = self.get_page(page_id)
        with self.transaction() as connection:
            connection.execute("DELETE FROM pages WHERE id=?", (page_id,))
        for relative in (page["originalPath"], page["resultPath"]):
            if relative:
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

    def update_job_state(self, job_id: str, state: str, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE jobs SET state=?, error=?, updated_at=? WHERE id=?", (state, error, now_ms(), job_id))

    def update_job_page(self, job_id: str, page_id: str, state: str, error: str | None = None) -> None:
        with self.transaction() as connection:
            connection.execute("UPDATE job_pages SET state=?, error=? WHERE job_id=? AND page_id=?", (state, error, job_id, page_id))

    def append_event(self, job_id: str, page_id: str | None, phase: str, progress: float | None, error: str | None) -> dict[str, Any]:
        with self.transaction() as connection:
            seq = connection.execute("SELECT COALESCE(MAX(seq), 0) + 1 FROM job_events WHERE job_id=?", (job_id,)).fetchone()[0]
            connection.execute(
                "INSERT INTO job_events(job_id, seq, page_id, phase, progress, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
                (job_id, seq, page_id, phase, progress, error, now_ms()),
            )
        return {"seq": seq, "jobId": job_id, "pageId": page_id, "phase": phase, "progress": progress, "error": error}

    def list_events(self, job_id: str, after_seq: int = 0) -> list[dict[str, Any]]:
        rows = self._query("SELECT * FROM job_events WHERE job_id=? AND seq>? ORDER BY seq", (job_id, after_seq))
        return [{"seq": row["seq"], "jobId": row["job_id"], "pageId": row["page_id"],
                 "phase": row["phase"], "progress": row["progress"], "error": row["error"]} for row in rows]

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
        candidate = (self.data_dir / relative).resolve()
        if self.data_dir not in candidate.parents:
            raise ValueError("unsafe relative path")
        return candidate

    def _write_verified(self, relative: str, data: bytes) -> str:
        path = self.resolve_file(relative)
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(path.suffix + ".part")
        temporary.write_bytes(data)
        digest = hashlib.sha256(data).hexdigest()
        if hashlib.sha256(temporary.read_bytes()).hexdigest() != digest:
            temporary.unlink(missing_ok=True)
            raise OSError("file checksum verification failed")
        temporary.replace(path)
        return digest

    def _query(self, sql: str, parameters: Sequence[Any] = ()) -> list[sqlite3.Row]:
        with self._lock:
            return list(self._connection.execute(sql, parameters).fetchall())
