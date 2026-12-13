from __future__ import annotations

import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from server.api import create_app
from test.test_jobs import FakePipeline


def deepseek_config() -> dict:
    return {"translator": {"translator": "deepseek", "target_lang": "CHS"}}


class TranslatorCheckTests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        self.app = create_app(data_dir=Path(self.temporary.name), nonce="nonce", pipeline=FakePipeline())
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://engine",
            headers={"X-Manga-Translator-Nonce": "nonce"},
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        self.app.state.credentials.clear()
        self.app.state.storage.close()
        self.temporary.cleanup()

    async def test_reports_translation_and_latency_with_the_jobs_key(self) -> None:
        handle = self.app.state.credentials.provision("deepseek", "sk-test")
        seen = {}

        async def fake_dispatch(chain, queries, translator_config=None, *args, **kwargs):
            seen["key"] = translator_config.api_key if hasattr(translator_config, "api_key") else None
            seen["queries"] = queries
            return ["你好，初次见面。"]

        with mock.patch("manga_translator.translators.dispatch", fake_dispatch):
            response = await self.client.post(
                "/v1/translators/check", json={"config": deepseek_config(), "credentialHandle": handle}
            )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["sample"]["translation"], "你好，初次见面。")
        self.assertIsInstance(body["latencyMs"], int)
        self.assertEqual(seen["queries"], ["こんにちは、はじめまして。"])
        self.assertEqual(seen["key"], "sk-test")
        self.assertNotIn("sk-test", response.text)

    async def test_provider_error_is_returned_not_raised(self) -> None:
        handle = self.app.state.credentials.provision("deepseek", "sk-bad")

        async def failing(*args, **kwargs):
            raise RuntimeError("Error code: 401 - invalid api key")

        with mock.patch("manga_translator.translators.dispatch", failing):
            response = await self.client.post(
                "/v1/translators/check", json={"config": deepseek_config(), "credentialHandle": handle}
            )

        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["ok"])
        self.assertIn("401", response.json()["error"])

    async def test_unknown_handle_is_a_failed_check(self) -> None:
        response = await self.client.post(
            "/v1/translators/check", json={"config": deepseek_config(), "credentialHandle": "nope"}
        )
        self.assertEqual(response.status_code, 200)
        self.assertFalse(response.json()["ok"])
        self.assertIn("unknown or expired", response.json()["error"])

    async def test_offline_translators_are_not_checked(self) -> None:
        response = await self.client.post(
            "/v1/translators/check", json={"config": {"translator": {"translator": "sugoi", "target_lang": "CHS"}}}
        )
        self.assertEqual(response.status_code, 422)

    async def test_requires_a_translator(self) -> None:
        response = await self.client.post("/v1/translators/check", json={"config": {}})
        self.assertEqual(response.status_code, 422)


if __name__ == "__main__":
    unittest.main()
