from __future__ import annotations

import tempfile
import threading
import unittest
from unittest.mock import patch
from pathlib import Path

import httpx

from server.api import create_app
from server.diagnostics import generate_heuristic_diagnosis, get_system_info
from test.test_jobs import FakePipeline


class DiagnosticsTests(unittest.IsolatedAsyncioTestCase):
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

    async def test_reveal_file_launches_off_event_loop(self):
        threads = []
        target = Path(self.temporary.name) / "sample.png"
        target.touch()
        with patch("subprocess.Popen", side_effect=lambda *_: threads.append(threading.get_ident())):
            response = await self.client.post("/v1/system/reveal-file", json={"path": str(target)})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(len(threads), 1)
        self.assertNotEqual(threads[0], threading.get_ident())

    def test_get_system_info(self) -> None:
        info = get_system_info()
        self.assertIn("os", info)
        self.assertIn("arch", info)
        self.assertIn("pythonVersion", info)
        self.assertIn("cudaAvailable", info)

    def test_heuristic_diagnosis_translation_bottleneck(self) -> None:
        metrics = {
            "totalPages": 10,
            "avgPageDurationMs": 3500,
            "ppm": 17.1,
            "concurrency": 1,
            "vramProfile": "auto",
            "translator": "openai",
            "model": "gpt-4o-mini",
            "phaseBreakdowns": {
                "preprocessing": 50,
                "detection": 300,
                "ocr": 600,
                "text_merge": 10,
                "translation": 2200,
                "mask": 40,
                "inpainting": 200,
                "rendering": 100,
            },
        }
        res = generate_heuristic_diagnosis(metrics, {"cudaAvailable": True, "vramTotalBytes": 8 * 1024**3})
        self.assertEqual(res["status"], "success")
        self.assertIn("翻译", res["report"])
        self.assertEqual(res["recommendedPatch"].get("maxConcurrency"), 2)

    async def test_system_info_endpoint(self) -> None:
        response = await self.client.get("/v1/system/info")
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertIn("os", data)
        self.assertIn("pythonVersion", data)

    async def test_benchmark_diagnose_endpoint(self) -> None:
        metrics = {
            "totalPages": 5,
            "avgPageDurationMs": 2000,
            "ppm": 30.0,
            "concurrency": 1,
            "phaseBreakdowns": {"ocr": 800, "inpainting": 1200},
        }
        response = await self.client.post("/v1/benchmark/diagnose", json={"metrics": metrics})
        self.assertEqual(response.status_code, 200)
        data = response.json()
        self.assertEqual(data["status"], "success")
        self.assertIn("report", data)
        # A downgrade to heuristics must be reported, never silent.
        self.assertEqual(data["provider"], "heuristic")
        self.assertTrue(data["fallbackReason"])
