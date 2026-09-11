from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import time
from collections import deque
from contextlib import asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field

from server.credentials import CredentialVault
from server.jobs import JobManager
from server.pipeline import PipelineRunner
from server.storage import Storage


DESKTOP_NONCE_HEADER = "X-Manga-Translator-Nonce"
LOG_BUFFER: deque[dict[str, Any]] = deque(maxlen=1000)


class AppLogHandler(logging.Handler):
    _counter = 0

    def emit(self, record: logging.LogRecord) -> None:
        try:
            self._counter += 1
            LOG_BUFFER.append({
                "id": f"{int(record.created * 1000)}-{self._counter}",
                "timestamp": record.created,
                "time": time.strftime("%H:%M:%S", time.localtime(record.created)),
                "level": record.levelname,
                "logger": record.name,
                "message": self.format(record),
            })
        except Exception:
            return


def install_log_capture() -> None:
    if any(isinstance(handler, AppLogHandler) for handler in logging.getLogger().handlers):
        return
    handler = AppLogHandler()
    handler.setFormatter(logging.Formatter("%(message)s"))
    logging.getLogger().addHandler(handler)


class ProjectPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    title: str
    description: str = ""
    sourceKind: str = "folder"
    outputFormat: str = "cbz"
    status: str = "idle"
    coverThumbnailUrl: str | None = None
    coverThumbnailVersion: int | None = None
    volumeSortMode: str = "auto"
    createdAt: int | None = None
    updatedAt: int | None = None


class VolumePayload(BaseModel):
    model_config = ConfigDict(extra="ignore")
    id: str
    projectId: str
    name: str
    sourceKind: str = "folder"
    order: int = 0
    coverThumbnailUrl: str | None = None
    coverThumbnailVersion: int | None = None
    createdAt: int | None = None
    updatedAt: int | None = None


class JobRequest(BaseModel):
    projectId: str | None = None
    pageIds: list[str] = Field(min_length=1)
    config: dict[str, Any]
    credentialHandle: str | None = None


JobState = Literal[
    "queued", "running", "pausing", "paused", "canceling",
    "canceled", "completed", "failed", "interrupted",
]


class JobPageResponse(BaseModel):
    pageId: str
    position: int
    state: str
    error: str | None = None


class JobResponse(BaseModel):
    id: str
    projectId: str | None
    state: JobState
    config: dict[str, Any]
    credentialHandle: str | None = None
    error: str | None = None
    createdAt: int
    updatedAt: int
    pages: list[JobPageResponse]


class CredentialPayload(BaseModel):
    provider: str
    secret: str


class MigrationCompletion(BaseModel):
    pageCount: int
    originalBytes: int
    resultBytes: int
    pages: list[dict[str, Any]]


def _not_found(entity: str, identifier: str) -> HTTPException:
    return HTTPException(status_code=404, detail=f"{entity} '{identifier}' was not found")


def create_app(
    *,
    data_dir: Path | None = None,
    model_dir: Path | None = None,
    nonce: str | None = None,
    pipeline: PipelineRunner | None = None,
) -> FastAPI:
    data_root = (data_dir or Path(os.getenv("MANGA_TRANSLATOR_DATA_DIR", "./.local-data"))).resolve()
    models = (model_dir or data_root / "models").resolve()
    storage = Storage(data_root)
    vault = CredentialVault()
    runner = pipeline or PipelineRunner(models, os.getenv("MANGA_TRANSLATOR_DEVICE", "limited"))
    jobs = JobManager(storage, vault, runner)
    recovered = storage.recover_interrupted_jobs()
    install_log_capture()
    logging.info("MangaTranslator engine ready; recovered %d interrupted job(s)", recovered)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        yield
        vault.clear()
        storage.close()

    app = FastAPI(title="MangaTranslator Engine", version="1.0", lifespan=lifespan)
    app.state.storage = storage
    app.state.credentials = vault
    app.state.jobs = jobs
    app.state.desktop_nonce = nonce
    app.add_middleware(
        CORSMiddleware,
        allow_origins=["tauri://localhost", "http://tauri.localhost", "http://localhost:1420"],
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=[DESKTOP_NONCE_HEADER, "Content-Type", "Last-Event-ID"],
    )

    @app.middleware("http")
    async def require_desktop_nonce(request: Request, call_next):
        expected = app.state.desktop_nonce
        if request.method != "OPTIONS" and expected:
            if request.headers.get(DESKTOP_NONCE_HEADER) != expected:
                return JSONResponse(status_code=401, content={"detail": "invalid desktop session"})
        return await call_next(request)

    @app.get("/health")
    async def health():
        return {"status": "ok", "service": "manga-translator", "apiVersion": "v1"}

    @app.get("/v1/logs")
    async def logs(since: float = 0, level: str = ""):
        normalized = level.upper().strip()
        return {"logs": [item for item in LOG_BUFFER if item["timestamp"] > since and (not normalized or item["level"] == normalized)]}

    @app.delete("/v1/logs")
    async def clear_logs():
        LOG_BUFFER.clear()
        return {"status": "ok"}

    @app.get("/v1/fonts")
    async def fonts():
        font = Path(__file__).resolve().parent.parent / "fonts" / "hanhua" / "ChillRoundF-v3.0.ttf"
        return {"fonts": ([{"name": "寒蝉圆体 (ChillRound)", "filename": font.name,
                            "path": "fonts/hanhua/ChillRoundF-v3.0.ttf", "is_default": True}] if font.is_file() else [])}

    @app.post("/v1/models/status")
    async def model_status(payload: dict[str, Any]):
        from manga_translator import MangaTranslator

        async with jobs.resource_lock:
            translator = MangaTranslator({"model_dir": str(models), "use_gpu_limited": True})
            return await asyncio.to_thread(translator.get_model_status, **payload)

    @app.post("/v1/models/download")
    async def model_download(payload: dict[str, Any]):
        component = str(payload.get("component", ""))
        key = str(payload.get("key", ""))
        if not component or not key:
            raise HTTPException(422, detail="component and key are required")

        async def stream():
            from manga_translator import MangaTranslator

            queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
            async with jobs.resource_lock:
                translator = MangaTranslator({"model_dir": str(models), "use_gpu_limited": True})

                async def hook(state: str, _: bool) -> None:
                    if state.startswith("model_download|"):
                        queue.put_nowait({"type": "progress", "progress": state})

                translator.add_progress_hook(hook)

                async def run_download():
                    try:
                        result = await translator.download_model(component=component, key=key)
                        queue.put_nowait({"type": "done", "status": result})
                    except Exception as error:
                        queue.put_nowait({"type": "error", "message": str(error)})

                task = asyncio.create_task(run_download())
                try:
                    while True:
                        event = await queue.get()
                        yield json.dumps(event, ensure_ascii=False) + "\n"
                        if event["type"] in {"done", "error"}:
                            break
                    await task
                finally:
                    if not task.done():
                        task.cancel()
                        try:
                            await task
                        except asyncio.CancelledError:
                            pass

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    @app.get("/v1/projects")
    async def list_projects():
        return {"projects": storage.list_projects()}

    @app.post("/v1/projects", status_code=201)
    async def create_project(payload: ProjectPayload):
        try:
            return storage.upsert_project(payload.model_dump())
        except sqlite3.IntegrityError as error:
            raise HTTPException(409, detail=str(error)) from error

    @app.get("/v1/projects/{project_id}")
    async def get_project(project_id: str):
        try:
            return storage.get_project(project_id)
        except KeyError as error:
            raise _not_found("project", project_id) from error

    @app.put("/v1/projects/{project_id}")
    async def update_project(project_id: str, payload: ProjectPayload):
        if payload.id != project_id:
            raise HTTPException(409, detail="project id cannot be changed")
        return storage.upsert_project(payload.model_dump())

    @app.delete("/v1/projects/{project_id}", status_code=204)
    async def delete_project(project_id: str):
        try:
            storage.delete_project(project_id)
        except KeyError as error:
            raise _not_found("project", project_id) from error

    @app.get("/v1/projects/{project_id}/volumes")
    async def list_volumes(project_id: str):
        try:
            storage.get_project(project_id)
        except KeyError as error:
            raise _not_found("project", project_id) from error
        return {"volumes": storage.list_volumes(project_id)}

    @app.post("/v1/projects/{project_id}/volumes", status_code=201)
    async def create_volume(project_id: str, payload: VolumePayload):
        if payload.projectId != project_id:
            raise HTTPException(409, detail="volume belongs to another project")
        return storage.upsert_volume(payload.model_dump())

    @app.delete("/v1/volumes/{volume_id}", status_code=204)
    async def delete_volume(volume_id: str):
        try:
            storage.delete_volume(volume_id)
        except KeyError as error:
            raise _not_found("volume", volume_id) from error

    @app.get("/v1/projects/{project_id}/pages")
    async def list_pages(project_id: str, volumeId: str | None = None):
        return {"pages": storage.list_pages(project_id, volumeId)}

    @app.post("/v1/pages", status_code=201)
    async def create_page(metadata: str = Form(...), original: UploadFile = File(...), result: UploadFile | None = File(None)):
        try:
            parsed = json.loads(metadata)
            return storage.save_page(parsed, await original.read(), await result.read() if result else None)
        except (KeyError, ValueError, json.JSONDecodeError) as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.delete("/v1/pages/{page_id}", status_code=204)
    async def delete_page(page_id: str):
        try:
            storage.delete_page(page_id)
        except KeyError as error:
            raise _not_found("page", page_id) from error

    @app.patch("/v1/pages/{page_id}")
    async def update_page(page_id: str, metadata: str = Form("{}"), result: UploadFile | None = File(None)):
        try:
            return storage.patch_page(page_id, json.loads(metadata), await result.read() if result else None)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        except json.JSONDecodeError as error:
            raise HTTPException(422, detail="invalid page metadata") from error

    @app.get("/v1/pages/{page_id}/{variant}")
    async def page_file(page_id: str, variant: Literal["original", "result"]):
        try:
            return FileResponse(storage.read_page_file(page_id, variant))
        except KeyError as error:
            raise _not_found(variant, page_id) from error

    @app.post("/v1/jobs", status_code=202, response_model=JobResponse)
    async def create_job(payload: JobRequest):
        try:
            return jobs.submit(payload.projectId, payload.pageIds, payload.config, payload.credentialHandle)
        except (KeyError, ValueError) as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.get("/v1/jobs/{job_id}", response_model=JobResponse)
    async def get_job(job_id: str):
        try:
            return jobs.get(job_id)
        except KeyError as error:
            raise _not_found("job", job_id) from error

    @app.get("/v1/jobs/{job_id}/events")
    async def job_events(job_id: str, last_event_id: str | None = Header(None, alias="Last-Event-ID")):
        try:
            after_seq = int(last_event_id or 0)
            jobs.get(job_id)
        except KeyError as error:
            raise _not_found("job", job_id) from error
        except ValueError as error:
            raise HTTPException(422, detail="Last-Event-ID must be an integer") from error

        async def stream():
            async for event in jobs.events(job_id, after_seq):
                yield f"id: {event['seq']}\nevent: job\ndata: {json.dumps(event, ensure_ascii=False)}\n\n"

        return StreamingResponse(stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})

    async def command(job_id: str, action: str):
        try:
            if action == "pause":
                return await jobs.pause(job_id)
            if action == "resume":
                return await jobs.resume(job_id)
            if action == "cancel":
                return await jobs.cancel(job_id)
            return jobs.retry_failed(job_id)
        except KeyError as error:
            raise _not_found("job", job_id) from error
        except ValueError as error:
            raise HTTPException(409, detail=str(error)) from error

    @app.post("/v1/jobs/{job_id}/pause", response_model=JobResponse)
    async def pause_job(job_id: str): return await command(job_id, "pause")

    @app.post("/v1/jobs/{job_id}/resume", response_model=JobResponse)
    async def resume_job(job_id: str): return await command(job_id, "resume")

    @app.post("/v1/jobs/{job_id}/cancel", response_model=JobResponse)
    async def cancel_job(job_id: str): return await command(job_id, "cancel")

    @app.post("/v1/jobs/{job_id}/retry-failed", status_code=202, response_model=JobResponse)
    async def retry_job(job_id: str): return await command(job_id, "retry")

    @app.put("/v1/internal/credentials", status_code=201)
    async def provision_credential(payload: CredentialPayload):
        try:
            return {"handle": vault.provision(payload.provider, payload.secret)}
        except ValueError as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.delete("/v1/internal/credentials/{handle}", status_code=204)
    async def revoke_credential(handle: str):
        vault.revoke(handle)

    @app.get("/v1/migrations/indexeddb-v4")
    async def migration_status():
        marker = storage.get_migration("indexeddb-v4")
        return {"completed": marker is not None, "marker": marker}

    @app.post("/v1/migrations/indexeddb-v4/batches")
    async def migrate_batch(manifest: str = Form(...), originals: list[UploadFile] = File(default=[]), results: list[UploadFile] = File(default=[])):
        if storage.get_migration("indexeddb-v4"):
            return {"status": "already-completed"}
        try:
            parsed = json.loads(manifest)
            for project in parsed.get("projects", []):
                storage.upsert_project(project)
            for volume in parsed.get("volumes", []):
                storage.upsert_volume(volume)
            original_bytes = [await item.read() for item in originals]
            result_bytes = [await item.read() for item in results]
            imported = []
            for raw_page in parsed.get("pages", []):
                page = dict(raw_page)
                original = original_bytes[int(page.pop("originalIndex"))]
                result_index = page.pop("resultIndex", None)
                result = result_bytes[int(result_index)] if result_index is not None else None
                imported.append(storage.save_page(page, original, result))
            return {"status": "ok", "pages": imported}
        except (IndexError, KeyError, ValueError, json.JSONDecodeError) as error:
            raise HTTPException(422, detail=str(error)) from error

    @app.post("/v1/migrations/indexeddb-v4/complete")
    async def complete_migration(expected: MigrationCompletion):
        actual_pages = {page["id"]: page for project in storage.list_projects() for page in storage.list_pages(project["id"])}
        if len(actual_pages) < expected.pageCount:
            raise HTTPException(409, detail="migrated page count does not match")
        original_bytes = sum(int(page["originalSize"] or 0) for page in actual_pages.values())
        result_bytes = sum(int(page["resultSize"] or 0) for page in actual_pages.values())
        if original_bytes < expected.originalBytes or result_bytes < expected.resultBytes:
            raise HTTPException(409, detail="migrated byte totals do not match")
        for item in expected.pages:
            actual = actual_pages.get(str(item.get("id")))
            if not actual or actual["originalSha256"] != item.get("originalSha256") or actual["resultSha256"] != item.get("resultSha256"):
                raise HTTPException(409, detail=f"checksum mismatch for page {item.get('id')}")
        payload = expected.model_dump()
        storage.complete_migration("indexeddb-v4", payload)
        return {"status": "completed", "marker": storage.get_migration("indexeddb-v4")}

    return app
