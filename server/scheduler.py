"""Bounded, batch-aware stage execution for the desktop translation engine."""
from __future__ import annotations

import asyncio
import contextlib
import time
from collections import deque
from dataclasses import dataclass
from typing import Awaitable, Callable, Generic, Hashable, Sequence, TypeVar


T = TypeVar("T")
R = TypeVar("R")
BatchHandler = Callable[[Sequence[T]], Awaitable[Sequence[R]]]
LockPredicate = Callable[[Sequence[T]], bool]
#: How many pages like this one fit in memory now, out of how many are wanted.
BatchCap = Callable[[T, int], int]


def is_oom(error: BaseException) -> bool:
    message = str(error).lower()
    # CUDA: "CUDA out of memory"; Apple silicon: "MPS backend out of memory".
    return "out of memory" in message or "cuda oom" in message


class DeviceArbiter:
    """The one owner of a compute device: whoever runs on it asks here for a turn.

    Stages used to grab a shared lock first come, first served, each with a
    batch already chosen before it waited. Here the device decides: when it
    is free it gives the turn to the waiting stage furthest along the pipeline,
    so pages already under way finish first and their memory comes back sooner.
    A waiter gains one level for every AGING_S seconds it waits, so no stage
    starves. A stage that claims its turn first forms its batch only then,
    taking every page that queued while the device was busy.

    ``async with arbiter:`` still works like the old lock, at top priority:
    model loads and other short work everything else is waiting on.
    """

    AGING_S = 5.0
    URGENT = 1_000

    def __init__(self, slots: int = 1) -> None:
        self.slots = max(1, slots)
        self._busy = 0
        self._seq = 0
        self._waiters: list[tuple[int, float, int, asyncio.Future[None]]] = []

    def locked(self) -> bool:
        return self._busy >= self.slots

    async def acquire(self, priority: int = URGENT) -> None:
        if self._busy < self.slots and not self._waiters:
            self._busy += 1
            return
        future: asyncio.Future[None] = asyncio.get_running_loop().create_future()
        self._seq += 1
        waiter = (priority, time.perf_counter(), self._seq, future)
        self._waiters.append(waiter)
        try:
            await future
        except asyncio.CancelledError:
            if waiter in self._waiters:
                self._waiters.remove(waiter)
            elif future.done() and not future.cancelled():
                self.release()  # granted just as the waiter was cancelled
            raise

    def release(self) -> None:
        self._busy = max(0, self._busy - 1)
        now = time.perf_counter()
        while self._busy < self.slots and self._waiters:
            best = max(self._waiters, key=lambda w: (w[0] + (now - w[1]) / self.AGING_S, -w[2]))
            self._waiters.remove(best)
            if best[3].done():
                continue
            self._busy += 1
            best[3].set_result(None)

    @contextlib.asynccontextmanager
    async def turn(self, priority: int):
        await self.acquire(priority)
        try:
            yield
        finally:
            self.release()

    async def __aenter__(self) -> "DeviceArbiter":
        await self.acquire()
        return self

    async def __aexit__(self, *_exc: object) -> None:
        self.release()


@dataclass(slots=True)
class _Request(Generic[T, R]):
    value: T
    key: Hashable
    future: asyncio.Future[R]
    # A scheduler is process-wide, while the batch limit is a job snapshot.
    # Keeping it on the request prevents one job's performance profile from
    # silently changing another job's execution policy.
    batch_limit: int
    enqueued_at: float
    on_timing: Callable[[int, int], None] | None = None
    started_at: float | None = None
    execution_seconds: float = 0.0
    in_pending: bool = True
    oom_retried: bool = False


class StageScheduler(Generic[T, R]):
    """A persistent bounded stage worker with optional compatible batching.

    `handler` must return exactly one result for every received item.  The
    scheduler owns queueing, batching, OOM split/retry, cancellation
    propagation, optional resource locking, and per-item futures; callers
    only submit a page-local value and await its own result.
    """

    def __init__(
        self,
        name: str,
        handler: BatchHandler[T, R],
        *,
        queue_size: int,
        worker_concurrency: int = 1,
        batch_size: int = 1,
        batch_wait_ms: int = 12,
        supports_batch: bool = False,
        empty_cache: Callable[[], Awaitable[None]] | None = None,
        execution_lock: asyncio.Lock | DeviceArbiter | None = None,
        needs_lock: LockPredicate[T] | None = None,
        batch_cap: BatchCap[T] | None = None,
        priority: int = 0,
        claim_device_first: bool = False,
    ) -> None:
        self.name = name
        self.handler = handler
        self.queue_size = max(1, queue_size)
        self.worker_concurrency = max(1, worker_concurrency)
        self.batch_size = max(1, batch_size) if supports_batch else 1
        self.batch_wait_s = max(0, batch_wait_ms) / 1000
        self.supports_batch = supports_batch
        self.empty_cache = empty_cache
        self.execution_lock = execution_lock
        self.needs_lock = needs_lock
        self.batch_cap = batch_cap
        # With a device arbiter: this stage's place in the queue for the device,
        # and whether to take the turn before choosing the batch (stages that
        # always run on the device) or after (stages that only sometimes do).
        self.priority = priority
        self.claim_device_first = claim_device_first and isinstance(execution_lock, DeviceArbiter)
        self._tasks: list[asyncio.Task[None]] = []
        self._pending: deque[_Request[T, R]] = deque()
        self._condition: asyncio.Condition | None = None
        self._started = False
        self._closed = False

    def _get_condition(self) -> asyncio.Condition:
        if self._condition is None:
            self._condition = asyncio.Condition()
        return self._condition

    async def start(self) -> None:
        if self._started:
            return
        self._closed = False
        self._condition = asyncio.Condition()
        self._started = True
        self._tasks = [
            asyncio.create_task(self._worker(), name=f"stage:{self.name}:{index}")
            for index in range(self.worker_concurrency)
        ]

    async def close(self) -> None:
        if not self._started:
            return
        self._started = False
        self._closed = True
        condition = self._get_condition()
        async with condition:
            while self._pending:
                request = self._pending.popleft()
                request.in_pending = False
                if not request.future.done():
                    request.future.cancel()
            condition.notify_all()
        for task in self._tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._tasks.clear()

    async def submit(
        self,
        value: T,
        key: Hashable = "default",
        *,
        batch_limit: int | None = None,
        on_timing: Callable[[int, int], None] | None = None,
    ) -> R:
        if not self._started or self._closed:
            raise RuntimeError(f"stage scheduler {self.name} is not started")
        loop = asyncio.get_running_loop()
        future: asyncio.Future[R] = loop.create_future()
        request = _Request(
            value,
            key,
            future,
            max(1, min(batch_limit or self.batch_size, self.batch_size)),
            time.perf_counter(),
            on_timing,
        )
        condition = self._get_condition()
        # Awaiting free capacity is deliberate: it is the backpressure point
        # that stops an unbounded number of high-resolution pages accumulating
        # in RAM.  Because mismatched-key items remain in `_pending` instead of
        # being spilled to an unbounded side queue, backpressure stays strict.
        async with condition:
            self._prune_cancelled_locked()
            while len(self._pending) >= self.queue_size and not self._closed:
                await condition.wait()
                self._prune_cancelled_locked()
            if not self._started or self._closed:
                raise RuntimeError(f"stage scheduler {self.name} is not started")
            self._pending.append(request)
            condition.notify_all()
        try:
            return await future
        except asyncio.CancelledError:
            if not future.done():
                future.cancel()
            if request.in_pending:
                async with condition:
                    if request.in_pending:
                        with contextlib.suppress(ValueError):
                            self._pending.remove(request)
                        request.in_pending = False
                        condition.notify_all()
            raise

    def _prune_cancelled_locked(self) -> bool:
        removed = False
        if not self._pending:
            return False
        kept: deque[_Request[T, R]] = deque()
        while self._pending:
            item = self._pending.popleft()
            if item.future.cancelled():
                item.in_pending = False
                removed = True
            else:
                kept.append(item)
        self._pending = kept
        return removed

    def _drain_compatible_locked(self, batch: list[_Request[T, R]], limit: int) -> tuple[int, bool]:
        """Collect compatible queued items without violating any item's batch limit."""
        first_key = batch[0].key
        removed_any = False
        remaining: deque[_Request[T, R]] = deque()
        while self._pending:
            item = self._pending.popleft()
            if item.future.cancelled():
                item.in_pending = False
                removed_any = True
                continue
            if len(batch) < limit and item.key == first_key:
                combined_limit = min(limit, item.batch_limit)
                if len(batch) + 1 <= combined_limit:
                    item.in_pending = False
                    batch.append(item)
                    limit = combined_limit
                    removed_any = True
                    continue
            remaining.append(item)
        self._pending = remaining
        return limit, removed_any

    async def _wait_for_work(self) -> bool:
        """Wait until something is queued, without taking it. False once closed."""
        condition = self._get_condition()
        async with condition:
            while True:
                if self._prune_cancelled_locked():
                    condition.notify_all()
                if self._pending:
                    return True
                if self._closed:
                    return False
                await condition.wait()

    async def _collect_batch(self, *, block: bool = True) -> list[_Request[T, R]]:
        condition = self._get_condition()
        loop = asyncio.get_running_loop()
        async with condition:
            while True:
                if self._prune_cancelled_locked():
                    condition.notify_all()
                if self._pending:
                    first = self._pending.popleft()
                    first.in_pending = False
                    condition.notify_all()
                    break
                if self._closed or not block:
                    return []
                await condition.wait()

            batch = [first]
            limit = min(self.batch_size, first.batch_limit)
            if limit > 1 and self.batch_cap is not None:
                limit = max(1, min(limit, self.batch_cap(first.value, limit)))
            if limit <= 1:
                return batch

            limit, removed = self._drain_compatible_locked(batch, limit)
            if removed:
                condition.notify_all()

            # Holding the device turn already: everything that queued while it
            # was busy is in the batch, and waiting longer would idle the device.
            if len(batch) >= limit or self.batch_wait_s <= 0 or self._closed or not block:
                return batch

            deadline = loop.time() + self.batch_wait_s
            while len(batch) < limit and not self._closed:
                timeout = deadline - loop.time()
                if timeout <= 0:
                    break
                try:
                    await asyncio.wait_for(condition.wait(), timeout)
                except asyncio.TimeoutError:
                    break
                limit, removed = self._drain_compatible_locked(batch, limit)
                if removed:
                    condition.notify_all()
            return batch

    async def _run_batch(self, batch: list[_Request[T, R]]) -> None:
        active = [request for request in batch if not request.future.cancelled()]
        if not active:
            return
        started_at = time.perf_counter()
        for request in active:
            if request.started_at is None:
                request.started_at = started_at

        def charge_execution() -> None:
            elapsed = time.perf_counter() - started_at
            for request in active:
                request.execution_seconds += elapsed

        try:
            results = list(await self.handler([request.value for request in active]))
            if len(results) != len(active):
                raise RuntimeError(
                    f"stage {self.name} returned {len(results)} results for {len(active)} requests"
                )
        except asyncio.CancelledError:
            charge_execution()
            for request in active:
                if not request.future.done():
                    request.future.cancel()
                    self._record_timing(request)
            raise
        except Exception as error:
            charge_execution()
            if is_oom(error) and len(active) > 1:
                if self.empty_cache:
                    await self.empty_cache()
                midpoint = len(active) // 2
                await self._run_batch(active[:midpoint])
                await self._run_batch(active[midpoint:])
                return
            if is_oom(error) and not active[0].oom_retried:
                # One page over the limit: give back the cache and try it once more.
                active[0].oom_retried = True
                if self.empty_cache:
                    await self.empty_cache()
                await self._run_batch(active)
                return
            for request in active:
                if not request.future.done():
                    request.future.set_exception(error)
                    self._record_timing(request)
        else:
            charge_execution()
            for request, result in zip(active, results):
                if not request.future.done():
                    if isinstance(result, BaseException):
                        request.future.set_exception(result)
                    else:
                        request.future.set_result(result)
                    self._record_timing(request)

    async def _execute(self, batch: list[_Request[T, R]], *, holding_turn: bool = False) -> None:
        if all(request.future.cancelled() for request in batch):
            return

        async def run_with_optional_lock() -> None:
            use_lock = not holding_turn and self.execution_lock is not None and (
                self.needs_lock is None
                or self.needs_lock([request.value for request in batch if not request.future.cancelled()])
            )
            if use_lock:
                assert self.execution_lock is not None
                if isinstance(self.execution_lock, DeviceArbiter):
                    async with self.execution_lock.turn(self.priority):
                        await self._run_batch(batch)
                else:
                    async with self.execution_lock:
                        await self._run_batch(batch)
            else:
                await self._run_batch(batch)

        exec_task = asyncio.create_task(run_with_optional_lock(), name=f"stage:{self.name}:exec")

        def cancel_if_all_gone(_future: asyncio.Future[R]) -> None:
            if not exec_task.done() and all(request.future.cancelled() for request in batch):
                exec_task.cancel()

        for request in batch:
            request.future.add_done_callback(cancel_if_all_gone)
        if all(request.future.cancelled() for request in batch) and not exec_task.done():
            exec_task.cancel()

        try:
            await exec_task
        except asyncio.CancelledError:
            if not exec_task.done():
                # The worker task itself was cancelled externally; unwind the
                # active execution task and propagate so the worker exits.
                exec_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await exec_task
                for request in batch:
                    if not request.future.done():
                        request.future.cancel()
                raise
            # Cancellation belonged to the submitted page(s), not to the
            # persistent worker. Keep the worker alive for unrelated pages.
            for request in batch:
                if not request.future.done():
                    request.future.cancel()
                    self._record_timing(request)
            if self._closed:
                raise
        finally:
            for request in batch:
                request.future.remove_done_callback(cancel_if_all_gone)

    @staticmethod
    def _record_timing(request: _Request[T, R]) -> None:
        if request.on_timing is None or request.started_at is None:
            return
        queue_ms = max(0, round((request.started_at - request.enqueued_at) * 1000))
        execution_ms = max(0, round(request.execution_seconds * 1000))
        request.on_timing(queue_ms, execution_ms)

    async def _worker(self) -> None:
        if self.claim_device_first:
            await self._device_worker()
            return
        while True:
            batch = await self._collect_batch()
            if not batch:
                return
            await self._execute(batch)

    async def _device_worker(self) -> None:
        """Take the device turn first, then the batch: whatever is queued by then."""
        assert isinstance(self.execution_lock, DeviceArbiter)
        while await self._wait_for_work():
            async with self.execution_lock.turn(self.priority):
                batch = await self._collect_batch(block=False)
                if batch:
                    await self._execute(batch, holding_turn=True)
