"""Run the production UI against an isolated engine, with no model downloads."""

import asyncio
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
from test.test_golden_path_e2e import ColorTransformPipeline, make_png_bytes, png_center_pixel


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
    app = FastAPI(lifespan=lambda _: engine.router.lifespan_context(engine))
    app.mount("/engine", engine)
    app.mount("/", StaticFiles(directory=FRONT / "build/client", html=True))
    server = uvicorn.Server(uvicorn.Config(app, log_level="warning"))
    with socket.create_server(("127.0.0.1", 0)) as sock:
        url = f"http://127.0.0.1:{sock.getsockname()[1]}"
        browser = await asyncio.create_subprocess_exec(
            "node", "node_modules/@playwright/test/cli.js", "test",
            cwd=FRONT,
            env=dict(os.environ, GUI_URL=url, GUI_NONCE=nonce, GUI_HANDLE=handle, GUI_DIR=str(directory)),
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
