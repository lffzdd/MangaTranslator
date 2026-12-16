"""Monitor the desktop process that launched the engine."""

import os
import sys
import time


def wait_for_parent_exit(pid: int, interval: float) -> None:
    if sys.platform == "win32":
        _wait_windows(pid)
        return
    while _posix_parent_alive(pid):
        time.sleep(interval)


def _wait_windows(pid: int) -> None:
    import _winapi

    # The venv launcher can be our immediate parent. Wait on the desktop
    # process itself, keeping one handle so PID reuse cannot change the target.
    try:
        handle = _winapi.OpenProcess(_winapi.SYNCHRONIZE, False, pid)
    except OSError as exc:
        if exc.winerror == 87:  # ERROR_INVALID_PARAMETER: PID no longer exists
            return
        raise
    try:
        _winapi.WaitForSingleObject(handle, _winapi.INFINITE)
    finally:
        _winapi.CloseHandle(handle)


def _posix_parent_alive(pid: int) -> bool:
    if os.getppid() != pid:
        # Reparented: the app is gone even if its pid was reused.
        return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True
