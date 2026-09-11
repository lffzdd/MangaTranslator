from __future__ import annotations

import asyncio
import contextlib
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from server.credentials import CredentialVault
from server.pipeline import JobConfig, PipelineRunner
from server.storage import Storage


TERMINAL_STATES = {"canceled", "completed", "failed", "interrupted"}
VALID_STATES = {
    "queued", "running", "pausing", "paused", "canceling",
    "canceled", "completed", "failed", "interrupted",
}


@dataclass(slots=True)
class JobRuntime:
    task: asyncio.Task[None] | None = None
    cancellation: asyncio.Event = field(default_factory=asyncio.Event)
    resume_gate: asyncio.Event = field(default_factory=asyncio.Event)

    def __post_init__(self) -> None:
        self.resume_gate.set()


class JobManager:
    def __init__(self, storage: Storage, vault: CredentialVault, pipeline: PipelineRunner):
        self.storage = storage
        self.vault = vault
        self.pipeline = pipeline
        self.resource_lock = asyncio.Lock()
        self._runtimes: dict[str, JobRuntime] = {}
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}

    def submit(self, project_id: str | None, page_ids: list[str], config: dict[str, Any], credential_handle: str | None = None) -> dict[str, Any]:
        if not page_ids:
            raise ValueError("a job needs at least one page")
        if len(page_ids) != len(set(page_ids)):
            raise ValueError("a job cannot contain duplicate pages")
        if "api_key" in (config.get("translator") or {}):
            raise ValueError("API keys are not accepted in job configuration")
        for page_id in page_ids:
            page = self.storage.get_page(page_id)
            if project_id is not None and page["projectId"] != project_id:
                raise ValueError(f"page {page_id} does not belong to project {project_id}")
        job_id = str(uuid.uuid4())
        job = self.storage.create_job(job_id, project_id, page_ids, config, credential_handle)
        runtime = JobRuntime()
        self._runtimes[job_id] = runtime
        runtime.task = asyncio.create_task(self._run(job_id, runtime), name=f"translation-job:{job_id}")
        return job

    def get(self, job_id: str) -> dict[str, Any]:
        return self.storage.get_job(job_id)

    async def pause(self, job_id: str) -> dict[str, Any]:
        runtime = self._runtime(job_id)
        state = self.get(job_id)["state"]
        if state not in {"queued", "running"}:
            raise ValueError(f"cannot pause job in state {state}")
        self.storage.update_job_state(job_id, "pausing")
        runtime.resume_gate.clear()
        self.storage.update_job_state(job_id, "paused")
        if self.get(job_id)["projectId"]:
            self.storage.update_project_status(self.get(job_id)["projectId"], "paused")
        await self._emit(job_id, None, "paused", None, None)
        return self.get(job_id)

    async def resume(self, job_id: str) -> dict[str, Any]:
        runtime = self._runtime(job_id)
        if self.get(job_id)["state"] != "paused":
            raise ValueError("only a paused job can be resumed")
        self.storage.update_job_state(job_id, "running")
        if self.get(job_id)["projectId"]:
            self.storage.update_project_status(self.get(job_id)["projectId"], "translating")
        runtime.resume_gate.set()
        await self._emit(job_id, None, "running", None, None)
        return self.get(job_id)

    async def cancel(self, job_id: str) -> dict[str, Any]:
        runtime = self._runtime(job_id)
        if self.get(job_id)["state"] in TERMINAL_STATES:
            return self.get(job_id)
        self.storage.update_job_state(job_id, "canceling")
        runtime.cancellation.set()
        runtime.resume_gate.set()
        if runtime.task and not runtime.task.done():
            runtime.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await runtime.task
        # _run owns the final state transition. Waiting above guarantees its
        # resource-lock finally block has completed before this call returns.
        if self.get(job_id)["state"] == "canceling":
            self.storage.update_job_state(job_id, "canceled")
            await self._emit(job_id, None, "canceled", None, None)
        return self.get(job_id)

    def retry_failed(self, job_id: str) -> dict[str, Any]:
        previous = self.get(job_id)
        failed = [page["pageId"] for page in previous["pages"] if page["state"] in {"failed", "interrupted"}]
        if not failed:
            raise ValueError("job has no failed pages")
        return self.submit(previous["projectId"], failed, previous["config"], previous["credentialHandle"])

    async def events(self, job_id: str, after_seq: int = 0) -> AsyncIterator[dict[str, Any]]:
        self.storage.get_job(job_id)
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue()
        # Subscribe before replaying persisted events. Events emitted between
        # the history query and subscription are then received through the
        # queue and de-duplicated by sequence number instead of being lost.
        self._subscribers.setdefault(job_id, set()).add(queue)
        try:
            for event in self.storage.list_events(job_id, after_seq):
                after_seq = event["seq"]
                yield event
            while True:
                state = self.get(job_id)["state"]
                if state in TERMINAL_STATES and queue.empty():
                    return
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=15)
                except asyncio.TimeoutError:
                    yield {"seq": after_seq, "jobId": job_id, "pageId": None, "phase": "heartbeat", "progress": None, "error": None}
                    continue
                if event["seq"] <= after_seq:
                    continue
                after_seq = event["seq"]
                yield event
        finally:
            subscribers = self._subscribers.get(job_id)
            if subscribers is not None:
                subscribers.discard(queue)
                if not subscribers:
                    self._subscribers.pop(job_id, None)

    def _runtime(self, job_id: str) -> JobRuntime:
        self.storage.get_job(job_id)
        runtime = self._runtimes.get(job_id)
        if runtime is None:
            raise ValueError("job is not active; interrupted jobs must be retried")
        return runtime

    async def _run(self, job_id: str, runtime: JobRuntime) -> None:
        job = self.get(job_id)
        try:
            async with self.resource_lock:
                await runtime.resume_gate.wait()
                if runtime.cancellation.is_set():
                    raise asyncio.CancelledError
                self.storage.update_job_state(job_id, "running")
                if job["projectId"]:
                    self.storage.update_project_status(job["projectId"], "translating")
                await self._emit(job_id, None, "running", 0.0, None)
                pages = job["pages"]
                for index, page_ref in enumerate(pages):
                    await runtime.resume_gate.wait()
                    if runtime.cancellation.is_set():
                        raise asyncio.CancelledError
                    page_id = page_ref["pageId"]
                    self.storage.update_job_page(job_id, page_id, "running")
                    self.storage.update_page_state(page_id, "running")
                    page = self.storage.get_page(page_id)
                    provider = str((job["config"].get("translator") or {}).get("translator", ""))
                    credential = self.vault.resolve(job["credentialHandle"], provider)

                    async def progress(phase: str, amount: float | None, *, _page_id: str = page_id) -> None:
                        await runtime.resume_gate.wait()
                        if runtime.cancellation.is_set():
                            raise asyncio.CancelledError
                        self.storage.update_page_state(_page_id, phase, phase)
                        await self._emit(job_id, _page_id, phase, amount, None)

                    try:
                        source = self.storage.read_page_file(page_id, "original").read_bytes()
                        result = await self.pipeline.translate(
                            source,
                            JobConfig(job["config"], job["credentialHandle"]),
                            credential,
                            progress,
                            runtime.cancellation,
                            runtime.resume_gate,
                        )
                        self.storage.save_page_result(page_id, result)
                        self.storage.update_job_page(job_id, page_id, "completed")
                        await self._emit(job_id, page_id, "completed", (index + 1) / len(pages), None)
                    except asyncio.CancelledError:
                        raise
                    except Exception as error:
                        message = str(error)
                        self.storage.update_page_state(page_id, "error", error=message)
                        self.storage.update_job_page(job_id, page_id, "failed", message)
                        await self._emit(job_id, page_id, "failed", None, message)
                final = "failed" if any(page["state"] == "failed" for page in self.get(job_id)["pages"]) else "completed"
                self.storage.update_job_state(job_id, final)
                if job["projectId"]:
                    self.storage.update_project_status(job["projectId"], "error" if final == "failed" else "completed")
                await self._emit(job_id, None, final, 1.0, None)
        except asyncio.CancelledError:
            self.storage.update_job_state(job_id, "canceled")
            if job["projectId"]:
                self.storage.update_project_status(job["projectId"], "idle")
            await self._emit(job_id, None, "canceled", None, None)
            raise
        except Exception as error:
            self.storage.update_job_state(job_id, "failed", str(error))
            if job["projectId"]:
                self.storage.update_project_status(job["projectId"], "error")
            await self._emit(job_id, None, "failed", None, str(error))

    async def _emit(self, job_id: str, page_id: str | None, phase: str, progress: float | None, error: str | None) -> None:
        event = self.storage.append_event(job_id, page_id, phase, progress, error)
        for queue in tuple(self._subscribers.get(job_id, ())):
            queue.put_nowait(event)
