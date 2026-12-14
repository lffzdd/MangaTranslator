from __future__ import annotations

import argparse
import os
import secrets
import sys
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

# On Apple silicon PyTorch keeps freed GPU memory cached and, by default, lets
# it grow past what the machine can spare; it then fills swap and every later
# page slows down. Past this share of the GPU's recommended working set it
# hands cached blocks back first. Both ratios must be set before torch loads;
# how many pages go into one batch is decided by server.memory_budget.
os.environ.setdefault("PYTORCH_MPS_LOW_WATERMARK_RATIO", "0.6")
# The hard limit, at the GPU's recommended working set (PyTorch's default lets
# it reach 1.7 times that, deep into swap). Past it a step fails with "out of
# memory", which the stage scheduler catches: it splits the batch, or empties
# the cache and retries a single page, instead of the machine slowing to a crawl.
os.environ.setdefault("PYTORCH_MPS_HIGH_WATERMARK_RATIO", "1.0")
# NVIDIA: grow memory in segments that can be extended, instead of fixed blocks,
# so pages of different sizes do not fragment the cache (PyTorch's own remedy).
os.environ.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

from server.api import create_app


def parse_arguments() -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="MangaTranslator desktop engine")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8000)
    parser.add_argument("--nonce", default=os.getenv("MT_WEB_NONCE"))
    parser.add_argument(
        "--data-dir",
        type=Path,
        default=Path(os.getenv("MANGA_TRANSLATOR_DATA_DIR", ".local-data")),
    )
    parser.add_argument("--model-dir", type=Path)
    parser.add_argument(
        "--parent-pid",
        type=int,
        default=int(os.getenv("MT_PARENT_PID") or 0) or None,
        help="Exit when this process (the desktop app) is gone.",
    )
    parser.add_argument(
        "--device",
        choices=("auto", "cpu", "gpu", "limited"),
        default="limited",
    )
    return parser.parse_args()


def build_app(args: argparse.Namespace):
    os.environ["MANGA_TRANSLATOR_DEVICE"] = args.device
    from server.memory import limit_cuda_memory
    limit_cuda_memory()
    return create_app(
        data_dir=args.data_dir,
        model_dir=args.model_dir or args.data_dir / "models",
        nonce=args.nonce or secrets.token_hex(32),
    )


def parent_alive(pid: int) -> bool:
    """Whether the app that started the engine still runs (and is still its parent)."""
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


def watch_parent(pid: int, server, interval: float = 2.0, grace: float = 30.0) -> threading.Thread:
    """Shuts the engine down when the desktop app is gone.

    The app starts the engine in its own process group (so it can stop it as a
    group), which means a Ctrl+C in a terminal, or the app being killed, never
    reaches the engine. Without this it keeps running on its own.
    """

    def run() -> None:
        while parent_alive(pid):
            time.sleep(interval)
        print(f"[engine] the desktop app (pid {pid}) is gone; shutting down", flush=True)
        server.should_exit = True
        # A shutdown stuck behind work in progress must not leave the engine behind.
        time.sleep(grace)
        os._exit(0)

    thread = threading.Thread(target=run, name="parent-watch", daemon=True)
    thread.start()
    return thread


if __name__ != "__main__":
    # ASGI discovery path for local development (`uvicorn server.main:app`).
    app = create_app(nonce=os.getenv("MT_WEB_NONCE"))
else:
    import uvicorn

    arguments = parse_arguments()
    asgi_app = build_app(arguments)
    config = uvicorn.Config(asgi_app, host=arguments.host, port=arguments.port)
    uvicorn_server = uvicorn.Server(config)
    asgi_app.state.uvicorn_server = uvicorn_server
    if arguments.parent_pid:
        watch_parent(arguments.parent_pid, uvicorn_server)
    uvicorn_server.run()
