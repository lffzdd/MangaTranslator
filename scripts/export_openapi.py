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


def main() -> None:
    destination = ROOT / "resources" / "openapi.v1.json"
    with tempfile.TemporaryDirectory() as temporary:
        app = create_app(data_dir=Path(temporary), nonce="schema-export")
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_text(
            json.dumps(app.openapi(), ensure_ascii=False, indent=2, sort_keys=True) + "\n",
            encoding="utf-8",
        )
        app.state.credentials.clear()
        app.state.storage.close()


if __name__ == "__main__":
    main()
