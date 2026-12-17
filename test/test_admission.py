import asyncio
import io
import tempfile
import unittest
from pathlib import Path

from server.admission import AdaptiveLimiter, AdmissionGate, is_rate_limited, page_cost


class AdmissionGateTest(unittest.IsolatedAsyncioTestCase):
    async def test_lets_pages_in_while_they_fit_and_always_one(self) -> None:
        room = {"bytes": 100}
        gate = AdmissionGate(room=lambda _share: room["bytes"], recheck=0.01)
        await gate.acquire(60, cap=8)
        second = asyncio.create_task(gate.acquire(60, cap=8))
        await asyncio.sleep(0.03)
        self.assertFalse(second.done())  # 60 + 60 > 100
        room["bytes"] = 200  # memory freed elsewhere: noticed without a page leaving
        await asyncio.wait_for(second, 1)
        self.assertEqual(gate.admitted, 2)

        none_left = AdmissionGate(room=lambda _share: 0)
        await asyncio.wait_for(none_left.acquire(10**9, cap=8), 1)  # the first page always gets in

    async def test_the_count_cap_bounds_the_queues(self) -> None:
        gate = AdmissionGate(room=lambda _share: 10**12, recheck=0.01)
        await gate.acquire(1, cap=2)
        await gate.acquire(1, cap=2)
        third = asyncio.create_task(gate.acquire(1, cap=2))
        await asyncio.sleep(0.03)
        self.assertFalse(third.done())
        await gate.release(1, settled=False)
        await asyncio.wait_for(third, 1)

    async def test_decoded_pages_stop_counting_as_pending(self) -> None:
        gate = AdmissionGate(room=lambda _share: 10**12)
        await gate.acquire(50, cap=8)
        gate.settled(50)
        self.assertEqual(gate.pending_bytes, 0)
        await gate.release(50, settled=True)
        self.assertEqual((gate.admitted, gate.pending_bytes), (0, 0))

    def test_cost_comes_from_the_image_size(self) -> None:
        from PIL import Image

        buffer = io.BytesIO()
        Image.new("RGB", (1000, 2000)).save(buffer, format="PNG")
        raw = buffer.getvalue()
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "page.png"
            source.write_bytes(raw)
            self.assertEqual(page_cost(source), 1000 * 2000 * 7 + len(raw))
            self.assertEqual(page_cost(raw), page_cost(source))
            source.unlink()
            self.assertEqual(page_cost(source), page_cost(b""))


class AdaptiveLimiterTest(unittest.IsolatedAsyncioTestCase):
    async def test_never_more_at_once_than_the_limit(self) -> None:
        limiter = AdaptiveLimiter(3)
        active = peak = 0

        async def request():
            nonlocal active, peak
            async with limiter:
                active += 1
                peak = max(peak, active)
                await asyncio.sleep(0.01)
                active -= 1

        await asyncio.gather(*(request() for _ in range(10)))
        self.assertEqual(peak, 3)

    async def test_halves_on_rate_limit_and_climbs_back(self) -> None:
        limiter = AdaptiveLimiter(8)
        self.assertEqual(limiter.rate_limited(), 4)
        self.assertEqual(limiter.rate_limited(), 2)
        for _ in range(2):
            limiter.succeeded()
        self.assertEqual(limiter.limit, 3)
        for _ in range(100):
            limiter.succeeded()
        self.assertEqual(limiter.limit, 8)  # never past the user's setting

    def test_recognises_rate_limit_errors(self) -> None:
        self.assertTrue(is_rate_limited(RuntimeError("Error code: 429 - rate limit reached")))
        self.assertTrue(is_rate_limited(RuntimeError("RESOURCE_EXHAUSTED: quota")))
        self.assertFalse(is_rate_limited(RuntimeError("invalid api key")))


if __name__ == "__main__":
    unittest.main()


class EnoughConcurrencyTest(unittest.IsolatedAsyncioTestCase):
    async def _requests(self, limiter, clock, count, every, takes):
        """`count` pages arriving `every` seconds apart, each request taking `takes`."""
        for _ in range(count):
            clock["now"] += every
            async with limiter:
                clock["now"] += takes
                limiter.succeeded()
                clock["now"] -= takes  # the next page arrives on its own schedule

    async def test_enough_follows_littles_law(self) -> None:
        clock = {"now": 0.0}
        limiter = AdaptiveLimiter(16, clock=lambda: clock["now"])
        self.assertIsNone(limiter.enough())  # not timed yet: the setting applies
        self.assertEqual(limiter.allowed(), 16)
        await self._requests(limiter, clock, 6, every=2.0, takes=4.0)  # 2 pages in flight keep up
        self.assertEqual(limiter.enough(), 3)  # 4 / 2 x 1.5
        self.assertEqual(limiter.allowed(), 3)

    async def test_a_slow_service_gets_more_requests(self) -> None:
        clock = {"now": 0.0}
        limiter = AdaptiveLimiter(16, clock=lambda: clock["now"])
        await self._requests(limiter, clock, 8, every=1.0, takes=10.0)
        self.assertEqual(limiter.enough(), 15)

    async def test_never_above_the_setting_or_the_back_off(self) -> None:
        clock = {"now": 0.0}
        limiter = AdaptiveLimiter(4, clock=lambda: clock["now"])
        await self._requests(limiter, clock, 8, every=1.0, takes=10.0)
        self.assertEqual(limiter.allowed(), 4)
        limiter.rate_limited()
        self.assertEqual(limiter.allowed(), 2)

    async def test_a_backlog_lets_one_more_start(self) -> None:
        clock = {"now": 0.0}
        limiter = AdaptiveLimiter(16, clock=lambda: clock["now"])
        await self._requests(limiter, clock, 6, every=4.0, takes=1.0)
        self.assertEqual(limiter.enough(), 2)
        limiter.active, limiter.waiting = 2, 3
        self.assertEqual(limiter.allowed(), 3)
