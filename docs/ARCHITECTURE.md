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
files, downloaded model files, job scheduling, and accelerator-heavy work. It
uses one resource lock. Each job has its own `asyncio.Task`, cancellation event,
pause gate, event history, immutable configuration snapshot, and ordered page
list. There is no pickle RPC, dynamic method dispatch, second backend port, or
global progress queue.

SQLite runs in WAL mode with foreign keys enabled. The database contains
metadata and relative paths; original and translated images are files in the
application data directory with recorded SHA-256 digests. Project deletion and
aggregate state changes are transactional, while file removal occurs only after
the corresponding database delete succeeds.

### React application

React separates settings, project data, and running-task state. All engine I/O
is routed through `front/app/api/client.ts`; its request types are generated
from the checked-in OpenAPI v1 schema. IndexedDB v4 is read only as a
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
  `error`.
- `/pause`, `/resume`, `/cancel`, and `/retry-failed` are explicit job commands.
- Job states are `queued`, `running`, `pausing`, `paused`, `canceling`,
  `canceled`, `completed`, `failed`, and `interrupted`.

A cancel response is returned only after the job task has unwound and the model
resource lock is free. A newly submitted job therefore cannot receive progress
from canceled work.

## Pipeline and models

The engine maps core progress to the stable phases `preprocessing`, `detection`,
`ocr`, `text_merge`, `translation`, `mask`, `inpainting`, and `rendering`.
Single-page and multi-page jobs use the same runner. Translator instances are
selected through the registry and isolated by provider, model, and opaque
credential handle.

Models are excluded from source control and release packages. The versioned
manifest at `resources/model-manifest.v1.json` records the URL, size, and digest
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
