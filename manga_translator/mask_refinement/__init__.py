import asyncio
from typing import List
import cv2
import numpy as np

from .text_mask_utils import complete_mask_fill, complete_mask
from ..utils import TextBlock, Quadrilateral


def _dispatch_sync(
    text_regions: List[TextBlock],
    raw_image: np.ndarray,
    raw_mask: np.ndarray,
    method: str = 'fit_text',
    dilation_offset: int = 0,
    verbose: bool = False,
    kernel_size: int = 3,
    trace: dict | None = None,
) -> np.ndarray:
    if not isinstance(kernel_size, int) or isinstance(kernel_size, bool) or kernel_size < 1:
        raise ValueError('kernel_size must be a positive integer')

    # Larger sized mask images will probably have crisper and thinner mask segments due to being able to fit the text pixels better
    # so we dont want to size them down as much to not lose information
    scale_factor = max(min((raw_mask.shape[0] - raw_image.shape[0] / 3) / raw_mask.shape[0], 1), 0.5)

    img_resized = cv2.resize(raw_image, (int(raw_image.shape[1] * scale_factor), int(raw_image.shape[0] * scale_factor)), interpolation=cv2.INTER_LINEAR)
    mask_resized = cv2.resize(raw_mask, (int(raw_image.shape[1] * scale_factor), int(raw_image.shape[0] * scale_factor)), interpolation=cv2.INTER_LINEAR)

    # The detector's confidence, kept so mask refinement can weigh it; the
    # binary copy only decides which pixels form the fragments.
    confidence = mask_resized.copy()
    mask_resized[mask_resized > 0] = 255
    textlines = []
    for region in text_regions:
        for l in region.lines:
            q = Quadrilateral(l * scale_factor, '', 0)
            textlines.append(q)

    final_mask = (
        complete_mask(img_resized, mask_resized, textlines, dilation_offset=dilation_offset, kernel_size=kernel_size, trace=trace,
                      confidence=confidence)
        if method == 'fit_text'
        else complete_mask_fill([txtln.aabb.xywh for txtln in textlines], mask_resized.shape[:2])
    )
    if trace is not None:
        size = (raw_image.shape[1], raw_image.shape[0])
        for name, image in list(trace.items()):
            trace[name] = cv2.resize(image, size, interpolation=cv2.INTER_NEAREST)
    if final_mask is None:
        final_mask = np.zeros((raw_image.shape[0], raw_image.shape[1]), dtype=np.uint8)
    else:
        final_mask = cv2.resize(final_mask, (raw_image.shape[1], raw_image.shape[0]), interpolation=cv2.INTER_LINEAR)
        final_mask[final_mask > 0] = 255
    return final_mask


async def dispatch(
    text_regions: List[TextBlock],
    raw_image: np.ndarray,
    raw_mask: np.ndarray,
    method: str = 'fit_text',
    dilation_offset: int = 0,
    verbose: bool = False,
    kernel_size: int = 3,
    trace: dict | None = None,
) -> np.ndarray:
    return await asyncio.to_thread(
        _dispatch_sync,
        text_regions,
        raw_image,
        raw_mask,
        method,
        dilation_offset,
        verbose,
        kernel_size,
        trace,
    )
