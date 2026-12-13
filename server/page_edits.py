"""Edit a finished page's text regions and re-render only that page."""
from __future__ import annotations

import asyncio
import time
from typing import Any

from server.regions import apply_patch, public_view
from server.storage import Storage


class PageBusy(Exception):
    """An active job still has the page; its result would overwrite the edit."""


class PageNotEditable(Exception):
    """The page has regions but no inpainted canvas to render on."""


class PageEditor:
    def __init__(self, storage: Storage, jobs: Any, pipeline: Any) -> None:
        self.storage = storage
        self.jobs = jobs
        self.pipeline = pipeline
        # Region documents are read-modify-write files: one writer per page.
        self._locks: dict[str, asyncio.Lock] = {}

    def _lock(self, page_id: str) -> asyncio.Lock:
        return self._locks.setdefault(page_id, asyncio.Lock())

    def _ensure_idle(self, page_id: str) -> None:
        if self.jobs.is_page_busy(page_id):
            raise PageBusy(page_id)

    def _view(self, page_id: str, document: dict[str, Any]) -> dict[str, Any]:
        has_base = self.storage.read_page_base_exists(page_id)
        return public_view(document, has_base=has_base)

    async def get(self, page_id: str) -> dict[str, Any]:
        document = await asyncio.to_thread(self.storage.read_page_regions, page_id)
        return self._view(page_id, document)

    async def patch(self, page_id: str, region_id: str, changes: dict[str, Any], revision: int | None) -> dict[str, Any]:
        self._ensure_idle(page_id)
        async with self._lock(page_id):
            document = await asyncio.to_thread(self.storage.read_page_regions, page_id)
            updated = apply_patch(document, region_id, changes, revision)
            await asyncio.to_thread(self.storage.write_page_regions, page_id, updated)
            return self._view(page_id, updated)

    async def render(self, page_id: str) -> dict[str, Any]:
        self._ensure_idle(page_id)
        async with self._lock(page_id), self.jobs.page_guard(page_id):
            document = await asyncio.to_thread(self.storage.read_page_regions, page_id)
            base = await asyncio.to_thread(self.storage.read_page_base, page_id)
            if base is None or document.get("canvas") is None:
                raise PageNotEditable(page_id)
            started = time.perf_counter()
            result = await self.pipeline.render_page(document, base)
            duration_ms = max(1, round((time.perf_counter() - started) * 1000))
            page = await asyncio.to_thread(self.storage.save_page_result, page_id, result)
            document["renderedRevision"] = document.get("revision", 0)
            await asyncio.to_thread(self.storage.write_page_regions, page_id, document)
            return {"page": page, "regions": self._view(page_id, document), "durationMs": duration_ms}
