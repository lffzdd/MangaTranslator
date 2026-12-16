"""Stage verified installer downloads in a fresh directory for GitHub Releases."""

import hashlib
from pathlib import Path


def digest(path: Path) -> str:
    with path.open("rb") as file:
        return hashlib.file_digest(file, "sha256").hexdigest()


def prepare(artifacts: Path, output: Path, part_size: int = 1_900_000_000) -> None:
    if part_size <= 0:
        raise ValueError("Invalid part size")
    sources = []
    for suffix in (".dmg", ".msi", ".cab", ".AppImage"):
        files = sorted(path for path in artifacts.rglob(f"*{suffix}") if path.is_file())
        if not files or (suffix != ".cab" and len(files) != 1):
            raise ValueError(f"Unexpected number of {suffix} files: {len(files)}")
        sources.extend(files)

    output.mkdir()
    for source in sources:
        # Keep download names stable when the release host normalizes spaces.
        name = source.name.replace(" ", "-")
        size = source.stat().st_size
        if not size:
            raise ValueError(f"Empty installer component: {name}")
        if size <= part_size:
            target = output / name
            # The CI workspace shares a volume. Avoid duplicating the CUDA media.
            target.hardlink_to(source)
            continue
        if source.suffix == ".cab":
            raise ValueError("External MSI cabinets must remain intact")
        parts = []
        with source.open("rb") as stream:
            for index in range((size + part_size - 1) // part_size):
                part = output / f"{name}.part{index:02}"
                remaining = min(part_size, size - index * part_size)
                with part.open("xb") as dest:
                    while remaining:
                        chunk = stream.read(min(remaining, 2**20))
                        if not chunk:
                            raise ValueError(f"Truncated installer: {name}")
                        dest.write(chunk)
                        remaining -= len(chunk)
                parts.append(part)
        combined = hashlib.sha256()
        for part in parts:
            with part.open("rb") as stream:
                hashlib.file_digest(stream, lambda: combined)
        if combined.hexdigest() != digest(source):
            raise ValueError(f"Split installer mismatch: {name}")

    lines = [f"{digest(path)}  {path.name}\n" for path in sorted(output.iterdir())]
    (output / "SHA256SUMS.txt").write_text("".join(lines), encoding="utf-8", newline="\n")


if __name__ == "__main__":
    prepare(Path("artifacts"), Path("dist"))
