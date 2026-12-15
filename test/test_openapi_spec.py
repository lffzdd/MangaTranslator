import unittest

from scripts.export_openapi import DESTINATION, render_spec


class OpenApiSpecTest(unittest.TestCase):
    def test_committed_spec_matches_the_api(self) -> None:
        """resources/openapi.json must follow server/api.py; the front end's types come from it."""
        committed = DESTINATION.read_text(encoding="utf-8")
        self.assertTrue(
            committed == render_spec(),
            "resources/openapi.json is out of date. Run:\n"
            "  uv run python scripts/export_openapi.py\n"
            "  (cd front && npm run api:types)",
        )
