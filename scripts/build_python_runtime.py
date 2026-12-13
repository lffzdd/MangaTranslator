#!/usr/bin/env python3
"""Build the native, relocatable Python 3.11 runtime bundled by Tauri."""

from __future__ import annotations

import argparse
import gzip
import hashlib
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path
from typing import BinaryIO


RELEASE = "20260901"
PYTHON_VERSION = "3.11.16"
TARGETS = {
    "macos-arm64": "aarch64-apple-darwin",
    "windows-x64": "x86_64-pc-windows-msvc",
    "linux-x64": "x86_64-unknown-linux-gnu",
}
ARCHIVE_CHUNK_SIZE = 900 * 1024 * 1024


class ChunkedArchiveWriter:
    """Write one logical archive as installer-safe files while hashing it."""

    def __init__(self, archive: Path, chunk_size: int) -> None:
        self.archive = archive
        self.chunk_size = chunk_size
        self.digest = hashlib.sha256()
        self.parts: list[Path] = []
        self._current: BinaryIO | None = None
        self._current_size = 0
        self._total_size = 0

    def _open_part(self) -> None:
        part = self.archive.with_name(f"{self.archive.name}.part-{len(self.parts):03d}")
        self.parts.append(part)
        self._current = part.open("wb")
        self._current_size = 0

    def write(self, data: bytes) -> int:
        view = memoryview(data)
        written = 0
        while view:
            if self._current is None:
                self._open_part()
            remaining = self.chunk_size - self._current_size
            piece = view[:remaining]
            assert self._current is not None
            count = self._current.write(piece)
            if count != len(piece):
                raise OSError("short write while creating runtime archive")
            self.digest.update(piece)
            self._current_size += count
            self._total_size += count
            written += count
            view = view[count:]
            if self._current_size == self.chunk_size:
                self._current.close()
                self._current = None
        return written

    def tell(self) -> int:
        return self._total_size

    def flush(self) -> None:
        if self._current is not None:
            self._current.flush()

    def close(self) -> list[Path]:
        if self._current is not None:
            self._current.close()
            self._current = None
        if len(self.parts) == 1:
            self.parts[0].replace(self.archive)
            self.parts = [self.archive]
        return self.parts


def archive_runtime(
    destination: Path,
    archive: Path,
    *,
    chunk_size: int = ARCHIVE_CHUNK_SIZE,
    consume_source: bool = False,
) -> list[Path]:
    """Store the runtime as a logical archive split below installer file limits."""
    archive.unlink(missing_ok=True)
    archive.with_suffix(f"{archive.suffix}.sha256").unlink(missing_ok=True)
    for stale_part in archive.parent.glob(f"{archive.name}.part-*"):
        stale_part.unlink()
    expanded_size = sum(path.stat().st_size for path in destination.rglob("*") if path.is_file())
    writer = ChunkedArchiveWriter(archive, chunk_size)
    try:
        with gzip.GzipFile(fileobj=writer, mode="wb", compresslevel=6, mtime=0) as compressed:
            with tarfile.open(fileobj=compressed, mode="w|") as bundle:
                bundle.add(destination, arcname="python", recursive=False)
                for path in sorted(destination.rglob("*")):
                    relative = path.relative_to(destination)
                    bundle.add(path, arcname=Path("python") / relative, recursive=False)
                    if consume_source and not path.is_dir():
                        path.unlink()
    finally:
        parts = writer.close()
    if consume_source:
        shutil.rmtree(destination)
    digest = writer.digest.hexdigest()
    archive.with_suffix(f"{archive.suffix}.sha256").write_text(
        f"{digest}  {archive.name}\n",
        encoding="ascii",
    )
    archived_size = sum(path.stat().st_size for path in parts)
    print(
        f"Archived runtime: {archive} "
        f"({expanded_size / 1024**3:.2f} GiB -> {archived_size / 1024**3:.2f} GiB, "
        f"parts={len(parts)}, sha256={digest})"
    )
    return parts


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("--output", type=Path, default=Path("runtime"))
    parser.add_argument("--cache", type=Path, default=Path(".runtime-cache"))
    parser.add_argument(
        "--keep-expanded",
        action="store_true",
        help="keep runtime/python for local diagnostics instead of emitting the installer archive only",
    )
    args = parser.parse_args()

    triple = TARGETS[args.target]
    archive_name = f"cpython-{PYTHON_VERSION}+{RELEASE}-{triple}-install_only_stripped.tar.gz"
    url = f"https://github.com/astral-sh/python-build-standalone/releases/download/{RELEASE}/{archive_name}"
    args.cache.mkdir(parents=True, exist_ok=True)
    archive = args.cache / archive_name
    if not archive.exists():
        print(f"Downloading {url}")
        urllib.request.urlretrieve(url, archive)

    destination = args.output / "python"
    if destination.exists():
        shutil.rmtree(destination)
    args.output.mkdir(parents=True, exist_ok=True)
    with tarfile.open(archive) as source:
        source.extractall(args.output, filter="data")

    python = destination / ("python.exe" if args.target == "windows-x64" else "bin/python3")
    if not python.is_file():
        raise SystemExit(f"runtime archive did not contain {python}")
    requirements = args.cache / f"requirements-{args.target}.txt"
    subprocess.run(
        [
            "uv",
            "export",
            "--locked",
            "--no-emit-project",
            "--no-dev",
            # torch/torchvision come from the PyTorch CUDA index on Windows and
            # Linux; pip only sees PyPI unless the index URLs are emitted.
            "--emit-index-url",
            "--format",
            "requirements.txt",
            "--output-file",
            str(requirements),
        ],
        check=True,
        cwd=Path(__file__).resolve().parent.parent,
    )
    subprocess.run(
        [str(python), "-m", "pip", "install", "--no-cache-dir", "--require-hashes", "-r", str(requirements)],
        check=True,
    )
    subprocess.run(
        [
            str(python),
            "-c",
            (
                "import sys; import cv2, fastapi, manga_translator, torch; "
                "assert sys.version_info[:2] == (3, 11); "
                "assert torch.__version__.split('+')[0] == '2.11.0'; "
                + (
                    "assert torch.version.cuda == '12.8'; "
                    "device = torch.device('cuda' if torch.cuda.is_available() else 'cpu'); "
                    "assert torch.cuda.is_available() or device.type == 'cpu'; "
                    if args.target in {"windows-x64", "linux-x64"}
                    else "device = torch.device('mps' if torch.backends.mps.is_available() else 'cpu'); "
                )
                + "print(sys.version.split()[0], torch.__version__, torch.version.cuda, device)"
            ),
        ],
        check=True,
        cwd=Path(__file__).resolve().parent.parent,
    )
    if not args.keep_expanded:
        archive_runtime(
            destination,
            args.output / f"python-{args.target}.tar.gz",
            consume_source=True,
        )


if __name__ == "__main__":
    main()
