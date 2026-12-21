from __future__ import annotations

import asyncio
import io
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from PIL import Image

from manga_translator.translators.antigravity_runtime import (
    AntigravityQuotaBucket,
    AntigravityQuotaGroup,
    AntigravityQuotaSnapshot,
    AntigravityTurnResult,
    _AntigravityWorker,
    compute_quota_delta,
    parse_usage_json_output,
)
from manga_translator.translators.usage import (
    TranslationUsage,
    capture_translation_usage,
    record_gemini_usage,
    record_openai_usage,
    record_translation_retry,
    record_translation_split,
)
from server.api import create_app
from server.pipeline_types import PageOutput
from server.storage import LAB_PROJECT_ID, Storage


def _png_bytes(color: tuple[int, int, int] = (240, 240, 240)) -> bytes:
    buf = io.BytesIO()
    Image.new("RGB", (64, 96), color=color).save(buf, format="PNG")
    return buf.getvalue()


class _FakeTelemetryPipeline:
    """Deterministic pipeline stub returning structured usage & optional failures."""

    def __init__(self, fail_once_pages: set[str] | None = None):
        self.fail_once_pages = set(fail_once_pages or ())
        self.calls = 0

    async def start(self) -> None:
        return None

    async def close(self) -> None:
        return None

    async def translate(self, source, config, credential, progress, cancellation, resume_gate) -> PageOutput:
        self.calls += 1
        call_no = self.calls
        t_cfg = (config.payload or {}).get("translator") or {}
        translator = str(t_cfg.get("translator") or "antigravity")
        model = str(t_cfg.get("model") or "") or ("gemini-helium-low" if translator == "antigravity" else "deepseek-chat")
        await progress("detection", 0.2)
        await progress("translation", 0.6)
        await asyncio.sleep(0.01)
        usage = {
            "inputTokens": 1200,
            "outputTokens": 300,
            "cacheReadTokens": 800,
            "thinkingTokens": 50,
            "requests": 1,
            "retries": 1 if call_no == 2 else 0,
            "splits": 0,
            "textBlocks": 6,
            "sourceChars": 110,
            "translator": translator,
            "model": model,
        }
        await progress(
            "_stage_timing",
            None,
            {
                "executionBreakdown": {"detection": 120, "ocr": 80, "translation": 900, "inpainting": 200, "rendering": 60},
                "queueBreakdown": {"translation": 10},
                "usage": usage,
            },
        )
        # Fail once if tagged in payload metadata
        fail_marker = str((config.payload or {}).get("_test_fail_marker") or "")
        if fail_marker and fail_marker in self.fail_once_pages:
            self.fail_once_pages.remove(fail_marker)
            raise RuntimeError("simulated transient failure")
        return PageOutput(source, usage=usage)


class RunHistoryTelemetryTests(unittest.IsolatedAsyncioTestCase):
    async def test_contextvar_usage_isolated_across_concurrent_tasks(self) -> None:
        async def worker(tag: str, prompt_tok: int, cache_tok: int) -> dict:
            with capture_translation_usage() as usage:
                await asyncio.sleep(0.01)
                if tag == "deepseek":
                    record_openai_usage(
                        SimpleNamespace(
                            prompt_tokens=prompt_tok,
                            completion_tokens=120,
                            total_tokens=prompt_tok + 120,
                            prompt_cache_hit_tokens=cache_tok,
                            completion_tokens_details=SimpleNamespace(reasoning_tokens=30),
                        ),
                        model="deepseek-reasoner",
                        translator="deepseek",
                    )
                    record_translation_retry()
                elif tag == "gemini":
                    record_gemini_usage(
                        SimpleNamespace(
                            prompt_token_count=prompt_tok,
                            candidates_token_count=90,
                            thoughts_token_count=40,
                            cached_content_token_count=cache_tok,
                            total_token_count=prompt_tok + 130,
                        ),
                        model="gemini-2.5-flash",
                        translator="gemini",
                    )
                    record_translation_split()
                else:
                    record_openai_usage(
                        SimpleNamespace(
                            prompt_tokens=prompt_tok,
                            completion_tokens=200,
                            total_tokens=prompt_tok + 200,
                            prompt_tokens_details=SimpleNamespace(cached_tokens=cache_tok),
                        ),
                        model="gpt-4o-mini",
                        translator="custom_openai",
                    )
                return usage.to_api_dict()

        ds, gm, oa = await asyncio.gather(
            worker("deepseek", 1000, 700),
            worker("gemini", 1500, 900),
            worker("openai", 800, 400),
        )
        self.assertEqual(ds["inputTokens"], 1000)
        self.assertEqual(ds["cacheReadTokens"], 700)
        self.assertEqual(ds["outputTokens"], 120)
        self.assertEqual(ds["thinkingTokens"], 30)
        self.assertEqual(ds["retries"], 1)
        self.assertEqual(ds["splits"], 0)

        self.assertEqual(gm["inputTokens"], 1500)
        self.assertEqual(gm["cacheReadTokens"], 900)
        self.assertEqual(gm["outputTokens"], 130)
        self.assertEqual(gm["thinkingTokens"], 40)
        self.assertEqual(gm["splits"], 1)
        self.assertEqual(gm["retries"], 0)

        self.assertEqual(oa["inputTokens"], 800)
        self.assertEqual(oa["cacheReadTokens"], 400)
        self.assertEqual(oa["outputTokens"], 200)
        self.assertEqual(oa["model"], "gpt-4o-mini")

    async def test_antigravity_worker_computes_per_turn_deltas_for_all_usage_fields(self) -> None:
        responses = [
            '{"event":"init","conversation_id":"conv-delta"}\n',
            (
                '{"event":"result","result":{"conversation_id":"conv-delta","status":"SUCCESS","response":"ok1",'
                '"duration_seconds":1.2,"usage":{"input_tokens":1000,"output_tokens":300,"thinking_tokens":100,"cache_read_tokens":0}}}\n'
            ),
            (
                '{"event":"result","result":{"conversation_id":"conv-delta","status":"SUCCESS","response":"ok2",'
                '"duration_seconds":2.4,"usage":{"input_tokens":2600,"output_tokens":550,"thinking_tokens":180,"cache_read_tokens":950}}}\n'
            ),
        ]

        class _FakeStdin:
            def write(self, data: bytes) -> None:
                return None

            async def drain(self) -> None:
                return None

            def close(self) -> None:
                return None

        class _FakeStdout:
            def __init__(self, lines: list[str]):
                self._lines = [line.encode("utf-8") for line in lines]

            async def readline(self) -> bytes:
                return self._lines.pop(0) if self._lines else b""

        class _FakeProc:
            def __init__(self, lines: list[str]):
                self.stdin = _FakeStdin()
                self.stdout = _FakeStdout(lines)
                self.stderr = _FakeStdout([])
                self.returncode = None

            def terminate(self) -> None:
                self.returncode = 0

            def kill(self) -> None:
                self.returncode = -9

            async def wait(self) -> int:
                self.returncode = 0
                return 0

        async def _factory(*args, **kwargs):
            return _FakeProc(list(responses))

        cleaned: list[str] = []

        async def _cleanup(binary: str, cid: str) -> None:
            cleaned.append(cid)

        with tempfile.TemporaryDirectory() as tmp:
            worker = _AntigravityWorker(
                binary="agy",
                model="gemini-helium-low",
                sandbox_root=Path(tmp),
                agent_name="mt-test",
                subprocess_factory=_factory,
                cleanup_fn=_cleanup,
            )
            await worker.start()
            r1 = await worker.send_turn("p1")
            r2 = await worker.send_turn("p2")
            await worker.close()

        self.assertEqual(r1.turn_input_tokens, 1000)
        self.assertEqual(r1.turn_output_tokens, 300)
        self.assertEqual(r1.turn_thinking_tokens, 100)
        self.assertEqual(r1.turn_cache_read_tokens, 0)

        self.assertEqual(r2.turn_input_tokens, 1600)
        self.assertEqual(r2.turn_output_tokens, 250)
        self.assertEqual(r2.turn_thinking_tokens, 80)
        self.assertEqual(r2.turn_cache_read_tokens, 950)
        self.assertEqual(cleaned, ["conv-delta"])

    def test_parse_usage_json_and_compute_quota_delta_including_reset(self) -> None:
        sample = (
            '{"status":"SUCCESS","command":{"name":"usage","data":{"groups":['
            '{"name":"Gemini Models","buckets":['
            '{"id":"gemini-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.105,"reset_time":"2026-12-21T04:46:11Z"},'
            '{"id":"gemini-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":0.35,"reset_time":"2026-12-21T00:15:17Z"}'
            ']},'
            '{"name":"Claude and GPT models","buckets":['
            '{"id":"3p-weekly","name":"Weekly Limit Remaining","window":"weekly","remaining_fraction":0.50,"reset_time":"2026-12-24T09:05:41Z"},'
            '{"id":"3p-5h","name":"Five Hour Limit Remaining","window":"5h","remaining_fraction":1.0}'
            ']}]}}}'
        )
        before = parse_usage_json_output(sample, fetched_at=1000)
        self.assertTrue(before.available)
        self.assertEqual(len(before.groups), 2)
        self.assertEqual(before.groups[0].id, "gemini")

        after = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=2000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.095, "2026-12-21T04:46:11Z"),
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.3125, "2026-12-21T00:15:17Z"),
                    ],
                )
            ],
        )
        delta = compute_quota_delta(before, after, "gemini-helium-low")
        self.assertIsNotNone(delta)
        assert delta is not None
        self.assertEqual(delta["groupId"], "gemini")
        self.assertFalse(delta["fiveHour"]["resetOccurred"])
        self.assertAlmostEqual(delta["fiveHour"]["usedPct"], 3.75, places=2)
        self.assertAlmostEqual(delta["weekly"]["usedPct"], 1.0, places=2)

        # Simulate 5h window reset mid-run
        after_reset = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=3000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.09, "2026-12-21T04:46:11Z"),
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.99, "2026-12-21T05:15:17Z"),
                    ],
                )
            ],
        )
        reset_delta = compute_quota_delta(before, after_reset, "gemini-helium-low")
        assert reset_delta is not None
        self.assertTrue(reset_delta["fiveHour"]["resetOccurred"])
        self.assertIsNone(reset_delta["fiveHour"]["usedPct"])
        self.assertFalse(reset_delta["weekly"]["resetOccurred"])
        self.assertAlmostEqual(reset_delta["weekly"]["usedPct"], 1.5, places=2)


class RunHistoryApiIntegrationTests(unittest.TestCase):
    def _seed_project(self, storage: Storage) -> tuple[str, str, list[str]]:
        storage.upsert_project({"id": "proj-1", "title": "测试漫画", "sourceKind": "folder", "outputFormat": "cbz"})
        storage.upsert_volume({"id": "vol-1", "projectId": "proj-1", "name": "第 1 卷", "sourceKind": "folder", "order": 0})
        png = _png_bytes()
        page_ids = []
        for i in range(3):
            pid = f"page-{i + 1}"
            storage.save_page(
                {
                    "id": pid,
                    "projectId": "proj-1",
                    "volumeId": "vol-1",
                    "pageIndex": i,
                    "globalOrder": i,
                    "name": f"00{i + 1}.png",
                },
                png,
            )
            page_ids.append(pid)
        return "proj-1", "vol-1", page_ids

    def _wait_terminal(self, client: TestClient, job_id: str) -> dict:
        import time

        deadline = time.time() + 5.0
        while time.time() < deadline:
            data = client.get(f"/v1/jobs/{job_id}").json()
            if data["state"] in ("completed", "failed", "canceled", "interrupted"):
                return data
            time.sleep(0.02)
        self.fail(f"job {job_id} did not reach terminal state")

    def test_runs_summary_detail_superseded_and_stats(self) -> None:
        before_snap = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=1000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.40, "2026-12-21T00:15:17Z"),
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.12, "2026-12-21T04:46:11Z"),
                    ],
                )
            ],
        )
        after_snap = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=2000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.375, "2026-12-21T00:15:17Z"),
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.112, "2026-12-21T04:46:11Z"),
                    ],
                )
            ],
        )
        quota_seq = [before_snap, after_snap, after_snap]

        async def _fake_quota(*, force: bool = False) -> AntigravityQuotaSnapshot:
            return quota_seq.pop(0) if quota_seq else after_snap

        with tempfile.TemporaryDirectory() as tmp, patch(
            "manga_translator.translators.antigravity_runtime.fetch_antigravity_quota",
            side_effect=_fake_quota,
        ):
            pipeline = _FakeTelemetryPipeline()
            app = create_app(data_dir=Path(tmp), pipeline=pipeline)
            with TestClient(app) as client:
                storage: Storage = app.state.storage
                project_id, volume_id, page_ids = self._seed_project(storage)

                # Also seed a lab job to ensure /v1/runs and /v1/runs/stats exclude lab trials
                storage.upsert_project({"id": LAB_PROJECT_ID, "title": "Lab", "sourceKind": "folder", "outputFormat": "cbz"})
                storage.upsert_volume({"id": "__lab_volume__", "projectId": LAB_PROJECT_ID, "name": "Lab", "sourceKind": "folder", "order": 0})
                storage.save_page(
                    {"id": "lab-p1", "projectId": LAB_PROJECT_ID, "volumeId": "__lab_volume__", "pageIndex": 0, "globalOrder": 0, "name": "lab.png"},
                    _png_bytes(),
                )
                lab_res = client.post(
                    "/v1/jobs",
                    json={"projectId": None, "pageIds": ["lab-p1"], "config": {"translator": {"translator": "antigravity"}}},
                )
                self.assertEqual(lab_res.status_code, 202)
                self._wait_terminal(client, lab_res.json()["id"])

                # 1. Batch run on all 3 pages with Antigravity (model omitted -> resolved dynamically to gemini-helium-low)
                batch_res = client.post(
                    "/v1/jobs",
                    json={
                        "projectId": project_id,
                        "pageIds": page_ids,
                        "config": {"translator": {"translator": "antigravity", "target_lang": "CHS"}},
                    },
                )
                self.assertEqual(batch_res.status_code, 202)
                batch_job_id = batch_res.json()["id"]
                batch_done = self._wait_terminal(client, batch_job_id)

                # Wait briefly for post-run async quota delta patch to settle
                import time
                for _ in range(30):
                    batch_done = client.get(f"/v1/jobs/{batch_job_id}").json()
                    q = (batch_done.get("summary") or {}).get("quota")
                    if q and not q.get("pending"):
                        break
                    time.sleep(0.02)

                self.assertEqual(batch_done["state"], "completed")
                self.assertEqual(batch_done["kind"], "batch")
                self.assertEqual(batch_done["volumeId"], volume_id)
                self.assertIsNotNone(batch_done["finishedAt"])
                self.assertGreater(batch_done["activeDurationMs"], 0)
                summary = batch_done["summary"]
                self.assertEqual(summary["translator"], "antigravity")
                self.assertEqual(summary["model"], "gemini-helium-low")
                self.assertEqual(summary["volumeName"], "第 1 卷")
                self.assertEqual(summary["completedPages"], 3)
                self.assertEqual(summary["failedPages"], 0)
                self.assertEqual(summary["avgExecDurationMs"], 1360)
                self.assertGreater(summary["throughputMsPerPage"], 0)
                self.assertEqual(summary["usage"]["inputTokens"], 3600)
                self.assertEqual(summary["usage"]["outputTokens"], 900)
                self.assertEqual(summary["usage"]["cacheReadTokens"], 2400)
                self.assertEqual(summary["usage"]["thinkingTokens"], 150)
                self.assertEqual(summary["usage"]["retries"], 1)
                self.assertEqual(summary["phaseBreakdownAvg"]["translation"], 900)
                self.assertIsNotNone(summary["quota"])
                self.assertFalse(summary["quota"]["pending"])
                self.assertAlmostEqual(summary["quota"]["fiveHour"]["usedPct"], 2.5, places=2)
                self.assertAlmostEqual(summary["quota"]["weekly"]["usedPct"], 0.8, places=2)

                # Verify /v1/translators/antigravity/quota endpoint
                quota_res = client.get("/v1/translators/antigravity/quota")
                self.assertEqual(quota_res.status_code, 200)
                self.assertTrue(quota_res.json()["available"])
                self.assertEqual(quota_res.json()["groups"][0]["id"], "gemini")

                # Verify page provenance saved on /v1/projects/{id}/pages
                pages_payload = client.get(f"/v1/projects/{project_id}/pages").json()["pages"]
                self.assertEqual(pages_payload[0]["lastTranslator"], "antigravity")
                self.assertEqual(pages_payload[0]["lastModel"], "gemini-helium-low")
                self.assertEqual(pages_payload[0]["lastJobId"], batch_job_id)
                self.assertEqual(pages_payload[0]["lastUsage"]["inputTokens"], 1200)

                # 2. Single-page retranslate on page-2 with deepseek
                single_res = client.post(
                    "/v1/jobs",
                    json={
                        "projectId": project_id,
                        "pageIds": [page_ids[1]],
                        "config": {"translator": {"translator": "deepseek", "model": "deepseek-chat", "target_lang": "CHS"}},
                    },
                )
                self.assertEqual(single_res.status_code, 202)
                single_job_id = single_res.json()["id"]
                single_done = self._wait_terminal(client, single_job_id)
                self.assertEqual(single_done["kind"], "single")
                self.assertEqual(single_done["summary"]["model"], "deepseek-chat")

                # 3. Detail of original batch job marks page-2 as superseded!
                detail = client.get(f"/v1/jobs/{batch_job_id}/detail").json()
                self.assertEqual(detail["projectTitle"], "测试漫画")
                self.assertEqual(len(detail["pages"]), 3)
                by_id = {p["pageId"]: p for p in detail["pages"]}
                self.assertFalse(by_id["page-1"]["superseded"])
                self.assertTrue(by_id["page-2"]["superseded"])
                self.assertFalse(by_id["page-3"]["superseded"])
                self.assertEqual(by_id["page-2"]["usage"]["model"], "gemini-helium-low")
                self.assertEqual(by_id["page-2"]["phaseBreakdown"]["translation"], 900)

                # 4. Global /v1/runs excludes lab jobs and supports kind filter
                runs_all = client.get("/v1/runs").json()
                self.assertEqual(runs_all["total"], 2)
                self.assertEqual([r["id"] for r in runs_all["runs"]], [single_job_id, batch_job_id])
                self.assertEqual(runs_all["runs"][0]["projectTitle"], "测试漫画")

                runs_batch = client.get("/v1/runs", params={"kind": "batch"}).json()
                self.assertEqual(runs_batch["total"], 1)
                self.assertEqual(runs_batch["runs"][0]["id"], batch_job_id)

                # 5. Global /v1/runs/stats aggregates providers and models accurately
                stats = client.get("/v1/runs/stats").json()
                self.assertEqual(stats["totalRuns"], 2)
                self.assertEqual(stats["batchRuns"], 1)
                self.assertEqual(stats["singleRuns"], 1)
                self.assertEqual(stats["completedPages"], 4)
                self.assertEqual(stats["usage"]["inputTokens"], 4800)
                providers = {b["translator"]: b for b in stats["byProvider"]}
                self.assertEqual(providers["antigravity"]["completedPages"], 3)
                self.assertEqual(providers["antigravity"]["models"], ["gemini-helium-low"])
                self.assertEqual(providers["deepseek"]["completedPages"], 1)
                self.assertEqual(providers["deepseek"]["models"], ["deepseek-chat"])
                self.assertEqual(len(stats["byModel"]), 2)

    def test_active_job_reports_live_progress_duration_tokens_and_quota(self) -> None:
        import threading
        import time
        from manga_translator.translators import antigravity_runtime

        page1_done = threading.Event()
        release_page2 = threading.Event()

        class _GatedPipeline(_FakeTelemetryPipeline):
            async def translate(self, source, config, credential, progress, cancellation, resume_gate) -> PageOutput:
                call_index = self.calls + 1
                if call_index >= 2:
                    # Wait on a thread-safe event while holding page 2 in-flight
                    while not release_page2.is_set() and not cancellation.is_set():
                        await asyncio.sleep(0.02)
                result = await super().translate(source, config, credential, progress, cancellation, resume_gate)
                if call_index == 1:
                    page1_done.set()
                return result

        before_snap = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=10_000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.722, "2026-12-21T05:00:00Z"),
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.942, "2026-12-28T00:00:00Z"),
                    ],
                )
            ],
        )
        mid_snap = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=20_000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.70, "2026-12-21T05:00:00Z"),
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.935, "2026-12-28T00:00:00Z"),
                    ],
                )
            ],
        )
        after_snap = AntigravityQuotaSnapshot(
            available=True,
            fetched_at=30_000,
            groups=[
                AntigravityQuotaGroup(
                    id="gemini",
                    name="Gemini Models",
                    buckets=[
                        AntigravityQuotaBucket("gemini-5h", "Five Hour Limit Remaining", "5h", 0.68, "2026-12-21T05:00:00Z"),
                        AntigravityQuotaBucket("gemini-weekly", "Weekly Limit Remaining", "weekly", 0.93, "2026-12-28T00:00:00Z"),
                    ],
                )
            ],
        )
        quota_seq = [before_snap, mid_snap, after_snap]

        async def _fake_quota(*, force: bool = False) -> AntigravityQuotaSnapshot:
            snap = quota_seq.pop(0) if quota_seq else after_snap
            antigravity_runtime._QUOTA_CACHE = snap
            return snap

        old_cache = antigravity_runtime._QUOTA_CACHE
        antigravity_runtime._QUOTA_CACHE = None
        try:
            with tempfile.TemporaryDirectory() as tmp, patch(
                "manga_translator.translators.antigravity_runtime.fetch_antigravity_quota",
                side_effect=_fake_quota,
            ):
                app = create_app(data_dir=Path(tmp), pipeline=_GatedPipeline())
                with TestClient(app) as client:
                    storage: Storage = app.state.storage
                    project_id, _, page_ids = self._seed_project(storage)
                    res = client.post(
                        "/v1/jobs",
                        json={
                            "projectId": project_id,
                            "pageIds": page_ids[:2],
                            "config": {
                                "concurrency": 1,
                                "translator": {"translator": "antigravity", "model": "gemini-helium-low", "target_lang": "CHS"},
                            },
                        },
                    )
                    self.assertEqual(res.status_code, 202)
                    job_id = res.json()["id"]

                    self.assertTrue(page1_done.wait(timeout=5.0), "page 1 did not finish in time")
                    # Wait briefly until DB reflects page 1 completed while job is still running
                    live_detail = None
                    for _ in range(40):
                        candidate = client.get(f"/v1/jobs/{job_id}/detail").json()
                        if candidate["state"] == "running" and candidate["summary"]["completedPages"] == 1:
                            live_detail = candidate
                            break
                        time.sleep(0.02)
                    self.assertIsNotNone(live_detail)
                    assert live_detail is not None

                    s = live_detail["summary"]
                    self.assertEqual(s["completedPages"], 1)
                    self.assertEqual(s["totalPages"], 2)
                    self.assertGreater(live_detail["activeDurationMs"], 0)
                    self.assertGreater(s["activeDurationMs"], 0)
                    self.assertGreater(s["throughputMsPerPage"], 0)
                    self.assertEqual(s["avgExecDurationMs"], 1360)
                    self.assertEqual(s["phaseBreakdownAvg"]["translation"], 900)
                    self.assertEqual(s["usage"]["inputTokens"], 1200)
                    self.assertEqual(s["usage"]["outputTokens"], 300)
                    self.assertIsNotNone(s["quota"])
                    self.assertTrue(s["quota"]["pending"])
                    self.assertAlmostEqual(s["quota"]["fiveHour"]["beforeRemainingPct"], 72.2, places=2)
                    self.assertIsNone(s["quota"]["fiveHour"]["afterRemainingPct"])

                    # /v1/runs and /v1/runs/stats must also show live progress & elapsed time
                    live_runs = client.get("/v1/runs").json()["runs"]
                    self.assertEqual(live_runs[0]["summary"]["completedPages"], 1)
                    self.assertGreater(live_runs[0]["summary"]["activeDurationMs"], 0)
                    live_stats = client.get("/v1/runs/stats").json()
                    self.assertEqual(live_stats["completedPages"], 1)
                    self.assertEqual(live_stats["usage"]["inputTokens"], 1200)
                    self.assertGreater(live_stats["activeDurationMs"], 0)

                    # Refreshing live quota mid-run populates a live mid-run delta while keeping pending=True
                    q_resp = client.get("/v1/translators/antigravity/quota", params={"refresh": "true"})
                    self.assertEqual(q_resp.status_code, 200)
                    mid_detail = client.get(f"/v1/jobs/{job_id}/detail").json()
                    mid_q = mid_detail["summary"]["quota"]
                    self.assertTrue(mid_q["pending"])
                    self.assertAlmostEqual(mid_q["fiveHour"]["beforeRemainingPct"], 72.2, places=2)
                    self.assertAlmostEqual(mid_q["fiveHour"]["afterRemainingPct"], 70.0, places=2)
                    self.assertAlmostEqual(mid_q["fiveHour"]["usedPct"], 2.2, places=2)
                    self.assertAlmostEqual(mid_q["weekly"]["usedPct"], 0.7, places=2)

                    # Release page 2 and verify finalized job & settled quota
                    release_page2.set()
                    done = self._wait_terminal(client, job_id)
                    self.assertEqual(done["state"], "completed")
                    for _ in range(40):
                        done = client.get(f"/v1/jobs/{job_id}").json()
                        if not done["summary"]["quota"]["pending"]:
                            break
                        time.sleep(0.02)
                    self.assertEqual(done["summary"]["completedPages"], 2)
                    self.assertEqual(done["summary"]["usage"]["inputTokens"], 2400)
                    self.assertFalse(done["summary"]["quota"]["pending"])
                    self.assertAlmostEqual(done["summary"]["quota"]["fiveHour"]["usedPct"], 4.2, places=2)
                    self.assertAlmostEqual(done["summary"]["quota"]["weekly"]["usedPct"], 1.2, places=2)
        finally:
            release_page2.set()
            antigravity_runtime._QUOTA_CACHE = old_cache

    def test_recover_interrupted_jobs_and_one_time_duration_repair(self) -> None:
        import json
        from server.storage import now_ms

        with tempfile.TemporaryDirectory() as tmp:
            data_dir = Path(tmp)
            storage = Storage(data_dir)
            try:
                project_id, _, page_ids = self._seed_project(storage)
                six_hours_ago = now_ms() - 6 * 3600 * 1000
                last_activity = six_hours_ago + 120_000  # 2 minutes after creation

                # Part A: recover_interrupted_jobs stamps last activity instead of restart time
                storage.create_job(
                    "job-recover",
                    project_id,
                    page_ids[:2],
                    {"translator": {"translator": "antigravity", "model": "gemini-helium-low"}},
                    None,
                )
                with storage.transaction() as conn:
                    conn.execute(
                        "UPDATE jobs SET state='running', created_at=?, updated_at=? WHERE id='job-recover'",
                        (six_hours_ago, last_activity),
                    )
                    conn.execute(
                        "UPDATE job_pages SET state='completed', duration_ms=15000, finished_at=? WHERE job_id='job-recover' AND page_id=?",
                        (last_activity, page_ids[0]),
                    )
                    conn.execute(
                        "INSERT INTO job_events(job_id, seq, page_id, phase, progress, error, extra_json, created_at) VALUES (?, 1, ?, 'completed', 1.0, NULL, NULL, ?)",
                        ("job-recover", page_ids[0], last_activity),
                    )

                recovered = storage.recover_interrupted_jobs()
                self.assertEqual(recovered, 1)
                job_after = storage.get_job("job-recover")
                self.assertEqual(job_after["state"], "interrupted")
                self.assertEqual(job_after["finishedAt"], last_activity)
                self.assertEqual(job_after["activeDurationMs"], 120_000)
                self.assertEqual(job_after["summary"]["activeDurationMs"], 120_000)
                self.assertEqual(job_after["summary"]["throughputMsPerPage"], 120_000)

                # Part B: simulate historical corrupted interrupted job (finished_at = +8h, active_duration_ms = NULL)
                eight_hours_ago = now_ms() - 8 * 3600 * 1000
                hist_last_ts = eight_hours_ago + 90_000
                bogus_finished = eight_hours_ago + 8 * 3600 * 1000
                storage.create_job(
                    "job-historical",
                    project_id,
                    page_ids[:2],
                    {"translator": {"translator": "antigravity", "model": "gemini-helium-low"}},
                    None,
                )
                with storage.transaction() as conn:
                    stale_summary = json.dumps(
                        {
                            "kind": "batch",
                            "pipelineMode": "translate",
                            "translator": "antigravity",
                            "model": "gemini-helium-low",
                            "totalPages": 2,
                            "completedPages": 1,
                            "failedPages": 0,
                            "canceledPages": 0,
                            "interruptedPages": 1,
                            "activeDurationMs": 8 * 3600 * 1000,
                            "throughputMsPerPage": 8 * 3600 * 1000,
                            "phaseBreakdownAvg": {},
                            "usage": {
                                "inputTokens": 0,
                                "outputTokens": 0,
                                "cacheReadTokens": 0,
                                "thinkingTokens": 0,
                                "requests": 0,
                                "retries": 0,
                                "splits": 0,
                                "textBlocks": 0,
                                "sourceChars": 0,
                            },
                            "quota": None,
                        }
                    )
                    conn.execute(
                        "UPDATE jobs SET state='interrupted', created_at=?, finished_at=?, active_duration_ms=NULL, summary_json=? WHERE id='job-historical'",
                        (eight_hours_ago, bogus_finished, stale_summary),
                    )
                    conn.execute(
                        "UPDATE job_pages SET state='completed', duration_ms=12000, finished_at=? WHERE job_id='job-historical' AND page_id=?",
                        (hist_last_ts, page_ids[0]),
                    )
                    conn.execute(
                        "UPDATE job_pages SET state='interrupted' WHERE job_id='job-historical' AND page_id=?",
                        (page_ids[1],),
                    )
                    # Clear one-time migration marker so reopening Storage executes the backfill
                    conn.execute("DELETE FROM migration_markers WHERE name='repair_interrupted_job_durations_v1'")
            finally:
                storage.close()

            reopened = Storage(data_dir)
            try:
                repaired = reopened.get_job("job-historical")
                self.assertEqual(repaired["finishedAt"], hist_last_ts)
                self.assertEqual(repaired["activeDurationMs"], 90_000)
                self.assertEqual(repaired["summary"]["activeDurationMs"], 90_000)
                self.assertEqual(repaired["summary"]["throughputMsPerPage"], 90_000)
                marker = reopened.get_migration("repair_interrupted_job_durations_v1")
                self.assertIsNotNone(marker)
                assert marker is not None
                self.assertGreaterEqual(marker["payload"]["repaired"], 1)
            finally:
                reopened.close()


if __name__ == "__main__":
    unittest.main()
