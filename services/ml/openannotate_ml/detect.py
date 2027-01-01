"""Finding objects by name, and what looks like an example, with LLMDet or MM Grounding DINO."""

from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import torch
from numpy.typing import NDArray
from PIL import Image
from torchvision.ops import batched_nms, nms
from transformers import AutoModelForZeroShotObjectDetection, AutoTokenizer

from openannotate_ml import alike
from openannotate_ml.runtime import Runtime, Together

_SHORT_SIDE, _LONG_SIDE = 800, 1333  # what the model was trained on
SAME_OBJECT = 0.6  # boxes of one class that overlap more than this are one object
_SAME_PLACE = 0.85  # boxes of any classes that overlap more than this are one, too
_MOST_TOKENS = 200  # of all names together; the model reads up to 256

Pixels = NDArray[np.uint8]  # height, width, 3


@dataclass(frozen=True)
class Found:
    """An object: which of the names it is, and its box as shares of the image, 0 to 1."""

    name: int
    box: tuple[float, float, float, float]  # x, y, w, h
    confidence: float
    model: str | None = None  # that found it, when it is not the one for names


class Detector:
    """LLMDet, or MM Grounding DINO, which is built the same.

    It reads the names as one text, and scores each box for each word.
    """

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._device = device
        # Only pictures of one size and with the same names, so each answer is the same as alone.
        self._look = Together(
            runtime,
            self._look_at,
            runtime.pictures_at_once(),
            lambda asked: (asked[0].shape, tuple(asked[1])),
        )
        model = AutoModelForZeroShotObjectDetection.from_pretrained(folder)
        self._model = model.to(device).eval()
        self._tokenizer = AutoTokenizer.from_pretrained(folder)
        self._mean = torch.tensor([0.485, 0.456, 0.406], device=device).view(3, 1, 1)
        self._deviation = torch.tensor([0.229, 0.224, 0.225], device=device).view(3, 1, 1)

    def __call__(
        self, image: Image.Image, names: Sequence[str], min_confidence: float
    ) -> list[Found]:
        """Return the objects in an image that have one of the names, the surest first."""
        pixels = self._small(image)
        texts = self._texts(names)
        boxes, scores, owners = [], [], []
        seen = self._look([(pixels, text) for text, _ in texts])
        for (_, spans), (box, score, _) in zip(texts, seen, strict=True):
            for name, first, last in spans:
                boxes.append(box)
                scores.append(score[:, first:last].amax(1))
                owners.append(torch.full((len(box),), name))
        box, score, owner = torch.cat(boxes), torch.cat(scores), torch.cat(owners)
        sure = score >= min_confidence
        box, score, owner = box[sure], score[sure], owner[sure]
        keep = objects_in(box, score, owner)
        return [
            Found(int(n), (x0, y0, x1 - x0, y1 - y0), float(s))
            for n, (x0, y0, x1, y1), s in zip(
                owner[keep], box[keep].tolist(), score[keep], strict=True
            )
        ]

    def like(self, image: Image.Image, name: str, examples: alike.Floats) -> list[Found]:
        """Return what looks like the examples, which are boxes from corner to corner in pixels.

        The confidence is 0.5 for what is just sure enough to be shown first.
        """
        [(text, spans)] = self._texts([name, "object"])
        end_of_name = spans[0][2] if len(spans) > 1 else 1  # a name may have no word in it
        middles = (examples[:, :2] + examples[:, 2:]) / 2
        known = None
        boxes, scores = [], []
        parts = alike.parts_for(examples[-1], image.size)
        said = self._look([(self._small(image.crop(part)), text) for part in parts])
        for part, (box, score, looks) in zip(parts, said, strict=True):
            low, high = np.array(part[:2]), np.array(part[2:])
            seen = alike.Seen(
                boxes=box.double().numpy() * np.tile(high - low, 2) + np.tile(low, 2),
                names=score[:, 1 : max(2, end_of_name)].amax(1).double().numpy(),
                things=score[:, 1:-1].amax(1).double().numpy(),
                looks=looks.double().numpy(),
            )
            if known is None:
                here = ((middles >= low) & (middles <= high)).all(axis=1)
                known = alike.likeness(seen, examples[here])
            whole = alike.wholly_in(seen.boxes, part, image.size)
            boxes.append(seen.boxes[whole])
            scores.append(alike.scores(seen, known)[whole])
        every = np.concatenate(boxes)
        left, sure = alike.best_of(every, np.concatenate(scores), examples)
        shares = every[left] / np.tile(image.size, 2)
        return [
            Found(0, (x0, y0, x1 - x0, y1 - y0), confidence)
            for (x0, y0, x1, y1), confidence in zip(shares.tolist(), sure.tolist(), strict=True)
        ]

    @staticmethod
    def _small(image: Image.Image) -> Pixels:
        """Return an image in the size that the model was trained on."""
        scale = min(_SHORT_SIDE / min(image.size), _LONG_SIDE / max(image.size))
        size = [max(32, round(side * scale)) for side in image.size]
        return np.array(image.resize((size[0], size[1]), Image.Resampling.BILINEAR, reducing_gap=2))

    def _look_at(
        self, asked: list[tuple[Pixels, list[int]]]
    ) -> list[tuple[torch.Tensor, torch.Tensor, torch.Tensor]]:
        """Return the corners of all boxes, their score for each token, and how each one looks."""
        tokens = torch.tensor([text for _, text in asked], device=self._device)
        pixels = torch.from_numpy(np.stack([small for small, _ in asked])).to(self._device)
        pixels = pixels.permute(0, 3, 1, 2).float() / 255
        output = self._model(
            pixel_values=(pixels - self._mean) / self._deviation,
            input_ids=tokens,
            token_type_ids=torch.zeros_like(tokens),
            attention_mask=torch.ones_like(tokens),
        )
        center, size = output.pred_boxes.float().cpu().split(2, dim=2)
        corners = torch.cat([center - size / 2, center + size / 2], dim=2).clamp(0, 1)
        scores = output.logits.float().sigmoid().cpu()
        looks = output.last_hidden_state.float().cpu()
        return list(zip(corners, scores, looks, strict=True))

    def _texts(self, names: Sequence[str]) -> list[tuple[list[int], list[tuple[int, int, int]]]]:
        """Join names to texts like "person . traffic light .", as many as fit in each.

        Returns, for each text, its tokens and where each name is: (name, first, last).
        """
        begin, stop, end = self._tokenizer.convert_tokens_to_ids(["[CLS]", ".", "[SEP]"])
        texts: list[tuple[list[int], list[tuple[int, int, int]]]] = []
        for number, name in enumerate(names):
            words = self._tokenizer(name.lower().replace(".", " "), add_special_tokens=False)
            tokens = words.input_ids[: _MOST_TOKENS - 3]
            if not tokens:
                continue
            if not texts or len(texts[-1][0]) + len(tokens) + 2 > _MOST_TOKENS:
                texts.append(([begin], []))
            text, spans = texts[-1]
            spans.append((number, len(text), len(text) + len(tokens)))
            text += [*tokens, stop]
        return [([*text, end], spans) for text, spans in texts]


def objects_in(box: torch.Tensor, score: torch.Tensor, owner: torch.Tensor) -> torch.Tensor:
    """Return which boxes are objects of their own, the surest first.

    What two names were found for at the same place is one object, with the name that fits better.
    """
    keep = batched_nms(box, score, owner, SAME_OBJECT)
    return keep[nms(box[keep], score[keep], _SAME_PLACE)]
