"""Exercise device selection and OCR on the current host, without downloads."""

import argparse
import asyncio
import hashlib
from pathlib import Path
import tempfile

import cv2
import numpy as np
import torch

from manga_translator.ocr.model_48px import ConvNext_FeatureExtractor, Model48pxOCR, OCR
from manga_translator.utils.inference import run_in_gpu_thread
from server.pipeline import PipelineRunner


def load_ocr(folder: Path) -> OCR:
    weights = folder / "ocr_ar_48px.ckpt"
    alphabet = folder / "alphabet-all-v7.txt"
    for name, path in (("model", weights), ("dict", alphabet)):
        with path.open("rb") as stream:
            if hashlib.file_digest(stream, "sha256").hexdigest() != Model48pxOCR._MODEL_MAPPING[name]["hash"]:
                raise ValueError(f"Checksum mismatch: {path.name}")
    model = OCR(alphabet.read_text(encoding="utf-8").splitlines(), 768)
    model.load_state_dict(torch.load(weights, map_location="cpu", weights_only=True))
    return model.eval()


@torch.inference_mode()
def compare(device: str, folder: Path | None) -> None:
    torch.manual_seed(42)
    image = np.full((48, 144, 3), 255, dtype=np.uint8)
    cv2.putText(image, "TEST", (6, 38), cv2.FONT_HERSHEY_SIMPLEX, 1.3, (0, 0, 0), 2)
    x = torch.from_numpy(image).permute(2, 0, 1).unsqueeze(0).float() / 127.5 - 1
    model = load_ocr(folder) if folder else None
    backbone = model.backbone if model else ConvNext_FeatureExtractor(48, 3, 320).eval()
    reference = backbone(x)
    output = backbone.to(device)(x.to(device))
    if output.device.type != device or not output.isfinite().all():
        raise RuntimeError(f"Invalid OCR features on {output.device}")
    torch.testing.assert_close(output.cpu(), reference, rtol=0.02, atol=0.02)
    print(f"OCR feature check passed on {device}")
    if model:
        result = model.to(device).infer_beam_batch_tensor(x.to(device), [144], max_seq_length=32)
        tokens = result[0][0].tolist()
        text = "".join(model.dictionary[i] for i in tokens if i > 2).strip()
        if text.upper() != "TEST":
            raise AssertionError(f"Unexpected OCR result: {text!r}")
        print(f"Verified pretrained OCR on {device}: {text}")


async def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--require", choices=["cpu", "cuda", "mps", "xpu"])
    parser.add_argument("--ocr-dir", type=Path, help="Local 48px OCR weights and alphabet")
    args = parser.parse_args()
    torch.set_num_threads(2)
    available = next((name for name, backend in (
        ("xpu", torch.xpu), ("mps", torch.backends.mps), ("cuda", torch.cuda)
    ) if backend.is_available()), "cpu")
    expected = args.require or available
    with tempfile.TemporaryDirectory() as directory:
        runner = PipelineRunner(Path(directory), "cpu" if args.require == "cpu" else "limited")
        try:
            await runner.start()
            device = runner._engine.core.device
            print(f"Desktop selected {device} with torch {torch.__version__}")
            if device != expected:
                raise RuntimeError(f"Required {expected}, got {device}")
            await run_in_gpu_thread(compare, device, args.ocr_dir)
        finally:
            await runner.close()


if __name__ == "__main__":
    asyncio.run(main())
