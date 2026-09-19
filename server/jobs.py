from __future__ import annotations

import asyncio
import contextlib
import time
import uuid
from dataclasses import dataclass, field
from typing import Any, AsyncIterator

from server.credentials import CredentialVault
from server.pipeline import JobConfig, PipelinePolicy, PipelineRunner
from server.storage import LAB_PROJECT_ID, Storage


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
    # Pause is only honest once every admitted page has parked on the gate.
    # These counters are mutated exclusively by this job's own tasks on one
    # event loop, so they need no extra lock.
    active_pages: int = 0
    parked_pages: int = 0
    quiesced: asyncio.Event = field(default_factory=asyncio.Event)

    def __post_init__(self) -> None:
        self.resume_gate.set()
        self.quiesced.set()

    def enter_page(self) -> None:
        self.active_pages += 1
        self._refresh_quiesced()

    def leave_page(self) -> None:
        self.active_pages = max(0, self.active_pages - 1)
        self._refresh_quiesced()

    async def park(self) -> None:
        """Wait on the gate while counting towards pause quiescence."""
        if self.resume_gate.is_set():
            return
        self.parked_pages += 1
        self._refresh_quiesced()
        try:
            await self.resume_gate.wait()
        finally:
            self.parked_pages = max(0, self.parked_pages - 1)
            self._refresh_quiesced()

    def _refresh_quiesced(self) -> None:
        if self.resume_gate.is_set() or self.parked_pages >= self.active_pages:
            self.quiesced.set()
        else:
            self.quiesced.clear()


class JobManager:
    def __init__(self, storage: Storage, vault: CredentialVault, pipeline: PipelineRunner):
        self.storage = storage
        self.vault = vault
        self.pipeline = pipeline
        # Upper bound for how long pause waits for in-flight pages to park.
        # One long GPU stage is not interruptible, so this must not be infinite.
        self.pause_quiesce_seconds = 5.0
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
            owner = page["projectId"]
            if project_id is None:
                if owner != LAB_PROJECT_ID:
                    raise ValueError(f"page {page_id} does not belong to the lab workspace")
            elif owner != project_id:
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
        # Mirror cancel(): the reported state must match reality. Wait for every
        # admitted page to park, bounded so an uninterruptible stage degrades to
        # the previous optimistic transition instead of hanging the request.
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(runtime.quiesced.wait(), self.pause_quiesce_seconds)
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
        # _run owns the final state transition. Waiting above guarantees the
        # job task has unwound before this call returns.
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
            await runtime.resume_gate.wait()
            # Deliberately no job-wide resource lock: the process-level stage
            # engine owns GPU/network arbitration and permits other jobs to
            # feed its bounded queues.
            if runtime.cancellation.is_set():
                raise asyncio.CancelledError
            self.storage.update_job_state(job_id, "running")
            if job["projectId"]:
                self.storage.update_project_status(job["projectId"], "translating")
            await self._emit(job_id, None, "running", 0.0, None)
            pages = job["pages"]
            config = job["config"] or {}
            session = await self.pipeline.open_session(config) if hasattr(self.pipeline, "open_session") else None
            # in_flight is larger than GPU concurrency so pages waiting on
            # cloud translation do not starve detection/OCR.
            policy = PipelinePolicy.from_payload(config)
            page_slots = asyncio.Semaphore(policy.in_flight)
            completion_lock = asyncio.Lock()
            completed = 0

            async def process_page(page_ref: dict[str, Any]) -> None:
                nonlocal completed
                async with page_slots:
                    await runtime.park()
                    if runtime.cancellation.is_set():
                        raise asyncio.CancelledError
                    page_id = page_ref["pageId"]
                    self.storage.update_job_page(job_id, page_id, "running")
                    self.storage.update_page_state(page_id, "running")
                    # This is the authoritative transition from the job's
                    # queued list into an actual page-concurrency slot.
                    # The desktop UI uses it to distinguish pages waiting
                    # in line from pages genuinely in the pipeline.
                    await self._emit(job_id, page_id, "running", None, None)
                    page_start = phase_start = time.time()
                    current_phase_name = "preprocessing"
                    # Residency includes a stage's queue wait. Keep it for
                    # compatibility while the benchmark reports the two
                    # components separately.
                    residency_breakdown: dict[str, int] = {}
                    execution_breakdown: dict[str, int] = {}
                    queue_breakdown: dict[str, int] = {}

                    async def progress(
                        phase: str,
                        amount: float | None,
                        metadata: dict[str, Any] | None = None,
                        *,
                        _page_id: str = page_id,
                    ) -> None:
                        nonlocal phase_start, current_phase_name
                        if phase == "_stage_timing":
                            for name, duration in (metadata or {}).get("executionBreakdown", {}).items():
                                execution_breakdown[name] = execution_breakdown.get(name, 0) + int(duration)
                            for name, duration in (metadata or {}).get("queueBreakdown", {}).items():
                                queue_breakdown[name] = queue_breakdown.get(name, 0) + int(duration)
                            return
                        now = time.time()
                        residency_breakdown[current_phase_name] = residency_breakdown.get(current_phase_name, 0) + max(1, int((now - phase_start) * 1000))
                        current_phase_name, phase_start = phase, now
                        await runtime.park()
                        if runtime.cancellation.is_set():
                            raise asyncio.CancelledError
                        self.storage.update_page_state(_page_id, phase, phase)
                        await self._emit(job_id, _page_id, phase, amount, None)

                    # From here the page is genuinely inside the pipeline, so it
                    # counts towards the set that pause must see parked.
                    runtime.enter_page()
                    try:
                        # Resolving inside the page's own try keeps a bad or
                        # mismatched handle a normal page failure: the page is
                        # marked failed with the reason instead of being left
                        # stuck in "running" while the job dies.
                        provider = str((config.get("translator") or {}).get("translator", ""))
                        credential = self.vault.resolve(job["credentialHandle"], provider)
                        source = self.storage.read_page_file(page_id, "original").read_bytes()
                        executor = session if session is not None else self.pipeline
                        result = await executor.translate(source, JobConfig(config, job["credentialHandle"]), credential, progress, runtime.cancellation, runtime.resume_gate)
                        now = time.time()
                        residency_breakdown[current_phase_name] = residency_breakdown.get(current_phase_name, 0) + max(1, int((now - page_start) * 1000))
                        duration_ms = max(1, int((now - page_start) * 1000))
                        self.storage.save_page_result(page_id, result)
                        self.storage.update_job_page(job_id, page_id, "completed")
                        # Legacy callers receive an execution-only phase
                        # breakdown; elapsed duration remains end-to-end.
                        phase_breakdown = execution_breakdown or residency_breakdown
                        self.storage.update_page_state(page_id, "finished", "finished", duration_ms=duration_ms, phase_breakdown=phase_breakdown)
                        async with completion_lock:
                            completed += 1
                            ratio = completed / len(pages)
                        await self._emit(job_id, page_id, "completed", ratio, None, extra={
                            "durationMs": duration_ms,
                            "phaseBreakdown": phase_breakdown,
                            "queueBreakdown": queue_breakdown,
                            "residencyBreakdown": residency_breakdown,
                        })
                    except asyncio.CancelledError:
                        raise
                    except Exception as error:
                        duration_ms = max(1, int((time.time() - page_start) * 1000))
                        message = str(error)
                        self.storage.update_page_state(page_id, "error", error=message, duration_ms=duration_ms)
                        self.storage.update_job_page(job_id, page_id, "failed", message)
                        await self._emit(job_id, page_id, "failed", None, message, extra={"durationMs": duration_ms})
                    finally:
                        runtime.leave_page()

            tasks = [asyncio.create_task(process_page(page_ref)) for page_ref in pages]
            try:
                await asyncio.gather(*tasks)
            except asyncio.CancelledError:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                raise
            finally:
                if session is not None:
                    await session.close()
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

    async def _emit(
        self,
        job_id: str,
        page_id: str | None,
        phase: str,
        progress: float | None,
        error: str | None,
        extra: dict[str, Any] | None = None,
    ) -> None:
        event = self.storage.append_event(job_id, page_id, phase, progress, error, extra=extra)
        for queue in tuple(self._subscribers.get(job_id, ())):
            queue.put_nowait(event)
