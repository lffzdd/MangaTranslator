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


def is_oom(error: BaseException) -> bool:
    message = str(error).lower()
    return "out of memory" in message or "cuda oom" in message or "cuda error: out of memory" in message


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


class StageScheduler(Generic[T, R]):
    """A persistent bounded stage worker with optional compatible batching.

    `handler` must return exactly one result for every received item.  The
    scheduler owns queueing, batching, OOM split/retry, and per-item futures;
    callers only submit a page-local value and await its own result.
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
    ) -> None:
        self.name = name
        self.handler = handler
        self.queue: asyncio.Queue[_Request[T, R] | None] = asyncio.Queue(maxsize=max(1, queue_size))
        self.worker_concurrency = max(1, worker_concurrency)
        self.batch_size = max(1, batch_size) if supports_batch else 1
        self.batch_wait_s = max(0, batch_wait_ms) / 1000
        self.supports_batch = supports_batch
        self.empty_cache = empty_cache
        self._tasks: list[asyncio.Task[None]] = []
        self._deferred: deque[_Request[T, R]] = deque()
        self._deferred_lock = asyncio.Lock()
        self._started = False

    async def start(self) -> None:
        if self._started:
            return
        self._started = True
        self._tasks = [asyncio.create_task(self._worker(), name=f"stage:{self.name}:{index}") for index in range(self.worker_concurrency)]

    async def close(self) -> None:
        if not self._started:
            return
        self._started = False
        for _ in self._tasks:
            await self.queue.put(None)
        for task in self._tasks:
            with contextlib.suppress(asyncio.CancelledError):
                await task
        self._tasks.clear()
        async with self._deferred_lock:
            while self._deferred:
                request = self._deferred.popleft()
                if not request.future.done():
                    request.future.cancel()

    async def submit(
        self,
        value: T,
        key: Hashable = "default",
        *,
        batch_limit: int | None = None,
        on_timing: Callable[[int, int], None] | None = None,
    ) -> R:
        if not self._started:
            raise RuntimeError(f"stage scheduler {self.name} is not started")
        loop = asyncio.get_running_loop()
        future: asyncio.Future[R] = loop.create_future()
        # Awaiting put is deliberate: it is the backpressure point that stops
        # an unbounded number of high-resolution pages accumulating in RAM.
        await self.queue.put(_Request(
            value,
            key,
            future,
            max(1, min(batch_limit or self.batch_size, self.batch_size)),
            time.perf_counter(),
            on_timing,
        ))
        return await future

    async def _next(self) -> _Request[T, R] | None:
        async with self._deferred_lock:
            if self._deferred:
                return self._deferred.popleft()
        return await self.queue.get()

    async def _defer(self, request: _Request[T, R]) -> None:
        async with self._deferred_lock:
            self._deferred.append(request)

    async def _collect(self, first: _Request[T, R]) -> list[_Request[T, R]]:
        batch = [first]
        limit = min(self.batch_size, first.batch_limit)
        if limit == 1:
            return batch
        deadline = asyncio.get_running_loop().time() + self.batch_wait_s
        while len(batch) < limit:
            timeout = deadline - asyncio.get_running_loop().time()
            if timeout <= 0:
                break
            try:
                item = await asyncio.wait_for(self.queue.get(), timeout)
            except asyncio.TimeoutError:
                break
            if item is None:
                await self.queue.put(None)
                break
            if item.key == first.key:
                batch.append(item)
            else:
                await self._defer(item)
        return batch

    async def _execute(self, batch: list[_Request[T, R]]) -> None:
        started_at = time.perf_counter()
        for request in batch:
            if request.started_at is None:
                request.started_at = started_at
        def charge_execution() -> None:
            elapsed = time.perf_counter() - started_at
            for request in batch:
                request.execution_seconds += elapsed
        try:
            results = list(await self.handler([request.value for request in batch]))
            if len(results) != len(batch):
                raise RuntimeError(f"stage {self.name} returned {len(results)} results for {len(batch)} requests")
        except asyncio.CancelledError:
            charge_execution()
            # Cancellation belongs to the submitted page, not to the
            # persistent worker. Keep the worker alive for unrelated pages.
            for request in batch:
                if not request.future.done():
                    request.future.cancel()
                    self._record_timing(request)
        except Exception as error:
            charge_execution()
            if is_oom(error) and len(batch) > 1:
                if self.empty_cache:
                    await self.empty_cache()
                midpoint = len(batch) // 2
                await self._execute(batch[:midpoint])
                await self._execute(batch[midpoint:])
                return
            for request in batch:
                if not request.future.done():
                    request.future.set_exception(error)
                    self._record_timing(request)
        else:
            charge_execution()
            for request, result in zip(batch, results):
                if not request.future.done():
                    if isinstance(result, BaseException):
                        request.future.set_exception(result)
                    else:
                        request.future.set_result(result)
                    self._record_timing(request)

    @staticmethod
    def _record_timing(request: _Request[T, R]) -> None:
        if request.on_timing is None or request.started_at is None:
            return
        queue_ms = max(0, round((request.started_at - request.enqueued_at) * 1000))
        execution_ms = max(0, round(request.execution_seconds * 1000))
        request.on_timing(queue_ms, execution_ms)

    async def _worker(self) -> None:
        while True:
            first = await self._next()
            if first is None:
                return
            if first.future.cancelled():
                continue
            batch = await self._collect(first)
            await self._execute(batch)
