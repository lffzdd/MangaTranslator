# Desktop architecture

MangaTranslator is a three-process-boundary desktop application. The boundaries
are deliberately narrow so product state, credentials, and accelerator ownership
have one authoritative owner each.

## Responsibilities

### Tauri host

The Rust host owns windows, native file dialogs, the operating-system credential
store, application data paths, and the lifecycle of exactly one Python engine.
On first launch it verifies and atomically extracts the bundled Python runtime
archive (including sequential installer-safe parts on Windows/Linux) into
the application data directory. It then selects a free loopback port and a
random nonce, starts that Python 3.11 runtime, verifies the engine identity
through `/health`, restarts a crashed engine, and terminates the complete process
tree when the app exits.

The Windows MSI stores the large CUDA payload in multiple external WiX cabinets;
the MSI and all adjacent CAB files together are the offline installation media.

Secret values cross the Tauri-to-engine boundary only while activating or
testing a credential. React receives an opaque credential handle, never the
stored secret. Handles live only in the Python process and become invalid when
that process exits.

### Python engine

The FastAPI engine is the only backend process and the owner of SQLite, project
files, downloaded model files, job scheduling, and accelerator-heavy work.
Multiple jobs may feed a process-level stage engine at once. Heavy GPU inference
(detection, OCR, inpainting, offline models) is strictly serialized through a
mutual-exclusion GPU gate (`gpu_lock`), while cloud LLM translations and CPU
rendering run concurrently. This overlaps network latency with GPU compute
without multiplying peak device VRAM. Each job admits an `in_flight` window of
pages, derived from the single policy file
`resources/pipeline-limits.json`, so pages waiting on a cloud API do not
starve the GPU stages. Low-VRAM mode automatically clamps concurrency
and in-flight to the policy floor and reclaims CUDA cache after each page.
There is exactly one `MangaTranslator` in the process. Model status, model
download, and idle-model reclamation all serialize on `PipelineRunner.model_lock`,
so a download cannot race the reaper over the same process-global model wrapper.
The engine reaches the core only through `manga_translator/stage_api.py`, the
named stage contract; it never touches core internals.
Each job has its own `asyncio.Task`, cancellation event, pause gate, event
history, immutable configuration snapshot, and ordered page list. There is no
pickle RPC, dynamic method dispatch, second backend port, or global progress
queue.

SQLite runs in WAL mode with foreign keys enabled. The database contains
metadata and relative paths; original and translated images are files in the
application data directory with recorded SHA-256 digests. Project deletion and
aggregate state changes are transactional, while file removal occurs only after
the corresponding database delete succeeds.

### React application

React separates settings, project data, and running-task state. All engine I/O
is routed through `front/app/api/client.ts`; its request types are generated
from the checked-in OpenAPI schema at `resources/openapi.json`. Concurrency, batch, and in-flight
limits are read from `resources/pipeline-limits.json`, the same file the
engine uses. IndexedDB v4 is read only as a
migration source after the engine is available; successful migration switches
the repository adapter to SQLite-backed API calls. The old database is retained
for this release.

## API contract

All product endpoints are under `/v1`. Every request from the desktop includes
the launch nonce in `X-Manga-Translator-Nonce`.

- `/v1/projects`, `/v1/volumes`, and `/v1/pages` own project CRUD and page data.
- `POST /v1/jobs` persists a job snapshot and starts its runtime task.
- `GET /v1/jobs/{id}/events` is resumable JSON SSE. Persisted events have a
  monotonic `seq` and the fields `jobId`, `pageId`, `phase`, `progress`, and
  `error`. Optional extras such as `durationMs` and `phaseBreakdown` are stored
  in `extra_json` and replayed on reconnect.
- `GET /v1/pages/{page_id}/thumbnail/{variant}` returns a small JPEG preview.
- Page editing: when the pipeline renders a page it also stores the text
  regions it rendered (`projects/{id}/regions/{page}.json`) and the inpainted
  canvas (`projects/{id}/base/{page}.png`). `GET /v1/pages/{page_id}/regions`
  reads them, `PATCH /v1/pages/{page_id}/regions/{region_id}` changes one
  region's translation, font size, direction or alignment (optionally guarded by
  `revision`), and `POST /v1/pages/{page_id}/render` runs only the rendering
  stage to replace that page's result. Pages in an active job answer 409. A
  result uploaded through `PATCH /v1/pages/{id}`, or a retranslation that
  captured no regions, drops the saved regions so edits never resurrect an old
  page.
- `POST /v1/lab/clone-pages` copies originals into a hidden scratch project so
  Playground benchmarks cannot overwrite real results.
- `/pause`, `/resume`, `/cancel`, and `/retry-failed` are explicit job commands.
- Job states are `queued`, `running`, `pausing`, `paused`, `canceling`,
  `canceled`, `completed`, `failed`, and `interrupted`.

A cancel response is returned only after the job task has unwound. A newly
submitted job therefore cannot receive progress from canceled work. A pause
response is likewise returned only once every admitted page has parked on the
job's gate, bounded by `JobManager.pause_quiesce_seconds`, because a single
in-progress GPU stage cannot be interrupted.

## Pipeline and models

The engine maps core progress to the stable phases `preprocessing`, `detection`,
`ocr`, `text_merge`, `translation`, `mask`, `inpainting`, and `rendering`.
Single-page and multi-page jobs use the same runner. Translator instances are
selected through the registry and isolated by provider, model, and opaque
credential handle.

Models are excluded from source control and release packages. The
manifest at `resources/model-manifest.json` records the URL, size, and digest
of release-critical models. The downloader uses `.part` files, HTTP range
resume, digest verification, retry, and the application model cache.

## Distribution boundary

`scripts/build_python_runtime.py` builds one relocatable Python 3.11 runtime for
each supported target. macOS ARM64 uses MPS where available. Windows and Linux
x64 install PyTorch CUDA 12.8 wheels and select CPU when CUDA is unavailable.
The verified runtime is stored as one tar-gzip resource, rather than tens of
thousands of installer entries, and is not committed.

CI runs frontend, Python, and Rust checks on every branch/PR. Pushes to `main`
also build unsigned macOS ARM64, Windows x64, and Linux x64 installers. These
artifacts are private test packages until signing and notarization are added.
