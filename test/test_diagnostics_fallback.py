from __future__ import annotations

import unittest

from server.credentials import CredentialVault
from server.diagnostics import generate_ai_diagnosis

# Kept free of the HTTP layer so these run without the optional web dependencies.
METRICS = {"totalPages": 3, "avgPageDurationMs": 1000.0, "ppm": 60.0, "translator": "deepseek"}


class DiagnosticFallbackTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.vault = CredentialVault()

    async def test_missing_credential_reports_why_ai_was_skipped(self) -> None:
        data = await generate_ai_diagnosis(
            dict(METRICS), credential_vault=self.vault, credential_handle=None, translator_key="deepseek"
        )
        self.assertEqual(data["provider"], "heuristic")
        self.assertTrue(data["fallbackReason"])
        self.assertIn("启发式", data["report"])

    async def test_key_profile_id_sent_as_a_handle_reports_the_real_problem(self) -> None:
        # Regression for the tuning lab: a saved profile id used to fall through
        # to the heuristic report with no explanation at all.
        data = await generate_ai_diagnosis(
            dict(METRICS),
            credential_vault=self.vault,
            credential_handle="deepseek-1732000000000",
            translator_key="deepseek",
        )
        self.assertEqual(data["provider"], "heuristic")
        self.assertIn("credential handle", data["fallbackReason"])
        self.assertIn("activate_key_profile", data["fallbackReason"])

    async def test_provider_mismatch_reports_both_providers(self) -> None:
        handle = self.vault.provision("deepseek", "sk-secret")
        data = await generate_ai_diagnosis(
            dict(METRICS),
            credential_vault=self.vault,
            credential_handle=handle,
            translator_key="gemini",
        )
        self.assertEqual(data["provider"], "heuristic")
        self.assertIn("deepseek", data["fallbackReason"])
        self.assertIn("gemini", data["fallbackReason"])

    async def test_non_llm_translator_reports_why_ai_was_skipped(self) -> None:
        data = await generate_ai_diagnosis(
            dict(METRICS), credential_vault=self.vault, credential_handle="whatever", translator_key="offline"
        )
        self.assertEqual(data["provider"], "heuristic")
        self.assertIn("offline", data["fallbackReason"])

    async def test_english_locale_returns_english_heuristic_report(self) -> None:
        data = await generate_ai_diagnosis(
            dict(METRICS),
            credential_vault=self.vault,
            credential_handle=None,
            translator_key="deepseek",
            locale="en",
        )
        self.assertEqual(data["provider"], "heuristic")
        self.assertNotIn("启发式", data["report"])
        self.assertRegex(data["report"], r"[A-Za-z]{4,}")


if __name__ == "__main__":
    unittest.main()
