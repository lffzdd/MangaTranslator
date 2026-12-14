"""What a lab trial's pipeline held after each step, kept on disk.

A trial can then be continued, or rerun from any step with other settings,
without running the steps before it again; also after the engine restarts.

Each step's state is the page's whole pipeline context, pickled. Pictures in
it (numpy arrays and PIL images) are stored once per trial as lossless files
named by their content, so the steps share the page, the masks and so on.
A rerun starts a new trial that hard-links its parent's files.

The files are written and read only by this engine, in its own data folder.
"""
from __future__ import annotations

import hashlib
import io
import os
import pickle
import re
import shutil
import tempfile
import threading
from pathlib import Path
from typing import Any

#: The steps whose state can be kept, in pipeline order.
STAGES = ("preprocess", "detection", "ocr", "merge", "translation", "mask", "inpainting")
_TRIAL_ID = re.compile(r"^[A-Za-z0-9_-]{1,80}$")
#: Pictures smaller than this stay inside the pickle.
_MIN_BLOB_BYTES = 64 * 1024


class TrialMissing(RuntimeError):
    """The trial, or the step asked for, is no longer kept."""


class _Pickler(pickle.Pickler):
    def __init__(self, file: io.BytesIO, blobs: Path) -> None:
        super().__init__(file, protocol=pickle.HIGHEST_PROTOCOL)
        self.blobs = blobs

    def persistent_id(self, obj: Any) -> Any:  # noqa: D102 - pickle hook
        import numpy as np
        from PIL import Image

        if isinstance(obj, np.ndarray) and obj.nbytes >= _MIN_BLOB_BYTES and obj.dtype != object:
            return ("nd", self._put_array(obj))
        if isinstance(obj, Image.Image) and obj.mode in ("RGB", "RGBA", "L", "LA", "P") and obj.width * obj.height * 3 >= _MIN_BLOB_BYTES:
            return ("pil", self._put_image(obj))
        return None

    def _put_array(self, array: Any) -> str:
        import cv2
        import numpy as np

        data = np.ascontiguousarray(array)
        digest = hashlib.blake2b(digest_size=16)
        digest.update(f"{data.dtype.str}{data.shape}".encode())
        digest.update(memoryview(data).cast("B"))
        as_png = data.dtype == np.uint8 and (data.ndim == 2 or (data.ndim == 3 and data.shape[2] in (3, 4)))
        name = f"{digest.hexdigest()}.{'png' if as_png else 'npy'}"
        path = self.blobs / name
        if not path.exists():
            if as_png:
                ok, encoded = cv2.imencode(".png", data, [cv2.IMWRITE_PNG_COMPRESSION, 1])
                if not ok:
                    raise ValueError("could not encode a step picture")
                _write_atomic(path, encoded.tobytes())
            else:
                buffer = io.BytesIO()
                np.save(buffer, data, allow_pickle=False)
                _write_atomic(path, buffer.getvalue())
        return name

    def _put_image(self, image: Any) -> str:
        digest = hashlib.blake2b(digest_size=16)
        digest.update(f"{image.mode}{image.size}".encode())
        digest.update(image.tobytes())
        if image.mode == "P":
            digest.update(bytes(image.getpalette() or []))
        name = f"{digest.hexdigest()}.pil.png"
        path = self.blobs / name
        if not path.exists():
            buffer = io.BytesIO()
            image.save(buffer, "PNG", compress_level=1)
            _write_atomic(path, buffer.getvalue())
        return name


class _Unpickler(pickle.Unpickler):
    def __init__(self, file: io.BytesIO, blobs: Path) -> None:
        super().__init__(file)
        self.blobs = blobs

    def persistent_load(self, pid: Any) -> Any:  # noqa: D102 - pickle hook
        kind, name = pid
        if "/" in name or "\\" in name or name.startswith("."):
            raise pickle.UnpicklingError("bad step picture name")
        data = (self.blobs / name).read_bytes()
        if kind == "pil":
            from PIL import Image

            with Image.open(io.BytesIO(data)) as opened:
                opened.load()
                return opened.copy()
        import numpy as np

        if name.endswith(".npy"):
            return np.load(io.BytesIO(data), allow_pickle=False)
        import cv2

        array = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_UNCHANGED)
        if array is None:
            raise pickle.UnpicklingError("could not decode a step picture")
        return array


def _write_atomic(path: Path, data: bytes) -> None:
    handle, temporary = tempfile.mkstemp(dir=path.parent, prefix=".tmp-")
    try:
        with os.fdopen(handle, "wb") as file:
            file.write(data)
        os.replace(temporary, path)
    except BaseException:
        Path(temporary).unlink(missing_ok=True)
        raise


class TrialStore:
    """Lab trials' per-step state in ``root``; the newest ``max_trials`` are kept."""

    def __init__(self, root: Path | None = None, max_trials: int = 8) -> None:
        self._root = root
        self.max_trials = max_trials
        self._lock = threading.Lock()

    @property
    def root(self) -> Path:
        if self._root is None:
            self._root = Path(tempfile.mkdtemp(prefix="manga-lab-trials-"))
        self._root.mkdir(parents=True, exist_ok=True)
        return self._root

    @staticmethod
    def valid_id(trial_id: str) -> bool:
        return bool(_TRIAL_ID.match(trial_id or ""))

    def _dir(self, trial_id: str) -> Path:
        if not self.valid_id(trial_id):
            raise ValueError("bad trial id")
        return self.root / trial_id

    @staticmethod
    def _check_stage(stage: str) -> None:
        if stage not in STAGES:
            raise ValueError(f"no kept state for step '{stage}'")

    def save(self, trial_id: str, stage: str, context: Any) -> None:
        """Keep the pipeline context as it is after ``stage``."""
        self._check_stage(stage)
        folder = self._dir(trial_id)
        blobs = folder / "blobs"
        with self._lock:
            blobs.mkdir(parents=True, exist_ok=True)
            buffer = io.BytesIO()
            _Pickler(buffer, blobs).dump(dict(context))
            _write_atomic(folder / f"{stage}.pkl", buffer.getvalue())
            os.utime(folder)
            self._evict(keep=trial_id)

    def load(self, trial_id: str, stage: str) -> dict[str, Any]:
        """The context as it was after ``stage``. Raises TrialMissing."""
        self._check_stage(stage)
        folder = self._dir(trial_id)
        path = folder / f"{stage}.pkl"
        with self._lock:
            try:
                data = path.read_bytes()
                state = _Unpickler(io.BytesIO(data), folder / "blobs").load()
            except FileNotFoundError as error:
                raise TrialMissing(f"trial {trial_id} has no kept state after {stage}") from error
            os.utime(folder)
        return state

    def has(self, trial_id: str, stage: str) -> bool:
        self._check_stage(stage)
        return (self._dir(trial_id) / f"{stage}.pkl").exists()

    def fork(self, parent: str, child: str, upto: str) -> None:
        """Start ``child`` with ``parent``'s state for every step up to ``upto``."""
        self._check_stage(upto)
        source, target = self._dir(parent), self._dir(child)
        if source == target:
            return
        with self._lock:
            if not source.exists():
                raise TrialMissing(f"trial {parent} is no longer kept")
            shutil.rmtree(target, ignore_errors=True)
            (target / "blobs").mkdir(parents=True)
            for blob in (source / "blobs").iterdir():
                _link(blob, target / "blobs" / blob.name)
            for stage in STAGES[: STAGES.index(upto) + 1]:
                state = source / f"{stage}.pkl"
                if state.exists():
                    _link(state, target / state.name)
            self._evict(keep=child)

    def _evict(self, keep: str) -> None:
        trials = [path for path in self.root.iterdir() if path.is_dir() and self.valid_id(path.name)]
        trials.sort(key=lambda path: path.stat().st_mtime, reverse=True)
        kept = 0
        for path in trials:
            if path.name == keep or kept < self.max_trials - 1:
                kept += path.name != keep
                continue
            shutil.rmtree(path, ignore_errors=True)


def _link(source: Path, target: Path) -> None:
    try:
        os.link(source, target)
    except OSError:
        shutil.copy2(source, target)
