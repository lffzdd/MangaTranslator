import subprocess
import sys
import unittest
from concurrent.futures import ThreadPoolExecutor, TimeoutError
from unittest.mock import patch

from server import parent_process


class ParentProcessTests(unittest.TestCase):
    @unittest.skipUnless(sys.platform == "win32", "Windows process handles")
    def test_waits_for_supplied_process_even_when_it_is_not_the_direct_parent(self):
        command = [sys.executable, "-c", "import sys; sys.stdin.read()"]
        with ThreadPoolExecutor(max_workers=1) as pool:
            with subprocess.Popen(command, stdin=subprocess.PIPE) as desktop:
                waiting = pool.submit(parent_process.wait_for_parent_exit, desktop.pid, 0.01)
                try:
                    with self.assertRaises(TimeoutError):
                        waiting.result(timeout=0.25)
                    self.assertIsNone(desktop.poll())
                finally:
                    desktop.stdin.close()
                desktop.wait(timeout=5)
                waiting.result(timeout=5)

    @patch("server.parent_process.os.kill")
    @patch("server.parent_process.os.getppid", return_value=123)
    def test_posix_parent_checks(self, getppid, kill):
        self.assertFalse(parent_process._posix_parent_alive(456))
        kill.assert_not_called()
        self.assertTrue(parent_process._posix_parent_alive(123))
        kill.assert_called_once_with(123, 0)
        kill.side_effect = PermissionError
        self.assertTrue(parent_process._posix_parent_alive(123))
        kill.side_effect = ProcessLookupError
        self.assertFalse(parent_process._posix_parent_alive(123))
