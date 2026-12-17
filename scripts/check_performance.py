"""Repeat the four-page API scenario in one process to catch large regressions."""

import argparse
import gc
import os
from pathlib import Path
import platform
from statistics import median
import time
import unittest

import psutil

from test.test_golden_path_e2e import GoldenPathBackendE2ETests


def batch() -> float:
    case = GoldenPathBackendE2ETests("test_full_golden_path_multivolume_import_translate_preview_export")
    start = time.perf_counter()
    result = unittest.TestResult()
    case.run(result)
    elapsed = time.perf_counter() - start
    if not result.wasSuccessful() or result.skipped:
        raise RuntimeError(f"Benchmark workload failed: {result.errors + result.failures + result.skipped}")
    return elapsed


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--batches", type=int, default=5, help="Repeated four-page runs after warmup")
    batches = parser.parse_args().batches
    if batches < 3:
        parser.error("--batches must be at least 3 for the rolling median")
    process = psutil.Process()
    batch()  # Exclude lazy imports and cache initialization.
    gc.collect()
    baseline = process.memory_info().rss
    times = []
    retained = []
    for _ in range(batches):
        times.append(batch())
        gc.collect()
        retained.append((process.memory_info().rss - baseline) / 2**20)

    seconds = median(times)
    growth = median(retained[-3:])
    report = (
        f"### {platform.system()} four-page API benchmark (synthetic translation)\n"
        f"- Median of {batches} batches: {seconds:.3f} s\n"
        f"- Warm RSS: {baseline / 2**20:.1f} MiB\n"
        f"- Retained RSS delta after each batch (MiB): {', '.join(f'{v:.1f}' for v in retained)}\n"
    )
    print(report)
    if summary := os.getenv("GITHUB_STEP_SUMMARY"):
        with Path(summary).open("a", encoding="utf-8") as file:
            file.write(report)
    # Shared hosts have noisy timings. Only gate sustained, substantial changes.
    if seconds > 3 or growth > 64:
        raise SystemExit("Four-page median exceeded 3 s or median retained growth exceeded 64 MiB")


if __name__ == "__main__":
    main()
