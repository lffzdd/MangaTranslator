import asyncio
import unittest

from server.memory import GB
from unittest import mock

from server.memory import limit_cuda_memory
from server.memory_budget import SAFETY_MARGIN, Machine, MemoryBudget, PeakSampler, share_for
from server.scheduler import StageScheduler


def budget(total=16 * GB, available=8 * GB, process=GB, in_use=GB, cached=0):
    state = {"available": available}
    b = MemoryBudget(
        machine=lambda: Machine(total, state["available"]),
        process=lambda: process,
        gpu=lambda: {"inUse": in_use, "cached": cached},
    )
    return b, state


class MemoryBudgetTest(unittest.TestCase):
    def test_a_step_not_yet_measured_runs_one_page(self) -> None:
        b, _ = budget()
        self.assertEqual(b.pages_that_fit("inpainting", 4), 1)

    def test_measured_pages_fill_the_budget_and_no_more(self) -> None:
        b, _ = budget()  # share: 0.6*16 - 2 = 7.6 GB; free: 8 - 1.5 = 6.5 GB
        b.record("inpainting", 1, int(2 * GB / SAFETY_MARGIN))  # 2 GB a page
        self.assertEqual(b.pages_that_fit("inpainting", 8), 3)
        self.assertEqual(b.pages_that_fit("inpainting", 2), 2)

    def test_high_speed_mode_may_use_more_of_an_idle_machine(self) -> None:
        b, _ = budget(available=14 * GB)  # auto: 0.6*16 - 2 = 7.6 GB; high: 0.85*16 - 2 = 11.6 GB
        b.record("inpainting", 1, int(2 * GB / SAFETY_MARGIN))
        self.assertEqual(b.pages_that_fit("inpainting", 8, share_for("auto")), 3)
        self.assertEqual(b.pages_that_fit("inpainting", 8, share_for("high")), 5)
        self.assertEqual(share_for("low"), share_for("auto"))
        self.assertEqual(share_for(None), share_for("auto"))

    def test_high_speed_mode_still_leaves_the_system_its_reserve(self) -> None:
        b, _ = budget(available=6 * GB)  # free: 6 - 1.5 = 4.5 GB
        b.record("inpainting", 1, int(2 * GB / SAFETY_MARGIN))
        self.assertEqual(b.pages_that_fit("inpainting", 8, share_for("high")), 2)

    def test_the_budget_shrinks_when_the_machine_runs_short(self) -> None:
        b, state = budget()
        b.record("inpainting", 1, int(2 * GB / SAFETY_MARGIN))
        state["available"] = 3 * GB
        self.assertEqual(b.pages_that_fit("inpainting", 8), 1)

    def test_the_engine_cache_counts_as_room(self) -> None:
        b, _ = budget(available=2 * GB, cached=5 * GB)
        b.record("ocr", 1, int(GB / SAFETY_MARGIN))
        self.assertEqual(b.pages_that_fit("ocr", 8), 5)

    def test_the_biggest_page_seen_is_kept(self) -> None:
        b, _ = budget()
        b.record("detection", 2, 4 * GB)
        b.record("detection", 4, 4 * GB)
        self.assertEqual(b.per_page["detection"], int(2 * GB * SAFETY_MARGIN))

    def test_the_cache_is_trimmed_past_its_share_and_sooner_when_short(self) -> None:
        b, state = budget(cached=int(1.5 * GB))
        self.assertFalse(b.cache_over_limit())  # 1.5 GB of 16 is under 10%
        b, state = budget(cached=3 * GB)
        self.assertTrue(b.cache_over_limit())
        b, state = budget(cached=int(0.5 * GB), available=2 * GB)
        self.assertTrue(b.cache_over_limit())

    def test_measure_records_what_the_step_used(self) -> None:
        reads = iter([GB, 3 * GB, 3 * GB, 3 * GB])
        b, _ = budget()
        b._sampler = lambda: PeakSampler(read=lambda: next(reads, GB), interval=60)

        async def step():
            return "done"

        self.assertEqual(asyncio.run(b.measure("inpainting", 2, step)), "done")
        self.assertEqual(b.per_page["inpainting"], int(GB * SAFETY_MARGIN))


class SchedulerBudgetTest(unittest.IsolatedAsyncioTestCase):
    async def test_batches_never_exceed_what_fits(self) -> None:
        calls: list[list[int]] = []

        async def handler(items):
            calls.append(list(items))
            await asyncio.sleep(0.01)
            return items

        scheduler = StageScheduler(
            "inpainting", handler, queue_size=8, batch_size=8, batch_wait_ms=30, supports_batch=True,
            batch_cap=lambda value, wanted: min(wanted, 2),
        )
        await scheduler.start()
        try:
            await asyncio.gather(*(scheduler.submit(v) for v in range(6)))
            self.assertTrue(all(len(call) <= 2 for call in calls))
            self.assertEqual(sorted(v for call in calls for v in call), list(range(6)))
        finally:
            await scheduler.close()

    async def test_one_page_out_of_memory_is_retried_once_after_emptying_the_cache(self) -> None:
        attempts = 0
        clears = 0

        async def handler(items):
            nonlocal attempts
            attempts += 1
            if attempts == 1:
                raise RuntimeError("MPS backend out of memory (MPS allocated: 11 GB)")
            return items

        async def empty_cache():
            nonlocal clears
            clears += 1

        scheduler = StageScheduler("inpainting", handler, queue_size=4, supports_batch=True, batch_size=1, empty_cache=empty_cache)
        await scheduler.start()
        try:
            self.assertEqual(await scheduler.submit(7), 7)
            self.assertEqual((attempts, clears), (2, 1))
        finally:
            await scheduler.close()

    async def test_a_page_that_never_fits_fails_after_one_retry(self) -> None:
        async def handler(items):
            raise RuntimeError("MPS backend out of memory")

        scheduler = StageScheduler("inpainting", handler, queue_size=4, supports_batch=True, batch_size=1)
        await scheduler.start()
        try:
            with self.assertRaises(RuntimeError):
                await scheduler.submit(1)
        finally:
            await scheduler.close()


if __name__ == "__main__":
    unittest.main()


class SeparateCardTest(unittest.TestCase):
    """NVIDIA: batches and the cache are judged by the card, not system memory."""

    def card(self, free, cached, in_use=GB, total=8 * GB):
        return MemoryBudget(
            machine=lambda: Machine(32 * GB, 28 * GB),  # plenty of system memory
            process=lambda: GB,
            gpu=lambda: {"inUse": in_use, "cached": cached, "cardFree": free, "cardTotal": total},
        )

    def test_batches_fit_the_card_however_much_system_memory_there_is(self) -> None:
        b = self.card(free=4 * GB, cached=0)  # room: 4 GB - 5% of 8 GB = 3.6 GB
        b.record("inpainting", 1, int(GB / SAFETY_MARGIN))
        self.assertEqual(b.pages_that_fit("inpainting", 8), 3)

    def test_the_cache_is_kept_while_the_card_has_room(self) -> None:
        self.assertFalse(self.card(free=3 * GB, cached=2 * GB).cache_over_limit())

    def test_the_cache_goes_back_when_the_card_runs_short(self) -> None:
        self.assertTrue(self.card(free=GB // 2, cached=2 * GB).cache_over_limit())


class CudaLimitTest(unittest.TestCase):
    def test_every_nvidia_card_gets_the_hard_limit(self) -> None:
        import torch

        with mock.patch.object(torch.cuda, "is_available", return_value=True), \
                mock.patch.object(torch.cuda, "device_count", return_value=2), \
                mock.patch.object(torch.cuda, "set_per_process_memory_fraction") as limit:
            self.assertTrue(limit_cuda_memory(0.95))
        self.assertEqual(limit.call_args_list, [mock.call(0.95, 0), mock.call(0.95, 1)])

    def test_no_nvidia_card_changes_nothing(self) -> None:
        import torch

        with mock.patch.object(torch.cuda, "is_available", return_value=False), \
                mock.patch.object(torch.cuda, "set_per_process_memory_fraction") as limit:
            self.assertFalse(limit_cuda_memory())
        limit.assert_not_called()
