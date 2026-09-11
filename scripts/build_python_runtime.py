#!/usr/bin/env python3
"""Build the native, relocatable Python 3.11 runtime bundled by Tauri."""

from __future__ import annotations

import argparse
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


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("target", choices=TARGETS)
    parser.add_argument("--output", type=Path, default=Path("runtime"))
    parser.add_argument("--cache", type=Path, default=Path(".runtime-cache"))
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
                "print(sys.version.split()[0], torch.__version__, torch.cuda.is_available())"
            ),
        ],
        check=True,
        cwd=Path(__file__).resolve().parent.parent,
    )


if __name__ == "__main__":
    main()
