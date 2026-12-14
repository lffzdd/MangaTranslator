"""A real batch run against a cloud translator, logged step by step.

Run it yourself; it reads the key from .env and never prints it:

    .venv/bin/python scripts/real_bench.py deepseek --images <folder> --pages 20 --concurrency 2

It starts its own engine in a temporary data folder (your works are not
touched), uses the models already in the app's models folder, and writes
everything to a log file whose path it prints at the start and the end:
each page's steps with times, pages that sit in one step too long, the
engine's own warnings and errors, the translator's HTTP requests, and memory.
"""

from __future__ import annotations

import argparse
import json
import logging
import os
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))
os.environ.setdefault("MANGA_TRANSLATOR_DEVICE", "limited")

APP_MODELS = Path.home() / "Library/Application Support/com.mangatranslate.desktop/models"
KEY_NAMES = {"deepseek": "DEEPSEEK_API_KEY", "gemini": "GEMINI_API_KEY"}
MODEL_NAMES = {"deepseek": "DEEPSEEK_MODEL", "gemini": "GEMINI_MODEL"}
STUCK_AFTER = 20  # seconds in one step before the log calls it out


def read_env(path: Path) -> dict[str, str]:
    values: dict[str, str] = {}
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        name, value = line.split("=", 1)
        values[name.strip()] = value.strip().strip("'\"")
    return values


class Redact(logging.Filter):
    """Keeps the key out of every log line, whatever logged it."""

    def __init__(self, secret: str) -> None:
        super().__init__()
        self.secret = secret

    def filter(self, record: logging.LogRecord) -> bool:
        message = record.getMessage()
        if record.name.startswith("httpx") and "127.0.0.1" in message:
            return False  # this script's own polling of the local engine
        if self.secret and self.secret in message:
            record.msg, record.args = message.replace(self.secret, "***"), None
        return True


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("provider", choices=sorted(KEY_NAMES))
    parser.add_argument("--pages", type=int, default=20)
    parser.add_argument("--concurrency", type=int, default=2)
    parser.add_argument("--model", help="model name; default: the one in .env, else the engine's default")
    parser.add_argument("--images", type=Path, required=True, help="a folder of manga pages; used in turn when --pages is larger")
    parser.add_argument("--detection", type=int, default=2048)
    parser.add_argument("--inpainter", default="lama_large")
    parser.add_argument("--inpainting-size", type=int, default=2048)
    parser.add_argument("--models", type=Path, default=APP_MODELS)
    parser.add_argument("--limit-minutes", type=float, default=20)
    parser.add_argument("--dry-run", action="store_true", help="no key, no translation: checks the script itself")
    args = parser.parse_args()

    env = read_env(ROOT / ".env") if (ROOT / ".env").is_file() else {}
    secret = "" if args.dry_run else env.get(KEY_NAMES[args.provider], "")
    if not args.dry_run and not secret:
        sys.exit(f"{KEY_NAMES[args.provider]} is empty in .env")
    model = args.model or env.get(MODEL_NAMES[args.provider]) or None

    out = Path(tempfile.mkdtemp(prefix="real-bench-", dir=Path(os.environ.get("TMPDIR", "/tmp"))))
    log_path = out / "run.log"
    log_file = open(log_path, "w", encoding="utf-8")
    t0 = time.time()
    lock = threading.Lock()

    def say(text: str) -> None:
        line = f"{time.time() - t0:7.1f}s  {text}"
        with lock:
            print(line, flush=True)
            log_file.write(line + "\n")
            log_file.flush()

    # Engine logs: warnings and errors from everything, and the translators' and
    # HTTP clients' info lines, so slow or retried requests show up.
    handler = logging.StreamHandler(log_file)
    handler.setFormatter(logging.Formatter("%(relativeCreated)9.0fms  [%(levelname)s %(name)s] %(message)s"))
    handler.addFilter(Redact(secret))
    root = logging.getLogger()
    root.addHandler(handler)
    root.setLevel(logging.WARNING)
    for name in ("httpx", "httpcore.connection", "manga_translator", "manga-translator", "google_genai", "openai"):
        logging.getLogger(name).setLevel(logging.INFO)

    print(f"log: {log_path}", flush=True)

    import httpx
    import socket
    import uvicorn
    from scripts.build_pipeline_sample import merged
    from server.api import create_app

    if not args.images:
        sys.exit("pass --images <a folder of manga pages>")
    files = sorted(p for p in args.images.iterdir() if p.suffix.lower() in {".jpg", ".jpeg", ".png", ".webp"})
    if not files:
        sys.exit(f"no pages in {args.images}")
    images = [p.read_bytes() for p in files]

    app = create_app(data_dir=out / "data", model_dir=args.models, nonce=None)
    # A real local server, so job events stream live like they do to the app.
    with socket.socket() as probe:
        probe.bind(("127.0.0.1", 0))
        port = probe.getsockname()[1]
    server = uvicorn.Server(uvicorn.Config(app, host="127.0.0.1", port=port, log_level="warning"))
    threading.Thread(target=server.run, daemon=True).start()
    while not server.started:
        time.sleep(0.1)
    with httpx.Client(base_url=f"http://127.0.0.1:{port}", timeout=120) as client:
        handle = None
        if secret:
            r = client.put("/v1/internal/credentials", json={"provider": args.provider, "secret": secret})
            r.raise_for_status()
            handle = r.json()["handle"]
        ids = []
        for i in range(args.pages):
            pid = f"p{i + 1:02d}"
            client.post(
                "/v1/pages",
                data={"metadata": json.dumps({"id": pid, "projectId": None, "volumeId": None, "pageIndex": i, "name": f"{i + 1}.jpg"})},
                files={"original": (files[i % len(files)].name, images[i % len(images)], "image/jpeg")},
            ).raise_for_status()
            ids.append(pid)

        config = merged({})
        config.pop("keepSteps", None)
        config["detector"]["detection_size"] = args.detection
        config["inpainter"].update({"inpainter": args.inpainter, "inpainting_size": args.inpainting_size})
        config["translator"] = {"translator": "none" if args.dry_run else args.provider, "target_lang": "CHS"}
        if model and not args.dry_run:
            config["translator"]["model"] = model
        config["concurrency"] = args.concurrency
        config["vram_profile"] = "auto"
        say(f"start: {args.pages} pages, {args.provider}{' (dry run)' if args.dry_run else ''}, model {model or 'default'}, "
            f"{args.concurrency} at a time, detection {args.detection}, {args.inpainter} {args.inpainting_size}, pages from {[f.name for f in files]}")

        job = client.post("/v1/jobs", json={"projectId": None, "pageIds": ids, "config": config, "credentialHandle": handle}).json()
        if "id" not in job:
            say(f"job refused: {job}")
            return

        done_flag = threading.Event()

        def memory() -> None:
            while not done_flag.wait(10):
                swap = subprocess.run(["sysctl", "-n", "vm.swapusage"], capture_output=True, text=True).stdout
                used = swap.split("used = ")[1].split()[0] if "used = " in swap else "?"
                free = subprocess.run(["memory_pressure"], capture_output=True, text=True).stdout.strip().splitlines()
                say(f"[memory] swap used {used}; {free[-1] if free else ''}")

        threading.Thread(target=memory, daemon=True).start()

        phase: dict[str, tuple[str, float]] = {}
        warned: set[tuple[str, str]] = set()
        finished: dict[str, bool] = {}

        def events() -> None:
            # The same event stream the app listens to.
            with client.stream("GET", f"/v1/jobs/{job['id']}/events", timeout=None) as stream:
                for line in stream.iter_lines():
                    if not line.startswith("data: "):
                        continue
                    event = json.loads(line[6:])
                    pid, step = event.get("pageId"), event.get("phase")
                    if not pid or not step:
                        if step in ("completed", "failed", "cancelled") and not pid:
                            return
                        continue
                    now = time.time()
                    if step in ("completed", "failed"):
                        finished[pid] = step == "completed"
                        steps = {k: round(v / 1000, 1) for k, v in (event.get("phaseBreakdown") or {}).items() if v >= 100}
                        queued = {k: round(v / 1000, 1) for k, v in (event.get("queueBreakdown") or {}).items() if v >= 500}
                        say(f"{pid} {'DONE' if step == 'completed' else 'FAILED'} in {(event.get('durationMs') or 0) / 1000:.1f}s  "
                            f"steps {steps}  waited {queued}  {event.get('error') or ''}")
                        phase.pop(pid, None)
                        continue
                    last = phase.get(pid)
                    if last is None or last[0] != step:
                        say(f"{pid} -> {step}" + (f"  (after {now - last[1]:.0f}s in {last[0]})" if last else ""))
                        phase[pid] = (step, now)

        threading.Thread(target=events, daemon=True).start()
        while True:
            state = client.get(f"/v1/jobs/{job['id']}").json()
            now = time.time()
            for pid, (step, since) in list(phase.items()):
                if now - since > STUCK_AFTER and (pid, step) not in warned:
                    warned.add((pid, step))
                    say(f"!! {pid} has been in {step} for {now - since:.0f}s")
            if state.get("state") not in ("queued", "running", "pending", "paused"):
                time.sleep(1)
                break
            if now - t0 > args.limit_minutes * 60:
                say(f"GAVE UP after {args.limit_minutes} min; still running: {[p for p in ids if p not in finished]}")
                client.post(f"/v1/jobs/{job['id']}/cancel")
                break
            time.sleep(1)
        done_flag.set()
        ok = sum(1 for p in ids if finished.get(p))
        say(f"end: job {state.get('state')}, {ok}/{len(ids)} pages done, {time.time() - t0:.0f}s in all")
        if handle:
            client.delete(f"/v1/internal/credentials/{handle}")
    server.should_exit = True
    time.sleep(1)
    print(f"log: {log_path}", flush=True)


if __name__ == "__main__":
    main()
