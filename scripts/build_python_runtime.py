#!/usr/bin/env python3
"""Build the native, relocatable Python 3.11 runtime bundled by Tauri."""

from __future__ import annotations

import argparse
import hashlib
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path


RELEASE = "20260901"
PYTHON_VERSION = "3.11.16"
TARGETS = {
    "macos-arm64": "aarch64-apple-darwin",
    "windows-x64": "x86_64-pc-windows-msvc",
    "linux-x64": "x86_64-unknown-linux-gnu",
}


def archive_runtime(destination: Path, archive: Path) -> None:
    """Store the expanded runtime as one installer-friendly, relocatable file."""
    archive.unlink(missing_ok=True)
    with tarfile.open(archive, "w:gz", compresslevel=6) as bundle:
        bundle.add(destination, arcname="python")
    digest = hashlib.sha256()
    with archive.open("rb") as source:
        for chunk in iter(lambda: source.read(1024 * 1024), b""):
            digest.update(chunk)
    archive.with_suffix(f"{archive.suffix}.sha256").write_text(
        f"{digest.hexdigest()}  {archive.name}\n",
        encoding="ascii",
    )
    expanded_size = sum(path.stat().st_size for path in destination.rglob("*") if path.is_file())
    print(
        f"Archived runtime: {archive} "
        f"({expanded_size / 1024**3:.2f} GiB -> {archive.stat().st_size / 1024**3:.2f} GiB, "
        f"sha256={digest.hexdigest()})"
    )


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
    pip = [str(python), "-m", "pip"]
    subprocess.run([*pip, "install", "--upgrade", "pip"], check=True)
    if args.target in {"windows-x64", "linux-x64"}:
        subprocess.run(
            [*pip, "install", "torch==2.11.0", "torchvision==0.26.0", "--index-url", "https://download.pytorch.org/whl/cu128"],
            check=True,
        )
    else:
        subprocess.run([*pip, "install", "torch==2.11.0", "torchvision==0.26.0"], check=True)
    subprocess.run([*pip, "install", "-r", "requirements-uv.txt"], check=True)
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
        archive_runtime(destination, args.output / f"python-{args.target}.tar.gz")
        shutil.rmtree(destination)


if __name__ == "__main__":
    main()
