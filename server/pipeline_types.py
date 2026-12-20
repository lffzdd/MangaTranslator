"""Shared job and stage contracts, independent of the inference engine."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass, field
from typing import Any, Protocol

from server.credentials import Credential
from server.pipeline_limits import derive_pipeline_limits


# The optional metadata channel is intentionally internal to the pipeline.  It
# lets the job manager distinguish a stage's execution from time spent waiting
# in its bounded queue without turning timing updates into visible phases.
class ProgressHook(Protocol):
    async def __call__(
        self,
        phase: str,
        amount: float | None,
        metadata: dict[str, Any] | None = None,
        /,
    ) -> None: ...


PHASES = (
    "preprocessing",
    "detection",
    "ocr",
    "text_merge",
    "translation",
    "mask",
    "inpainting",
    "rendering",
)


@dataclass(frozen=True, slots=True)
class PageOutput:
    """A translated page plus what is needed to re-render it after edits.

    ``regions`` is the region document (see server.regions) and ``base`` the
    inpainted canvas PNG; either may be None when it could not be captured.
    """

    result: bytes
    regions: dict[str, Any] | None = None
    base: bytes | None = None
    #: Intermediate files of a lab trial, kept only when the job config asks
    #: for ``keepSteps``; names are Storage.STEP_FILES:
    #: ``mask`` the final inpainting mask (white = repainted);
    #: ``prepared`` the page after colorizing/upscaling, when that ran;
    #: ``db`` the detector's text probability map; ``candidates`` the regions
    #: detection considered (JSON); ``fragments`` the detector's text pixels
    #: (255 kept for a text line, 128 dropped); ``crf`` the kept pixels
    #: snapped to the page's strokes, before widening; ``textmap`` the
    #: detector's text pixels with how sure it is of each (grey PNG).
    steps: dict[str, bytes] | None = None
    #: Per-page translation telemetry (token/cache/retry/model counts), when recorded.
    usage: dict[str, Any] | None = None


@dataclass(frozen=True, slots=True)
class JobConfig:
    payload: dict[str, Any]
    credential_handle: str | None

    def materialize(self, credential: Credential | None) -> dict[str, Any]:
        # The persisted payload never contains a credential. A short-lived copy
        # is made for the core translator and discarded with the job.
        payload = dict(self.payload)
        translator = dict(payload.get("translator") or {})
        translator.pop("api_key", None)
        translator["credential_handle"] = self.credential_handle
        if credential is not None:
            translator["api_key"] = credential.secret
        payload["translator"] = translator
        return payload


@dataclass(frozen=True, slots=True)
class PipelinePolicy:
    """Execution limits carried in the immutable persisted job snapshot."""

    max_concurrency: int
    batch_size: int
    worker_concurrency: int
    vram_profile: str
    in_flight: int

    @classmethod
    def from_payload(cls, payload: dict[str, Any]) -> "PipelinePolicy":
        limits = derive_pipeline_limits(payload)
        return cls(
            max_concurrency=limits.concurrency,
            batch_size=limits.batch_size,
            worker_concurrency=limits.worker_concurrency,
            vram_profile=limits.vram_profile,
            in_flight=limits.in_flight,
        )


@dataclass(slots=True)
class PageWork:
    source: bytes
    job_config: JobConfig
    credential: Credential | None
    progress: ProgressHook
    cancellation: asyncio.Event
    resume_gate: asyncio.Event
    policy: "PipelinePolicy | None" = None
    translation_slots: Any = None  # server.admission.AdaptiveLimiter
    image: Any = None
    core_config: Any = None
    translator: Any = None
    context: Any = None
    completed_early: bool = False
    regions: dict[str, Any] | None = None
    base: bytes | None = None
    steps: dict[str, bytes] | None = None
    #: Per-page translation telemetry (token/cache/retry/model counts), when recorded.
    usage: dict[str, Any] | None = None
    execution_breakdown: dict[str, int] = field(default_factory=dict)
    queue_breakdown: dict[str, int] = field(default_factory=dict)
    usage: Any = None  # manga_translator.translators.usage.TranslationUsage | None

    async def checkpoint(self, phase: str) -> None:
        if self.cancellation.is_set():
            raise asyncio.CancelledError
        # The gate wait lives in the job's progress callback: that is the only
        # place that can account a parked page towards pause quiescence.
        await self.progress(phase, None)
        if self.cancellation.is_set():
            raise asyncio.CancelledError

    def record_stage_timing(self, phase: str, queue_ms: int, execution_ms: int) -> None:
        self.queue_breakdown[phase] = self.queue_breakdown.get(phase, 0) + queue_ms
        self.execution_breakdown[phase] = (
            self.execution_breakdown.get(phase, 0) + execution_ms
        )
