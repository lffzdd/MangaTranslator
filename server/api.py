from __future__ import annotations

import asyncio
import json
import logging
import os
import sqlite3
import sys
import threading
import time
import weakref
from collections import deque
from contextlib import AsyncExitStack, asynccontextmanager
from pathlib import Path
from typing import Any, Literal

from fastapi import Body, FastAPI, File, Form, Header, HTTPException, Request, UploadFile
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, ConfigDict, Field
from starlette.background import BackgroundTask

from server.credentials import CredentialVault
from server.redaction import redact
from server.jobs import JobManager
from server.page_edits import PageBusy, PageEditor, PageNotEditable
from server.pipeline import PipelineRunner
from server.regions import RegionError, RevisionConflict
from server.storage import Storage


DESKTOP_NONCE_HEADER = "X-Manga-Translator-Nonce"
LOG_BUFFER: deque[dict[str, Any]] = deque(maxlen=1000)
_LOG_LOCK = threading.Lock()
_ACTIVE_VAULTS: weakref.WeakSet[CredentialVault] = weakref.WeakSet()


class AppLogHandler(logging.Handler):
    _counter = 0

    def emit(self, record: logging.LogRecord) -> None:
        try:
            message = self.format(record)
            # Suppress benign Windows Proactor socket-close noise when the UI
            # aborts an in-flight HTTP request during fast tab navigation.
            if (
                record.name == "asyncio"
                and "_ProactorBasePipeTransport._call_connection_lost" in message
                and ("WinError 10054" in message or "ConnectionResetError" in message)
            ):
                return
            with _LOG_LOCK:
                vaults = list(_ACTIVE_VAULTS)
            logger = record.name
            for vault in vaults:
                message = vault.mask_values(message)
                logger = vault.mask_values(logger)
            with _LOG_LOCK:
                self._counter += 1
                LOG_BUFFER.append({
                    "id": f"{int(record.created * 1000)}-{self._counter}",
                    "timestamp": record.created,
                    "time": time.strftime("%H:%M:%S", time.localtime(record.created)),
                    "level": record.levelname,
                    "logger": redact(logger),
                    "message": redact(message),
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


JobKind = Literal["batch", "retry", "single"]


class JobRequest(BaseModel):
    projectId: str | None = None
    pageIds: list[str] = Field(min_length=1)
    config: dict[str, Any]
    credentialHandle: str | None = None
    kind: JobKind | None = None


class TranslatorCheckPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    config: dict[str, Any]
    credentialHandle: str | None = None
    text: str | None = Field(default=None, max_length=200)


class TranslatorCheckSample(BaseModel):
    source: str
    translation: str


class TranslatorCheckResponse(BaseModel):
    ok: bool
    translator: str
    error: str | None
    latencyMs: int | None
    sample: TranslatorCheckSample | None


class TranslatorRuntimeStatusResponse(BaseModel):
    provider: str
    authMode: Literal["keychain", "external_cli", "none"]
    available: bool
    loggedIn: bool
    binaryPath: str | None = None
    models: list[str]
    defaultModel: str | None = None
    hint: str | None = None


class QuotaBucketResponse(BaseModel):
    id: str
    name: str
    window: str
    remainingFraction: float
    remainingPct: float
    resetTime: str | None = None
    description: str | None = None


class QuotaGroupResponse(BaseModel):
    id: str
    name: str
    description: str | None = None
    buckets: list[QuotaBucketResponse]


class TranslatorQuotaResponse(BaseModel):
    provider: str
    available: bool
    fetchedAt: int
    groups: list[QuotaGroupResponse]
    error: str | None = None


class QuotaWindowDeltaResponse(BaseModel):
    beforeRemainingPct: float | None = None
    afterRemainingPct: float | None = None
    usedPct: float | None = None
    resetTime: str | None = None
    resetOccurred: bool = False


class JobQuotaSummaryResponse(BaseModel):
    provider: str
    groupId: str
    groupName: str
    pending: bool = False
    beforeAt: int | None = None
    afterAt: int | None = None
    fiveHour: QuotaWindowDeltaResponse | None = None
    weekly: QuotaWindowDeltaResponse | None = None


class RetryJobPayload(BaseModel):
    credentialHandle: str | None = None


JobState = Literal[
    "queued", "running", "pausing", "paused", "canceling",
    "canceled", "completed", "failed", "interrupted",
]


class TranslationUsageResponse(BaseModel):
    inputTokens: int = 0
    outputTokens: int = 0
    cacheReadTokens: int = 0
    thinkingTokens: int = 0
    requests: int = 0
    retries: int = 0
    splits: int = 0
    textBlocks: int = 0
    sourceChars: int = 0
    translator: str | None = None
    model: str | None = None


class JobSummaryResponse(BaseModel):
    kind: JobKind
    pipelineMode: str
    translator: str | None = None
    model: str | None = None
    targetLanguage: str | None = None
    volumeId: str | None = None
    volumeName: str | None = None
    totalPages: int
    completedPages: int
    failedPages: int
    canceledPages: int = 0
    interruptedPages: int = 0
    activeDurationMs: int | None = None
    avgPageDurationMs: int | None = None
    avgExecDurationMs: int | None = None
    throughputMsPerPage: int | None = None
    phaseBreakdownAvg: dict[str, int] = Field(default_factory=dict)
    usage: TranslationUsageResponse
    quota: JobQuotaSummaryResponse | None = None


class JobPageResponse(BaseModel):
    pageId: str
    position: int
    state: str
    error: str | None = None
    durationMs: int | None = None
    usage: TranslationUsageResponse | None = None


class JobResponse(BaseModel):
    id: str
    projectId: str | None
    projectTitle: str | None = None
    volumeId: str | None = None
    kind: JobKind = "batch"
    state: JobState
    config: dict[str, Any]
    credentialHandle: str | None = None
    error: str | None = None
    createdAt: int
    updatedAt: int
    finishedAt: int | None = None
    activeDurationMs: int | None = None
    summary: JobSummaryResponse | None = None
    pages: list[JobPageResponse]


class QueueJobResponse(BaseModel):
    id: str
    projectId: str
    projectTitle: str
    volumeId: str | None = None
    volumeName: str | None = None
    volumeIndex: int
    volumeCount: int
    kind: JobKind
    state: Literal["queued", "running", "paused"]
    #: False for a page translated on its own, beside the queue.
    inLine: bool
    translator: str
    donePages: int
    failedPages: int
    totalPages: int


class QueueResponse(BaseModel):
    #: Left by an earlier session: nothing starts until POST /v1/queue/resume.
    held: bool
    jobs: list[QueueJobResponse]


class QueueOrderPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    jobIds: list[str]


class QueueResumePayload(BaseModel):
    model_config = ConfigDict(extra="forbid")

    credentialHandles: dict[str, str] = Field(default_factory=dict)


class JobDetailPageResponse(BaseModel):
    pageId: str
    position: int
    pageIndex: int | None = None
    pageName: str | None = None
    volumeId: str | None = None
    volumeName: str | None = None
    state: str
    error: str | None = None
    durationMs: int | None = None
    phaseBreakdown: dict[str, int] | None = None
    usage: TranslationUsageResponse | None = None
    finishedAt: int | None = None
    superseded: bool
    pageExists: bool


class JobDetailResponse(BaseModel):
    id: str
    projectId: str | None
    projectTitle: str | None = None
    volumeId: str | None = None
    kind: JobKind = "batch"
    state: JobState
    config: dict[str, Any]
    credentialHandle: str | None = None
    error: str | None = None
    createdAt: int
    updatedAt: int
    finishedAt: int | None = None
    activeDurationMs: int | None = None
    summary: JobSummaryResponse | None = None
    pages: list[JobDetailPageResponse]


class JobRunItemResponse(BaseModel):
    id: str
    projectId: str | None
    projectTitle: str | None = None
    volumeId: str | None = None
    kind: JobKind
    state: JobState
    error: str | None = None
    createdAt: int
    updatedAt: int
    finishedAt: int | None = None
    activeDurationMs: int | None = None
    config: dict[str, Any]
    summary: JobSummaryResponse


class RunListResponse(BaseModel):
    runs: list[JobRunItemResponse]
    total: int


class ProviderUsageBucketResponse(BaseModel):
    translator: str
    models: list[str]
    runs: int
    completedPages: int
    failedPages: int
    activeDurationMs: int
    avgPageDurationMs: int | None = None
    usage: TranslationUsageResponse


class ModelUsageBucketResponse(BaseModel):
    translator: str
    model: str | None = None
    runs: int
    completedPages: int
    failedPages: int
    activeDurationMs: int
    avgPageDurationMs: int | None = None
    usage: TranslationUsageResponse


class RunStatsResponse(BaseModel):
    totalRuns: int
    batchRuns: int
    retryRuns: int
    singleRuns: int
    totalPages: int
    completedPages: int
    failedPages: int
    activeDurationMs: int
    usage: TranslationUsageResponse
    byProvider: list[ProviderUsageBucketResponse]
    byModel: list[ModelUsageBucketResponse]


class MemoryReleasePayload(BaseModel):
    models: bool = False


class MemoryPolicyPayload(BaseModel):
    modelIdleSeconds: int = Field(ge=60, le=24 * 3600)


class CredentialPayload(BaseModel):
    provider: str
    secret: str


class MigrationCompletion(BaseModel):
    pageCount: int
    originalBytes: int
    resultBytes: int
    pages: list[dict[str, Any]]


class ProjectExportPayload(BaseModel):
    format: Literal["cbz", "zip", "epub"] = "cbz"
    volumeId: str | None = None
    targetPath: str | None = None
    scope: Literal["finished_only", "all"] = "finished_only"


class RegionPatchPayload(BaseModel):
    model_config = ConfigDict(extra="forbid")
    translation: str | None = Field(None, max_length=4000)
    fontSize: int | None = Field(None, ge=-1, le=1000, description="-1 lets the renderer pick the size")
    direction: Literal["auto", "h", "v", "hr", "vr"] | None = None
    alignment: Literal["auto", "left", "center", "right"] | None = None
    revision: int | None = Field(None, description="Reject the edit unless the page regions are still at this revision")


class TextRegionResponse(BaseModel):
    id: str
    lines: list[list[list[int]]]
    bbox: list[int]
    sourceText: str
    translation: str
    machineTranslation: str
    edited: bool
    fontSize: int
    direction: str
    alignment: str
    angle: float
    fgColor: list[float]
    bgColor: list[float]
    sourceLang: str
    targetLang: str


class ImageSize(BaseModel):
    width: int
    height: int


class PageRegionsResponse(BaseModel):
    version: int
    revision: int
    renderedRevision: int
    canvas: ImageSize | None = Field(description="Size of the image the regions are drawn on; null when the page has no text")
    output: ImageSize = Field(description="Size of the result image; scale region coordinates by output/canvas")
    regions: list[TextRegionResponse]
    editable: bool
    needsRender: bool


class PageRenderResponse(BaseModel):
    page: dict[str, Any]
    regions: PageRegionsResponse
    durationMs: int


class RevealFilePayload(BaseModel):
    path: str


class ClonePagesPayload(BaseModel):
    pageIds: list[str] = Field(min_length=1)


PAGE_FILE_HEADERS = {"Cache-Control": "private, no-store"}


def _not_found(entity: str, identifier: str) -> HTTPException:
    return HTTPException(status_code=404, detail=f"{entity} '{identifier}' was not found")


AGY_SANDBOX_ENV = "MANGA_TRANSLATOR_AGY_SANDBOX"


async def _close_antigravity_if_loaded() -> None:
    # No worker can exist unless the runtime module was imported.
    runtime = sys.modules.get("manga_translator.translators.antigravity_runtime")
    if runtime is not None:
        await runtime.close_antigravity_runtime()


def create_app(
    *,
    data_dir: Path | None = None,
    model_dir: Path | None = None,
    nonce: str | None = None,
    pipeline: PipelineRunner | None = None,
) -> FastAPI:
    data_root = (data_dir or Path(os.getenv("MANGA_TRANSLATOR_DATA_DIR", "./.local-data"))).resolve()
    models = (model_dir or data_root / "models").resolve()
    # Importing antigravity_runtime loads the whole manga_translator package
    # (detection models, torch extras). Keep it out of startup: the sandbox
    # path travels by environment and is read when a worker first needs it.
    os.environ[AGY_SANDBOX_ENV] = str((data_root / "agy-sandbox").resolve())
    storage = Storage(data_root)
    vault = CredentialVault(nonce)
    with _LOG_LOCK:
        _ACTIVE_VAULTS.add(vault)
    runner = pipeline or PipelineRunner(models, os.getenv("MANGA_TRANSLATOR_DEVICE", "limited"), trials_dir=data_root / "lab-trials")
    jobs = JobManager(storage, vault, runner)
    left_in_queue = storage.restore_queue()
    recovered = storage.recover_interrupted_jobs(keep=left_in_queue)
    install_log_capture()
    logging.info("MangaTranslator engine ready; recovered %d interrupted job(s)", recovered)

    @asynccontextmanager
    async def lifespan(_: FastAPI):
        # Unwind in reverse order, even if a shutdown step fails.
        async with AsyncExitStack() as cleanup:
            cleanup.callback(storage.close)
            cleanup.callback(vault.clear)
            cleanup.push_async_callback(_close_antigravity_if_loaded)
            if hasattr(runner, "close"):
                cleanup.push_async_callback(runner.close)
            cleanup.push_async_callback(jobs.shutdown)
            jobs.restore_queue(left_in_queue)
            yield

    app = FastAPI(title="MangaTranslator Engine", version="1.0", lifespan=lifespan)
    app.state.storage = storage
    app.state.credentials = vault
    app.state.jobs = jobs
    editor = PageEditor(storage, jobs, runner)
    app.state.desktop_nonce = nonce
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[
            "tauri://localhost",
            "http://tauri.localhost",
            "https://tauri.localhost",
            "http://localhost:1420",
            "http://127.0.0.1:1420",
            "http://localhost:5173",
            "http://127.0.0.1:5173",
        ],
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

    @app.get("/v1/system/info")
    async def system_info():
        from server.diagnostics import get_system_info
        return await asyncio.to_thread(get_system_info)

    @app.get("/v1/system/load")
    async def system_load():
        from server.memory import memory_summary
        from server.system_load import get_system_load
        load = await asyncio.to_thread(get_system_load)
        load["engine"] = memory_summary()
        engine = getattr(runner, "_engine", None)
        if engine is not None and getattr(engine, "budget", None) is not None:
            load["engine"]["budget"] = await asyncio.to_thread(engine.budget.summary)
        load["modelIdleSeconds"] = getattr(runner, "model_idle_seconds", None)
        from server.memory import default_model_idle_seconds
        load["modelIdleDefaultSeconds"] = default_model_idle_seconds(load.get("memoryTotal"))
        return load

    @app.post("/v1/system/release")
    async def system_release(payload: MemoryReleasePayload):
        release = getattr(runner, "release_memory", None)
        if release is None:
            return {"before": None, "after": None, "unloaded": []}
        return await release(models=payload.models)

    @app.put("/v1/system/memory-policy")
    async def memory_policy(payload: MemoryPolicyPayload):
        if hasattr(runner, "set_model_idle_seconds"):
            runner.set_model_idle_seconds(payload.modelIdleSeconds)
        return {"modelIdleSeconds": getattr(runner, "model_idle_seconds", payload.modelIdleSeconds)}

    @app.post("/v1/system/reveal-file")
    def reveal_file(payload: RevealFilePayload):
        import subprocess
        import sys
        target = Path(payload.path).resolve()
        if not target.exists():
            raise HTTPException(404, detail="指定的文件或路径不存在")
        try:
            if sys.platform == "win32":
                subprocess.Popen(["explorer.exe", f"/select,{str(target)}"])
            elif sys.platform == "darwin":
                subprocess.Popen(["open", "-R", str(target)])
            else:
                subprocess.Popen(["xdg-open", str(target.parent)])
            return {"status": "ok"}
        except Exception as error:
            raise HTTPException(500, detail=f"无法打开系统文件管理器: {vault.diagnostic(error)}") from error

    @app.post("/v1/translators/check", response_model=TranslatorCheckResponse)
    async def check_translator_connection(payload: TranslatorCheckPayload):
        from server.translator_check import TranslatorCheckError, check_translator, SAMPLE_TEXT
        try:
            return await check_translator(payload.config, payload.credentialHandle, vault, payload.text or SAMPLE_TEXT)
        except TranslatorCheckError as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

    @app.get("/v1/translators/{provider}/runtime-status", response_model=TranslatorRuntimeStatusResponse)
    async def translator_runtime_status(provider: str, refresh: bool = False):
        normalized = provider.strip().lower()
        if normalized == "antigravity":
            from manga_translator.translators.antigravity_runtime import probe_antigravity_runtime
            status = await probe_antigravity_runtime(force=refresh)
            return status.to_api_dict()
        raise _not_found("translator runtime", provider)

    @app.get("/v1/translators/{provider}/quota", response_model=TranslatorQuotaResponse)
    async def translator_quota(provider: str, refresh: bool = False):
        normalized = provider.strip().lower()
        if normalized == "antigravity":
            from manga_translator.translators.antigravity_runtime import fetch_antigravity_quota
            snapshot = await fetch_antigravity_quota(force=refresh)
            return snapshot.to_api_dict()
        raise _not_found("translator quota", provider)

    @app.post("/v1/benchmark/diagnose")
    async def benchmark_diagnose(payload: dict[str, Any]):
        from server.diagnostics import generate_ai_diagnosis
        metrics = payload.get("metrics") or {}
        credential_handle = payload.get("credentialHandle")
        translator_key = payload.get("translator")
        locale = payload.get("locale")
        return await generate_ai_diagnosis(
            metrics=metrics,
            credential_vault=vault,
            credential_handle=credential_handle,
            translator_key=translator_key,
            locale=locale if isinstance(locale, str) else None,
        )

    @app.get("/v1/logs")
    async def logs(since: float = 0, level: str = ""):
        normalized = level.upper().strip()
        with _LOG_LOCK:
            snapshot = list(LOG_BUFFER)
        return {"logs": [item for item in snapshot if item["timestamp"] > since and (not normalized or item["level"] == normalized)]}

    @app.delete("/v1/logs")
    async def clear_logs():
        with _LOG_LOCK:
            LOG_BUFFER.clear()
        return {"status": "ok"}

    @app.get("/v1/fonts")
    async def fonts():
        font = Path(__file__).resolve().parent.parent / "fonts" / "hanhua" / "ChillRoundF-v3.0.ttf"
        return {"fonts": ([{"name": "寒蝉圆体 (ChillRound)", "filename": font.name,
                            "path": "fonts/hanhua/ChillRoundF-v3.0.ttf", "is_default": True}] if font.is_file() else [])}

    @app.post("/v1/models/status")
    async def model_status(payload: dict[str, Any]):
        return await runner.model_status(**payload)

    @app.post("/v1/models/download")
    async def model_download(payload: dict[str, Any]):
        component = str(payload.get("component", ""))
        key = str(payload.get("key", ""))
        if not component or not key:
            raise HTTPException(422, detail="component and key are required")

        async def stream():
            async for event in runner.download_model(component, key):
                yield json.dumps(event, ensure_ascii=False) + "\n"

        return StreamingResponse(stream(), media_type="application/x-ndjson")

    @app.get("/v1/projects")
    async def list_projects():
        return {"projects": storage.list_projects()}

    @app.post("/v1/projects", status_code=201)
    async def create_project(payload: ProjectPayload):
        try:
            return storage.upsert_project(payload.model_dump())
        except sqlite3.IntegrityError as error:
            raise HTTPException(409, detail=vault.diagnostic(error)) from error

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
        await jobs.cancel_project_jobs(project_id)
        try:
            storage.delete_project(project_id)
        except KeyError as error:
            raise _not_found("project", project_id) from error

    @app.get("/v1/projects/{project_id}/jobs")
    async def list_project_jobs(project_id: str, active: bool = False):
        try:
            storage.get_project(project_id)
        except KeyError as error:
            raise _not_found("project", project_id) from error
        return {"jobs": jobs.list_project_jobs(project_id, active_only=active)}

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
    async def list_pages(project_id: str, volumeId: str | None = None, warmThumbnails: bool = True):
        pages = storage.list_pages(project_id, volumeId)
        if warmThumbnails:
            storage.warm_thumbnails_for_pages([page["id"] for page in pages], "original")
        return {"pages": pages}

    @app.post("/v1/lab/clone-pages", status_code=201)
    async def clone_lab_pages(payload: ClonePagesPayload):
        try:
            return {"pages": await asyncio.to_thread(storage.clone_pages_to_lab, payload.pageIds)}
        except KeyError as error:
            raise _not_found("page", str(error)) from error
        except ValueError as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

    @app.post("/v1/projects/{project_id}/export")
    async def export_project(project_id: str, payload: ProjectExportPayload):
        from server.exporter import export_project_archive
        try:
            out_path, count, size = await asyncio.to_thread(
                export_project_archive,
                storage=storage,
                project_id=project_id,
                volume_id=payload.volumeId,
                format=payload.format,
                target_path=payload.targetPath,
                scope=payload.scope,
            )
            if payload.targetPath:
                return {
                    "status": "ok",
                    "targetPath": str(out_path),
                    "pageCount": count,
                    "sizeBytes": size,
                }
            media_types = {
                "cbz": "application/vnd.comicbook+zip",
                "zip": "application/zip",
                "epub": "application/epub+zip",
            }
            return FileResponse(
                out_path,
                media_type=media_types.get(payload.format, "application/zip"),
                filename=out_path.name,
                background=BackgroundTask(out_path.unlink, missing_ok=True),
            )
        except KeyError as error:
            raise _not_found("project", project_id) from error
        except (ValueError, OSError) as error:
            raise HTTPException(400, detail=vault.diagnostic(error)) from error

    @app.post("/v1/pages", status_code=201)
    async def create_page(metadata: str = Form(...), original: UploadFile = File(...), result: UploadFile | None = File(None)):
        try:
            parsed = json.loads(metadata)
            original_bytes = await original.read()
            result_bytes = await result.read() if result else None
            return await asyncio.to_thread(storage.save_page, parsed, original_bytes, result_bytes)
        except (KeyError, ValueError, OSError, json.JSONDecodeError, sqlite3.IntegrityError) as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

    @app.delete("/v1/pages/{page_id}", status_code=204)
    async def delete_page(page_id: str):
        try:
            storage.delete_page(page_id)
        except KeyError as error:
            raise _not_found("page", page_id) from error

    @app.patch("/v1/pages/{page_id}")
    async def update_page(page_id: str, metadata: str = Form("{}"), result: UploadFile | None = File(None)):
        try:
            parsed = json.loads(metadata)
            result_bytes = await result.read() if result else None
            return await asyncio.to_thread(storage.patch_page, page_id, parsed, result_bytes)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        except json.JSONDecodeError as error:
            raise HTTPException(422, detail="invalid page metadata") from error

    def _no_regions(page_id: str) -> HTTPException:
        return HTTPException(404, detail=f"page '{page_id}' has no editable regions; translate it again to enable editing")

    @app.get("/v1/pages/{page_id}/regions", response_model=PageRegionsResponse)
    async def get_page_regions(page_id: str):
        try:
            storage.get_page(page_id)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        try:
            return await editor.get(page_id)
        except KeyError as error:
            raise _no_regions(page_id) from error

    @app.patch("/v1/pages/{page_id}/regions/{region_id}", response_model=PageRegionsResponse)
    async def patch_page_region(page_id: str, region_id: str, payload: RegionPatchPayload):
        try:
            storage.get_page(page_id)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        changes = payload.model_dump(exclude={"revision"}, exclude_none=True)
        try:
            return await editor.patch(page_id, region_id, changes, payload.revision)
        except PageBusy as error:
            raise HTTPException(409, detail="this page is still being translated; edit it when its job is done") from error
        except RevisionConflict as error:
            raise HTTPException(409, detail=vault.diagnostic(error)) from error
        except RegionError as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error
        except KeyError as error:
            if str(error.args[0] if error.args else "") == region_id:
                raise _not_found("region", region_id) from error
            raise _no_regions(page_id) from error

    @app.post("/v1/pages/{page_id}/render", response_model=PageRenderResponse)
    async def render_page(page_id: str):
        try:
            storage.get_page(page_id)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        try:
            return await editor.render(page_id)
        except PageBusy as error:
            raise HTTPException(409, detail="this page is still being translated; render it when its job is done") from error
        except PageNotEditable as error:
            raise HTTPException(409, detail="this page has no inpainted image to render on; translate it again to enable editing") from error
        except KeyError as error:
            raise _no_regions(page_id) from error

    @app.get("/v1/pages/{page_id}/steps/{step}")
    async def page_step_image(
        page_id: str,
        step: Literal["prepared", "mask", "base", "db", "candidates", "fragments", "crf", "textmap"],
    ):
        """Intermediate files of a translated page. ``base`` (the canvas after
        inpainting) is kept for every page; the rest only for trials run with
        keepSteps: ``prepared`` the preprocessed page, ``db`` the detector's
        text probability map, ``candidates`` the regions detection considered
        (JSON), ``fragments`` the detector's text pixels (255 kept, 128
        dropped), ``crf`` those pixels snapped to the strokes, and ``mask`` the
        final inpainting mask."""
        try:
            if step == "base":
                data = await asyncio.to_thread(storage.read_page_base, page_id)
            else:
                data = await asyncio.to_thread(storage.read_page_step, page_id, step)
        except KeyError as error:
            raise _not_found("page", page_id) from error
        if data is None:
            raise HTTPException(404, detail=f"page '{page_id}' has no {step} image")
        media_type = "application/json" if step == "candidates" else "image/png"
        return Response(content=data, media_type=media_type, headers=PAGE_FILE_HEADERS)

    @app.get("/v1/pages/{page_id}/thumbnail/{variant}")
    async def page_thumbnail(page_id: str, variant: Literal["original", "result"]):
        try:
            thumbnail_path = await asyncio.to_thread(storage.read_page_thumbnail, page_id, variant)
            return FileResponse(
                thumbnail_path,
                media_type="image/jpeg",
                headers=PAGE_FILE_HEADERS,
            )
        except KeyError as error:
            raise _not_found("thumbnail", page_id) from error
        except Exception as error:
            raise HTTPException(404, detail=vault.diagnostic(error)) from error

    @app.get("/v1/pages/{page_id}/{variant}")
    async def page_file(page_id: str, variant: Literal["original", "result"]):
        try:
            return FileResponse(storage.read_page_file(page_id, variant), headers=PAGE_FILE_HEADERS)
        except KeyError as error:
            raise _not_found(variant, page_id) from error

    @app.post("/v1/jobs", status_code=202, response_model=JobResponse)
    async def create_job(payload: JobRequest):
        try:
            return jobs.submit(payload.projectId, payload.pageIds, payload.config, payload.credentialHandle, kind=payload.kind)
        except (KeyError, ValueError) as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

    @app.get("/v1/queue", response_model=QueueResponse)
    async def get_queue():
        return jobs.queue()

    @app.put("/v1/queue/order", response_model=QueueResponse)
    async def reorder_queue(payload: QueueOrderPayload):
        jobs.reorder_queue(payload.jobIds)
        return jobs.queue()

    @app.post("/v1/queue/clear", response_model=QueueResponse)
    async def clear_queue():
        await jobs.clear_queue()
        return jobs.queue()

    @app.post("/v1/queue/resume", response_model=QueueResponse)
    async def resume_queue(payload: QueueResumePayload):
        try:
            jobs.resume_queue(payload.credentialHandles)
        except (KeyError, ValueError) as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error
        return jobs.queue()

    @app.get("/v1/jobs/{job_id}", response_model=JobResponse)
    async def get_job(job_id: str):
        try:
            return jobs.get(job_id)
        except KeyError as error:
            raise _not_found("job", job_id) from error

    @app.get("/v1/jobs/{job_id}/detail", response_model=JobDetailResponse)
    async def get_job_detail(job_id: str):
        try:
            return jobs.get_detail(job_id)
        except KeyError as error:
            raise _not_found("job", job_id) from error

    @app.get("/v1/runs", response_model=RunListResponse)
    async def list_runs(
        projectId: str | None = None,
        kind: JobKind | None = None,
        sinceMs: int | None = None,
        days: int | None = None,
        limit: int = 50,
        offset: int = 0,
    ):
        return jobs.list_runs(
            project_id=projectId,
            kind=kind,
            since_ms=sinceMs,
            days=days,
            limit=limit,
            offset=offset,
        )

    @app.get("/v1/runs/stats", response_model=RunStatsResponse)
    async def get_run_stats(
        projectId: str | None = None,
        sinceMs: int | None = None,
        days: int | None = None,
    ):
        return jobs.get_run_stats(project_id=projectId, since_ms=sinceMs, days=days)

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

    async def command(job_id: str, action: str, credential_handle: str | None = None):
        try:
            if action == "pause":
                return await jobs.pause(job_id)
            if action == "resume":
                return await jobs.resume(job_id)
            if action == "cancel":
                return await jobs.cancel(job_id)
            return jobs.retry_failed(job_id, credential_handle=credential_handle)
        except KeyError as error:
            raise _not_found("job", job_id) from error
        except ValueError as error:
            raise HTTPException(409, detail=vault.diagnostic(error)) from error

    @app.post("/v1/jobs/{job_id}/pause", response_model=JobResponse)
    async def pause_job(job_id: str): return await command(job_id, "pause")

    @app.post("/v1/jobs/{job_id}/resume", response_model=JobResponse)
    async def resume_job(job_id: str): return await command(job_id, "resume")

    @app.post("/v1/jobs/{job_id}/cancel", response_model=JobResponse)
    async def cancel_job(job_id: str): return await command(job_id, "cancel")

    @app.post("/v1/jobs/{job_id}/retry-failed", status_code=202, response_model=JobResponse)
    async def retry_job(job_id: str, payload: RetryJobPayload | None = Body(default=None)):
        return await command(job_id, "retry", credential_handle=payload.credentialHandle if payload else None)

    @app.post("/v1/internal/shutdown", status_code=202)
    async def internal_shutdown():
        server = getattr(app.state, "uvicorn_server", None)
        if server is not None:
            server.should_exit = True
        return {"status": "shutting_down"}

    @app.put("/v1/internal/credentials", status_code=201)
    async def provision_credential(payload: CredentialPayload):
        try:
            return {"handle": vault.provision(payload.provider, payload.secret)}
        except ValueError as error:
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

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
            raise HTTPException(422, detail=vault.diagnostic(error)) from error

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
