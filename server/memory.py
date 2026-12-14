"""How much memory the engine holds, and when it should give some back.

Two kinds of memory cost differently. Model weights take seconds to load
again, so they stay until they sit idle. The GPU cache PyTorch keeps after a
page (freed tensors it holds on to for reuse) is rebuilt in milliseconds, so
it is given back whenever work stops or the machine runs short.
"""

from __future__ import annotations

import sys
from typing import Any, Literal

GB = 1024**3

#: Below these shares of free memory (or above these of swap in use) the
#: machine is short; the engine releases cache, then idle models.
WARN_AVAILABLE, CRITICAL_AVAILABLE = 0.15, 0.08
WARN_SWAP, CRITICAL_SWAP = 0.85, 0.95

PressureLevel = Literal["normal", "warn", "critical"]


def gpu_memory() -> dict[str, int | None]:
    """GPU memory the engine holds: in use by tensors, and cached for reuse.

    On Apple silicon this lives in the shared system memory but does not show
    in the process's resident size, which is why it went unnoticed.
    """
    torch = sys.modules.get("torch")  # only if already loaded: never pay the import here
    if torch is None:
        return {"inUse": None, "cached": None}
    try:
        if torch.cuda.is_available():
            in_use, reserved = torch.cuda.memory_allocated(), torch.cuda.memory_reserved()
            # A separate card: its own memory, apart from the system's.
            card_free, card_total = torch.cuda.mem_get_info()
            return {
                "inUse": int(in_use),
                "cached": int(max(0, reserved - in_use)),
                "cardFree": int(card_free),
                "cardTotal": int(card_total),
            }
        mps = getattr(torch, "mps", None)
        if mps is not None and torch.backends.mps.is_available():
            in_use, driver = mps.current_allocated_memory(), mps.driver_allocated_memory()
            return {"inUse": int(in_use), "cached": int(max(0, driver - in_use))}
    except Exception:
        pass
    return {"inUse": None, "cached": None}


def _phys_footprint() -> int | None:
    """What macOS charges the process (Activity Monitor's "Memory"), GPU memory included.

    The resident size misses both GPU buffers and some CPU memory on Apple
    silicon, so on macOS this is the number to go by.
    """
    if sys.platform != "darwin":
        return None
    try:
        import ctypes
        import os

        class _RUsage(ctypes.Structure):
            _fields_ = [("uuid", ctypes.c_uint8 * 16)] + [
                (name, ctypes.c_uint64)
                for name in (
                    "user_time", "system_time", "pkg_idle_wkups", "interrupt_wkups", "pageins",
                    "wired_size", "resident_size", "phys_footprint", "proc_start_abstime", "proc_exit_abstime",
                )
            ]

        usage = _RUsage()
        if ctypes.CDLL("/usr/lib/libproc.dylib").proc_pid_rusage(os.getpid(), 0, ctypes.byref(usage)) != 0:
            return None
        return int(usage.phys_footprint)
    except Exception:
        return None


def process_memory() -> int:
    """The engine's memory outside the GPU driver's share."""
    footprint = _phys_footprint()
    if footprint is not None:
        gpu = gpu_memory()
        return max(0, footprint - (gpu["inUse"] or 0) - (gpu["cached"] or 0))
    try:
        import psutil

        return int(psutil.Process().memory_info().rss)
    except Exception:
        return 0


def engine_memory() -> dict[str, int | None]:
    """The engine process: its own memory plus what it holds on the GPU."""
    gpu = gpu_memory()
    footprint = _phys_footprint()
    if footprint is not None:
        process = max(0, footprint - (gpu["inUse"] or 0) - (gpu["cached"] or 0))
        return {"process": process, "gpuInUse": gpu["inUse"], "gpuCached": gpu["cached"], "total": footprint}
    process = None
    try:
        import psutil

        process = int(psutil.Process().memory_info().rss)
    except Exception:
        pass
    total = None if process is None else process + (gpu["inUse"] or 0) + (gpu["cached"] or 0)
    return {"process": process, "gpuInUse": gpu["inUse"], "gpuCached": gpu["cached"], "total": total}


def pressure_level(available: int | None, total: int | None, swap_used: int | None, swap_total: int | None) -> PressureLevel:
    level: PressureLevel = "normal"
    if available is not None and total:
        share = available / total
        if share < CRITICAL_AVAILABLE:
            return "critical"
        if share < WARN_AVAILABLE:
            level = "warn"
    if swap_used is not None and swap_total and swap_total > 2 * GB:
        share = swap_used / swap_total
        if share > CRITICAL_SWAP:
            return "critical"
        if share > WARN_SWAP:
            level = "warn"
    return level


def current_pressure() -> PressureLevel:
    try:
        import psutil

        memory, swap = psutil.virtual_memory(), psutil.swap_memory()
        return pressure_level(memory.available, memory.total, swap.used, swap.total)
    except Exception:
        return "normal"


def default_model_idle_seconds(memory_total: int | None = None) -> int:
    """How long an unused model stays loaded: shorter on smaller machines."""
    if memory_total is None:
        try:
            import psutil

            memory_total = psutil.virtual_memory().total
        except Exception:
            memory_total = None
    if memory_total is not None and memory_total <= 16 * GB + GB // 2:
        return 5 * 60
    return 15 * 60


def describe_bytes(value: int | None) -> str:
    return "—" if value is None else f"{value / GB:.1f} GB"


def memory_summary() -> dict[str, Any]:
    return {**engine_memory(), "pressure": current_pressure()}


#: NVIDIA's hard limit, the counterpart of the MPS high watermark: a share of
#: the card's own memory. Past it a step fails with "out of memory", which the
#: stage scheduler handles, instead of the Windows driver spilling into system
#: memory and every page slowing to a crawl.
CUDA_MEMORY_FRACTION = 0.95


def limit_cuda_memory(fraction: float = CUDA_MEMORY_FRACTION) -> bool:
    """Cap this process's share of every NVIDIA card. False when there is none."""
    try:
        import torch

        if not torch.cuda.is_available():
            return False
        for device in range(torch.cuda.device_count()):
            torch.cuda.set_per_process_memory_fraction(fraction, device)
        return True
    except Exception:  # an unusual build must not stop the engine starting
        return False
