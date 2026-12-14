"""Build the sample page shown on 「翻译是怎么做的」.

Runs one page through the real engine, once with the default settings and
once per parameter variant, and writes what each step produced (text boxes,
recognised text, the mask, the inpainted page, the result, and the inside of
detection and mask refinement: probability map, candidate regions, text
pixels kept or dropped, the strokes after snapping) into
front/public/pipeline-sample/, with a manifest the explainer reads.

The translation step uses a fixed text per region (the page's official
translation) instead of a translation service, so no key is needed.

    .venv/bin/python scripts/build_pipeline_sample.py \\
        --image page.jpg --models <models dir> \\
        [--translations translations.json] [--probe]

--probe only runs the default settings and prints the regions, to write
translations.json: {"<part of the recognised text>": "<translation>", ...}.
Only models already in --models are used: nothing is downloaded.
"""

from __future__ import annotations

import argparse
import json
import shutil
import sys
import tempfile
import time
from pathlib import Path
from typing import Any

import cv2
import numpy as np

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from fastapi.testclient import TestClient  # noqa: E402

from server.api import create_app  # noqa: E402

OUT = ROOT / "front" / "public" / "pipeline-sample"
WIDTH = 900  # images are scaled to this width; coordinates are scaled with them

BASE: dict[str, Any] = {
    "detector": {"detector": "default", "detection_size": 1536, "box_threshold": 0.7, "unclip_ratio": 2.3},
    "ocr": {"ocr": "48px", "ignore_bubble": 0},
    "translator": {"translator": "none", "target_lang": "CHS"},
    "inpainter": {"inpainter": "lama_large", "inpainting_size": 2048, "inpainting_precision": "fp32"},
    "render": {"direction": "auto", "font_path": "fonts/hanhua/ChillRoundF-v3.0.ttf"},
    "mask_dilation_offset": 30,
    "keepSteps": True,
}


def merged(change: dict[str, Any]) -> dict[str, Any]:
    config = json.loads(json.dumps(BASE))
    for key, value in change.items():
        if isinstance(value, dict):
            config.setdefault(key, {}).update(value)
        else:
            config[key] = value
    return config


class Engine:
    def __init__(self, client: TestClient, image: bytes, name: str) -> None:
        self.client = client
        self.image = image
        self.name = name
        self.count = 0

    def run(self, config: dict[str, Any]) -> dict[str, Any]:
        """Translate the page with this config; returns what each step left."""
        self.count += 1
        page_id = f"sample-{self.count}"
        response = self.client.post(
            "/v1/pages",
            data={"metadata": json.dumps({"id": page_id, "projectId": None, "volumeId": None, "pageIndex": 0, "name": self.name})},
            files={"original": (self.name, self.image, "image/jpeg")},
        )
        response.raise_for_status()
        job = self.client.post("/v1/jobs", json={"projectId": None, "pageIds": [page_id], "config": config}).json()
        started = time.time()
        while True:
            state = self.client.get(f"/v1/jobs/{job['id']}").json()
            if state["state"] in ("completed", "failed", "canceled", "interrupted"):
                break
            if time.time() - started > 600:
                raise TimeoutError("the sample job did not finish in 10 minutes")
            time.sleep(0.5)
        if state["state"] != "completed":
            raise RuntimeError(f"job {state['state']}: {state.get('error') or state['pages']}")
        regions = self.client.get(f"/v1/pages/{page_id}/regions").json()
        step = lambda name: self.client.get(f"/v1/pages/{page_id}/steps/{name}")  # noqa: E731
        mask = step("mask")
        base = step("base")
        kept = {name: step(name) for name in ("db", "candidates", "fragments", "crf", "textmap")}
        return {
            "pageId": page_id,
            **{name: (r.content if r.status_code == 200 else None) for name, r in kept.items()},
            "timings": self.client.app.state.storage.get_page(page_id).get("phaseBreakdown") or {},
            "regions": regions,
            "mask": mask.content if mask.status_code == 200 else None,
            "base": base.content if base.status_code == 200 else None,
            "result": self.client.get(f"/v1/pages/{page_id}/result").content,
        }

    def render_with(self, page_id: str, translations: dict[str, str], patch: dict[str, Any] | None = None) -> bytes:
        """Put fixed translations (and any patch) into the regions and render again."""
        regions = self.client.get(f"/v1/pages/{page_id}/regions").json()
        for region in regions["regions"]:
            change = dict(patch or {})
            text = translate(region["sourceText"], translations)
            if text is not None:
                change["translation"] = text
            if change:
                self.client.patch(f"/v1/pages/{page_id}/regions/{region['id']}", json=change).raise_for_status()
        rendered = self.client.post(f"/v1/pages/{page_id}/render")
        rendered.raise_for_status()
        return self.client.get(f"/v1/pages/{page_id}/result").content


def translate(source: str, translations: dict[str, str]) -> str | None:
    compact = "".join(source.split())
    for key, value in translations.items():
        if "".join(key.split()) in compact:
            return value
    return None


def scale_of(regions: dict[str, Any]) -> float:
    canvas = regions.get("canvas") or regions.get("output")
    return WIDTH / canvas["width"]


def region_list(regions: dict[str, Any], translations: dict[str, str]) -> list[dict[str, Any]]:
    s = scale_of(regions)
    out = []
    for region in regions["regions"]:
        out.append(
            {
                "lines": [[[round(x * s), round(y * s)] for x, y in line] for line in region["lines"]],
                "bbox": [round(v * s) for v in region["bbox"]],
                "sourceText": region["sourceText"],
                "translation": translate(region["sourceText"], translations) or "",
            }
        )
    return out


def save_image(data: bytes, name: str, *, mask: bool = False) -> str:
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE if mask else cv2.IMREAD_COLOR)
    height = round(image.shape[0] * WIDTH / image.shape[1])
    image = cv2.resize(image, (WIDTH, height), interpolation=cv2.INTER_NEAREST if mask else cv2.INTER_AREA)
    if mask:
        # A red see-through overlay, ready to lay over the page.
        rgba = np.zeros((height, WIDTH, 4), np.uint8)
        rgba[..., 2] = 230
        rgba[..., 1] = 40
        rgba[..., 0] = 40
        rgba[..., 3] = np.where(image > 127, 150, 0)
        ok, encoded = cv2.imencode(".png", rgba, [cv2.IMWRITE_PNG_COMPRESSION, 9])
        name = f"{name}.png"
    else:
        ok, encoded = cv2.imencode(".jpg", image, [cv2.IMWRITE_JPEG_QUALITY, 80])
        name = f"{name}.jpg"
    assert ok
    (OUT / name).write_bytes(encoded.tobytes())
    return name


def save_gray(data: bytes, name: str, *, smooth: bool = False) -> str:
    """A grey map (probability, text pixels) at the sample's width, as PNG."""
    image = cv2.imdecode(np.frombuffer(data, np.uint8), cv2.IMREAD_GRAYSCALE)
    height = round(image.shape[0] * WIDTH / image.shape[1])
    image = cv2.resize(image, (WIDTH, height), interpolation=cv2.INTER_AREA if smooth else cv2.INTER_NEAREST)
    ok, encoded = cv2.imencode(".png", image, [cv2.IMWRITE_PNG_COMPRESSION, 9])
    assert ok
    (OUT / f"{name}.png").write_bytes(encoded.tobytes())
    return f"{name}.png"


def scaled_candidates(data: bytes) -> dict[str, Any]:
    document = json.loads(data)
    s = WIDTH / document["width"]
    points = lambda ps: [[round(x * s), round(y * s)] for x, y in ps]  # noqa: E731
    candidates = []
    for c in document["candidates"]:
        item = {"contour": points(c["contour"]), "rect": points(c["rect"]), "score": c["score"]}
        if "box" in c:
            item["box"] = points(c["box"])
        else:
            item["dropped"] = c.get("dropped", "score")
        candidates.append(item)
    return {
        **{k: v for k, v in document.items() if k != "candidates"},
        "width": WIDTH,
        "height": round(document["height"] * s),
        "candidates": candidates,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--image", type=Path, required=True)
    parser.add_argument("--models", type=Path, required=True)
    parser.add_argument("--translations", type=Path)
    parser.add_argument("--credits", type=Path, help="JSON with the sample's source and licence, copied into the manifest")
    parser.add_argument("--probe", action="store_true")
    args = parser.parse_args()

    translations: dict[str, str] = json.loads(args.translations.read_text("utf-8")) if args.translations else {}
    image = args.image.read_bytes()
    data_dir = Path(tempfile.mkdtemp(prefix="pipeline-sample-"))
    try:
        app = create_app(data_dir=data_dir, model_dir=args.models, nonce=None)
        with TestClient(app) as client:
            engine = Engine(client, image, args.image.name)
            base = engine.run(BASE)
            if args.probe:
                for region in base["regions"]["regions"]:
                    print(json.dumps({"bbox": region["bbox"], "text": region["sourceText"]}, ensure_ascii=False))
                print("timings", base["timings"])
                return

            if OUT.exists():
                shutil.rmtree(OUT)
            OUT.mkdir(parents=True)
            manifest: dict[str, Any] = {"credits": json.loads(args.credits.read_text("utf-8")) if args.credits else None}

            source = save_image(image, "page")
            h, w = cv2.imdecode(np.frombuffer(image, np.uint8), cv2.IMREAD_COLOR).shape[:2]
            manifest["page"] = {"image": source, "width": WIDTH, "height": round(h * WIDTH / w)}
            manifest["timings"] = base["timings"]
            manifest["regions"] = region_list(base["regions"], translations)
            manifest["mask"] = save_image(base["mask"], "mask-30", mask=True)
            manifest["inpainted"] = save_image(base["base"], "inpainted-30")
            manifest["result"] = save_image(engine.render_with(base["pageId"], translations), "result")
            # Inside detection and mask refinement, for 「拆开看」.
            manifest["inside"] = {
                "db": save_gray(base["db"], "db", smooth=True),
                "candidates": scaled_candidates(base["candidates"]),
                "fragments": save_gray(base["fragments"], "fragments"),
                "crf": save_gray(base["crf"], "crf"),
                "textmap": save_gray(base["textmap"], "textmap", smooth=True),
                "dilation": BASE["mask_dilation_offset"],
            }

            variants: dict[str, Any] = {}

            # 1 文本检测: what the threshold lets through.
            options = []
            for value in (0.5, 0.7, 0.9):
                run = base if value == 0.7 else engine.run(merged({"detector": {"box_threshold": value}}))
                lines = [line for region in region_list(run["regions"], translations) for line in region["lines"]]
                options.append({"value": value, "lines": lines})
            variants["detect"] = {"key": "customBoxThreshold", "options": options}

            # 5 遮罩细化 and 6 去字修复: how much is erased, and what fills it.
            options = []
            for value in (0, 30, 60):
                run = base if value == 30 else engine.run(merged({"mask_dilation_offset": value}))
                options.append(
                    {
                        "value": value,
                        "mask": save_image(run["mask"], f"mask-{value}", mask=True),
                        "inpainted": save_image(run["base"], f"inpainted-{value}"),
                    }
                )
            variants["mask"] = {"key": "maskDilationOffset", "options": options}
            fill = engine.run(merged({"mask_method": "fill"}))
            variants["maskFill"] = {
                "mask": save_image(fill["mask"], "mask-fill", mask=True),
                "inpainted": save_image(fill["base"], "inpainted-fill"),
            }

            white = engine.run(merged({"inpainter": {"inpainter": "none"}}))
            variants["inpaint"] = {
                "key": "inpainter",
                "options": [
                    {"value": "lama_large", "inpainted": manifest["inpainted"]},
                    {"value": "none", "inpainted": save_image(white["base"], "inpainted-none")},
                ],
            }

            # 7 渲染排版: the same text set vertically.
            vertical = engine.render_with(base["pageId"], translations, {"direction": "v"})
            variants["render"] = {
                "key": "renderTextDirection",
                "options": [
                    {"value": "auto", "result": manifest["result"]},
                    {"value": "vertical", "result": save_image(vertical, "result-vertical")},
                ],
            }

            manifest["variants"] = variants
            (OUT / "manifest.json").write_text(json.dumps(manifest, ensure_ascii=False, separators=(",", ":")), "utf-8")
            total = sum(p.stat().st_size for p in OUT.iterdir())
            print(f"wrote {len(list(OUT.iterdir()))} files, {total / 1024:.0f} KB, to {OUT}")
    finally:
        shutil.rmtree(data_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
