from __future__ import annotations

import asyncio
import hashlib
import json
import tempfile
import unittest
import zipfile
from io import BytesIO
from pathlib import Path

import httpx
from PIL import Image

from server.api import create_app


def make_png_bytes(rgb: tuple[int, int, int], size: tuple[int, int] = (64, 96)) -> bytes:
    buf = BytesIO()
    Image.new("RGB", size, rgb).save(buf, format="PNG")
    return buf.getvalue()


def png_center_pixel(raw: bytes) -> tuple[int, int, int]:
    with Image.open(BytesIO(raw)) as img:
        rgb = img.convert("RGB")
        return rgb.getpixel((rgb.width // 2, rgb.height // 2))


def parse_sse_events(text: str) -> list[dict]:
    events: list[dict] = []
    for block in text.split("\n\n"):
        for line in block.splitlines():
            if line.startswith("data: "):
                events.append(json.loads(line[6:]))
    return events


class ColorTransformPipeline:
    """Deterministic fake pipeline that produces valid PNG outputs distinguishable per page."""

    def __init__(self) -> None:
        self.calls: list[tuple[tuple[int, int, int], str | None]] = []
        self.fail_when: callable | None = None
        self.before_page: callable | None = None

    async def model_status(self, **selection):
        return {
            "models": [
                {"component": k, "key": str(v), "downloaded": True}
                for k, v in selection.items()
            ]
        }

    async def download_model(self, component: str, key: str):
        yield {"type": "progress", "message": f"downloading {component}:{key} 50%"}
        yield {
            "type": "done",
            "status": {"component": component, "key": key, "downloaded": True},
        }

    async def translate(self, source, config, credential, progress, cancellation, resume_gate):
        orig_rgb = png_center_pixel(source)
        secret = credential.secret if credential else None
        self.calls.append((orig_rgb, secret))

        await progress("detection", 0.25)
        if self.before_page is not None:
            await self.before_page(orig_rgb, secret, progress, cancellation, resume_gate)

        await resume_gate.wait()
        if cancellation.is_set():
            raise asyncio.CancelledError

        if self.fail_when is not None:
            reason = self.fail_when(orig_rgb, secret)
            if reason:
                raise RuntimeError(reason)

        await progress("translation", 0.75)
        await resume_gate.wait()
        if cancellation.is_set():
            raise asyncio.CancelledError

        # Invert channels so translated PNG is provably distinct from original and uniquely maps back to page.
        out_rgb = (255 - orig_rgb[0], 255 - orig_rgb[1], 255 - orig_rgb[2])
        return make_png_bytes(out_rgb)

    async def close(self) -> None:
        return None


class GoldenPathBackendE2ETests(unittest.IsolatedAsyncioTestCase):
    async def asyncSetUp(self) -> None:
        self.tempdir = tempfile.TemporaryDirectory()
        self.data_dir = Path(self.tempdir.name)
        self.pipeline = ColorTransformPipeline()
        self.app = create_app(
            data_dir=self.data_dir,
            nonce="golden-nonce",
            pipeline=self.pipeline,
        )
        self.app.state.jobs.pause_quiesce_seconds = 0.05
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app),
            base_url="http://engine",
            headers={"X-Manga-Translator-Nonce": "golden-nonce"},
        )

    async def asyncTearDown(self) -> None:
        await self.client.aclose()
        await self.app.state.jobs.shutdown()
        self.app.state.credentials.clear()
        self.app.state.storage.close()
        self.tempdir.cleanup()

    async def _upload_page(
        self,
        project_id: str,
        volume_id: str,
        page_id: str,
        name: str,
        page_index: int,
        global_order: int,
        rgb: tuple[int, int, int],
    ) -> bytes:
        raw = make_png_bytes(rgb)
        resp = await self.client.post(
            "/v1/pages",
            data={
                "metadata": json.dumps(
                    {
                        "id": page_id,
                        "projectId": project_id,
                        "volumeId": volume_id,
                        "name": name,
                        "pageIndex": page_index,
                        "globalOrder": global_order,
                    }
                )
            },
            files={"original": (name, raw, "image/png")},
        )
        self.assertEqual(resp.status_code, 201, resp.text)
        return raw

    async def _wait_job(self, job_id: str) -> dict:
        runtime = self.app.state.jobs._runtimes.get(job_id)
        if runtime and runtime.task:
            await asyncio.wait_for(runtime.task, timeout=10.0)
        resp = await self.client.get(f"/v1/jobs/{job_id}")
        self.assertEqual(resp.status_code, 200, resp.text)
        return resp.json()

    async def test_full_golden_path_multivolume_import_translate_preview_export(self) -> None:
        # 1. Startup health, font list, and model status/download contracts
        health = await self.client.get("/health")
        self.assertEqual(health.status_code, 200)
        self.assertEqual(health.json()["apiVersion"], "v1")

        fonts = await self.client.get("/v1/fonts")
        self.assertEqual(fonts.status_code, 200)

        mstatus = await self.client.post(
            "/v1/models/status",
            json={"detector": "default", "ocr": "48px", "inpainter": "lama_large"},
        )
        self.assertEqual(mstatus.status_code, 200)
        self.assertEqual(len(mstatus.json()["models"]), 3)

        mdown = await self.client.post(
            "/v1/models/download",
            json={"component": "detector", "key": "default"},
        )
        self.assertEqual(mdown.status_code, 200)
        dl_events = [json.loads(line) for line in mdown.text.splitlines() if line.strip()]
        self.assertEqual(dl_events[-1]["type"], "done")
        self.assertTrue(dl_events[-1]["status"]["downloaded"])

        # 2. Create project & 2 volumes (create vol 2 before vol 1 to verify order sorting)
        proj_resp = await self.client.post(
            "/v1/projects",
            json={"id": "p-gp", "title": "黄金测试漫", "sourceKind": "cbz", "outputFormat": "cbz"},
        )
        self.assertEqual(proj_resp.status_code, 201)

        for vol in (
            {"id": "v2", "projectId": "p-gp", "name": "第2卷", "order": 1},
            {"id": "v1", "projectId": "p-gp", "name": "第1卷", "order": 0},
        ):
            vresp = await self.client.post("/v1/projects/p-gp/volumes", json=vol)
            self.assertEqual(vresp.status_code, 201)

        pages_spec = [
            ("v1", "p1", "001.png", 0, 0, (10, 20, 30)),
            ("v1", "p2", "002.png", 1, 1, (40, 50, 60)),
            ("v2", "p3", "001.png", 0, 2, (70, 80, 90)),
            ("v2", "p4", "002.png", 1, 3, (100, 110, 120)),
        ]
        for vid, pid, name, pidx, gorder, rgb in pages_spec:
            await self._upload_page("p-gp", vid, pid, name, pidx, gorder, rgb)
            thumb = await self.client.get(f"/v1/pages/{pid}/thumbnail/original")
            self.assertEqual(thumb.status_code, 200)
            self.assertEqual(thumb.headers["content-type"], "image/jpeg")

        # 3. Provision API key credential handle (never plaintext in /v1/jobs)
        cred = await self.client.put(
            "/v1/internal/credentials",
            json={"provider": "deepseek", "secret": "sk-golden-secret"},
        )
        self.assertEqual(cred.status_code, 201)
        handle = cred.json()["handle"]

        # 4. Submit batch job & wait for completion
        job_resp = await self.client.post(
            "/v1/jobs",
            json={
                "projectId": "p-gp",
                "pageIds": ["p1", "p2", "p3", "p4"],
                "config": {
                    "translator": {"translator": "deepseek", "target_lang": "CHS"},
                    "concurrency": 2,
                },
                "credentialHandle": handle,
            },
        )
        self.assertEqual(job_resp.status_code, 202, job_resp.text)
        job_id = job_resp.json()["id"]
        finished_job = await self._wait_job(job_id)
        self.assertEqual(finished_job["state"], "completed")

        # 5. Verify SSE event log & Last-Event-ID replay monotonicity
        all_sse = await self.client.get(f"/v1/jobs/{job_id}/events")
        self.assertEqual(all_sse.status_code, 200)
        events = parse_sse_events(all_sse.text)
        seqs = [ev["seq"] for ev in events]
        self.assertEqual(seqs, list(range(1, len(seqs) + 1)))
        self.assertEqual(events[-1]["phase"], "completed")
        self.assertIsNone(events[-1]["pageId"])

        replay_sse = await self.client.get(
            f"/v1/jobs/{job_id}/events",
            headers={"Last-Event-ID": str(seqs[1])},
        )
        replayed = parse_sse_events(replay_sse.text)
        self.assertEqual([ev["seq"] for ev in replayed], seqs[2:])

        # 6. Verify preview endpoints (result PNG + result JPEG thumbnail) and project stats
        for _vid, pid, _name, _pidx, _gorder, orig_rgb in pages_spec:
            res_img = await self.client.get(f"/v1/pages/{pid}/result")
            self.assertEqual(res_img.status_code, 200)
            self.assertEqual(res_img.headers["cache-control"], "private, no-store")
            expected_rgb = (255 - orig_rgb[0], 255 - orig_rgb[1], 255 - orig_rgb[2])
            self.assertEqual(png_center_pixel(res_img.content), expected_rgb)

            res_thumb = await self.client.get(f"/v1/pages/{pid}/thumbnail/result")
            self.assertEqual(res_thumb.status_code, 200)
            self.assertEqual(res_thumb.headers["content-type"], "image/jpeg")

        proj = (await self.client.get("/v1/projects/p-gp")).json()
        self.assertEqual(proj["pageCount"], 4)
        self.assertEqual(proj["finishedCount"], 4)
        self.assertEqual(proj["volumeCount"], 2)

        # 7a. Export full book CBZ to explicit targetPath (atomic write, strict volume order)
        cbz_out = self.data_dir / "exports" / "golden.cbz"
        cbz_resp = await self.client.post(
            "/v1/projects/p-gp/export",
            json={"format": "cbz", "targetPath": str(cbz_out), "scope": "finished_only"},
        )
        self.assertEqual(cbz_resp.status_code, 200, cbz_resp.text)
        self.assertEqual(cbz_resp.json()["pageCount"], 4)
        self.assertTrue(cbz_out.is_file())
        self.assertEqual(list(cbz_out.parent.glob("*.tmp")), [])

        expected_colors = [(255 - r, 255 - g, 255 - b) for *_, (r, g, b) in pages_spec]
        with zipfile.ZipFile(cbz_out, "r") as zf:
            # Two volumes: each in its own folder, plus volume bookmarks.
            self.assertIn("ComicInfo.xml", zf.namelist())
            names = sorted(n for n in zf.namelist() if n.startswith("images/"))
            self.assertEqual(len(names), 4)
            self.assertEqual(len({n.rsplit("/", 1)[0] for n in names}), 2)
            actual_colors = [png_center_pixel(zf.read(n)) for n in names]
            self.assertEqual(actual_colors, expected_colors)

        # 7b. Export full book EPUB via streamed response (no targetPath)
        epub_resp = await self.client.post(
            "/v1/projects/p-gp/export",
            json={"format": "epub", "targetPath": None, "scope": "finished_only"},
        )
        self.assertEqual(epub_resp.status_code, 200, epub_resp.text)
        self.assertEqual(epub_resp.headers["content-type"], "application/epub+zip")
        with zipfile.ZipFile(BytesIO(epub_resp.content), "r") as zf:
            self.assertEqual(zf.read("mimetype"), b"application/epub+zip")
            self.assertIn("META-INF/container.xml", zf.namelist())
            self.assertIn("OEBPS/content.opf", zf.namelist())
            img_entries = sorted(n for n in zf.namelist() if n.startswith("OEBPS/images/"))
            self.assertEqual(len(img_entries), 4)
            self.assertEqual([png_center_pixel(zf.read(n)) for n in img_entries], expected_colors)

        # 7c. Export single volume (v2) as ZIP
        zip_out = self.data_dir / "exports" / "vol2.zip"
        zip_resp = await self.client.post(
            "/v1/projects/p-gp/export",
            json={"format": "zip", "volumeId": "v2", "targetPath": str(zip_out), "scope": "finished_only"},
        )
        self.assertEqual(zip_resp.status_code, 200, zip_resp.text)
        self.assertEqual(zip_resp.json()["pageCount"], 2)
        with zipfile.ZipFile(zip_out, "r") as zf:
            names = sorted(zf.namelist())
            self.assertEqual([png_center_pixel(zf.read(n)) for n in names], expected_colors[2:])

    async def test_pause_resume_partial_failure_key_rotation_retry_and_export(self) -> None:
        await self.client.post(
            "/v1/projects",
            json={"id": "p-retry", "title": "重试测试", "sourceKind": "folder", "outputFormat": "cbz"},
        )
        await self.client.post(
            "/v1/projects/p-retry/volumes",
            json={"id": "v1", "projectId": "p-retry", "name": "卷1", "order": 0},
        )
        colors = [(11, 22, 33), (44, 55, 66), (77, 88, 99)]
        for idx, rgb in enumerate(colors, start=1):
            await self._upload_page("p-retry", "v1", f"pg{idx}", f"{idx:03d}.png", idx - 1, idx - 1, rgb)

        page1_started = asyncio.Event()
        release_page1 = asyncio.Event()

        async def hold_first_page(orig_rgb, secret, progress, cancellation, resume_gate):
            if orig_rgb == colors[0] and not page1_started.is_set():
                page1_started.set()
                await release_page1.wait()

        # Fail page 2 whenever invoked with the old API key; succeed with the rotated key.
        def fail_page2_on_old_key(orig_rgb, secret):
            if orig_rgb == colors[1] and secret == "sk-old":
                return "openai.AuthenticationError: 401 Invalid API key"
            return None

        self.pipeline.before_page = hold_first_page
        self.pipeline.fail_when = fail_page2_on_old_key

        old_handle = (
            await self.client.put(
                "/v1/internal/credentials",
                json={"provider": "deepseek", "secret": "sk-old"},
            )
        ).json()["handle"]

        created = await self.client.post(
            "/v1/jobs",
            json={
                "projectId": "p-retry",
                "pageIds": ["pg1", "pg2", "pg3"],
                "config": {"translator": {"translator": "deepseek"}, "concurrency": 1, "batch_size": 1},
                "credentialHandle": old_handle,
            },
        )
        self.assertEqual(created.status_code, 202)
        job_id = created.json()["id"]

        await asyncio.wait_for(page1_started.wait(), timeout=2.0)

        # Pause mid-batch, verify active jobs endpoint reports it, then resume
        paused = await self.client.post(f"/v1/jobs/{job_id}/pause")
        self.assertEqual(paused.status_code, 200)
        self.assertEqual(paused.json()["state"], "paused")

        active_jobs = (await self.client.get("/v1/projects/p-retry/jobs?active=true")).json()["jobs"]
        self.assertEqual([j["id"] for j in active_jobs], [job_id])

        resumed = await self.client.post(f"/v1/jobs/{job_id}/resume")
        self.assertEqual(resumed.status_code, 200)
        release_page1.set()

        first_final = await self._wait_job(job_id)
        self.assertEqual(first_final["state"], "failed")

        # Partial export (finished_only) must succeed with pg1 & pg3 and exclude failed pg2
        partial_cbz = self.data_dir / "exports" / "partial.cbz"
        partial_resp = await self.client.post(
            "/v1/projects/p-retry/export",
            json={"format": "cbz", "targetPath": str(partial_cbz), "scope": "finished_only"},
        )
        self.assertEqual(partial_resp.status_code, 200, partial_resp.text)
        self.assertEqual(partial_resp.json()["pageCount"], 2)
        with zipfile.ZipFile(partial_cbz, "r") as zf:
            exported = [png_center_pixel(zf.read(n)) for n in sorted(zf.namelist())]
            self.assertEqual(
                exported,
                [
                    (255 - colors[0][0], 255 - colors[0][1], 255 - colors[0][2]),
                    (255 - colors[2][0], 255 - colors[2][1], 255 - colors[2][2]),
                ],
            )

        # Rotate credential and retry ONLY failed pg2 via /retry-failed
        await self.client.delete(f"/v1/internal/credentials/{old_handle}")
        new_handle = (
            await self.client.put(
                "/v1/internal/credentials",
                json={"provider": "deepseek", "secret": "sk-fresh"},
            )
        ).json()["handle"]

        calls_before_retry = len(self.pipeline.calls)
        retried = await self.client.post(
            f"/v1/jobs/{job_id}/retry-failed",
            json={"credentialHandle": new_handle},
        )
        self.assertEqual(retried.status_code, 202, retried.text)
        retry_id = retried.json()["id"]
        retry_final = await self._wait_job(retry_id)
        self.assertEqual(retry_final["state"], "completed")

        # Exactly 1 page (pg2) should have been re-executed, using the fresh key
        retry_calls = self.pipeline.calls[calls_before_retry:]
        self.assertEqual(retry_calls, [(colors[1], "sk-fresh")])

        # Full export now contains all 3 translated pages in strict order
        full_cbz = self.data_dir / "exports" / "full.cbz"
        full_resp = await self.client.post(
            "/v1/projects/p-retry/export",
            json={"format": "cbz", "targetPath": str(full_cbz), "scope": "finished_only"},
        )
        self.assertEqual(full_resp.status_code, 200, full_resp.text)
        self.assertEqual(full_resp.json()["pageCount"], 3)
        with zipfile.ZipFile(full_cbz, "r") as zf:
            exported = [png_center_pixel(zf.read(n)) for n in sorted(zf.namelist())]
            self.assertEqual(
                exported,
                [(255 - r, 255 - g, 255 - b) for r, g, b in colors],
            )

    async def test_cancel_preserves_completed_and_restart_recovery_isolates_projects(self) -> None:
        # Seed an already-completed historical project that must remain untouched
        await self.client.post(
            "/v1/projects",
            json={"id": "p-hist", "title": "历史完成作品", "sourceKind": "cbz", "outputFormat": "cbz"},
        )
        await self.client.post(
            "/v1/projects/p-hist/volumes",
            json={"id": "vh1", "projectId": "p-hist", "name": "卷1", "order": 0},
        )
        await self._upload_page("p-hist", "vh1", "hp1", "1.png", 0, 0, (5, 10, 15))
        hist_job = (
            await self.client.post(
                "/v1/jobs",
                json={"projectId": "p-hist", "pageIds": ["hp1"], "config": {}},
            )
        ).json()["id"]
        await self._wait_job(hist_job)
        self.assertEqual((await self.client.get("/v1/projects/p-hist")).json()["status"], "completed")

        # Create active working project with 2 pages
        await self.client.post(
            "/v1/projects",
            json={"id": "p-work", "title": "中断恢复作品", "sourceKind": "cbz", "outputFormat": "cbz"},
        )
        await self.client.post(
            "/v1/projects/p-work/volumes",
            json={"id": "vw1", "projectId": "p-work", "name": "卷1", "order": 0},
        )
        await self._upload_page("p-work", "vw1", "wp1", "1.png", 0, 0, (20, 30, 40))
        await self._upload_page("p-work", "vw1", "wp2", "2.png", 1, 1, (50, 60, 70))

        wp2_started = asyncio.Event()
        wp2_gate = asyncio.Event()

        async def block_second(orig_rgb, secret, progress, cancellation, resume_gate):
            if orig_rgb == (50, 60, 70):
                wp2_started.set()
                while not wp2_gate.is_set() and not cancellation.is_set():
                    await asyncio.sleep(0.01)

        self.pipeline.before_page = block_second

        job_id = (
            await self.client.post(
                "/v1/jobs",
                json={"projectId": "p-work", "pageIds": ["wp1", "wp2"], "config": {"concurrency": 1, "batch_size": 1}},
            )
        ).json()["id"]
        await asyncio.wait_for(wp2_started.wait(), timeout=2.0)

        canceled = await self.client.post(f"/v1/jobs/{job_id}/cancel")
        self.assertEqual(canceled.status_code, 200)
        self.assertEqual(canceled.json()["state"], "canceled")

        # wp1 must remain finished & exportable while wp2 is cleanly reset
        pages_after_cancel = {
            p["id"]: p
            for p in (await self.client.get("/v1/projects/p-work/pages")).json()["pages"]
        }
        self.assertEqual(pages_after_cancel["wp1"]["status"], "finished")
        self.assertNotEqual(pages_after_cancel["wp2"]["status"], "running")

        # Simulate abrupt crash leaving a running job in SQLite, then restart engine on same data_dir
        crashed_job = self.app.state.storage.create_job("crashed-job-1", "p-work", ["wp2"], {}, None)
        self.app.state.storage.update_job_state(crashed_job["id"], "running")
        self.app.state.storage.update_job_page(crashed_job["id"], "wp2", "running")

        await self.client.aclose()
        await self.app.state.jobs.shutdown()
        self.app.state.storage.close()

        restarted_pipeline = ColorTransformPipeline()
        restarted_app = create_app(
            data_dir=self.data_dir,
            nonce="golden-nonce",
            pipeline=restarted_pipeline,
        )
        self.app = restarted_app
        self.client = httpx.AsyncClient(
            transport=httpx.ASGITransport(app=restarted_app),
            base_url="http://engine",
            headers={"X-Manga-Translator-Nonce": "golden-nonce"},
        )

        # Restart recovery marks crashed job interrupted & p-work status error,
        # while leaving historical project completed untouched.
        self.assertEqual(
            (await self.client.get(f"/v1/jobs/{crashed_job['id']}")).json()["state"],
            "interrupted",
        )
        self.assertEqual(
            (await self.client.get("/v1/projects/p-hist")).json()["status"],
            "completed",
        )
        self.assertEqual(
            (await self.client.get("/v1/projects/p-work")).json()["status"],
            "error",
        )

        # Complete remaining wp2 after restart and export full 2-page CBZ
        recovery_job_id = (
            await self.client.post(
                "/v1/jobs",
                json={"projectId": "p-work", "pageIds": ["wp2"], "config": {}},
            )
        ).json()["id"]
        recovery_final = await self._wait_job(recovery_job_id)
        self.assertEqual(recovery_final["state"], "completed")
        self.assertEqual(
            (await self.client.get("/v1/projects/p-work")).json()["status"],
            "completed",
        )

        recovered_cbz = self.data_dir / "exports" / "recovered.cbz"
        exp = await self.client.post(
            "/v1/projects/p-work/export",
            json={"format": "cbz", "targetPath": str(recovered_cbz), "scope": "finished_only"},
        )
        self.assertEqual(exp.status_code, 200, exp.text)
        self.assertEqual(exp.json()["pageCount"], 2)

    async def test_indexeddb_migration_checksum_gate_and_post_migration_export(self) -> None:
        status_before = (await self.client.get("/v1/migrations/indexeddb-v4")).json()
        self.assertFalse(status_before["completed"])

        orig = make_png_bytes((33, 66, 99))
        res = make_png_bytes((222, 189, 156))

        manifest = {
            "projects": [{"id": "p-mig", "title": "迁移作品", "sourceKind": "cbz", "outputFormat": "cbz"}],
            "volumes": [{"id": "vm1", "projectId": "p-mig", "name": "卷1", "order": 0}],
            "pages": [
                {
                    "id": "mp1",
                    "projectId": "p-mig",
                    "volumeId": "vm1",
                    "name": "001.png",
                    "pageIndex": 0,
                    "globalOrder": 0,
                    "status": "finished",
                    "originalIndex": 0,
                    "resultIndex": 0,
                }
            ],
        }
        batch = await self.client.post(
            "/v1/migrations/indexeddb-v4/batches",
            data={"manifest": json.dumps(manifest)},
            files=[
                ("originals", ("001.png", orig, "image/png")),
                ("results", ("mp1.png", res, "image/png")),
            ],
        )
        self.assertEqual(batch.status_code, 200, batch.text)

        # Wrong sha256 must be rejected with 409 and NOT mark migration complete
        bad_complete = await self.client.post(
            "/v1/migrations/indexeddb-v4/complete",
            json={
                "pageCount": 1,
                "originalBytes": len(orig),
                "resultBytes": len(res),
                "pages": [{"id": "mp1", "originalSha256": "0" * 64, "resultSha256": "0" * 64}],
            },
        )
        self.assertEqual(bad_complete.status_code, 409)
        self.assertFalse((await self.client.get("/v1/migrations/indexeddb-v4")).json()["completed"])

        # Valid checksums complete migration and allow immediate CBZ export
        good_complete = await self.client.post(
            "/v1/migrations/indexeddb-v4/complete",
            json={
                "pageCount": 1,
                "originalBytes": len(orig),
                "resultBytes": len(res),
                "pages": [
                    {
                        "id": "mp1",
                        "originalSha256": hashlib.sha256(orig).hexdigest(),
                        "resultSha256": hashlib.sha256(res).hexdigest(),
                    }
                ],
            },
        )
        self.assertEqual(good_complete.status_code, 200, good_complete.text)
        self.assertTrue((await self.client.get("/v1/migrations/indexeddb-v4")).json()["completed"])

        mig_cbz = self.data_dir / "exports" / "migrated.cbz"
        exp = await self.client.post(
            "/v1/projects/p-mig/export",
            json={"format": "cbz", "targetPath": str(mig_cbz), "scope": "finished_only"},
        )
        self.assertEqual(exp.status_code, 200, exp.text)
        self.assertEqual(exp.json()["pageCount"], 1)
        with zipfile.ZipFile(mig_cbz, "r") as zf:
            self.assertEqual(png_center_pixel(zf.read(zf.namelist()[0])), (222, 189, 156))


if __name__ == "__main__":
    unittest.main()
