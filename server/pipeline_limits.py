"""Numeric pipeline policy. The JSON in resources/ is the only source of these values."""
from __future__ import annotations

import json
import os
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any


SPEC_FILENAME = "pipeline-limits.json"


@dataclass(frozen=True, slots=True)
class PipelineLimitSpec:
    min_value: int
    max_concurrency: int
    default_concurrency: int
    recommended_concurrency: int
    default_batch_size: int
    auto_batch_cap: int
    max_batch_size: int
    advanced_batch_slider_max: int
    max_in_flight: int
    max_worker_concurrency: int
    stage_queue_size: int
    stage_batch_ceiling: int
    gpu_stage_workers: int
    cpu_stage_workers: int
    translation_stage_workers: int
    batch_wait_ms: int


@dataclass(frozen=True, slots=True)
class DerivedPipelineLimits:
    """Each limit is for one resource and nothing else.

    - concurrency: translation requests at once (the service's limit), the
      starting ceiling of translation's adaptive limiter.
    - batch_size: the most pages in one GPU batch; the memory budget decides
      how many of those fit at a time.
    - in_flight: the most pages inside the pipeline at once. Within it, pages
      are let in by memory (server.admission); it only bounds the queues.
    """

    vram_profile: str
    concurrency: int
    batch_size: int
    in_flight: int
    worker_concurrency: int


def _spec_path() -> Path:
    here = Path(__file__).resolve()
    candidates = [
        here.parents[1] / "resources" / SPEC_FILENAME,
        Path.cwd() / "resources" / SPEC_FILENAME,
    ]
    extra = os.environ.get("MANGA_TRANSLATOR_RESOURCES")
    if extra:
        candidates.insert(0, Path(extra) / SPEC_FILENAME)
    for path in candidates:
        if path.is_file():
            return path
    raise FileNotFoundError(
        f"{SPEC_FILENAME} is missing; admission limits cannot be invented at runtime"
    )


@lru_cache(maxsize=1)
def load_spec() -> PipelineLimitSpec:
    payload = json.loads(_spec_path().read_text(encoding="utf-8"))
    return PipelineLimitSpec(
        min_value=int(payload["minValue"]),
        max_concurrency=int(payload["maxConcurrency"]),
        default_concurrency=int(payload["defaultConcurrency"]),
        recommended_concurrency=int(payload["recommendedConcurrency"]),
        default_batch_size=int(payload["defaultBatchSize"]),
        auto_batch_cap=int(payload["autoBatchCap"]),
        max_batch_size=int(payload["maxBatchSize"]),
        advanced_batch_slider_max=int(payload["advancedBatchSliderMax"]),
        max_in_flight=int(payload["maxInFlight"]),
        max_worker_concurrency=int(payload["maxWorkerConcurrency"]),
        stage_queue_size=int(payload["stageQueueSize"]),
        stage_batch_ceiling=int(payload["stageBatchCeiling"]),
        gpu_stage_workers=int(payload["gpuStageWorkers"]),
        cpu_stage_workers=int(payload["cpuStageWorkers"]),
        translation_stage_workers=int(payload["translationStageWorkers"]),
        batch_wait_ms=int(payload["batchWaitMs"]),
    )


def bounded(value: Any, default: int, upper: int, *, lower: int | None = None) -> int:
    floor = load_spec().min_value if lower is None else lower
    try:
        return max(floor, min(int(value), upper))
    except (TypeError, ValueError):
        return default


def derive_pipeline_limits(payload: dict[str, Any]) -> DerivedPipelineLimits:
    spec = load_spec()
    profile = str(payload.get("vram_profile") or "auto").lower()
    if profile == "low":
        one = spec.min_value
        return DerivedPipelineLimits(profile, one, one, one, one)

    concurrency = bounded(
        payload.get("concurrency", payload.get("max_concurrency", spec.min_value)),
        spec.min_value,
        spec.max_concurrency,
    )
    workers = bounded(
        payload.get("worker_concurrency", spec.min_value),
        spec.min_value,
        spec.max_worker_concurrency,
    )
    if "batch_size" in payload and payload.get("batch_size") is not None:
        batch_size = bounded(payload.get("batch_size"), spec.min_value, spec.max_batch_size)
    elif profile == "high":
        batch_size = spec.max_batch_size
    else:
        batch_size = spec.auto_batch_cap
    if profile == "auto":
        batch_size = min(batch_size, spec.auto_batch_cap)

    in_flight = spec.max_in_flight
    if "prefetch_concurrency" in payload and payload.get("prefetch_concurrency") is not None:
        in_flight = bounded(payload.get("prefetch_concurrency"), spec.min_value, spec.max_in_flight)
    return DerivedPipelineLimits(profile, concurrency, batch_size, in_flight, workers)
