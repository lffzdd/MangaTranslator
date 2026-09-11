from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

import httpx

from server.api import create_app
from test.test_jobs import FakePipeline


class ApiContractTests(unittest.IsolatedAsyncioTestCase):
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

    async def test_health_requires_launcher_nonce(self) -> None:
        unauthorized = await self.client.get("/health", headers={"X-Manga-Translator-Nonce": "wrong"})
        self.assertEqual(unauthorized.status_code, 401)
        response = await self.client.get("/health")
        self.assertEqual(response.json()["apiVersion"], "v1")

    async def test_project_page_and_job_contract(self) -> None:
        project = {"id": "p", "title": "Book", "sourceKind": "folder", "outputFormat": "cbz"}
        volume = {"id": "v", "projectId": "p", "name": "Volume", "order": 0}
        self.assertEqual((await self.client.post("/v1/projects", json=project)).status_code, 201)
        self.assertEqual((await self.client.post("/v1/projects/p/volumes", json=volume)).status_code, 201)
        page = {"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png", "pageIndex": 0, "globalOrder": 0}
        response = await self.client.post(
            "/v1/pages",
            data={"metadata": __import__("json").dumps(page)},
            files={"original": ("1.png", b"image", "image/png")},
        )
        self.assertEqual(response.status_code, 201, response.text)
        job = await self.client.post("/v1/jobs", json={"projectId": "p", "pageIds": ["pg"], "config": {}})
        self.assertEqual(job.status_code, 202, job.text)
        self.assertIn(job.json()["state"], {"queued", "running"})

    async def test_job_rejects_plaintext_api_key(self) -> None:
        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.app.state.storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, b"x")
        response = await self.client.post(
            "/v1/jobs",
            json={"projectId": "p", "pageIds": ["pg"], "config": {"translator": {"api_key": "secret"}}},
        )
        self.assertEqual(response.status_code, 422)
        self.assertNotIn("secret", response.text)


if __name__ == "__main__":
    unittest.main()
