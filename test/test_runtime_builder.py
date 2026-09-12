import importlib.util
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
            self.assertEqual(member.mode & 0o777, 0o755)
            checksum = archive.with_suffix(".gz.sha256").read_text(encoding="ascii")
            self.assertRegex(checksum, rf"^[0-9a-f]{{64}}  {archive.name}\n$")


if __name__ == "__main__":
    unittest.main()
