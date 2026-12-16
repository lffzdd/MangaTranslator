# MangaTranslator

MangaTranslator is a local desktop workspace for organizing and translating
manga projects. It combines a React interface, a Tauri host, and the mature
image-processing pipeline derived from `zyddnys/manga-image-translator`.

The desktop product supports projects and volumes, folder/CBZ/ZIP/EPUB import,
streaming translation progress, pause/cancel/retry, side-by-side comparison,
export, model management, and API credentials stored in the operating system's
native credential store.

The component boundaries and versioned API contract are documented in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

## Status

Version `0.3.0` is an architecture transition release. The supported
product surface is the desktop application; the legacy upstream web UI, remote
executor API, and CLI are not compatibility targets.

Target packages:

- macOS ARM64 with Metal Performance Shaders
- Windows x64 with CUDA and CPU fallback
- Linux x64 with CUDA and CPU fallback

Release packages are test artifacts until platform signing and notarization are
configured.

## Install a preview

Choose a build on the [Releases page](https://github.com/lffzdd/MangaTranslator/releases).
Read the [changelog](CHANGELOG.md) and back up existing projects before upgrading.
These previews are unsigned. Verify each download against `SHA256SUMS.txt`.

- **Windows x64** ¡ª Save the MSI and **all** CAB files in one folder. Check each
  file with `Get-FileHash -Algorithm SHA256 <file>` in PowerShell, then run the MSI.
- **Apple silicon** ¡ª Verify the DMG with `shasum -a 256 <file>`, open it and
  drag the app to Applications.
- **Linux x64** ¡ª Download all AppImage parts into an empty directory with
  `SHA256SUMS.txt`. Check that every expected part is present, then run
  `sha256sum -c SHA256SUMS.txt --ignore-missing`. Follow the release notes
  to concatenate the parts in order and make the AppImage executable.

On first use, download the required local models, add a provider key and select
a translation model. Import a small sample and check the translated preview
before starting a batch. Cloud translation sends recognized text to the
selected service and may incur usage charges.

## Development

Prerequisites for source development are Node.js, Rust, Python 3.11, and `uv`.
End-user release packages will carry a managed Python runtime and do not require
these tools.

```bash
uv sync --locked
npm --prefix front install
npm run tauri:dev
```

Useful checks:

```bash
npm --prefix front run typecheck
npm --prefix front test
npm --prefix front run build
uv run --locked python -m unittest discover -s test -v
cargo test --locked --manifest-path src-tauri/Cargo.toml
```

After `uv sync --locked`, exercise the desktop host's engine launcher with
temporary project data. This checks two authenticated health requests and
confirms that shutdown releases the listening port. No API key is needed.

```bash
cargo test --locked --manifest-path src-tauri/Cargo.toml --lib tests::desktop_engine_lifecycle -- --ignored --exact
```

When the Python API contract changes, regenerate its checked-in frontend types:

```bash
uv run --locked python scripts/export_openapi.py
npm --prefix front run api:types
```

Build a target-specific bundled runtime before producing an installer:

```bash
uv run --locked python scripts/build_python_runtime.py macos-arm64
npm run tauri:build
```

The runtime builder verifies Python, PyTorch, and accelerator fallback, then
stores the runtime as a checksummed archive. Large Windows/Linux archives are
split into installer-safe parts without changing their logical gzip stream. The
desktop extracts it into its application data directory on first launch, so no
system Python is required.

Because the CUDA runtime is larger than the single-file MSI cabinet limit, the
Windows CI artifact is installation media containing one `.msi` plus its
adjacent numbered `.cab` files. Keep those files together when installing.

Large runtime models are downloaded into the application data directory and
are never committed to Git.

## Data and credentials

Project data is local. API key secrets are stored with macOS Keychain, Windows
Credential Manager, or Linux Secret Service. Secrets must not be added to
`.env`, browser storage, logs, screenshots, or bug reports.

## License and provenance

MangaTranslator is licensed under GNU GPL version 3. See [LICENSE](LICENSE),
[UPSTREAM.md](UPSTREAM.md), and [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
