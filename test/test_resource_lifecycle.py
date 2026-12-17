import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import AsyncMock, MagicMock, patch

from server.api import create_app
from server.credentials import CredentialHandleUnknown, CredentialVault
from server.diagnostics import generate_ai_diagnosis
from server.storage import Storage


class ResourceLifecycleTests(unittest.IsolatedAsyncioTestCase):
    async def test_runner_failure_still_clears_credentials_and_closes_storage(self):
        with tempfile.TemporaryDirectory() as root:
            runner = AsyncMock()
            runner.close.side_effect = RuntimeError("runner shutdown")
            app = create_app(data_dir=Path(root), pipeline=runner)
            vault = app.state.credentials
            handle = vault.provision("deepseek", "test-value")
            storage = app.state.storage
            with patch.object(storage, "close", wraps=storage.close) as close:
                try:
                    with self.assertRaisesRegex(RuntimeError, "runner shutdown"):
                        async with app.router.lifespan_context(app):
                            pass
                    close.assert_called_once()
                    with self.assertRaises(CredentialHandleUnknown):
                        vault.resolve(handle, "deepseek")
                finally:
                    if not close.called:
                        storage.close()

    async def diagnose(self, provider):
        vault = CredentialVault()
        return await generate_ai_diagnosis(
            {}, credential_vault=vault, credential_handle=vault.provision(provider, "test-value"),
            translator_key=provider, system_info={"os": "test"},
        )

    async def test_openai_client_closed_on_request_failure(self):
        with patch("openai.AsyncOpenAI") as factory:
            client = factory.return_value
            client.__aenter__.return_value = client
            client.chat.completions.create = AsyncMock(side_effect=RuntimeError("offline"))
            result = await self.diagnose("deepseek")
            self.assertEqual(result["provider"], "heuristic")
            client.__aexit__.assert_awaited_once()

    async def test_gemini_closes_both_clients_after_success(self):
        with patch("google.genai.Client") as factory:
            client = factory.return_value
            client.__enter__.return_value = client
            client.aio.__aenter__.return_value = client.aio
            client.aio.models.generate_content = AsyncMock(return_value=MagicMock(text="report"))
            result = await self.diagnose("gemini")
            self.assertEqual(result["report"], "report")
            self.assertEqual(client.aio.models.generate_content.await_args.kwargs["model"], "gemini-flash-lite-latest")
            client.aio.__aexit__.assert_awaited_once()
            client.__exit__.assert_called_once()


class StorageLifecycleTests(unittest.TestCase):
    def test_migration_failure_closes_database(self):
        connection = sqlite3.connect(":memory:")
        self.addCleanup(connection.close)
        with tempfile.TemporaryDirectory() as root, patch("server.storage.sqlite3.connect", return_value=connection):
            with patch.object(Storage, "_migrate", side_effect=RuntimeError("migration")):
                with self.assertRaisesRegex(RuntimeError, "migration"):
                    Storage(Path(root))
        with self.assertRaises(sqlite3.ProgrammingError):
            connection.execute("SELECT 1")

    def test_shutdown_discards_queued_thumbnail_work(self):
        with tempfile.TemporaryDirectory() as root:
            storage = Storage(Path(root))
            with patch.object(storage._thumb_executor, "submit") as submit:
                storage.warm_thumbnails_for_pages(["first", "second"])
                storage.close()
                storage.warm_thumbnails_for_pages(["late"])
                submit.assert_called_once()
                self.assertFalse(storage._thumb_inflight)
