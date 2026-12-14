"""How many pages a GPU step may take at once, from measured memory.

The same idea inference servers use (vLLM's memory profiling, for one):
measure what one page really needs at each step, keep a budget for the
engine, and only put as many pages in a batch as the budget holds.

- Until a step has been measured with these settings, it runs one page at a
  time; the first page (the benchmark's warm-up page, say) is the profile.
- The budget is the smaller of a fixed share of the machine's memory and
  what the machine has free right now, so it shrinks when other programs
  need memory.
- What one page needs is the most ever seen, with a margin: sampling can
  miss a short peak, and an underestimate costs far more than an overestimate.
"""

from __future__ import annotations

import logging
import sys
import threading
from dataclasses import dataclass
from typing import Any, Awaitable, Callable, TypeVar

from server.memory import GB, gpu_memory

T = TypeVar("T")

#: Share of the machine's memory the engine may use in all (vLLM calls this
#: gpu_memory_utilization; on Apple silicon the GPU shares system memory).
UTILIZATION = 0.6
#: The share by 显存模式. 自动 leaves room for a browser and other programs;
#: 全速 is for a machine left to translating. Either way SYSTEM_RESERVE stays
#: free and the hard limit (MPS watermark, CUDA fraction) still holds.
SHARES = {"auto": UTILIZATION, "low": UTILIZATION, "high": 0.85}


def share_for(vram_profile: str | None) -> float:
    return SHARES.get(str(vram_profile or "auto").lower(), UTILIZATION)

#: Kept free for the system and other programs however much is available.
SYSTEM_RESERVE = int(1.5 * GB)
#: Sampling can miss a short peak; count each page as this much more.
SAFETY_MARGIN = 1.25
SAMPLE_SECONDS = 0.01
#: Runs of each step and setting that are measured (the cache emptied first,
#: so growth is the step's own); after that the estimate stands.
PROFILE_RUNS = 2
#: GPU cache kept between steps, as a share of the machine's memory. Pages of
#: different sizes leave blocks of different sizes that are rarely reused, so
#: unchecked the cache grew to 12-16 GB on a 16 GB Mac within one run.
CACHE_KEEP = 0.1
#: On a separate card (NVIDIA) the allocator, with expandable segments, reuses
#: its cache well: it is given back only when the card's free memory falls
#: below this share, and batches leave this share of the card free.
CARD_LOW = 0.1
CARD_RESERVE = 0.05

log = logging.getLogger(__name__)


@dataclass
class Machine:
    total: int
    available: int


def read_machine() -> Machine | None:
    try:
        import psutil

        memory = psutil.virtual_memory()
        return Machine(int(memory.total), int(memory.available))
    except Exception:
        return None


def read_process() -> int:
    from server.memory import process_memory

    return process_memory()


def _held_now() -> int | None:
    """All GPU memory the engine holds, freed-but-cached blocks included.

    A step allocates and frees blocks as it goes; what the machine has to give
    up is the driver's total, not just the tensors alive at one moment.
    """
    torch = sys.modules.get("torch")
    if torch is None:
        return None
    try:
        if torch.cuda.is_available():
            return int(torch.cuda.memory_reserved())
        if hasattr(torch, "mps") and torch.backends.mps.is_available():
            return int(torch.mps.driver_allocated_memory())
    except Exception:
        return None
    return None


class PeakSampler:
    """Watches the GPU memory the engine holds from a side thread while a step runs.

    Measured right after the cache was emptied, its growth is what the step needs.
    """

    def __init__(self, read: Callable[[], int | None] = _held_now, interval: float = SAMPLE_SECONDS) -> None:
        self.read = read
        self.interval = interval
        self.base: int | None = None
        self.peak = 0
        self._stop = threading.Event()
        self._thread: threading.Thread | None = None

    def __enter__(self) -> "PeakSampler":
        self.base = self.read()
        if self.base is None:
            return self
        self.peak = self.base
        self._thread = threading.Thread(target=self._loop, name="memory-peak", daemon=True)
        self._thread.start()
        return self

    def _loop(self) -> None:
        while not self._stop.wait(self.interval):
            value = self.read()
            if value is not None and value > self.peak:
                self.peak = value

    def __exit__(self, *exc: Any) -> None:
        self._stop.set()
        if self._thread is not None:
            self._thread.join(timeout=1)
        last = self.read()
        if last is not None and last > self.peak:
            self.peak = last

    @property
    def used(self) -> int | None:
        """Memory the step needed on top of what was already in use."""
        return None if self.base is None else max(0, self.peak - self.base)


class MemoryBudget:
    def __init__(
        self,
        *,
        machine: Callable[[], Machine | None] = read_machine,
        process: Callable[[], int] = read_process,
        gpu: Callable[[], dict[str, int | None]] = gpu_memory,
        sampler: Callable[[], PeakSampler] = PeakSampler,
    ) -> None:
        self._machine = machine
        self._process = process
        self._gpu = gpu
        self._sampler = sampler
        #: Bytes one page needs at a step with given settings, most seen so far.
        self.per_page: dict[str, int] = {}
        self.measured_runs: dict[str, int] = {}

    def headroom(self, share: float = UTILIZATION) -> int | None:
        """Memory a batch may use now, or None when it can't be told."""
        machine = self._machine()
        if machine is None:
            return None
        gpu = self._gpu()
        in_use, cached = gpu.get("inUse") or 0, gpu.get("cached") or 0
        card_total = gpu.get("cardTotal")
        if card_total:
            # GPU steps fill the card, not system memory: room is the card's
            # free memory plus our own cache, within our hard limit on it.
            from server.memory import CUDA_MEMORY_FRACTION

            within_card = min((gpu.get("cardFree") or 0) + cached, int(CUDA_MEMORY_FRACTION * card_total) - in_use)
            return max(0, within_card - int(CARD_RESERVE * card_total))
        held = self._process() + in_use
        # The engine's own cache is free for the next batch to reuse.
        within_share = int(share * machine.total) - held
        within_free = machine.available + cached - SYSTEM_RESERVE
        return max(0, min(within_share, within_free))

    def cache_over_limit(self) -> bool:
        """Whether the cache should be emptied now, between two steps."""
        gpu = self._gpu()
        cached = gpu.get("cached") or 0
        if gpu.get("cardTotal"):
            return cached > 0 and (gpu.get("cardFree") or 0) < CARD_LOW * gpu["cardTotal"]
        machine = self._machine()
        if machine is None or cached <= 0:
            return False
        if machine.available < 2 * SYSTEM_RESERVE:
            return cached > GB // 4  # the machine is short: keep almost nothing
        return cached > CACHE_KEEP * machine.total

    def pages_that_fit(self, profile: str, wanted: int, share: float = UTILIZATION) -> int:
        if wanted <= 1:
            return 1
        need = self.per_page.get(profile)
        if need is None:
            return 1  # not measured yet: one page, which is the measurement
        room = self.headroom(share)
        if room is None:
            return wanted
        return max(1, min(wanted, int(room // max(1, need))))

    def record(self, profile: str, pages: int, used: int) -> None:
        if pages <= 0 or used <= 0:
            return
        need = int(used / pages * SAFETY_MARGIN)
        if need > self.per_page.get(profile, 0):
            self.per_page[profile] = need

    def wants_measuring(self, profile: str) -> bool:
        return self.measured_runs.get(profile, 0) < PROFILE_RUNS

    async def measure(
        self,
        profile: str,
        pages: int,
        step: Callable[[], Awaitable[T]],
        empty_cache: Callable[[], Awaitable[None]] | None = None,
    ) -> T:
        """Run a step; for a setting's first runs, empty the cache and measure it."""
        if not self.wants_measuring(profile):
            return await step()
        self.measured_runs[profile] = self.measured_runs.get(profile, 0) + 1
        if empty_cache is not None:
            await empty_cache()
        with self._sampler() as sampler:
            result = await step()
        if sampler.used is not None:
            self.record(profile, pages, sampler.used)
            log.debug("%s: %d 页用了 %.2f GB", profile[:60], pages, sampler.used / GB)
        return result

    def summary(self) -> dict[str, Any]:
        return {"perPage": dict(self.per_page), "headroom": self.headroom()}
