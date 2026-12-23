from __future__ import annotations

import asyncio
import tempfile
import unittest
from pathlib import Path

from server.credentials import CredentialVault
from server.jobs import JobManager
from server.storage import Storage
from test.test_storage import seed


class FakePipeline:
    def __init__(self) -> None:
        self.started = asyncio.Event()
        self.release = asyncio.Event()
        self.release.set()

    async def model_status(self, **_selection):
        return {"models": []}

    async def download_model(self, component, key):
        yield {"type": "done", "status": {"component": component, "key": key, "downloaded": True}}

    async def translate(self, source, config, credential, progress, cancellation, resume_gate):
        self.started.set()
        await progress("detection", 0.25)
        await self.release.wait()
        await resume_gate.wait()
        if cancellation.is_set():
            raise asyncio.CancelledError
        return b"translated"


class JobTests(unittest.IsolatedAsyncioTestCase):
    async def test_credentials_never_enter_page_failure_or_event_text(self) -> None:
        secret = "private-provider-value"
        handle = self.manager.vault.provision("deepseek", secret)

        async def fail(*args):
            raise RuntimeError(f"HTTP 401: {secret} {handle}")

        self.pipeline.translate = fail
        job = self.manager.submit("p1", ["pg1"], {"translator": {"translator": "deepseek"}}, handle)
        await self.manager._runtimes[job["id"]].task
        for record in (self.manager.get(job["id"])["pages"], self.storage.list_events(job["id"])):
            self.assertIn("HTTP 401", str(record))
            self.assertNotIn(secret, str(record))
            self.assertNotIn(handle, str(record))

    async def asyncSetUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.storage = Storage(Path(self.temporary.name))
        seed(self.storage)
        self.pipeline = FakePipeline()
        self.manager = JobManager(self.storage, CredentialVault(), self.pipeline)
        # The fake pipeline parks on the gate directly instead of going through
        # the job's progress callback, so it never registers as quiesced.
        self.manager.pause_quiesce_seconds = 0.05

    async def asyncTearDown(self) -> None:
        for runtime in self.manager._runtimes.values():
            if runtime.task and not runtime.task.done():
                runtime.task.cancel()
        await asyncio.sleep(0)
        self.storage.close()
        self.temporary.cleanup()

    async def test_job_owns_task_and_persists_ordered_events(self) -> None:
        job = self.manager.submit("p1", ["pg1"], {}, None)
        runtime = self.manager._runtimes[job["id"]]
        self.assertIsInstance(runtime.task, asyncio.Task)
        await runtime.task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        events = self.storage.list_events(job["id"])
        self.assertEqual([event["seq"] for event in events], list(range(1, len(events) + 1)))
        self.assertEqual(self.storage.read_page_file("pg1", "result").read_bytes(), b"translated")

    async def test_a_page_stuck_in_one_step_is_logged(self) -> None:
        from unittest.mock import patch

        self.pipeline.release.clear()
        with patch("server.jobs.SLOW_STEP_SECONDS", 0.05), patch("server.jobs.SLOW_STEP_CHECK_SECONDS", 0.02):
            with self.assertLogs("server.jobs", level="WARNING") as logs:
                job = self.manager.submit("p1", ["pg1"], {}, None)
                await self.pipeline.started.wait()
                await asyncio.sleep(0.2)
                self.pipeline.release.set()
                await self.manager._runtimes[job["id"]].task
        self.assertTrue(any("第 1 页在「文本检测」这一步已经" in line for line in logs.output), logs.output)

    async def test_memory_is_released_once_no_job_is_running(self) -> None:
        released: list[str] = []

        async def release_memory(*, models: bool = False, reason: str = "") -> dict:
            released.append(reason)
            return {}

        self.pipeline.release_memory = release_memory
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager._runtimes[job["id"]].task
        await asyncio.sleep(0)
        self.assertEqual(released, ["任务结束"])

    async def test_cancel_stops_one_job_without_blocking_the_next(self) -> None:
        self.pipeline.release.clear()
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.pipeline.started.wait()
        canceled = await self.manager.cancel(job["id"])
        self.assertEqual(canceled["state"], "canceled")

        self.pipeline.release.set()
        next_job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager._runtimes[next_job["id"]].task
        self.assertEqual(self.manager.get(next_job["id"])["state"], "completed")

    async def test_pause_and_resume_control_the_same_runtime(self) -> None:
        self.pipeline.release.clear()
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.pipeline.started.wait()
        task = self.manager._runtimes[job["id"]].task
        await self.manager.pause(job["id"])
        self.assertEqual(self.manager.get(job["id"])["state"], "paused")
        await self.manager.resume(job["id"])
        self.pipeline.release.set()
        await task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")

    async def test_a_second_job_can_pause_while_another_job_is_running(self) -> None:
        self.pipeline.release.clear()
        first = self.manager.submit("p1", ["pg1"], {}, None)
        await self.pipeline.started.wait()
        second = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager.pause(second["id"])
        await asyncio.sleep(0)
        self.assertEqual(self.manager.get(second["id"])["state"], "paused")

        await self.manager.cancel(first["id"])
        await asyncio.sleep(0)
        self.assertEqual(self.manager.get(second["id"])["state"], "paused")
        await self.manager.resume(second["id"])
        self.pipeline.release.set()
        await self.manager._runtimes[second["id"]].task
        self.assertEqual(self.manager.get(second["id"])["state"], "completed")

    async def test_concurrent_multi_page_execution(self) -> None:
        self.storage.save_page(
            {"id": "pg2", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"orig2",
            None,
        )
        self.storage.save_page(
            {"id": "pg3", "projectId": "p1", "volumeId": "v1", "name": "3.png", "pageIndex": 2, "globalOrder": 2},
            b"orig3",
            None,
        )
        active_pages: set[str] = set()
        max_active = 0
        active_lock = asyncio.Lock()

        async def tracking_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal max_active
            page_src = source.decode()
            async with active_lock:
                active_pages.add(page_src)
                if len(active_pages) > max_active:
                    max_active = len(active_pages)
            await asyncio.sleep(0.04)
            await progress("detection", 0.5)
            await resume_gate.wait()
            if cancellation.is_set():
                raise asyncio.CancelledError
            async with active_lock:
                active_pages.remove(page_src)
            return b"translated-" + source

        self.pipeline.translate = tracking_translate

        job = self.manager.submit("p1", ["pg1", "pg2", "pg3"], {"concurrency": 2}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(max_active, 3)
        self.assertEqual(self.storage.read_page_file("pg1", "result").read_bytes(), b"translated-original")
        self.assertEqual(self.storage.read_page_file("pg2", "result").read_bytes(), b"translated-orig2")
        self.assertEqual(self.storage.read_page_file("pg3", "result").read_bytes(), b"translated-orig3")

    async def test_pages_are_let_in_by_memory_not_by_translation_concurrency(self) -> None:
        for page_id, payload, page_index in (("pg2", b"orig2", 1), ("pg3", b"orig3", 2), ("pg4", b"orig4", 3), ("pg5", b"orig5", 4)):
            self.storage.save_page(
                {"id": page_id, "projectId": "p1", "volumeId": "v1", "name": f"{page_index}.png", "pageIndex": page_index, "globalOrder": page_index},
                payload,
                None,
            )
        active_pages: set[str] = set()
        max_active = 0
        active_lock = asyncio.Lock()

        async def tracking_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal max_active
            async with active_lock:
                active_pages.add(source.decode())
                max_active = max(max_active, len(active_pages))
            await asyncio.sleep(0.04)
            async with active_lock:
                active_pages.remove(source.decode())
            return b"translated-" + source

        self.pipeline.translate = tracking_translate
        job = self.manager.submit("p1", ["pg1", "pg2", "pg3", "pg4", "pg5"], {"concurrency": 2}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(max_active, 5)

    async def test_pages_wait_at_the_entrance_while_memory_is_short(self) -> None:
        from server.admission import AdmissionGate

        for page_id, payload, page_index in (("pg2", b"orig2", 1), ("pg3", b"orig3", 2)):
            self.storage.save_page(
                {"id": page_id, "projectId": "p1", "volumeId": "v1", "name": f"{page_index}.png", "pageIndex": page_index, "globalOrder": page_index},
                payload,
                None,
            )
        self.manager.admission = AdmissionGate(room=lambda _share: 0, recheck=0.01)
        active = 0
        max_active = 0

        async def tracking_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal active, max_active
            active += 1
            max_active = max(max_active, active)
            await asyncio.sleep(0.03)
            active -= 1
            return b"translated-" + source

        self.pipeline.translate = tracking_translate
        job = self.manager.submit("p1", ["pg1", "pg2", "pg3"], {"concurrency": 8}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(max_active, 1)  # no room: one page at a time, never stuck

    async def test_low_vram_profile_forces_serial_execution(self) -> None:
        self.storage.save_page(
            {"id": "pg2", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"orig2",
            None,
        )
        active_pages: set[str] = set()
        max_active = 0
        active_lock = asyncio.Lock()

        async def tracking_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal max_active
            page_src = source.decode()
            async with active_lock:
                active_pages.add(page_src)
                if len(active_pages) > max_active:
                    max_active = len(active_pages)
            await asyncio.sleep(0.04)
            await resume_gate.wait()
            if cancellation.is_set():
                raise asyncio.CancelledError
            async with active_lock:
                active_pages.remove(page_src)
            return b"translated-" + source

        self.pipeline.translate = tracking_translate

        job = self.manager.submit("p1", ["pg1", "pg2"], {"concurrency": 4, "vram_profile": "low"}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(max_active, 1)

    async def test_benchmark_prefetch_window_is_bounded_and_opt_in(self) -> None:
        for page_id, payload, page_index in (("pg2", b"orig2", 1), ("pg3", b"orig3", 2)):
            self.storage.save_page(
                {"id": page_id, "projectId": "p1", "volumeId": "v1", "name": f"{page_index}.png", "pageIndex": page_index, "globalOrder": page_index},
                payload,
                None,
            )
        active_pages: set[str] = set()
        max_active = 0
        active_lock = asyncio.Lock()

        async def tracking_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal max_active
            async with active_lock:
                active_pages.add(source.decode())
                max_active = max(max_active, len(active_pages))
            await asyncio.sleep(0.04)
            async with active_lock:
                active_pages.remove(source.decode())
            return b"translated-" + source

        self.pipeline.translate = tracking_translate
        job = self.manager.submit(
            "p1",
            ["pg1", "pg2", "pg3"],
            {"concurrency": 2, "prefetch_concurrency": 3},
            None,
        )
        await self.manager._runtimes[job["id"]].task

        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(max_active, 3)

    async def test_concurrent_page_failure_does_not_halt_other_pages(self) -> None:
        self.storage.save_page(
            {"id": "pg2", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"fail-page",
            None,
        )
        self.storage.save_page(
            {"id": "pg3", "projectId": "p1", "volumeId": "v1", "name": "3.png", "pageIndex": 2, "globalOrder": 2},
            b"orig3",
            None,
        )

        async def sometimes_failing_translate(source, config, credential, progress, cancellation, resume_gate):
            if source == b"fail-page":
                raise RuntimeError("simulated page failure")
            await asyncio.sleep(0.02)
            return b"translated-" + source

        self.pipeline.translate = sometimes_failing_translate

        job = self.manager.submit("p1", ["pg1", "pg2", "pg3"], {"concurrency": 2}, None)
        await self.manager._runtimes[job["id"]].task
        finished_job = self.manager.get(job["id"])
        self.assertEqual(finished_job["state"], "failed")
        page_states = {p["pageId"]: p["state"] for p in finished_job["pages"]}
        self.assertEqual(page_states["pg1"], "completed")
        self.assertEqual(page_states["pg2"], "failed")
        self.assertEqual(page_states["pg3"], "completed")

    async def test_completed_event_extras_survive_replay(self) -> None:
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager._runtimes[job["id"]].task
        completed = [
            event for event in self.storage.list_events(job["id"])
            if event["phase"] == "completed" and event["pageId"] == "pg1"
        ]
        self.assertEqual(len(completed), 1)
        self.assertGreater(completed[0]["durationMs"], 0)
        self.assertIn("detection", completed[0]["phaseBreakdown"])

    async def test_replayed_events_keep_when_they_happened(self) -> None:
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager._runtimes[job["id"]].task
        times = [event["at"] for event in self.storage.list_events(job["id"])]
        self.assertTrue(times)
        self.assertEqual(times, sorted(times))  # in order, ms since the epoch
        self.assertGreater(times[0], 1_600_000_000_000)

    async def test_null_project_job_rejects_pages_outside_the_lab(self) -> None:
        with self.assertRaises(ValueError):
            self.manager.submit(None, ["pg1"], {}, None)

    async def test_null_project_job_accepts_lab_pages(self) -> None:
        page = self.storage.save_page({"id": "lab-pg", "name": "lab.png"}, b"original")
        job = self.manager.submit(None, [page["id"]], {}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")
        self.assertEqual(page["projectId"], "__lab__")

    async def test_unusable_credential_fails_the_page_instead_of_stalling_it(self) -> None:
        # Regression for the tuning lab: a saved key profile id was sent where
        # the engine expects a credential handle. Resolving happens inside the
        # page's own try, so the page must end up failed with the reason rather
        # than stuck in "running" while the job dies.
        job = self.manager.submit("p1", ["pg1"], {"translator": {"translator": "deepseek"}}, "deepseek-1732000000000")
        await self.manager._runtimes[job["id"]].task
        finished = self.manager.get(job["id"])
        self.assertEqual(finished["state"], "failed")
        self.assertEqual(finished["pages"][0]["state"], "failed")
        self.assertIn("credential handle", finished["pages"][0]["error"] or "")

    async def test_credential_for_another_provider_fails_the_page_with_a_named_reason(self) -> None:
        handle = self.manager.vault.provision("deepseek", "sk-secret")
        job = self.manager.submit("p1", ["pg1"], {"translator": {"translator": "gemini"}}, handle)
        await self.manager._runtimes[job["id"]].task
        finished = self.manager.get(job["id"])
        self.assertEqual(finished["state"], "failed")
        self.assertEqual(finished["pages"][0]["state"], "failed")
        self.assertIn("deepseek", finished["pages"][0]["error"] or "")
        self.assertIn("gemini", finished["pages"][0]["error"] or "")


    async def test_pause_returns_once_in_flight_pages_have_parked(self) -> None:
        entered = asyncio.Event()

        async def parking_translate(source, config, credential, progress, cancellation, resume_gate):
            for _ in range(400):
                await progress("ocr", None)
                entered.set()
                if cancellation.is_set():
                    raise asyncio.CancelledError
                await asyncio.sleep(0.005)
            return b"translated"

        self.pipeline.translate = parking_translate
        self.manager.pause_quiesce_seconds = 5.0
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await entered.wait()

        started = asyncio.get_running_loop().time()
        paused = await self.manager.pause(job["id"])
        elapsed = asyncio.get_running_loop().time() - started

        self.assertEqual(paused["state"], "paused")
        self.assertLess(elapsed, 1.0)
        self.assertEqual(self.manager._runtimes[job["id"]].parked_pages, 1)
        await self.manager.cancel(job["id"])

    async def test_pause_is_bounded_when_a_page_cannot_park(self) -> None:
        entered = asyncio.Event()

        async def stuck_translate(source, config, credential, progress, cancellation, resume_gate):
            entered.set()
            await asyncio.sleep(30)
            return b"translated"

        self.pipeline.translate = stuck_translate
        self.manager.pause_quiesce_seconds = 0.05
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await entered.wait()

        started = asyncio.get_running_loop().time()
        paused = await self.manager.pause(job["id"])
        elapsed = asyncio.get_running_loop().time() - started

        self.assertEqual(paused["state"], "paused")
        self.assertLess(elapsed, 1.0)
        self.assertGreaterEqual(elapsed, 0.03)
        await self.manager.cancel(job["id"])

    async def test_pause_does_not_overwrite_completed_terminal_state(self) -> None:
        entered = asyncio.Event()
        finish = asyncio.Event()

        async def finishing_translate(source, config, credential, progress, cancellation, resume_gate):
            entered.set()
            await finish.wait()
            return b"translated"

        self.pipeline.translate = finishing_translate
        self.manager.pause_quiesce_seconds = 1.0
        job = self.manager.submit("p1", ["pg1"], {}, None)
        task = self.manager._runtimes[job["id"]].task
        await entered.wait()

        pause_task = asyncio.create_task(self.manager.pause(job["id"]))
        await asyncio.sleep(0.02)
        finish.set()
        paused_result = await pause_task
        await task
        self.assertEqual(paused_result["state"], "completed")
        self.assertEqual(self.manager.get(job["id"])["state"], "completed")

    async def test_completed_job_cleans_up_runtime_and_cancel_stays_idempotent(self) -> None:
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.manager._runtimes[job["id"]].task
        self.assertNotIn(job["id"], self.manager._runtimes)
        canceled = await self.manager.cancel(job["id"])
        self.assertEqual(canceled["state"], "completed")

    def add_volumes(self, count: int) -> list[str]:
        """More one-page volumes in p1; returns their page ids."""
        pages = []
        for n in range(2, count + 2):
            self.storage.upsert_volume({"id": f"v{n}", "projectId": "p1", "name": f"Volume {n}", "order": n})
            self.storage.save_page(
                {"id": f"pg{n}", "projectId": "p1", "volumeId": f"v{n}", "name": "1.png", "pageIndex": 0, "globalOrder": n},
                b"original",
            )
            pages.append(f"pg{n}")
        return pages

    def states(self, *jobs: dict) -> list[str]:
        return [self.manager.get(job["id"])["state"] for job in jobs]

    async def test_volumes_of_one_work_are_translated_in_the_order_they_were_queued(self) -> None:
        pages = ["pg1", *self.add_volumes(2)]
        self.pipeline.release.clear()
        jobs = [self.manager.submit("p1", [page], {}, None, kind="batch") for page in pages]
        tasks = [self.manager._runtimes[job["id"]].task for job in jobs]
        await self.pipeline.started.wait()
        await asyncio.sleep(0.02)
        self.assertEqual(self.states(*jobs), ["running", "queued", "queued"])
        self.assertEqual([event["phase"] for event in self.storage.list_events(jobs[1]["id"])], ["queued"])
        self.assertEqual(self.manager._runtimes[jobs[1]["id"]].active_duration_ms(), 0)

        self.pipeline.release.set()
        await asyncio.gather(*tasks)
        self.assertEqual(self.states(*jobs), ["completed"] * 3)
        finished = [self.manager.get(job["id"])["finishedAt"] for job in jobs]
        self.assertEqual(finished, sorted(finished))
        self.assertEqual(self.storage.get_project("p1")["status"], "completed")

    async def test_the_queue_moves_on_after_a_job_is_canceled_or_fails(self) -> None:
        pages = ["pg1", *self.add_volumes(3)]
        self.pipeline.release.clear()
        original = self.pipeline.translate

        async def fail_when_asked(source, config, *rest):
            if config.payload.get("fail"):
                raise RuntimeError("no")
            return await original(source, config, *rest)

        self.pipeline.translate = fail_when_asked
        jobs = [self.manager.submit("p1", [page], {"fail": n == 2}, None, kind="batch") for n, page in enumerate(pages)]
        last = self.manager._runtimes[jobs[3]["id"]].task
        await self.pipeline.started.wait()
        # One taken out of the queue never runs, and leaves the running one alone.
        await self.manager.cancel(jobs[1]["id"])
        self.assertEqual(self.states(*jobs), ["running", "canceled", "queued", "queued"])
        self.pipeline.release.set()
        await self.manager.cancel(jobs[0]["id"])
        await last
        self.assertEqual(self.states(*jobs), ["canceled", "canceled", "failed", "completed"])

    async def test_a_single_page_and_another_work_do_not_queue(self) -> None:
        (other,) = self.add_volumes(1)
        self.storage.upsert_project({"id": "p2", "title": "Other", "sourceKind": "folder", "outputFormat": "cbz"})
        self.storage.upsert_volume({"id": "w1", "projectId": "p2", "name": "Volume", "order": 0})
        self.storage.save_page(
            {"id": "x1", "projectId": "p2", "volumeId": "w1", "name": "1.png", "pageIndex": 0, "globalOrder": 0}, b"original"
        )
        self.pipeline.release.clear()
        first = self.manager.submit("p1", ["pg1"], {}, None, kind="batch")
        single = self.manager.submit("p1", [other], {}, None, kind="single")
        elsewhere = self.manager.submit("p2", ["x1"], {}, None, kind="batch")
        await asyncio.sleep(0.05)
        self.assertEqual(self.states(first, single, elsewhere), ["running"] * 3)
        tasks = [self.manager._runtimes[job["id"]].task for job in (first, single, elsewhere)]
        self.pipeline.release.set()
        await asyncio.gather(*tasks)

    async def test_a_paused_job_keeps_its_place_and_a_queued_one_can_be_paused(self) -> None:
        (other,) = self.add_volumes(1)
        self.pipeline.release.clear()
        first = self.manager.submit("p1", ["pg1"], {}, None, kind="batch")
        second = self.manager.submit("p1", [other], {}, None, kind="batch")
        await self.pipeline.started.wait()
        await self.manager.pause(first["id"])
        await asyncio.sleep(0.02)
        self.assertEqual(self.states(first, second), ["paused", "queued"])
        await self.manager.pause(second["id"])
        await self.manager.resume(second["id"])
        self.assertEqual(self.states(first, second), ["paused", "queued"])
        task = self.manager._runtimes[second["id"]].task
        await self.manager.resume(first["id"])
        self.pipeline.release.set()
        await task
        self.assertEqual(self.states(first, second), ["completed", "completed"])

    async def test_deleting_a_work_starts_none_of_its_queued_jobs(self) -> None:
        pages = ["pg1", *self.add_volumes(2)]
        self.pipeline.release.clear()
        jobs = [self.manager.submit("p1", [page], {}, None, kind="batch") for page in pages]
        await self.pipeline.started.wait()
        await self.manager.cancel_project_jobs("p1")
        self.assertEqual(self.states(*jobs), ["canceled"] * 3)
        for job in jobs[1:]:
            self.assertNotIn("running", [event["phase"] for event in self.storage.list_events(job["id"])])

    async def test_concurrent_jobs_targeting_same_page_do_not_overlap(self) -> None:
        in_page = 0
        max_in_page = 0

        async def slow_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal in_page, max_in_page
            in_page += 1
            max_in_page = max(max_in_page, in_page)
            await asyncio.sleep(0.03)
            in_page -= 1
            return b"translated"

        self.pipeline.translate = slow_translate
        first = self.manager.submit("p1", ["pg1"], {}, None)
        # "single" does not queue behind the first job, so only the page lock keeps them apart.
        second = self.manager.submit("p1", ["pg1"], {}, None, kind="single")
        await asyncio.gather(
            self.manager._runtimes[first["id"]].task,
            self.manager._runtimes[second["id"]].task,
        )
        self.assertEqual(max_in_page, 1)
        self.assertEqual(self.manager.get(first["id"])["state"], "completed")
        self.assertEqual(self.manager.get(second["id"])["state"], "completed")

    async def test_cancel_unwinds_inflight_pages_and_preserves_existing_finished_result(self) -> None:
        # pg1 already has a saved translated result; pg2 has never been translated.
        self.storage.save_page_result("pg1", b"previous-good-result")
        self.storage.save_page(
            {"id": "pg2", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"orig2",
            None,
        )
        entered = asyncio.Event()

        async def blocking_translate(source, config, credential, progress, cancellation, resume_gate):
            await progress("inpainting", 0.5)
            entered.set()
            await asyncio.sleep(30)
            return b"never"

        self.pipeline.translate = blocking_translate
        job = self.manager.submit("p1", ["pg1", "pg2"], {"concurrency": 2}, None)
        await asyncio.wait_for(entered.wait(), timeout=2.0)
        canceled = await self.manager.cancel(job["id"])

        self.assertEqual(canceled["state"], "canceled")
        self.assertTrue(all(p["state"] == "canceled" for p in canceled["pages"]), canceled["pages"])
        # pg1 kept its previous valid result and remains 'finished' for export; pg2 is cleanly reset.
        self.assertEqual(self.storage.get_page("pg1")["status"], "finished")
        self.assertIsNone(self.storage.get_page("pg2")["status"])

    async def test_pause_quiescence_not_satisfied_by_pre_admission_waiting_pages(self) -> None:
        self.manager.pause_quiesce_seconds = 1.0
        self.storage.save_page(
            {"id": "pg2", "projectId": "p1", "volumeId": "v1", "name": "2.png", "pageIndex": 1, "globalOrder": 1},
            b"orig2",
            None,
        )
        self.storage.save_page(
            {"id": "pg3", "projectId": "p1", "volumeId": "v1", "name": "3.png", "pageIndex": 2, "globalOrder": 2},
            b"orig3",
            None,
        )
        p1_started = asyncio.Event()
        p2_finished = asyncio.Event()
        release_p1 = asyncio.Event()
        p1_done_stage = False

        async def staggered_translate(source, config, credential, progress, cancellation, resume_gate):
            nonlocal p1_done_stage
            if source == b"original":
                p1_started.set()
                await release_p1.wait()
                p1_done_stage = True
                await progress("translation", 0.5)
                return b"done1"
            await p1_started.wait()
            p2_finished.set()
            return b"done-fast"

        self.pipeline.translate = staggered_translate
        # in_flight=2 with 3 pages: pg1 & pg2 enter, pg3 waits on page_slots.
        job = self.manager.submit("p1", ["pg1", "pg2", "pg3"], {"concurrency": 2, "prefetch_concurrency": 2}, None)
        await asyncio.wait_for(p1_started.wait(), timeout=2.0)
        await asyncio.wait_for(p2_finished.wait(), timeout=2.0)
        pause_task = asyncio.create_task(self.manager.pause(job["id"]))
        await asyncio.sleep(0.08)
        # pg3 woke into wait_if_paused() when pg2 exited, but pg1 is still active -> pause must NOT finish yet!
        self.assertFalse(pause_task.done())
        release_p1.set()
        paused = await asyncio.wait_for(pause_task, timeout=2.0)
        self.assertTrue(p1_done_stage)
        self.assertEqual(paused["state"], "paused")
        await self.manager.cancel(job["id"])


if __name__ == "__main__":
    unittest.main()
