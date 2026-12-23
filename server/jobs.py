from __future__ import annotations

import asyncio
import contextlib
import logging
import time
import uuid
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any, AsyncIterator

from server.admission import AdmissionGate, UNKNOWN_PAGE_COST, page_cost
from server.credentials import CredentialVault
from server.memory_budget import share_for
from server.pipeline_types import JobConfig, PageOutput, PipelinePolicy
from server.storage import ACTIVE_JOB_STATES, LAB_PROJECT_ID, Storage, now_ms

if TYPE_CHECKING:
    from server.pipeline import PipelineRunner

#: A page this long in one step gets a line in the log, then one a minute.
SLOW_STEP_SECONDS = 30
SLOW_STEP_CHECK_SECONDS = 5
_STEP_LABELS = {
    "decode": "读图、准备模型",
    "preprocessing": "读图、准备模型",
    "detection": "文本检测",
    "ocr": "文字识别",
    "text_merge": "文本合并",
    "translation": "翻译",
    "mask": "掩码生成",
    "inpainting": "图像消除",
    "rendering": "排版嵌字",
}


def _log_release_failure(task: "asyncio.Task[Any]") -> None:
    if not task.cancelled() and task.exception() is not None:
        logging.getLogger(__name__).warning("could not release memory after a job", exc_info=task.exception())


def slow_step_message(position: int, phase: str, waited: float) -> str:
    return f"第 {position} 页在「{_STEP_LABELS.get(phase, phase)}」这一步已经 {int(waited)} 秒"


TERMINAL_STATES = {"canceled", "completed", "failed", "interrupted"}
VALID_STATES = {
    "queued", "running", "pausing", "paused", "canceling",
    "canceled", "completed", "failed", "interrupted",
}
SUBSCRIBER_QUEUE_MAXSIZE = 8192


@dataclass(slots=True)
class JobRuntime:
    project_id: str | None = None
    #: Takes its turn in the queue instead of running beside the other jobs.
    in_line: bool = False
    #: Its turn has not come yet.
    waiting_turn: bool = False
    turn: asyncio.Event = field(default_factory=asyncio.Event)
    #: The engine is closing: back into the queue instead of canceled.
    requeue: bool = False
    #: Time already spent before the engine was last closed.
    earlier_ms: int = 0
    task: asyncio.Task[None] | None = None
    cancellation: asyncio.Event = field(default_factory=asyncio.Event)
    resume_gate: asyncio.Event = field(default_factory=asyncio.Event)
    # Pause is only honest once every admitted page has parked on the gate.
    # These counters are mutated exclusively by this job's own tasks on one
    # event loop, so they need no extra lock.
    active_pages: int = 0
    parked_pages: int = 0
    quiesced: asyncio.Event = field(default_factory=asyncio.Event)
    started_at_monotonic: float | None = None
    paused_started_at: float | None = None
    paused_total_seconds: float = 0.0
    track_antigravity_quota: bool = False
    quota_model: str | None = None
    before_quota: Any = None

    def __post_init__(self) -> None:
        self.resume_gate.set()
        self.quiesced.set()

    def mark_started(self) -> None:
        if self.started_at_monotonic is None:
            self.started_at_monotonic = time.monotonic()

    def pause(self) -> None:
        if self.paused_started_at is None:
            self.paused_started_at = time.monotonic()
        self.resume_gate.clear()
        self._refresh_quiesced()

    def resume(self) -> None:
        if self.paused_started_at is not None:
            self.paused_total_seconds += max(0.0, time.monotonic() - self.paused_started_at)
            self.paused_started_at = None
        self.resume_gate.set()
        self._refresh_quiesced()

    def active_duration_ms(self) -> int:
        if self.started_at_monotonic is None:
            return self.earlier_ms
        now = time.monotonic()
        paused = self.paused_total_seconds
        if self.paused_started_at is not None:
            paused += max(0.0, now - self.paused_started_at)
        return self.earlier_ms + max(1, int(round(max(0.0, (now - self.started_at_monotonic) - paused) * 1000)))

    def enter_page(self) -> None:
        self.active_pages += 1
        self._refresh_quiesced()

    def leave_page(self) -> None:
        self.active_pages = max(0, self.active_pages - 1)
        self._refresh_quiesced()

    async def wait_if_paused(self) -> None:
        """Wait on the resume gate before a page has been admitted to active_pages."""
        if self.resume_gate.is_set():
            return
        await self.resume_gate.wait()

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
        #: Lets pages into the pipeline by memory; shared by every job.
        self.admission = AdmissionGate()
        # Upper bound for how long pause waits for in-flight pages to park.
        # One long GPU stage is not interruptible, so this must not be infinite.
        self.pause_quiesce_seconds = 5.0
        self._runtimes: dict[str, JobRuntime] = {}
        self._subscribers: dict[str, set[asyncio.Queue[dict[str, Any]]]] = {}
        self._page_locks: dict[str, asyncio.Lock] = {}
        self._page_lock_refs: dict[str, int] = {}
        self._quota_tasks: set[asyncio.Task[Any]] = set()
        # The queue: jobs that run one after another, in order. The one under
        # way stays first until it ends.
        self._line: list[str] = []
        #: Nothing new starts: what an earlier session left waits for a go-ahead.
        self._held = False
        self._closing = False

    @contextlib.asynccontextmanager
    async def _page_guard(self, page_id: str) -> AsyncIterator[None]:
        """Serialize concurrent jobs that target the exact same page_id."""
        lock = self._page_locks.get(page_id)
        if lock is None:
            lock = asyncio.Lock()
            self._page_locks[page_id] = lock
        self._page_lock_refs[page_id] = self._page_lock_refs.get(page_id, 0) + 1
        try:
            async with lock:
                yield
        finally:
            remaining = self._page_lock_refs.get(page_id, 1) - 1
            if remaining <= 0:
                self._page_lock_refs.pop(page_id, None)
                self._page_locks.pop(page_id, None)
            else:
                self._page_lock_refs[page_id] = remaining

    def _store_regions(self, page_id: str, output: PageOutput) -> None:
        """Keep the new result's editable regions, or drop stale ones."""
        try:
            if output.regions is not None:
                self.storage.save_page_regions(page_id, output.regions, output.base)
            else:
                self.storage.clear_page_regions(page_id)
            steps = output.steps or {}
            for step in self.storage.STEP_FILES:
                self.storage.save_page_step(page_id, step, steps.get(step))
        except Exception:
            # The translated page is already saved; losing editability must
            # not turn it into a failure.
            logging.getLogger(__name__).warning("could not store editable regions for page %s", page_id, exc_info=True)

    def is_page_busy(self, page_id: str) -> bool:
        """Whether an active job still has this page waiting or in progress."""
        for job_id, runtime in list(self._runtimes.items()):
            if runtime.task is None or runtime.task.done():
                continue
            with contextlib.suppress(KeyError):
                for page in self.get(job_id)["pages"]:
                    if page["pageId"] == page_id and page["state"] not in {"completed", "failed", "canceled", "interrupted"}:
                        return True
        return False

    @contextlib.asynccontextmanager
    async def page_guard(self, page_id: str) -> AsyncIterator[None]:
        async with self._page_guard(page_id):
            yield

    def _has_other_active_project_job(self, project_id: str | None, exclude_job_id: str) -> bool:
        if not project_id:
            return False
        for other_id, runtime in self._runtimes.items():
            if other_id == exclude_job_id or runtime.project_id != project_id:
                continue
            if runtime.task is not None and not runtime.task.done():
                return True
        return False

    def _try_update_project_status(self, project_id: str | None, status: str) -> None:
        if not project_id:
            return
        with contextlib.suppress(KeyError):
            self.storage.update_project_status(project_id, status)

    def _live_quota_for_runtime(self, runtime: JobRuntime, model: str | None) -> dict[str, Any] | None:
        if not runtime.track_antigravity_quota:
            return None
        from manga_translator.translators.antigravity_runtime import (
            compute_quota_delta,
            get_cached_antigravity_quota,
            quota_group_for_model,
        )
        effective_model = model or runtime.quota_model
        before = runtime.before_quota
        cached_after = get_cached_antigravity_quota()
        if before is not None and getattr(before, "available", False):
            # If we have a newer cached snapshot (e.g. from the live quota panel),
            # compute a real-time mid-run delta while keeping `pending=True`.
            after = (
                cached_after
                if cached_after is not None
                and getattr(cached_after, "available", False)
                and cached_after.fetched_at > before.fetched_at
                else None
            )
            delta = compute_quota_delta(before, after, effective_model)
            if delta is not None:
                delta["pending"] = True
                return delta
        gid = quota_group_for_model(effective_model)
        return {
            "provider": "antigravity",
            "groupId": gid,
            "groupName": "Claude and GPT models" if gid == "claude_gpt" else "Gemini Models",
            "pending": True,
            "beforeAt": None,
            "afterAt": None,
            "fiveHour": None,
            "weekly": None,
        }

    def _enrich_live_job(self, item: dict[str, Any]) -> dict[str, Any]:
        if item.get("state") not in ACTIVE_JOB_STATES:
            return item
        runtime = self._runtimes.get(item["id"])
        if runtime is None:
            return item
        live_dur = runtime.active_duration_ms()
        if live_dur > 0:
            item["activeDurationMs"] = live_dur
        summary = item.get("summary")
        if isinstance(summary, dict):
            if live_dur > 0:
                summary["activeDurationMs"] = live_dur
                done = int(summary.get("completedPages") or 0)
                if done > 0:
                    summary["throughputMsPerPage"] = round(live_dur / done)
            live_quota = self._live_quota_for_runtime(runtime, summary.get("model"))
            if live_quota is not None:
                summary["quota"] = live_quota
        return item

    def list_project_jobs(self, project_id: str, active_only: bool = False) -> list[dict[str, Any]]:
        return [self._enrich_live_job(job) for job in self.storage.list_project_jobs(project_id, active_only=active_only)]

    def get_detail(self, job_id: str) -> dict[str, Any]:
        return self._enrich_live_job(self.storage.get_job_detail(job_id))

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
        result = self.storage.list_runs(
            project_id=project_id,
            kind=kind,
            since_ms=since_ms,
            days=days,
            limit=limit,
            offset=offset,
        )
        result["runs"] = [self._enrich_live_job(run) for run in result["runs"]]
        return result

    def get_run_stats(
        self,
        *,
        project_id: str | None = None,
        since_ms: int | None = None,
        days: int | None = None,
    ) -> dict[str, Any]:
        live_durations = {
            job_id: rt.active_duration_ms()
            for job_id, rt in list(self._runtimes.items())
            if rt.active_duration_ms() > 0
        }
        return self.storage.get_run_stats(
            project_id=project_id,
            since_ms=since_ms,
            days=days,
            live_durations=live_durations,
        )

    async def cancel_project_jobs(self, project_id: str) -> None:
        """Cancel all active jobs associated with a project before deleting it."""
        target_ids = [
            job_id
            for job_id, runtime in list(self._runtimes.items())
            if runtime.project_id == project_id
        ]
        # Waiting ones first, so that canceling the one under way does not start them.
        waiting = set(self._waiting_ids())
        for job_id in sorted(target_ids, key=lambda job_id: job_id not in waiting):
            with contextlib.suppress(Exception):
                await self.cancel(job_id)

    # ---- The queue

    def _advance(self) -> None:
        """Give the next job its turn, unless one is under way."""
        if self._held or self._closing or not self._line:
            return
        runtime = self._runtimes[self._line[0]]
        if runtime.waiting_turn:
            runtime.waiting_turn = False
            runtime.turn.set()

    def _leave_line(self, job_id: str) -> None:
        if job_id not in self._line:
            return
        self._line.remove(job_id)
        if not self._line:
            self._held = False
        self._advance()

    def _waiting_ids(self) -> list[str]:
        return [job_id for job_id in self._line if self._runtimes[job_id].waiting_turn]

    def _start(self, job: dict[str, Any], *, in_line: bool, earlier_ms: int = 0) -> None:
        translator = (job["config"] or {}).get("translator") or {}
        track_quota = (
            str(translator.get("translator") or "").strip().lower() == "antigravity"
            and job["projectId"] not in (None, LAB_PROJECT_ID)
        )
        runtime = JobRuntime(
            project_id=job["projectId"],
            in_line=in_line,
            waiting_turn=in_line,
            earlier_ms=earlier_ms,
            track_antigravity_quota=track_quota,
            quota_model=str(translator.get("model") or "").strip() or None if track_quota else None,
        )
        job_id = job["id"]
        self._runtimes[job_id] = runtime
        if in_line:
            self._line.append(job_id)
            self.storage.save_queue_order(self._line)
            self._advance()
        runtime.task = asyncio.create_task(self._run(job_id, runtime), name=f"translation-job:{job_id}")

    def restore_queue(self, job_ids: list[str]) -> None:
        """Take up the queue an earlier session left. It waits for resume_queue()."""
        if not job_ids:
            return
        self._held = True
        for job_id in job_ids:
            job = self.storage.get_job(job_id)
            self._start(job, in_line=True, earlier_ms=int(job.get("activeDurationMs") or 0))

    def queue(self) -> dict[str, Any]:
        """Every unfinished job of the library: those beside the queue first, then the queue in order."""
        rank = {job_id: index for index, job_id in enumerate(self._line)}
        jobs = []
        for item in self.storage.list_active_jobs():
            runtime = self._runtimes.get(item["id"])
            if runtime is None:
                continue
            if runtime.waiting_turn:
                item["state"] = "queued"
            elif item["state"] in {"paused", "pausing"}:
                item["state"] = "paused"
            else:
                item["state"] = "running"
            item["inLine"] = runtime.in_line
            jobs.append(item)
        jobs.sort(key=lambda item: rank.get(item["id"], -1))
        return {"held": self._held, "jobs": jobs}

    def reorder_queue(self, job_ids: list[str]) -> None:
        """Put the waiting jobs in this order.

        The list may be a moment old: jobs that no longer wait are skipped, and
        waiting ones it does not name keep their order behind the named ones.
        """
        waiting = self._waiting_ids()
        named = [job_id for job_id in dict.fromkeys(job_ids) if job_id in waiting]
        under_way = [job_id for job_id in self._line if job_id not in waiting]
        self._line = under_way + named + [job_id for job_id in waiting if job_id not in named]
        self.storage.save_queue_order(self._line)

    async def clear_queue(self) -> None:
        """Take every waiting job out; the one under way goes on."""
        for job_id in reversed(self._waiting_ids()):
            await self.cancel(job_id)

    def resume_queue(self, credential_handles: dict[str, str] | None = None) -> None:
        """Go on with the queue of an earlier session.

        Credentials live in the engine's memory only, so the jobs need new
        handles, given here by translator.
        """
        handles = credential_handles or {}
        if not self._held:
            return
        updates = []
        for job_id in self._line:
            job = self.storage.get_job(job_id)
            provider = str(((job["config"] or {}).get("translator") or {}).get("translator") or "")
            if provider in handles:
                self.vault.resolve(handles[provider], provider)
                updates.append((job_id, handles[provider]))
        for job_id, handle in updates:
            self.storage.set_job_credential(job_id, handle)
        self._held = False
        self._advance()

    def submit(
        self,
        project_id: str | None,
        page_ids: list[str],
        config: dict[str, Any],
        credential_handle: str | None = None,
        *,
        kind: str | None = None,
    ) -> dict[str, Any]:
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
        job = self.storage.create_job(job_id, project_id, page_ids, config, credential_handle, kind=kind)
        # Volumes are translated one after another, whichever work they belong
        # to. One page asked for on its own (「重翻此页」) does not wait.
        self._start(job, in_line=project_id not in (None, LAB_PROJECT_ID) and kind != "single")
        return self._enrich_live_job(job)

    def get(self, job_id: str) -> dict[str, Any]:
        return self._enrich_live_job(self.storage.get_job(job_id))

    async def pause(self, job_id: str) -> dict[str, Any]:
        runtime = self._runtime(job_id)
        state = self.get(job_id)["state"]
        if state not in {"queued", "running"}:
            raise ValueError(f"cannot pause job in state {state}")
        self.storage.update_job_state(job_id, "pausing")
        runtime.pause()
        # Mirror cancel(): the reported state must match reality. Wait for every
        # admitted page to park, bounded so an uninterruptible stage degrades to
        # the previous optimistic transition instead of hanging the request.
        with contextlib.suppress(asyncio.TimeoutError):
            await asyncio.wait_for(runtime.quiesced.wait(), self.pause_quiesce_seconds)
        current = self.get(job_id)
        # Do not overwrite a terminal or canceled transition that happened while
        # waiting for in-flight pages to park.
        if current["state"] != "pausing":
            return current
        self.storage.update_job_state(job_id, "paused")
        if current["projectId"] and not self._has_other_active_project_job(current["projectId"], job_id):
            self._try_update_project_status(current["projectId"], "paused")
        await self._emit(job_id, None, "paused", None, None)
        return self.get(job_id)

    async def resume(self, job_id: str) -> dict[str, Any]:
        runtime = self._runtime(job_id)
        current = self.get(job_id)
        # "pausing": changed their mind while the pages under way were still
        # coming to rest. pause() sees the new state and leaves it alone.
        if current["state"] not in {"paused", "pausing"}:
            raise ValueError("only a paused job can be resumed")
        state = "queued" if runtime.waiting_turn else "running"
        self.storage.update_job_state(job_id, state)
        runtime.resume()
        self._try_update_project_status(current["projectId"], "translating")
        await self._emit(job_id, None, state, None, None)
        return self.get(job_id)

    async def cancel(self, job_id: str) -> dict[str, Any]:
        current = self.get(job_id)
        if current["state"] in TERMINAL_STATES:
            return current
        runtime = self._runtimes.get(job_id)
        if runtime is None:
            # Defensive recovery if a non-terminal job has no active runtime
            # (e.g. orphaned row); never trap the user in an uncancellable 409.
            self.storage.cancel_unfinished_job_pages(job_id)
            summary = self.storage.finalize_job(job_id, "canceled")
            if current["projectId"] and not self._has_other_active_project_job(current["projectId"], job_id):
                self._try_update_project_status(current["projectId"], "idle")
            await self._emit(job_id, None, "canceled", None, None, extra={"summary": summary})
            return self.get(job_id)
        self.storage.update_job_state(job_id, "canceling")
        runtime.cancellation.set()
        runtime.resume()
        if runtime.task and not runtime.task.done():
            runtime.task.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await runtime.task
        # _run owns the final state transition. Waiting above guarantees the
        # job task has unwound before this call returns; handle the edge case
        # where the task was canceled before _run entered its try block.
        if self._runtimes.get(job_id) is runtime and (runtime.task is None or runtime.task.done()):
            self._leave_line(job_id)
            self._runtimes.pop(job_id, None)
        if self.get(job_id)["state"] == "canceling":
            self.storage.cancel_unfinished_job_pages(job_id)
            summary = self.storage.finalize_job(job_id, "canceled", active_duration_ms=runtime.active_duration_ms())
            if current["projectId"] and not self._has_other_active_project_job(current["projectId"], job_id):
                self._try_update_project_status(current["projectId"], "idle")
            await self._emit(job_id, None, "canceled", None, None, extra={"summary": summary})
        return self.get(job_id)

    async def shutdown(self) -> None:
        """Unwind all active jobs cleanly during engine shutdown.

        The queue is kept for the next start, the job under way included.
        """
        self._closing = True
        for job_id in list(reversed(self._runtimes)):
            runtime = self._runtimes.get(job_id)
            if runtime is not None and runtime.in_line and runtime.task is not None:
                runtime.requeue = True
                runtime.cancellation.set()
                runtime.resume()
                runtime.task.cancel()
                with contextlib.suppress(asyncio.CancelledError, Exception):
                    await runtime.task
                self._leave_line(job_id)
                self._runtimes.pop(job_id, None)
                continue
            with contextlib.suppress(Exception):
                await self.cancel(job_id)
        pending_quota = list(self._quota_tasks)
        for task in pending_quota:
            task.cancel()
        if pending_quota:
            await asyncio.gather(*pending_quota, return_exceptions=True)

    @staticmethod
    async def _fetch_antigravity_quota(*, force: bool = True) -> Any:
        from manga_translator.translators.antigravity_runtime import fetch_antigravity_quota
        return await fetch_antigravity_quota(force=force)

    def _schedule_quota_delta(
        self,
        job_id: str,
        before_task: asyncio.Task[Any] | None,
        model: str | None,
    ) -> None:
        async def _capture() -> None:
            from manga_translator.translators.antigravity_runtime import compute_quota_delta
            before_snap = None
            if before_task is not None:
                try:
                    before_snap = await asyncio.wait_for(asyncio.shield(before_task), timeout=12.0)
                except asyncio.CancelledError:
                    raise
                except Exception:
                    before_snap = None
            try:
                after_snap = await self._fetch_antigravity_quota(force=True)
            except asyncio.CancelledError:
                raise
            except Exception:
                after_snap = None
            delta = compute_quota_delta(before_snap, after_snap, model)
            with contextlib.suppress(Exception):
                self.storage.patch_job_summary(job_id, {"quota": delta})

        task = asyncio.create_task(_capture(), name=f"job-quota:{job_id}")
        self._quota_tasks.add(task)
        task.add_done_callback(self._quota_tasks.discard)

    def retry_failed(self, job_id: str, credential_handle: str | None = None) -> dict[str, Any]:
        previous = self.get(job_id)
        failed = [page["pageId"] for page in previous["pages"] if page["state"] in {"failed", "interrupted"}]
        if not failed:
            raise ValueError("job has no failed pages")
        effective_handle = credential_handle if credential_handle is not None else previous["credentialHandle"]
        return self.submit(previous["projectId"], failed, previous["config"], effective_handle, kind="retry")

    async def events(self, job_id: str, after_seq: int = 0) -> AsyncIterator[dict[str, Any]]:
        self.storage.get_job(job_id)
        queue: asyncio.Queue[dict[str, Any]] = asyncio.Queue(maxsize=SUBSCRIBER_QUEUE_MAXSIZE)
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
        config = job["config"] or {}
        job_translator = str((config.get("translator") or {}).get("translator") or "").strip().lower()
        track_antigravity_quota = (
            job_translator == "antigravity"
            and job["projectId"] is not None
            and job["projectId"] != LAB_PROJECT_ID
        )
        before_quota_task: asyncio.Task[Any] | None = None
        try:
            if runtime.waiting_turn:
                await self._emit(job_id, None, "queued", None, None)
                await runtime.turn.wait()
                # Pages, order or credential may have changed in the meantime.
                job = self.get(job_id)
            await runtime.resume_gate.wait()
            # Deliberately no job-wide resource lock: the process-level stage
            # engine owns GPU/network arbitration and permits jobs beside the
            # queue (single pages, lab trials) to feed its bounded queues.
            if runtime.cancellation.is_set():
                raise asyncio.CancelledError
            runtime.mark_started()
            if track_antigravity_quota:
                runtime.track_antigravity_quota = True
                runtime.quota_model = str((config.get("translator") or {}).get("model") or "").strip() or None

                async def _capture_before_quota() -> Any:
                    snap = await self._fetch_antigravity_quota(force=True)
                    runtime.before_quota = snap
                    return snap

                before_quota_task = asyncio.create_task(
                    _capture_before_quota(),
                    name=f"job-quota-before:{job_id}",
                )
                self._quota_tasks.add(before_quota_task)
                before_quota_task.add_done_callback(self._quota_tasks.discard)
            if self.get(job_id)["state"] in {"queued", "running"}:
                self.storage.update_job_state(job_id, "running")
            if job["projectId"]:
                self._try_update_project_status(job["projectId"], "translating")
            await self._emit(job_id, None, "running", 0.0, None)
            # A job taken up from an earlier session has pages behind it already.
            pages = [page for page in job["pages"] if page["state"] in {"queued", "running"}]
            session = await self.pipeline.open_session(config) if hasattr(self.pipeline, "open_session") else None
            # No page keeps a place from first step to last: each stage limits
            # itself, and the entrance lets a page in while there is memory for
            # it (in_flight only bounds the queues).
            policy = PipelinePolicy.from_payload(config)
            completion_lock = asyncio.Lock()
            completed = sum(page["state"] == "completed" for page in job["pages"])
            # Each running page's step and when it began, so a page that sits in
            # one step (a translation request nobody answers, say) shows in the log.
            active_steps: dict[str, tuple[int, str, float]] = {}
            positions = {ref["pageId"]: index + 1 for index, ref in enumerate(job["pages"])}

            async def watch_slow_steps() -> None:
                told: dict[tuple[str, str, float], float] = {}
                while True:
                    await asyncio.sleep(SLOW_STEP_CHECK_SECONDS)
                    if not runtime.resume_gate.is_set():
                        continue
                    now = time.time()
                    for page_id, (position, phase, since) in list(active_steps.items()):
                        waited = now - since
                        key = (page_id, phase, since)
                        if waited >= SLOW_STEP_SECONDS and now - told.get(key, 0) >= 60:
                            told[key] = now
                            logging.getLogger(__name__).warning(slow_step_message(position, phase, waited))

            async def process_page(page_ref: dict[str, Any]) -> None:
                nonlocal completed
                page_id = page_ref["pageId"]
                cost = await asyncio.to_thread(self._page_cost, page_id)
                settled = False

                def page_settled() -> None:
                    nonlocal settled
                    if not settled:
                        settled = True
                        self.admission.settled(cost)

                await self.admission.acquire(cost, policy.in_flight, share_for(policy.vram_profile))
                try:
                    await runtime.wait_if_paused()
                    if runtime.cancellation.is_set():
                        raise asyncio.CancelledError
                    async with self._page_guard(page_id):
                        await runtime.wait_if_paused()
                        if runtime.cancellation.is_set():
                            raise asyncio.CancelledError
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
                        stage_usage: dict[str, Any] | None = None

                        async def progress(
                            phase: str,
                            amount: float | None,
                            metadata: dict[str, Any] | None = None,
                            *,
                            _page_id: str = page_id,
                        ) -> None:
                            nonlocal phase_start, current_phase_name, stage_usage
                            if phase == "_stage_timing":
                                for name, duration in (metadata or {}).get("executionBreakdown", {}).items():
                                    execution_breakdown[name] = execution_breakdown.get(name, 0) + int(duration)
                                for name, duration in (metadata or {}).get("queueBreakdown", {}).items():
                                    queue_breakdown[name] = queue_breakdown.get(name, 0) + int(duration)
                                incoming_usage = (metadata or {}).get("usage")
                                if isinstance(incoming_usage, dict):
                                    stage_usage = incoming_usage
                                return
                            now = time.time()
                            residency_breakdown[current_phase_name] = residency_breakdown.get(current_phase_name, 0) + max(1, int((now - phase_start) * 1000))
                            current_phase_name, phase_start = phase, now
                            if phase not in ("decode", "preprocessing"):
                                page_settled()  # decoded: its memory is the engine's own now
                            active_steps[_page_id] = (positions.get(_page_id, 0), phase, now)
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
                            source_path = self.storage.read_page_file(page_id, "original")
                            source = await asyncio.to_thread(source_path.read_bytes)
                            executor = session if session is not None else self.pipeline
                            output = await executor.translate(source, JobConfig(config, job["credentialHandle"]), credential, progress, runtime.cancellation, runtime.resume_gate)
                            if not isinstance(output, PageOutput):
                                output = PageOutput(output)
                            now = time.time()
                            residency_breakdown[current_phase_name] = residency_breakdown.get(current_phase_name, 0) + max(1, int((now - phase_start) * 1000))
                            duration_ms = max(1, int((now - page_start) * 1000))
                            finished_ts = now_ms()
                            page_usage = output.usage if isinstance(output.usage, dict) else stage_usage
                            cfg_t = config.get("translator") if isinstance(config.get("translator"), dict) else {}
                            last_translator = (
                                str((page_usage or {}).get("translator") or cfg_t.get("translator") or "").strip() or None
                            )
                            last_model = (
                                str((page_usage or {}).get("model") or cfg_t.get("model") or "").strip() or None
                            )
                            await asyncio.to_thread(self.storage.save_page_result, page_id, output.result)
                            await asyncio.to_thread(self._store_regions, page_id, output)
                            # Legacy callers receive an execution-only phase
                            # breakdown; elapsed duration remains end-to-end.
                            phase_breakdown = execution_breakdown or residency_breakdown
                            self.storage.update_job_page(
                                job_id,
                                page_id,
                                "completed",
                                duration_ms=duration_ms,
                                phase_breakdown=phase_breakdown,
                                usage=page_usage,
                                finished_at=finished_ts,
                            )
                            self.storage.update_page_state(
                                page_id,
                                "finished",
                                "finished",
                                duration_ms=duration_ms,
                                phase_breakdown=phase_breakdown,
                                last_translator=last_translator,
                                last_model=last_model,
                                last_job_id=job_id,
                                last_usage=page_usage,
                            )
                            async with completion_lock:
                                completed += 1
                                ratio = completed / len(job["pages"])
                            extra_payload: dict[str, Any] = {
                                "durationMs": duration_ms,
                                "phaseBreakdown": phase_breakdown,
                                "queueBreakdown": queue_breakdown,
                                "residencyBreakdown": residency_breakdown,
                            }
                            if page_usage is not None:
                                extra_payload["usage"] = page_usage
                            if last_translator:
                                extra_payload["lastTranslator"] = last_translator
                            if last_model:
                                extra_payload["lastModel"] = last_model
                            await self._emit(job_id, page_id, "completed", ratio, None, extra=extra_payload)
                        except asyncio.CancelledError:
                            raise
                        except Exception as error:
                            duration_ms = max(1, int((time.time() - page_start) * 1000))
                            finished_ts = now_ms()
                            message = self.vault.diagnostic(error)
                            fail_phases = execution_breakdown or residency_breakdown or None
                            self.storage.update_page_state(page_id, "error", error=message, duration_ms=duration_ms)
                            self.storage.update_job_page(
                                job_id,
                                page_id,
                                "failed",
                                message,
                                duration_ms=duration_ms,
                                phase_breakdown=fail_phases,
                                usage=stage_usage,
                                finished_at=finished_ts,
                            )
                            fail_extra: dict[str, Any] = {"durationMs": duration_ms}
                            if stage_usage is not None:
                                fail_extra["usage"] = stage_usage
                            await self._emit(job_id, page_id, "failed", None, message, extra=fail_extra)
                        finally:
                            active_steps.pop(page_id, None)
                            runtime.leave_page()
                finally:
                    await self.admission.release(cost, settled=settled)

            tasks = [asyncio.create_task(process_page(page_ref)) for page_ref in pages]
            watcher = asyncio.create_task(watch_slow_steps())
            try:
                await asyncio.gather(*tasks)
            except asyncio.CancelledError:
                for task in tasks:
                    task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
                raise
            finally:
                watcher.cancel()
                if session is not None:
                    await session.close()
            final = "failed" if any(page["state"] == "failed" for page in self.get(job_id)["pages"]) else "completed"
            pending_quota = None
            if track_antigravity_quota:
                from manga_translator.translators.antigravity_runtime import quota_group_for_model
                cfg_model = str((config.get("translator") or {}).get("model") or "").strip() or None
                pending_quota = {
                    "provider": "antigravity",
                    "groupId": quota_group_for_model(cfg_model),
                    "groupName": "Claude and GPT models" if quota_group_for_model(cfg_model) == "claude_gpt" else "Gemini Models",
                    "pending": True,
                }
            summary = self.storage.finalize_job(
                job_id,
                final,
                active_duration_ms=runtime.active_duration_ms(),
                quota=pending_quota,
            )
            if track_antigravity_quota:
                resolved_model = (summary or {}).get("model")
                self._schedule_quota_delta(job_id, before_quota_task, resolved_model)
            if job["projectId"] and not self._has_other_active_project_job(job["projectId"], job_id):
                self._try_update_project_status(job["projectId"], "error" if final == "failed" else "completed")
            await self._emit(job_id, None, final, 1.0, None, extra={"summary": summary})
        except asyncio.CancelledError:
            if before_quota_task is not None and not before_quota_task.done():
                before_quota_task.cancel()
            if runtime.requeue:
                self.storage.requeue_job(job_id, runtime.active_duration_ms())
                if job["projectId"]:
                    self._try_update_project_status(job["projectId"], "idle")
                raise
            self.storage.cancel_unfinished_job_pages(job_id)
            summary = self.storage.finalize_job(job_id, "canceled", active_duration_ms=runtime.active_duration_ms())
            if job["projectId"] and not self._has_other_active_project_job(job["projectId"], job_id):
                self._try_update_project_status(job["projectId"], "idle")
            await self._emit(job_id, None, "canceled", None, None, extra={"summary": summary})
            raise
        except Exception as error:
            if before_quota_task is not None and not before_quota_task.done():
                before_quota_task.cancel()
            message = self.vault.diagnostic(error)
            summary = self.storage.finalize_job(job_id, "failed", error=message, active_duration_ms=runtime.active_duration_ms())
            if job["projectId"] and not self._has_other_active_project_job(job["projectId"], job_id):
                self._try_update_project_status(job["projectId"], "error")
            await self._emit(job_id, None, "failed", None, message, extra={"summary": summary})
        finally:
            if self._runtimes.get(job_id) is runtime:
                self._leave_line(job_id)
                self._runtimes.pop(job_id, None)
            if all(other.waiting_turn for other in self._runtimes.values()):
                # Nothing else is running: give back the GPU cache the job left,
                # so the next job (or the rest of the machine) starts with it free.
                release = getattr(self.pipeline, "release_memory", None)
                if release is not None:
                    task = asyncio.create_task(release(reason="任务结束"))
                    task.add_done_callback(_log_release_failure)

    def _page_cost(self, page_id: str) -> int:
        try:
            return page_cost(self.storage.read_page_file(page_id, "original"))
        except Exception:
            return UNKNOWN_PAGE_COST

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
            try:
                queue.put_nowait(event)
            except asyncio.QueueFull:
                # Stalled subscriber: drop the oldest queued item so terminal
                # events can still land and clients can replay via Last-Event-ID.
                with contextlib.suppress(asyncio.QueueEmpty):
                    queue.get_nowait()
                with contextlib.suppress(asyncio.QueueFull):
                    queue.put_nowait(event)
