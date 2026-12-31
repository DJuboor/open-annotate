"""Vectors for images and texts in one space, with SigLIP 2, for search by meaning."""

from collections.abc import Sequence
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from torch.nn import functional
from transformers import AutoTokenizer, SiglipModel

from openannotate_ml.runtime import Runtime

_BATCH = 16


class Embedder:
    """SigLIP 2."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        self._device = device
        self._model = SiglipModel.from_pretrained(folder).to(device).eval()
        self._tokenizer = AutoTokenizer.from_pretrained(folder)
        self._words = self._model.config.text_config.max_position_embeddings
        self.side = self._model.config.vision_config.image_size

    def images(self, images: Sequence[Image.Image]) -> list[list[float]]:
        """Return a unit vector for each image."""
        squares = [i.resize((self.side, self.side), Image.Resampling.BILINEAR) for i in images]
        vectors: list[list[float]] = []
        for start in range(0, len(squares), _BATCH):
            pixels = torch.from_numpy(np.stack([*map(np.asarray, squares[start : start + _BATCH])]))

            def step(pixels: torch.Tensor = pixels) -> list[list[float]]:
                values = pixels.to(self._device).permute(0, 3, 1, 2).float() / 127.5 - 1
                return _unit(self._model.get_image_features(values).pooler_output)

            vectors += self._runtime.compute(step)
        return vectors

    def texts(self, texts: Sequence[str]) -> list[list[float]]:
        """Return a unit vector for each text. Only the first 64 tokens count."""
        vectors: list[list[float]] = []
        for start in range(0, len(texts), _BATCH):
            # Trained on lower case, and always on the full length.
            tokens = self._tokenizer(
                [text.lower() for text in texts[start : start + _BATCH]],
                padding="max_length",
                truncation=True,
                max_length=self._words,
                return_tensors="pt",
            ).input_ids

            def step(tokens: torch.Tensor = tokens) -> list[list[float]]:
                output = self._model.get_text_features(input_ids=tokens.to(self._device))
                return _unit(output.pooler_output)

            vectors += self._runtime.compute(step)
        return vectors


def _unit(vectors: torch.Tensor) -> list[list[float]]:
    return functional.normalize(vectors.float(), dim=-1).tolist()
