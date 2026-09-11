# Bundled Python runtime

Release builds populate `runtime/python` with the native Python 3.11 runtime by
running `scripts/build_python_runtime.py`. The generated runtime is intentionally
ignored by Git; installed applications never require Python or `uv` on the host.

The macOS ARM64 build uses the standard PyTorch wheel and selects MPS when
available. Windows x64 and Linux x64 use the PyTorch 2.11.0 CUDA 12.8 wheel;
the engine selects CPU automatically when no NVIDIA driver is available.
