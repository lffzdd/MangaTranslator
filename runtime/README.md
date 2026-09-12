# Bundled Python runtime

Release builds create one relocatable `runtime/python-<target>.tar.gz` archive by
running `scripts/build_python_runtime.py`. The desktop host extracts it atomically
into the application data directory on first launch and reuses it afterwards.
This keeps installers from processing tens of thousands of Python and CUDA files
individually. Generated runtimes are intentionally ignored by Git; installed
applications never require Python or `uv` on the host.

Pass `--keep-expanded` when an expanded `runtime/python` tree is useful for local
diagnostics.

The macOS ARM64 build uses the standard PyTorch wheel and selects MPS when
available. Windows x64 and Linux x64 use the PyTorch 2.11.0 CUDA 12.8 wheel;
the engine selects CPU automatically when no NVIDIA driver is available.
