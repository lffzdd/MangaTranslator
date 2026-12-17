"""Entry control for the pipeline, and translation's own concurrency.

Each stage already limits itself (its workers, its queue, the GPU budget for
batches), so nothing needs to hold a page's place from first step to last.
What is left to decide at the entrance is only whether the machine has room
for one more page; and translation, whose limit is the service's and not the
machine's, gets a limiter of its own that backs off when the service says so.
"""

from __future__ import annotations

import asyncio
import io
import logging
import math
import time
from pathlib import Path
from typing import Callable

log = logging.getLogger(__name__)

#: What a page holds between steps, per pixel: the decoded page and its RGB
#: copy (3 bytes each) and the detection mask (1). Measured: 47 MB for an
#: 8 MP scan, 13 MB for a 2 MP page while it waits for translation.
HELD_BYTES_PER_PIXEL = 7
RECHECK_SECONDS = 1.0
UNKNOWN_PAGE_COST = 64 * 1024**2


def page_cost(source: bytes | Path) -> int:
    """Memory one page holds while it is in the pipeline, from its image header."""
    try:
        from PIL import Image

        # File-backed pages can be large. Let Pillow read the header before
        # admission instead of allocating the entire compressed file twice.
        size = source.stat().st_size if isinstance(source, Path) else len(source)
        with Image.open(source if isinstance(source, Path) else io.BytesIO(source)) as image:
            width, height = image.size
        return width * height * HELD_BYTES_PER_PIXEL + size
    except Exception:
        return UNKNOWN_PAGE_COST  # unreadable header: count it as a large page


def default_room(share: float | None = None) -> int | None:
    """Memory pages may still take: the engine's share less what it holds, within what is free."""
    from server.memory import engine_memory
    from server.memory_budget import SYSTEM_RESERVE, UTILIZATION, read_machine

    machine = read_machine()
    if machine is None:
        return None
    held = engine_memory().get("total") or 0
    share = UTILIZATION if share is None else share
    return max(0, min(int(share * machine.total) - held, machine.available - SYSTEM_RESERVE))


class AdmissionGate:
    """Lets a page into the pipeline while there is memory for it.

    Room is read live, so it already counts the pages inside; what is admitted
    but not yet decoded is added on top. One page is always let in, so a job
    can never stall on a machine short of memory, and a count cap keeps the
    stage queues bounded.
    """

    def __init__(self, room: Callable[[float | None], int | None] = default_room, recheck: float = RECHECK_SECONDS) -> None:
        self._room = room
        self._recheck = recheck
        self._cond: asyncio.Condition | None = None
        self.admitted = 0
        self.pending_bytes = 0  # admitted, not yet showing in the engine's memory

    def _condition(self) -> asyncio.Condition:
        if self._cond is None:
            self._cond = asyncio.Condition()
        return self._cond

    def _fits(self, cost: int, cap: int, share: float | None) -> bool:
        if self.admitted == 0:
            return True
        if self.admitted >= cap:
            return False
        room = self._room(share)
        return room is None or self.pending_bytes + cost <= room

    async def acquire(self, cost: int, cap: int, share: float | None = None) -> None:
        """Wait for room; `share` is the engine's share of memory for this job (显存模式)."""
        cond = self._condition()
        async with cond:
            while not self._fits(cost, cap, share):
                try:
                    await asyncio.wait_for(cond.wait(), self._recheck)
                except asyncio.TimeoutError:
                    pass  # memory may have freed up without a page leaving
            self.admitted += 1
            self.pending_bytes += cost

    def settled(self, cost: int) -> None:
        """The page is decoded: its memory now shows in the engine's own."""
        self.pending_bytes = max(0, self.pending_bytes - cost)

    async def release(self, cost: int, *, settled: bool) -> None:
        cond = self._condition()
        async with cond:
            self.admitted = max(0, self.admitted - 1)
            if not settled:
                self.pending_bytes = max(0, self.pending_bytes - cost)
            cond.notify_all()


#: Signs a translation service is refusing requests for coming too fast.
_RATE_LIMIT_SIGNS = ("429", "rate limit", "ratelimit", "too many requests", "resource_exhausted", "quota")


def is_rate_limited(error: BaseException) -> bool:
    text = f"{type(error).__name__} {error}".lower()
    return any(sign in text for sign in _RATE_LIMIT_SIGNS)


class AdaptiveLimiter:
    """Concurrent requests to one translation service: as many as keep up, no more.

    Two limits, the lower one applies, both under the user's setting (the ceiling):

    * enough: by Little's law, requests in flight = time per request x pages
      arriving per second. With a little headroom that keeps translation from
      ever holding up the pipeline; more only crowds the service. Pages waiting
      for a slot always let one more request start, so a backlog grows the
      limit instead of starving it.
    * backing off: the limit halves when the service rate-limits and climbs
      back one at a time after a run of successes, the way TCP and API clients
      back off.

    Until a few requests have been timed, only the ceiling and backing off apply.
    """

    #: Spare requests over what Little's law says is enough.
    HEADROOM = 1.5
    MIN_ENOUGH = 2
    #: Weight of each new sample in the running averages.
    SMOOTHING = 0.2
    WARM_ARRIVALS = 3
    WARM_REQUESTS = 2

    def __init__(self, ceiling: int, clock: Callable[[], float] = time.monotonic) -> None:
        self.ceiling = max(1, ceiling)
        self.limit = self.ceiling
        self.active = 0
        self.waiting = 0
        self.peak_active = 0
        self._streak = 0
        self._cond: asyncio.Condition | None = None
        self.backed_off_at = 0.0
        self._clock = clock
        self._last_arrival: float | None = None
        self._arrivals = 0
        self._requests = 0
        self.interval: float | None = None  # seconds between pages arriving
        self.latency: float | None = None  # seconds a request takes
        self._started: dict[object, float] = {}

    def _condition(self) -> asyncio.Condition:
        if self._cond is None:
            self._cond = asyncio.Condition()
        return self._cond

    def set_ceiling(self, ceiling: int) -> None:
        ceiling = max(1, ceiling)
        if ceiling != self.ceiling:
            # A new setting starts fresh unless the service pushed back just now.
            recent = time.monotonic() - self.backed_off_at < 60
            self.ceiling = ceiling
            self.limit = min(self.limit, ceiling) if recent else ceiling

    def _average(self, old: float | None, sample: float) -> float:
        return sample if old is None else old + self.SMOOTHING * (sample - old)

    def enough(self) -> int | None:
        """Requests in flight that keep up with arriving pages, or None before it can be told."""
        if self._arrivals < self.WARM_ARRIVALS or self._requests < self.WARM_REQUESTS:
            return None
        assert self.latency is not None and self.interval is not None
        return max(self.MIN_ENOUGH, math.ceil(self.latency / max(self.interval, 1e-3) * self.HEADROOM))

    def allowed(self) -> int:
        """How many requests may be in flight now."""
        allowed = min(self.limit, self.ceiling)
        enough = self.enough()
        if enough is not None:
            # A backlog means "enough" is behind: let one more start.
            want = max(enough, self.active + 1) if self.waiting else enough
            allowed = min(allowed, want)
        return max(1, allowed)

    async def __aenter__(self) -> "AdaptiveLimiter":
        now = self._clock()
        if self._last_arrival is not None:
            self.interval = self._average(self.interval, now - self._last_arrival)
        self._last_arrival = now
        self._arrivals += 1
        cond = self._condition()
        async with cond:
            self.waiting += 1
            try:
                while self.active >= self.allowed():
                    await cond.wait()
            finally:
                self.waiting -= 1
            self.active += 1
            self.peak_active = max(self.peak_active, self.active)
        self._started[asyncio.current_task()] = self._clock()
        return self

    async def __aexit__(self, *exc: object) -> None:
        self._started.pop(asyncio.current_task(), None)
        cond = self._condition()
        async with cond:
            self.active = max(0, self.active - 1)
            cond.notify_all()

    def succeeded(self) -> None:
        started = self._started.get(asyncio.current_task())
        if started is not None:
            self.latency = self._average(self.latency, self._clock() - started)
            self._requests += 1
        self._streak += 1
        if self.limit < self.ceiling and self._streak >= self.limit:
            self.limit += 1
            self._streak = 0
        if self._cond is not None:
            asyncio.get_running_loop().create_task(self._wake())

    def rate_limited(self) -> int:
        self._streak = 0
        self.backed_off_at = time.monotonic()
        if self.limit > 1:
            self.limit = max(1, self.limit // 2)
            log.warning("翻译服务在限流：同时请求降到 %d 个", self.limit)
        return self.limit

    async def _wake(self) -> None:
        cond = self._condition()
        async with cond:
            cond.notify_all()
