from __future__ import annotations

import argparse
import os
import secrets
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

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
        "--device",
        choices=("auto", "cpu", "gpu", "limited"),
        default="limited",
    )
    return parser.parse_args()


def build_app(args: argparse.Namespace):
    os.environ["MANGA_TRANSLATOR_DEVICE"] = args.device
    return create_app(
        data_dir=args.data_dir,
        model_dir=args.model_dir or args.data_dir / "models",
        nonce=args.nonce or secrets.token_hex(32),
    )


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
    uvicorn_server.run()
