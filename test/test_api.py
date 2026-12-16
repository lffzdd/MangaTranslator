from __future__ import annotations

import tempfile
import unittest
import logging
from io import BytesIO
from pathlib import Path

import httpx
from PIL import Image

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

    async def test_system_load_reports_memory_swap_and_engine_version(self) -> None:
        response = await self.client.get("/v1/system/load")
        self.assertEqual(response.status_code, 200)
        load = response.json()
        for key in ("memoryTotal", "memoryAvailable", "swapUsed", "swapTotal", "onPower", "lowPower", "engineVersion"):
            self.assertIn(key, load)
        self.assertGreater(load["memoryTotal"], 0)
        self.assertTrue(load["engineVersion"])

    async def test_vite_dev_origin_can_complete_cors_preflight(self) -> None:
        response = await self.client.options(
            "/health",
            headers={
                "Origin": "http://127.0.0.1:5173",
                "Access-Control-Request-Method": "GET",
            },
        )
        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.headers["access-control-allow-origin"], "http://127.0.0.1:5173")

    async def test_page_thumbnail_is_a_small_jpeg(self) -> None:
        image = Image.new("RGB", (1600, 1200), "red")
        original = BytesIO()
        image.save(original, format="PNG")
        page = {"id": "thumbnail-page", "projectId": "p", "volumeId": "v", "name": "page.png"}
        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        created = await self.client.post(
            "/v1/pages",
            data={"metadata": __import__("json").dumps(page)},
            files={"original": ("page.png", original.getvalue(), "image/png")},
        )
        self.assertEqual(created.status_code, 201, created.text)
        thumbnail = await self.client.get("/v1/pages/thumbnail-page/thumbnail/original")
        self.assertEqual(thumbnail.status_code, 200, thumbnail.text)
        self.assertEqual(thumbnail.headers["content-type"], "image/jpeg")
        self.assertLess(len(thumbnail.content), len(original.getvalue()))

    async def test_replaced_result_file_is_not_cacheable(self) -> None:
        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.app.state.storage.save_page(
            {"id": "retranslated-page", "projectId": "p", "volumeId": "v", "name": "page.png"},
            b"original",
        )
        self.app.state.storage.save_page_result("retranslated-page", b"old result")
        self.app.state.storage.save_page_result("retranslated-page", b"new result")

        response = await self.client.get("/v1/pages/retranslated-page/result")

        self.assertEqual(response.status_code, 200, response.text)
        self.assertEqual(response.content, b"new result")
        self.assertEqual(response.headers["cache-control"], "private, no-store")

    async def test_engine_logs_are_available_to_the_embedded_terminal(self) -> None:
        logging.getLogger("test.engine").error("embedded-terminal-test-event")
        response = await self.client.get("/v1/logs")
        messages = [item["message"] for item in response.json()["logs"]]
        self.assertIn("embedded-terminal-test-event", messages)

    async def test_terminal_redacts_formatted_errors_before_buffering(self) -> None:
        secret = "opaque-provider-value"
        handle = self.app.state.credentials.provision("deepseek", secret)
        try:
            raise RuntimeError(f"HTTP 429 from /Users/Private User/pages: {secret}")
        except RuntimeError:
            logging.getLogger("test.private").exception("request %s session %s", handle, "nonce")
        self.app.state.credentials.revoke(handle)
        response = await self.client.get("/v1/logs", params={"level": "ERROR"})
        entry = next(e for e in reversed(response.json()["logs"]) if e["logger"] == "test.private")
        self.assertIn("HTTP 429", entry["message"])
        self.assertIn("RuntimeError", entry["message"])
        for value in (secret, handle, "Private User", "nonce"):
            self.assertNotIn(value, entry["message"])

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

    async def test_page_without_project_is_stored_in_the_lab_workspace(self) -> None:
        image = Image.new("RGB", (32, 32), "blue")
        original = BytesIO()
        image.save(original, format="PNG")
        response = await self.client.post(
            "/v1/pages",
            data={"metadata": __import__("json").dumps({"id": "lab-page", "name": "page.png"})},
            files={"original": ("page.png", original.getvalue(), "image/png")},
        )
        self.assertEqual(response.status_code, 201, response.text)
        payload = response.json()
        self.assertEqual(payload["projectId"], "__lab__")
        self.assertEqual(payload["volumeId"], "__lab_volume__")
        listed = await self.client.get("/v1/projects")
        self.assertEqual(listed.status_code, 200)
        self.assertFalse(any(project["id"] == "__lab__" for project in listed.json()["projects"]))

    async def test_cloned_lab_pages_do_not_replace_source_results(self) -> None:
        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.app.state.storage.save_page(
            {"id": "source-page", "projectId": "p", "volumeId": "v", "name": "page.png"},
            b"original",
            b"keep-me",
        )
        cloned = await self.client.post("/v1/lab/clone-pages", json={"pageIds": ["source-page"]})
        self.assertEqual(cloned.status_code, 201, cloned.text)
        clone_id = cloned.json()["pages"][0]["id"]
        self.assertNotEqual(clone_id, "source-page")
        self.assertIsNone(cloned.json()["pages"][0]["resultPath"])
        source = await self.client.get("/v1/pages/source-page/result")
        self.assertEqual(source.status_code, 200)
        self.assertEqual(source.content, b"keep-me")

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

    async def test_lifespan_shutdown_stops_active_jobs_and_closes_pipeline(self) -> None:
        import asyncio

        closed = False
        started = asyncio.Event()

        class TrackingPipeline(FakePipeline):
            async def translate(self, source, config, credential, progress, cancellation, resume_gate):
                started.set()
                await asyncio.sleep(30)
                return b"never"

            async def close(self) -> None:
                nonlocal closed
                closed = True

        with tempfile.TemporaryDirectory() as tmp:
            app = create_app(data_dir=Path(tmp), nonce="nonce", pipeline=TrackingPipeline())
            app.state.storage.upsert_project({"id": "p", "title": "Book"})
            app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
            app.state.storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, b"x")
            async with app.router.lifespan_context(app):
                app.state.jobs.submit("p", ["pg"], {}, None)
                await asyncio.wait_for(started.wait(), timeout=2.0)
            self.assertTrue(closed)
            self.assertEqual(app.state.jobs._runtimes, {})

    async def test_list_active_project_jobs_and_delete_project_cancels_active_job(self) -> None:
        import asyncio

        started = asyncio.Event()
        gate = asyncio.Event()

        async def slow_translate(source, config, credential, progress, cancellation, resume_gate):
            started.set()
            await gate.wait()
            return b"done"

        self.app.state.jobs.pipeline.translate = slow_translate
        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.app.state.storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, b"x")

        created = await self.client.post("/v1/jobs", json={"projectId": "p", "pageIds": ["pg"], "config": {}})
        self.assertEqual(created.status_code, 202)
        await asyncio.wait_for(started.wait(), timeout=2.0)

        active = await self.client.get("/v1/projects/p/jobs?active=true")
        self.assertEqual(active.status_code, 200)
        self.assertEqual(len(active.json()["jobs"]), 1)

        deleted = await self.client.delete("/v1/projects/p")
        self.assertEqual(deleted.status_code, 204)
        self.assertEqual(self.app.state.jobs._runtimes, {})

    async def test_retry_failed_endpoint_accepts_new_credential_handle(self) -> None:

        self.app.state.storage.upsert_project({"id": "p", "title": "Book"})
        self.app.state.storage.upsert_volume({"id": "v", "projectId": "p", "name": "Volume"})
        self.app.state.storage.save_page({"id": "pg", "projectId": "p", "volumeId": "v", "name": "1.png"}, b"x")

        # Submit with an unknown/expired handle -> page fails.
        created = await self.client.post(
            "/v1/jobs",
            json={"projectId": "p", "pageIds": ["pg"], "config": {"translator": {"translator": "deepseek"}}, "credentialHandle": "stale-handle"},
        )
        self.assertEqual(created.status_code, 202)
        first_id = created.json()["id"]
        runtime = self.app.state.jobs._runtimes.get(first_id)
        if runtime and runtime.task:
            await runtime.task
        self.assertEqual(self.app.state.jobs.get(first_id)["state"], "failed")

        # Provision a fresh handle and pass it to /retry-failed.
        fresh_handle = self.app.state.credentials.provision("deepseek", "sk-live-test")
        retried = await self.client.post(f"/v1/jobs/{first_id}/retry-failed", json={"credentialHandle": fresh_handle})
        self.assertEqual(retried.status_code, 202, retried.text)
        retry_id = retried.json()["id"]
        retry_runtime = self.app.state.jobs._runtimes.get(retry_id)
        if retry_runtime and retry_runtime.task:
            await retry_runtime.task
        self.assertEqual(self.app.state.jobs.get(retry_id)["state"], "completed")


if __name__ == "__main__":
    unittest.main()
