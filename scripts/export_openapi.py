#!/usr/bin/env python3
"""Export the versioned engine schema used for frontend type generation."""

from __future__ import annotations

import json
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from server.api import create_app  # noqa: E402


DESTINATION = ROOT / "resources" / "openapi.json"


def render_spec() -> str:
    """The engine's API spec as it is written to resources/openapi.json."""
    with tempfile.TemporaryDirectory() as temporary:
        app = create_app(data_dir=Path(temporary), nonce="schema-export")
        try:
            return json.dumps(app.openapi(), ensure_ascii=False, indent=2, sort_keys=True) + "\n"
        finally:
            app.state.credentials.clear()
            app.state.storage.close()


def main() -> None:
    DESTINATION.parent.mkdir(parents=True, exist_ok=True)
    DESTINATION.write_text(render_spec(), encoding="utf-8")

if __name__ == "__main__":
    main()
