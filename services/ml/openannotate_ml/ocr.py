"""Reading printed text in images with PP-OCR, through the RapidOCR package.

The package brings its models along, so there is nothing to download.
"""

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from rapidocr import RapidOCR

from openannotate_ml.runtime import Runtime


@dataclass(frozen=True)
class Line:
    """A line of text: its four corners from the top left, clockwise in reading direction."""

    corners: list[tuple[float, float]]
    text: str
    confidence: float


class Reader:
    """PP-OCR. It runs on the CPU, where a page takes about a second."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._engine = RapidOCR(params={"Global.log_level": "error", "Global.text_score": 0.0})

    def __call__(self, image: Image.Image) -> list[Line]:
        """Return the lines of text in an image."""
        pixels = np.asarray(image)[:, :, ::-1]  # it expects blue first
        result = self._runtime.compute(lambda: self._engine(pixels), on_processor=True)
        if result.boxes is None:
            return []
        return [
            Line([(float(x), float(y)) for x, y in corners], text, float(score))
            for corners, text, score in zip(result.boxes, result.txts, result.scores, strict=True)
        ]
