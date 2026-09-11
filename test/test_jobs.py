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

    async def translate(self, source, config, credential, progress, cancellation, resume_gate):
        self.started.set()
        await progress("detection", 0.25)
        await self.release.wait()
        await resume_gate.wait()
        if cancellation.is_set():
            raise asyncio.CancelledError
        return b"translated"


class JobTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.storage = Storage(Path(self.temporary.name))
        seed(self.storage)
        self.pipeline = FakePipeline()
        self.manager = JobManager(self.storage, CredentialVault(), self.pipeline)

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

    async def test_cancel_waits_until_resource_lock_is_released(self) -> None:
        self.pipeline.release.clear()
        job = self.manager.submit("p1", ["pg1"], {}, None)
        await self.pipeline.started.wait()
        self.assertTrue(self.manager.resource_lock.locked())
        canceled = await self.manager.cancel(job["id"])
        self.assertEqual(canceled["state"], "canceled")
        self.assertFalse(self.manager.resource_lock.locked())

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

    async def test_a_queued_job_can_pause_before_acquiring_the_lock(self) -> None:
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


if __name__ == "__main__":
    unittest.main()
