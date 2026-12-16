import logging
import sys
import unittest
from unittest.mock import patch

from scripts.real_bench import BenchFormatter
from server.credentials import CredentialVault
from server.diagnostics import generate_ai_diagnosis
from server.redaction import redact


class RedactionTests(unittest.IsolatedAsyncioTestCase):
    def test_headers_urls_and_paths_preserve_actionable_details(self):
        clean = redact(
            "HTTP 429 https://person:private@login.example/v1?key=hidden&retry=3\n"
            "Authorization: Bearer opaque-token\n"
            'headers={"X-Goog-Api-Key": "hidden", "X-Manga-Translator-Nonce": "hidden"}\n'
            "api_key='hidden value' password=hidden\n"
            r"C:\Users\Private User\Documents\file /Users/private/work /home/private/work"
        )
        for value in ("private", "opaque-token", "hidden", "person"):
            self.assertNotIn(value, clean.lower())
        for value in ("HTTP 429", "login.example/v1", "retry=3", "Authorization"):
            self.assertIn(value, clean)

    def test_benchmark_cleans_tracebacks(self):
        secret = "unlabelled-value"
        try:
            raise RuntimeError("request failed: " + secret)
        except RuntimeError:
            record = logging.LogRecord("worker", logging.ERROR, "", 1, "%s", (secret,), sys.exc_info())
        text = BenchFormatter(secret).format(record)
        self.assertIn("RuntimeError", text)
        self.assertNotIn(secret, text)

    async def test_ai_diagnostic_error_does_not_echo_provider_secret(self):
        vault = CredentialVault()
        value = "test-provider-value"
        handle = vault.provision("deepseek", value)
        with patch("openai.AsyncOpenAI", side_effect=RuntimeError(f"HTTP 403 {value}")):
            result = await generate_ai_diagnosis(
                {}, credential_vault=vault, credential_handle=handle, translator_key="deepseek",
                system_info={"os": "test"},
            )
        self.assertNotIn(value, str(result))
        self.assertIn("HTTP 403", result["aiError"])
