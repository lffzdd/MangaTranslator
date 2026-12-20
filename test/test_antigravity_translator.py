from __future__ import annotations

import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

import httpx

from manga_translator.config import Translator, TranslatorConfig
from manga_translator.translators import OFFLINE_TRANSLATORS, TRANSLATORS
from manga_translator.translators.antigravity import (
    AntigravityTranslator,
    extract_json_object,
    parse_translation_json,
)
from manga_translator.translators.antigravity_runtime import (
    AntigravityAuthError,
    AntigravityRateLimitError,
    AntigravityRuntimeStatus,
    AntigravityWorkerPool,
    build_stream_json_command,
    configure_antigravity_sandbox,
    ensure_agent_sandbox,
    parse_models_output,
)
from server.api import create_app
from server.diagnostics import generate_ai_diagnosis
from server.pipeline import PipelineEngine, PipelineRunner
from test.test_jobs import FakePipeline


class _FakeStdin:
    def __init__(self, on_line):
        self._buffer = b""
        self._on_line = on_line
        self.closed = False

    def write(self, data: bytes) -> None:
        self._buffer += data
        while b"\n" in self._buffer:
            line, self._buffer = self._buffer.split(b"\n", 1)
            self._on_line(line.decode("utf-8"))

    async def drain(self) -> None:
        return None

    def close(self) -> None:
        self.closed = True


class _FakeStdout:
    def __init__(self) -> None:
        self._queue: asyncio.Queue[bytes] = asyncio.Queue()

    def push_json(self, obj: dict) -> None:
        self._queue.put_nowait((json.dumps(obj, ensure_ascii=False) + "\n").encode("utf-8"))

    def push_eof(self) -> None:
        self._queue.put_nowait(b"")

    async def readline(self) -> bytes:
        return await self._queue.get()


class _FakeStderr:
    def __init__(self, text: str = "") -> None:
        self._data = text.encode("utf-8")

    async def read(self, n: int = -1) -> bytes:
        return self._data


class _FakeProcess:
    def __init__(self, conversation_id: str, handler, *, stderr_text: str = "") -> None:
        self.conversation_id = conversation_id
        self.stdout = _FakeStdout()
        self.stderr = _FakeStderr(stderr_text)
        self.stdin = _FakeStdin(self._handle_stdin_line)
        self._handler = handler
        self.returncode: int | None = None
        self.terminated = False
        self.killed = False
        self.stdout.push_json({"event": "init", "conversation_id": conversation_id, "init": {"tools": []}})

    def _handle_stdin_line(self, line: str) -> None:
        payload = json.loads(line)
        content = payload["message"]["content"]
        events = self._handler(self, content)
        for ev in events:
            self.stdout.push_json(ev)

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 0
        self.stdout.push_eof()

    def kill(self) -> None:
        self.killed = True
        self.returncode = -9
        self.stdout.push_eof()

    async def wait(self) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode


class AntigravityUnitTests(unittest.IsolatedAsyncioTestCase):
    def setUp(self) -> None:
        self.temporary = tempfile.TemporaryDirectory()
        configure_antigravity_sandbox(Path(self.temporary.name) / "agy-sandbox")

    def tearDown(self) -> None:
        configure_antigravity_sandbox(None)
        self.temporary.cleanup()

    def test_registry_places_antigravity_outside_offline_translators(self) -> None:
        self.assertIn(Translator.antigravity, TRANSLATORS)
        self.assertNotIn(Translator.antigravity, OFFLINE_TRANSLATORS)

    def test_parse_models_output_strips_spinners_excludes_orchestrators_and_orders_fast_first(self) -> None:
        raw = (
            "\r\x1b[2K⠋ Fetching available models...\r"
            "gemini-4-carbon-high          Gemini Carbon (High)\n"
            "gemini-pro-orchestrator-neon  Orchestrator (Neon)\n"
            "gemini-helium-low             Gemini Helium (Low)\n"
            "claude-sonnet-5-5-low         Claude Sonnet 5.5 (Low)\n"
        )
        models = parse_models_output(raw)
        self.assertEqual(models[0], "gemini-helium-low")
        self.assertIn("claude-sonnet-5-5-low", models)
        self.assertIn("gemini-4-carbon-high", models)
        self.assertNotIn("gemini-pro-orchestrator-neon", models)

    def test_ensure_agent_sandbox_creates_minimal_no_tool_agent_and_command(self) -> None:
        sandbox_root, agent_name = ensure_agent_sandbox(
            Path(self.temporary.name) / "sandbox",
            "Translate manga dialogue concisely.",
        )
        self.assertTrue((sandbox_root / ".git").is_dir())
        agent_md = sandbox_root / ".agents" / "agents" / agent_name / "AGENT.md"
        text = agent_md.read_text(encoding="utf-8")
        self.assertIn("mainAgent: true", text)
        self.assertIn("excludeDefaultComponents: true", text)
        self.assertIn("tools: []", text)
        self.assertIn("Translate manga dialogue concisely.", text)

        cmd = build_stream_json_command(
            "/usr/local/bin/agy",
            model="gemini-helium-low",
            sandbox_root=sandbox_root,
            agent_name=agent_name,
        )
        self.assertIn("--input-format", cmd)
        self.assertIn("--output-format", cmd)
        self.assertIn("--disable-slash-commands", cmd)
        self.assertIn("--sandbox", cmd)
        self.assertIn("--agent", cmd)
        self.assertNotIn("-p", cmd)
        settings_idx = cmd.index("--settings") + 1
        self.assertEqual(json.loads(cmd[settings_idx]), {"trustedWorkspaces": [str(sandbox_root)]})

    def test_extract_and_parse_translation_json_handles_fences_and_validates_completeness(self) -> None:
        fenced = '```json\n{"TextList":[{"ID":0,"text":"喂！"},{"ID":1,"text":"吵死了。"}]}\n```'
        self.assertEqual(extract_json_object(fenced), '{"TextList":[{"ID":0,"text":"喂！"},{"ID":1,"text":"吵死了。"}]}')
        self.assertEqual(parse_translation_json(fenced, ["おい！", "うるさい。"]), ["喂！", "吵死了。"])

        with self.assertRaises(ValueError):
            parse_translation_json('{"TextList":[{"ID":0,"text":"喂！"}]}', ["おい！", "うるさい。"])

    async def test_worker_pool_reuses_session_rotates_on_context_limit_and_cleans_conversations(self) -> None:
        spawned: list[_FakeProcess] = []
        cleaned: list[str] = []
        turn_inputs = [950, 19_000, 900]  # Turn 2 spikes over threshold -> rotate before Turn 3

        def handle_turn(proc: _FakeProcess, content: str):
            data = json.loads(content)
            out_items = [{"ID": item["ID"], "text": f"译:{item['text']}"} for item in data["TextList"]]
            delta = turn_inputs.pop(0)
            proc._cum_in = getattr(proc, "_cum_in", 0) + delta
            return [
                {"event": "step_update"},
                {
                    "event": "result",
                    "result": {
                        "conversation_id": proc.conversation_id,
                        "status": "SUCCESS",
                        "response": json.dumps({"TextList": out_items}, ensure_ascii=False),
                        "duration_seconds": 1.2,
                        "usage": {"input_tokens": proc._cum_in, "output_tokens": 50, "cache_read_tokens": 0},
                    },
                },
            ]

        async def fake_spawn(*args, **kwargs):
            proc = _FakeProcess(f"conv-{len(spawned) + 1}", handle_turn)
            spawned.append(proc)
            return proc

        async def fake_cleanup(binary: str, cid: str | None) -> None:
            if cid:
                cleaned.append(cid)

        pool = AntigravityWorkerPool(
            max_turns=10,
            max_turn_input_tokens=15_000,
            binary_resolver=lambda: "/fake/agy",
            subprocess_factory=fake_spawn,
            cleanup_fn=fake_cleanup,
        )
        translator = AntigravityTranslator(pool=pool)
        translator.parse_args(TranslatorConfig(translator=Translator.antigravity, model="gemini-helium-low", target_lang="CHS"))

        # Turn 1 + Turn 2 reuse conv-1; Turn 2 crosses token cap so conv-1 is closed & cleaned.
        res1 = await translator.translate("auto", "CHS", ["こんにちは"])
        res2 = await translator.translate("auto", "CHS", ["ありがとう"])
        self.assertEqual(res1, ["译:こんにちは"])
        self.assertEqual(res2, ["译:ありがとう"])
        self.assertEqual(len(spawned), 1)
        self.assertEqual(cleaned, ["conv-1"])

        # Turn 3 must spawn a fresh conv-2.
        res3 = await translator.translate("auto", "CHS", ["さようなら"])
        self.assertEqual(res3, ["译:さようなら"])
        self.assertEqual(len(spawned), 2)

        await pool.close_all()
        self.assertEqual(cleaned, ["conv-1", "conv-2"])

    async def test_dirty_session_is_discarded_when_output_is_malformed(self) -> None:
        spawned: list[_FakeProcess] = []
        cleaned: list[str] = []
        calls = 0

        def handle_turn(proc: _FakeProcess, content: str):
            nonlocal calls
            calls += 1
            if calls == 1:
                response = "not json at all"
            else:
                data = json.loads(content)
                out_items = [{"ID": item["ID"], "text": f"OK:{item['text']}"} for item in data["TextList"]]
                response = json.dumps({"TextList": out_items}, ensure_ascii=False)
            return [
                {
                    "event": "result",
                    "result": {
                        "conversation_id": proc.conversation_id,
                        "status": "SUCCESS",
                        "response": response,
                        "duration_seconds": 0.5,
                        "usage": {"input_tokens": 800, "output_tokens": 30},
                    },
                }
            ]

        async def fake_spawn(*args, **kwargs):
            proc = _FakeProcess(f"dirty-{len(spawned) + 1}", handle_turn)
            spawned.append(proc)
            return proc

        async def fake_cleanup(binary: str, cid: str | None) -> None:
            if cid:
                cleaned.append(cid)

        pool = AntigravityWorkerPool(
            binary_resolver=lambda: "/fake/agy",
            subprocess_factory=fake_spawn,
            cleanup_fn=fake_cleanup,
        )
        translator = AntigravityTranslator(pool=pool)
        out = await translator.translate("auto", "CHS", ["テスト"])
        self.assertEqual(out, ["OK:テスト"])
        # First worker failed validation and was discarded; retry got a fresh worker.
        self.assertEqual(len(spawned), 2)
        self.assertIn("dirty-1", cleaned)
        await pool.close_all()

    async def test_rate_limit_and_auth_errors_propagate_immediately(self) -> None:
        for err_msg, expected_exc in [
            ("RESOURCE_EXHAUSTED: 429 weekly limit exceeded", AntigravityRateLimitError),
            ("Not logged in. Please run agy login.", AntigravityAuthError),
        ]:
            calls = 0

            async def fake_spawn(*args, _msg=err_msg, **kwargs):
                def _err(proc, content):
                    nonlocal calls
                    calls += 1
                    return [{"event": "error", "error": _msg}]

                return _FakeProcess("err-conv", _err)

            pool = AntigravityWorkerPool(
                binary_resolver=lambda: "/fake/agy",
                subprocess_factory=fake_spawn,
                cleanup_fn=lambda b, c: asyncio.sleep(0),
            )
            translator = AntigravityTranslator(pool=pool)
            with self.assertRaises(expected_exc):
                await translator.translate("auto", "CHS", ["こんにちは"])
            self.assertEqual(calls, 1)
            await pool.close_all()


class AntigravityServerIntegrationTests(unittest.IsolatedAsyncioTestCase):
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

    async def test_runtime_status_endpoint_returns_external_cli_probe(self) -> None:
        fake_status = AntigravityRuntimeStatus(
            available=True,
            logged_in=True,
            binary_path="/usr/local/bin/agy",
            models=["gemini-helium-low", "claude-sonnet-5-5-low"],
            default_model="gemini-helium-low",
            hint=None,
            checked_at=1.0,
        )
        with mock.patch(
            "manga_translator.translators.antigravity_runtime.probe_antigravity_runtime",
            new=mock.AsyncMock(return_value=fake_status),
        ) as probe_mock:
            resp = await self.client.get("/v1/translators/antigravity/runtime-status?refresh=true")

        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["provider"], "antigravity")
        self.assertEqual(body["authMode"], "external_cli")
        self.assertTrue(body["available"])
        self.assertTrue(body["loggedIn"])
        self.assertEqual(body["models"], ["gemini-helium-low", "claude-sonnet-5-5-low"])
        self.assertEqual(body["defaultModel"], "gemini-helium-low")
        probe_mock.assert_awaited_once_with(force=True)

        missing = await self.client.get("/v1/translators/unknown/runtime-status")
        self.assertEqual(missing.status_code, 404)

    async def test_translator_check_supports_antigravity_without_credential_handle(self) -> None:
        async def fake_dispatch(chain, queries, translator_config=None, *args, **kwargs):
            self.assertEqual(translator_config.translator, Translator.antigravity)
            self.assertIsNone(translator_config.api_key)
            return ["你好，初次见面。"]

        with mock.patch("manga_translator.translators.dispatch", fake_dispatch):
            response = await self.client.post(
                "/v1/translators/check",
                json={
                    "config": {
                        "translator": {
                            "translator": "antigravity",
                            "target_lang": "CHS",
                            "model": "gemini-helium-low",
                        }
                    },
                    "credentialHandle": None,
                },
            )

        self.assertEqual(response.status_code, 200, response.text)
        body = response.json()
        self.assertTrue(body["ok"])
        self.assertEqual(body["translator"], "antigravity")
        self.assertEqual(body["sample"]["translation"], "你好，初次见面。")

    async def test_pipeline_caps_antigravity_concurrency(self) -> None:
        runner = PipelineRunner(Path(self.temporary.name) / "models")
        engine = PipelineEngine(runner)
        limiter = engine.translation_limiter("antigravity", 6)
        self.assertEqual(limiter.ceiling, 2)
        deepseek_limiter = engine.translation_limiter("deepseek", 6)
        self.assertEqual(deepseek_limiter.ceiling, 6)

    async def test_diagnostics_supports_antigravity_without_api_key(self) -> None:
        class _FakeResult:
            text = "### ⚡ 诊断报告\nAntigravity 运行良好。"

        fake_pool = mock.Mock()
        fake_pool.run_turn = mock.AsyncMock(return_value=(_FakeResult(), _FakeResult.text))
        with mock.patch(
            "manga_translator.translators.antigravity_runtime.get_antigravity_pool",
            return_value=fake_pool,
        ):
            report = await generate_ai_diagnosis(
                metrics={
                    "totalPages": 10,
                    "avgPageDurationMs": 2400,
                    "ppm": 25.0,
                    "concurrency": 2,
                    "vramProfile": "auto",
                    "translator": "antigravity",
                    "model": "gemini-helium-low",
                    "phaseBreakdowns": {"translation": 2100},
                },
                credential_vault=None,
                credential_handle=None,
                translator_key="antigravity",
            )
        self.assertEqual(report["provider"], "ai")
        self.assertIn("Antigravity 运行良好", report["report"])


if __name__ == "__main__":
    unittest.main()
