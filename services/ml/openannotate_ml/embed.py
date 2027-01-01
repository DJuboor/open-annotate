"""Vectors for images and texts in one space, with SigLIP 2, for search by meaning."""

from collections.abc import Sequence
from pathlib import Path

import numpy as np
import torch
from numpy.typing import NDArray
from PIL import Image
from torch.nn import functional
from transformers import AutoTokenizer, SiglipModel

from openannotate_ml.runtime import Runtime, Together

_AT_ONCE = 16


class Embedder:
    """SigLIP 2."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._device = device
        self._look = Together(runtime, self._look_at, _AT_ONCE)
        self._read = Together(runtime, self._read_all, _AT_ONCE)
        self._model = SiglipModel.from_pretrained(folder).to(device).eval()
        self._tokenizer = AutoTokenizer.from_pretrained(folder)
        self._words = self._model.config.text_config.max_position_embeddings
        self.side = self._model.config.vision_config.image_size

    def images(self, images: Sequence[Image.Image]) -> list[list[float]]:
        """Return a unit vector for each image."""
        size = (self.side, self.side)
        return self._look([np.array(i.resize(size, Image.Resampling.BILINEAR)) for i in images])

    def _look_at(self, squares: list[NDArray[np.uint8]]) -> list[list[float]]:
        pixels = torch.from_numpy(np.stack(squares)).to(self._device)
        values = pixels.permute(0, 3, 1, 2).float() / 127.5 - 1
        return _unit(self._model.get_image_features(values).pooler_output)

    def texts(self, texts: Sequence[str]) -> list[list[float]]:
        """Return a unit vector for each text. Only the first 64 tokens count."""
        return self._read(texts)

    def _read_all(self, texts: list[str]) -> list[list[float]]:
        # Trained on lower case, and always on the full length.
        tokens = self._tokenizer(
            [text.lower() for text in texts],
            padding="max_length",
            truncation=True,
            max_length=self._words,
            return_tensors="pt",
        ).input_ids
        output = self._model.get_text_features(input_ids=tokens.to(self._device))
        return _unit(output.pooler_output)


def _unit(vectors: torch.Tensor) -> list[list[float]]:
    return functional.normalize(vectors.float(), dim=-1).tolist()
