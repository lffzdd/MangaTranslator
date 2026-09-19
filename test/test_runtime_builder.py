import importlib.util
import os
import tarfile
import tempfile
import unittest
from pathlib import Path


SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "build_python_runtime.py"
SPEC = importlib.util.spec_from_file_location("build_python_runtime", SCRIPT)
assert SPEC and SPEC.loader
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)


class RuntimeBuilderTests(unittest.TestCase):
    def test_archive_has_one_python_root_and_preserves_executable_mode(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "python"
            executable = runtime / "bin" / "python3"
            executable.parent.mkdir(parents=True)
            executable.write_bytes(b"embedded-python")
            executable.chmod(0o755)

            archive = root / "python-test.tar.gz"
            MODULE.archive_runtime(runtime, archive)

            with tarfile.open(archive, "r:gz") as bundle:
                names = bundle.getnames()
                member = bundle.getmember("python/bin/python3")
            self.assertIn("python/bin/python3", names)
            # Windows filesystems do not retain POSIX executable bits. The
            # runtime archive is produced on its target platform in CI, where
            # this invariant is meaningful for macOS and Linux.
            if os.name != "nt":
                self.assertEqual(member.mode & 0o777, 0o755)
            checksum = archive.with_suffix(".gz.sha256").read_text(encoding="ascii")
            self.assertRegex(checksum, rf"^[0-9a-f]{{64}}  {archive.name}\n$")

    def test_large_archive_is_split_without_changing_the_logical_tar_stream(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            runtime = root / "python"
            payload = runtime / "bin" / "python3"
            payload.parent.mkdir(parents=True)
            payload.write_bytes(bytes(range(256)) * 32)

            archive = root / "python-test.tar.gz"
            parts = MODULE.archive_runtime(runtime, archive, chunk_size=128)

            self.assertFalse(archive.exists())
            self.assertGreater(len(parts), 1)
            joined = root / "joined.tar.gz"
            joined.write_bytes(b"".join(part.read_bytes() for part in parts))
            with tarfile.open(joined, "r:gz") as bundle:
                self.assertEqual(bundle.extractfile("python/bin/python3").read(), payload.read_bytes())


if __name__ == "__main__":
    unittest.main()
