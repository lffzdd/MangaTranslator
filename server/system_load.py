"""How loaded the machine is right now: memory, swap and power.

Cheap enough to poll every few seconds while a benchmark runs, so a run can
record the state it ran in and two runs can be compared fairly.
"""

from __future__ import annotations

import functools
import subprocess
import sys
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parent.parent


@functools.cache
def engine_version() -> str:
    """The package version, plus the commit when running from a checkout."""
    version = "unknown"
    try:
        import tomllib

        version = tomllib.loads((ROOT / "pyproject.toml").read_text(encoding="utf-8"))["project"]["version"]
    except Exception:
        pass
    try:
        commit = subprocess.run(
            ["git", "rev-parse", "--short", "HEAD"], cwd=ROOT, capture_output=True, text=True, timeout=2
        ).stdout.strip()
        if commit:
            version = f"{version}+{commit}"
    except Exception:
        pass
    return version


def _low_power_mode() -> bool | None:
    if sys.platform != "darwin":
        return None
    try:
        out = subprocess.run(["pmset", "-g"], capture_output=True, text=True, timeout=2).stdout
    except Exception:
        return None
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 2 and parts[0] == "lowpowermode":
            return parts[1] == "1"
    return None


def get_system_load() -> dict[str, Any]:
    load: dict[str, Any] = {
        "memoryTotal": None,
        "memoryAvailable": None,
        "swapUsed": None,
        "swapTotal": None,
        "onPower": None,
        "lowPower": _low_power_mode(),
        "engineVersion": engine_version(),
    }
    try:
        import psutil

        memory = psutil.virtual_memory()
        swap = psutil.swap_memory()
        load.update(memoryTotal=memory.total, memoryAvailable=memory.available, swapUsed=swap.used, swapTotal=swap.total)
        battery = psutil.sensors_battery()
        # A desktop has no battery: it always runs on power.
        load["onPower"] = True if battery is None else bool(battery.power_plugged)
    except Exception:
        pass
    return load
