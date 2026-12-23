"""Run the production UI against an isolated engine, with no model downloads."""

import asyncio
from contextlib import asynccontextmanager
import os
from pathlib import Path
import secrets
import socket
import sys
import tempfile
import zipfile

import uvicorn
from fastapi import FastAPI
from fastapi.staticfiles import StaticFiles

ROOT = Path(__file__).resolve().parents[1]
FRONT = ROOT / "front"
sys.path.insert(0, str(ROOT))

from server.api import create_app
from server.storage import Storage
from test.test_golden_path_e2e import ColorTransformPipeline, make_png_bytes, png_center_pixel


def leave_queue(directory: Path) -> None:
    """A data directory whose engine was closed with two volumes in the queue."""
    storage = Storage(directory)
    storage.upsert_project({"id": "p", "title": "上次的书", "sourceKind": "folder", "outputFormat": "cbz"})
    config = {"translator": {"translator": "deepseek"}}
    for n in (1, 2):
        storage.upsert_volume({"id": f"v{n}", "projectId": "p", "name": f"第{n}卷", "order": n})
        storage.save_page({"id": f"pg{n}", "projectId": "p", "volumeId": f"v{n}", "name": "1.png"}, make_png_bytes((20, 40, 60)))
        storage.create_job(f"job{n}", "p", [f"pg{n}"], config, "forgotten", kind="batch")
    storage.save_queue_order(["job1", "job2"])
    storage.update_job_state("job1", "running")
    storage.close()


async def run(directory: Path) -> int:
    colors = [(180, 30, 15), (40, 100, 200)]
    with zipfile.ZipFile(directory / "测试 漫画.cbz", "w") as archive:
        # Deliberately store pages in reverse order.
        archive.writestr("02.png", make_png_bytes(colors[1]))
        archive.writestr("01.png", make_png_bytes(colors[0]))

    nonce = secrets.token_hex(32)
    pipeline = ColorTransformPipeline()

    async def wait_while_held(*_):
        # A test that needs a volume to stay in translation creates this file.
        while (directory / "hold").exists():
            await asyncio.sleep(0.05)

    pipeline.before_page = wait_while_held
    engine = create_app(data_dir=directory, nonce=nonce, pipeline=pipeline)
    handle = engine.state.credentials.provision("deepseek", "gui-fixture")
    leave_queue(directory / "reopened")
    reopened = create_app(data_dir=directory / "reopened", nonce=nonce, pipeline=ColorTransformPipeline())
    reopened_handle = reopened.state.credentials.provision("deepseek", "gui-fixture")

    @asynccontextmanager
    async def lifespan(_):
        async with engine.router.lifespan_context(engine), reopened.router.lifespan_context(reopened):
            yield

    app = FastAPI(lifespan=lifespan)
    app.mount("/engine-reopened", reopened)
    app.mount("/engine", engine)
    app.mount("/", StaticFiles(directory=FRONT / "build/client", html=True))
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
    with socket.create_server(("127.0.0.1", 0)) as sock:
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        browser = await asyncio.create_subprocess_exec(
            "node", "node_modules/@playwright/test/cli.js", "test",
            cwd=FRONT,
            env=dict(os.environ, GUI_URL=url, GUI_NONCE=nonce, GUI_HANDLE=handle, GUI_REOPENED_HANDLE=reopened_handle, GUI_DIR=str(directory)),
        )
        task = asyncio.create_task(server.serve(sockets=[sock]))
        try:
            result = await browser.wait()
        finally:
            server.should_exit = True
            await task
    if result:
        return result

    with zipfile.ZipFile(directory / "export.cbz") as archive:
        pixels = [png_center_pixel(archive.read(name)) for name in sorted(archive.namelist())]
    expected = [tuple(255 - channel for channel in rgb) for rgb in colors]
    if pixels != expected:
        raise AssertionError(f"Unexpected translated pages or order: {pixels}")
    return 0


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as temp:
        sys.exit(asyncio.run(run(Path(temp))))
