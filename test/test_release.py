import hashlib
import json
import os
from pathlib import Path
import tempfile
import tomllib
import unittest

from packaging.version import Version

from scripts.prepare_release import prepare


ROOT = Path(__file__).resolve().parents[1]


def manifest(name):
    raw = (ROOT / name).read_text(encoding="utf-8")
    return json.loads(raw) if name.endswith(".json") else tomllib.loads(raw)


class ReleaseTests(unittest.TestCase):
    def test_app_versions_match(self):
        config = manifest("src-tauri/tauri.conf.json")
        version = config["version"]
        for name in ("package.json", "front/package.json", "front/package-lock.json"):
            self.assertEqual(manifest(name)["version"], version, name)
        packages = manifest("front/package-lock.json")["packages"]
        for key in ("", ".."):
            self.assertEqual(packages[key]["version"], version)
        self.assertEqual(manifest("src-tauri/Cargo.toml")["package"]["version"], version)
        self.assertEqual(manifest("pyproject.toml")["project"]["version"], version)
        for lock, name in (("src-tauri/Cargo.lock", "manga-translator"), ("uv.lock", "manga-image-translator")):
            versions = [Version(p["version"]) for p in manifest(lock)["package"] if p["name"] == name]
            self.assertEqual(versions, [Version(version)], lock)
        wix = config["bundle"]["windows"]["wix"]["version"]
        self.assertEqual(wix.split(".")[:3], version.split("-")[0].split("."))
        ref = os.getenv("GITHUB_REF", "")
        if ref.startswith("refs/tags/v"):
            self.assertEqual(ref, f"refs/tags/v{version}")

    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.dist = self.root / "dist"
        for name in ("a.msi", "cab1.cab", "cab2.cab", "a.dmg", "A B.AppImage"):
            (self.root / name).write_bytes(b"test")

    def test_split_reassembly_and_checksums(self):
        data = b"0123456789"
        (self.root / "A B.AppImage").write_bytes(data)
        prepare(self.root, self.dist, part_size=4)
        parts = sorted(self.dist.glob("A-B.AppImage.part*"))
        self.assertEqual([p.stat().st_size for p in parts], [4, 4, 2])
        self.assertEqual(b"".join(p.read_bytes() for p in parts), data)
        lines = (self.dist / "SHA256SUMS.txt").read_text().splitlines()
        self.assertEqual(len(lines), 7)
        for line in lines:
            digest, name = line.split("  ")
            self.assertEqual(hashlib.sha256((self.dist / name).read_bytes()).hexdigest(), digest)

    def test_rejects_missing_and_empty_media(self):
        (self.root / "a.dmg").unlink()
        with self.assertRaisesRegex(ValueError, "dmg"):
            prepare(self.root, self.dist)
        (self.root / "a.dmg").touch()
        with self.assertRaisesRegex(ValueError, "Empty"):
            prepare(self.root, self.dist)
