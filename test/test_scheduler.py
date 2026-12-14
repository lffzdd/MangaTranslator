from __future__ import annotations

import asyncio
import time
import unittest

from server.pipeline import PipelinePolicy
from server.pipeline_limits import load_spec
from server.scheduler import DeviceArbiter, StageScheduler


class DeviceArbiterTests(unittest.IsolatedAsyncioTestCase):
    async def _wait_in_line(self, device: DeviceArbiter, priority: int, order: list[int]) -> None:
        async with device.turn(priority):
            order.append(priority)

    async def test_free_device_goes_to_the_stage_furthest_along(self) -> None:
        device = DeviceArbiter()
        order: list[int] = []
        await device.acquire()
        waiters = [asyncio.create_task(self._wait_in_line(device, p, order)) for p in (1, 6, 2)]
        await asyncio.sleep(0)
        device.release()
        await asyncio.gather(*waiters)
        self.assertEqual(order, [6, 2, 1])

    async def test_a_long_wait_lifts_a_stage_so_it_never_starves(self) -> None:
        device = DeviceArbiter()
        device.AGING_S = 0.01
        order: list[int] = []
        await device.acquire()
        early = asyncio.create_task(self._wait_in_line(device, 1, order))
        await asyncio.sleep(0.05)  # five levels' worth of waiting
        late = asyncio.create_task(self._wait_in_line(device, 3, order))
        await asyncio.sleep(0)
        device.release()
        await asyncio.gather(early, late)
        self.assertEqual(order, [1, 3])

    async def test_a_cancelled_waiter_gives_its_place_back(self) -> None:
        device = DeviceArbiter()
        await device.acquire()
        gone = asyncio.create_task(device.acquire(5))
        await asyncio.sleep(0)
        gone.cancel()
        with self.assertRaises(asyncio.CancelledError):
            await gone
        device.release()
        self.assertFalse(device.locked())
        async with device:
            self.assertTrue(device.locked())
        self.assertFalse(device.locked())

    async def test_pages_that_queue_while_the_device_is_busy_run_as_one_batch(self) -> None:
        device = DeviceArbiter()
        calls: list[list[int]] = []

        async def handler(items: list[int]) -> list[int]:
            calls.append(list(items))
            return items

        stage = StageScheduler(
            "gpu", handler, queue_size=8, batch_size=4, batch_wait_ms=0, supports_batch=True,
            execution_lock=device, priority=2, claim_device_first=True,
        )
        await stage.start()
        try:
            await device.acquire()  # another stage holds the GPU
            pages = [asyncio.create_task(stage.submit(i, "same")) for i in range(3)]
            await asyncio.sleep(0.01)
            self.assertEqual(calls, [])
            device.release()
            self.assertEqual(await asyncio.gather(*pages), [0, 1, 2])
            self.assertEqual(calls, [[0, 1, 2]])
        finally:
            await stage.close()


class StageSchedulerTests(unittest.IsolatedAsyncioTestCase):
    async def test_real_batch_and_timeout(self) -> None:
        calls: list[list[int]] = []

        async def handler(items: list[int]) -> list[int]:
            calls.append(items)
            return [item * 10 for item in items]

        scheduler = StageScheduler("batch", handler, queue_size=8, batch_size=3, batch_wait_ms=25, supports_batch=True)
        await scheduler.start()
        try:
            results = await asyncio.gather(*(scheduler.submit(value, "same") for value in (1, 2, 3)))
            self.assertEqual(results, [10, 20, 30])
            self.assertEqual(calls, [[1, 2, 3]])

            self.assertEqual(await scheduler.submit(4, "same"), 40)
            self.assertEqual(calls[-1], [4])
        finally:
            await scheduler.close()

    async def test_incompatible_keys_never_share_batch(self) -> None:
        calls: list[list[str]] = []

        async def handler(items: list[str]) -> list[str]:
            calls.append(items)
            return items

        scheduler = StageScheduler("key", handler, queue_size=8, batch_size=2, batch_wait_ms=20, supports_batch=True)
        await scheduler.start()
        try:
            result = await asyncio.gather(scheduler.submit("a", "model-a"), scheduler.submit("b", "model-b"))
            self.assertEqual(result, ["a", "b"])
            self.assertEqual(sorted(calls), [["a"], ["b"]])
        finally:
            await scheduler.close()

    async def test_oom_splits_batch_to_single_items(self) -> None:
        calls: list[list[int]] = []
        cache_clears = 0

        async def handler(items: list[int]) -> list[int]:
            calls.append(items)
            if len(items) > 1:
                raise RuntimeError("CUDA out of memory")
            return items

        async def empty_cache() -> None:
            nonlocal cache_clears
            cache_clears += 1

        scheduler = StageScheduler("oom", handler, queue_size=8, batch_size=4, supports_batch=True, empty_cache=empty_cache)
        await scheduler.start()
        try:
            self.assertEqual(await asyncio.gather(*(scheduler.submit(value) for value in (1, 2, 3, 4))), [1, 2, 3, 4])
            self.assertGreaterEqual(cache_clears, 1)
            self.assertEqual(sum(len(call) == 1 for call in calls), 4)
        finally:
            await scheduler.close()

    async def test_one_failed_item_does_not_poison_its_batch_peers(self) -> None:
        async def handler(items: list[int]):
            return [RuntimeError("bad page") if item == 2 else item for item in items]

        scheduler = StageScheduler("isolated-failure", handler, queue_size=8, batch_size=3, supports_batch=True)
        await scheduler.start()
        try:
            results = await asyncio.gather(*(scheduler.submit(value) for value in (1, 2, 3)), return_exceptions=True)
            self.assertEqual(results[0], 1)
            self.assertIsInstance(results[1], RuntimeError)
            self.assertEqual(results[2], 3)
        finally:
            await scheduler.close()

    async def test_cancelled_page_does_not_kill_persistent_worker(self) -> None:
        async def handler(items: list[int]) -> list[int]:
            if items[0] == 1:
                raise asyncio.CancelledError
            return items

        scheduler = StageScheduler("cancellation", handler, queue_size=4)
        await scheduler.start()
        try:
            with self.assertRaises(asyncio.CancelledError):
                await scheduler.submit(1)
            self.assertEqual(await scheduler.submit(2), 2)
        finally:
            await scheduler.close()

    async def test_paused_stage_waits_without_deadlocking_following_work(self) -> None:
        resume = asyncio.Event()

        async def handler(items: list[int]) -> list[int]:
            await resume.wait()
            return items

        scheduler = StageScheduler("pause", handler, queue_size=4)
        await scheduler.start()
        try:
            pending = asyncio.create_task(scheduler.submit(1))
            await asyncio.sleep(0.01)
            self.assertFalse(pending.done())
            resume.set()
            self.assertEqual(await pending, 1)
            self.assertEqual(await scheduler.submit(2), 2)
        finally:
            await scheduler.close()

    async def test_bounded_queue_applies_backpressure(self) -> None:
        release = asyncio.Event()

        async def handler(items: list[int]) -> list[int]:
            await release.wait()
            return items

        scheduler = StageScheduler("backpressure", handler, queue_size=1)
        await scheduler.start()
        try:
            first = asyncio.create_task(scheduler.submit(1))
            await asyncio.sleep(0)
            second = asyncio.create_task(scheduler.submit(2))
            await asyncio.sleep(0)
            third = asyncio.create_task(scheduler.submit(3))
            await asyncio.sleep(0.01)
            self.assertFalse(third.done())
            release.set()
            self.assertEqual(await asyncio.gather(first, second, third), [1, 2, 3])
        finally:
            await scheduler.close()

    async def test_reports_queue_and_execution_time_separately(self) -> None:
        release = asyncio.Event()
        timings: list[tuple[int, int]] = []

        async def handler(items: list[int]) -> list[int]:
            await release.wait()
            await asyncio.sleep(0.01)
            return items

        scheduler = StageScheduler("timing", handler, queue_size=4)
        await scheduler.start()
        try:
            record = lambda queue_ms, execution_ms: timings.append((queue_ms, execution_ms))
            first = asyncio.create_task(scheduler.submit(1, on_timing=record))
            await asyncio.sleep(0.01)
            second = asyncio.create_task(scheduler.submit(2, on_timing=record))
            await asyncio.sleep(0.01)
            release.set()
            self.assertEqual(await asyncio.gather(first, second), [1, 2])
            self.assertEqual(len(timings), 2)
            self.assertTrue(all(execution_ms > 0 for _, execution_ms in timings), timings)
            self.assertTrue(any(queue_ms > 0 for queue_ms, _ in timings), timings)
        finally:
            await scheduler.close()

    async def test_independent_stages_overlap_but_gpu_stage_is_serial(self) -> None:
        entered_gpu = 0
        max_gpu = 0
        gpu_lock = asyncio.Lock()
        network_active = 0
        max_network = 0

        async def gpu(items: list[int]) -> list[int]:
            nonlocal entered_gpu, max_gpu
            entered_gpu += 1
            max_gpu = max(max_gpu, entered_gpu)
            await asyncio.sleep(0.02)
            entered_gpu -= 1
            return items

        async def network(items: list[int]) -> list[int]:
            nonlocal network_active, max_network
            network_active += 1
            max_network = max(max_network, network_active)
            await asyncio.sleep(0.02)
            network_active -= 1
            return items

        gpu_stage = StageScheduler("gpu", gpu, queue_size=8, worker_concurrency=1)
        network_stage = StageScheduler("network", network, queue_size=8, worker_concurrency=2)
        await asyncio.gather(gpu_stage.start(), network_stage.start())
        try:
            await asyncio.gather(*(gpu_stage.submit(i) for i in range(3)), *(network_stage.submit(i) for i in range(3)))
            self.assertEqual(max_gpu, 1)
            self.assertEqual(max_network, 2)
        finally:
            await asyncio.gather(gpu_stage.close(), network_stage.close())

    async def test_low_batch_limit_request_is_not_absorbed_into_larger_batch(self) -> None:
        calls: list[list[str]] = []

        async def handler(items: list[str]) -> list[str]:
            calls.append(list(items))
            await asyncio.sleep(0.005)
            return list(items)

        scheduler = StageScheduler("limit-isolation", handler, queue_size=8, batch_size=4, batch_wait_ms=20, supports_batch=True)
        await scheduler.start()
        try:
            results = await asyncio.gather(
                scheduler.submit("high-1", "same", batch_limit=4),
                scheduler.submit("low-1", "same", batch_limit=1),
                scheduler.submit("high-2", "same", batch_limit=4),
            )
            self.assertEqual(results, ["high-1", "low-1", "high-2"])
            self.assertIn(["low-1"], calls)
            self.assertIn(["high-1", "high-2"], calls)
        finally:
            await scheduler.close()

    async def test_mismatched_keys_still_batch_together_when_their_turn_arrives(self) -> None:
        calls: list[list[str]] = []

        async def handler(items: list[str]) -> list[str]:
            calls.append(list(items))
            await asyncio.sleep(0.01)
            return list(items)

        scheduler = StageScheduler("rebatch", handler, queue_size=8, batch_size=2, batch_wait_ms=25, supports_batch=True)
        await scheduler.start()
        try:
            results = await asyncio.gather(
                scheduler.submit("a1", "key-a"),
                scheduler.submit("b1", "key-b"),
                scheduler.submit("a2", "key-a"),
                scheduler.submit("b2", "key-b"),
            )
            self.assertEqual(results, ["a1", "b1", "a2", "b2"])
            self.assertEqual(calls, [["a1", "a2"], ["b1", "b2"]])
        finally:
            await scheduler.close()

    async def test_cancelled_queued_item_is_skipped_by_batch_collection(self) -> None:
        gate = asyncio.Event()
        first_started = asyncio.Event()
        seen: list[list[int]] = []

        async def handler(items: list[int]) -> list[int]:
            seen.append(list(items))
            if items[0] == 1:
                first_started.set()
                await gate.wait()
            return list(items)

        scheduler = StageScheduler("skip-cancelled", handler, queue_size=8, batch_size=4, batch_wait_ms=15, supports_batch=True)
        await scheduler.start()
        try:
            first = asyncio.create_task(scheduler.submit(1, "k"))
            # Wait until item 1's batch is dispatched so 2 and 3 are queued
            # behind it instead of joining it inside the batch-wait window.
            await asyncio.wait_for(first_started.wait(), 1)
            second = asyncio.create_task(scheduler.submit(2, "k"))
            third = asyncio.create_task(scheduler.submit(3, "k"))
            await asyncio.sleep(0.01)
            second.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await second
            gate.set()
            self.assertEqual(await first, 1)
            self.assertEqual(await third, 3)
            self.assertFalse(any(2 in batch for batch in seen), seen)
        finally:
            await scheduler.close()

    async def test_cancelling_all_batch_callers_cancels_inflight_handler(self) -> None:
        started = asyncio.Event()
        handler_cancelled = asyncio.Event()

        async def handler(items: list[int]) -> list[int]:
            if items[0] == 1:
                started.set()
                try:
                    await asyncio.sleep(30)
                except asyncio.CancelledError:
                    handler_cancelled.set()
                    raise
            return list(items)

        scheduler = StageScheduler("cancel-inflight", handler, queue_size=4)
        await scheduler.start()
        try:
            task = asyncio.create_task(scheduler.submit(1))
            await started.wait()
            task.cancel()
            with self.assertRaises(asyncio.CancelledError):
                await task
            await asyncio.wait_for(handler_cancelled.wait(), timeout=1.0)
            self.assertEqual(await scheduler.submit(2), 2)
        finally:
            await scheduler.close()

    async def test_execution_lock_wait_counts_as_queue_time(self) -> None:
        gpu_lock = asyncio.Lock()
        timings: list[tuple[int, int]] = []

        async def handler(items: list[int]) -> list[int]:
            await asyncio.sleep(0.005)
            return list(items)

        scheduler = StageScheduler("lock-timing", handler, queue_size=4, execution_lock=gpu_lock)
        await scheduler.start()
        try:
            async with gpu_lock:
                pending = asyncio.create_task(
                    scheduler.submit(1, on_timing=lambda q, e: timings.append((q, e)))
                )
                await asyncio.sleep(0.04)
            self.assertEqual(await pending, 1)
            self.assertEqual(len(timings), 1)
            queue_ms, exec_ms = timings[0]
            self.assertGreaterEqual(queue_ms, 25)
            self.assertLess(exec_ms, queue_ms)
        finally:
            await scheduler.close()


class PipelinePolicyTests(unittest.TestCase):
    def test_ui_policy_values_reach_scheduler_policy(self) -> None:
        spec = load_spec()
        high = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": spec.default_concurrency, "batch_size": 5, "worker_concurrency": 3})
        self.assertEqual(
            (high.max_concurrency, high.batch_size, high.worker_concurrency, high.in_flight),
            (spec.default_concurrency, 5, 3, spec.max_in_flight),
        )
        low = PipelinePolicy.from_payload({"vram_profile": "low", "concurrency": spec.default_concurrency, "batch_size": 5, "worker_concurrency": 3})
        self.assertEqual(
            (low.max_concurrency, low.batch_size, low.worker_concurrency, low.in_flight),
            (spec.min_value, spec.min_value, spec.min_value, spec.min_value),
        )

    def test_high_concurrency_bounds_up_to_max(self) -> None:
        spec = load_spec()
        at_cap = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": spec.max_concurrency, "batch_size": 2})
        self.assertEqual(at_cap.max_concurrency, spec.max_concurrency)
        self.assertEqual(at_cap.in_flight, spec.max_in_flight)
        over = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": spec.max_concurrency + 4, "batch_size": 2})
        self.assertEqual(over.max_concurrency, spec.max_concurrency)

    def test_auto_profile_keeps_the_spec_batch_cap(self) -> None:
        spec = load_spec()
        auto = PipelinePolicy.from_payload({"vram_profile": "auto", "concurrency": 12, "batch_size": spec.auto_batch_cap * 2})
        self.assertEqual((auto.max_concurrency, auto.batch_size, auto.in_flight), (12, spec.auto_batch_cap, spec.max_in_flight))

    def test_batch_size_and_pages_in_flight_do_not_follow_translation_concurrency(self) -> None:
        spec = load_spec()
        policy = PipelinePolicy.from_payload({"vram_profile": "auto", "concurrency": 2})
        self.assertEqual((policy.max_concurrency, policy.batch_size, policy.in_flight), (2, spec.auto_batch_cap, spec.max_in_flight))

    def test_prefetch_override_bounds_pages_in_flight(self) -> None:
        policy = PipelinePolicy.from_payload({"vram_profile": "auto", "concurrency": 2, "prefetch_concurrency": 3})
        self.assertEqual(policy.in_flight, 3)

    def test_low_profile_is_truly_serial_and_high_widens_gpu_batches(self) -> None:
        spec = load_spec()
        serial = PipelinePolicy.from_payload({"vram_profile": "low", "concurrency": 8})
        self.assertEqual((serial.max_concurrency, serial.batch_size, serial.in_flight), (1, 1, 1))
        high = PipelinePolicy.from_payload({"vram_profile": "high", "concurrency": 8})
        self.assertEqual((high.max_concurrency, high.batch_size, high.in_flight), (8, spec.max_batch_size, spec.max_in_flight))
