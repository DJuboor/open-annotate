"""Reading printed text in images with PP-OCR, through the RapidOCR package.

The package brings its models along, so there is nothing to download.
"""

import re
from collections.abc import Iterator, Sequence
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


@dataclass(frozen=True)
class Word(Line):
    """A word. Joined, it follows the one before it without a space."""

    is_joined: bool


_Letter = tuple[str, float, list[list[float]]]  # how sure the model is of it, and its corners
_ALONE = re.compile(r"[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]")  # Chinese and Japanese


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

    def words(self, image: Image.Image) -> list[Word]:
        """Return the words in an image, line by line."""
        pixels = np.asarray(image)[:, :, ::-1]
        options = {"return_word_box": True, "return_single_char_box": True}
        result = self._runtime.compute(lambda: self._engine(pixels, **options), on_processor=True)
        if result.boxes is None:
            return []
        return [
            word
            for text, letters in zip(result.txts, result.word_results, strict=True)
            for word in _words_in(text, letters)
        ]


def _words_in(text: str, letters: Sequence[_Letter]) -> Iterator[Word]:
    """Join the letters of a line into words. In Chinese and Japanese each letter is its own."""
    left = iter(letters)
    taken: list[_Letter] = []
    is_joined = False
    for letter in [*text, " "]:
        alone = bool(_ALONE.match(letter))
        if taken and (letter.isspace() or alone or _ALONE.match(taken[-1][0])):
            yield _word(taken, is_joined)
            taken, is_joined = [], not letter.isspace()
        elif letter.isspace():
            is_joined = False
        if not letter.isspace() and (found := next(left, None)):
            taken.append(found)


def _word(letters: Sequence[_Letter], is_joined: bool) -> Word:
    first, last = letters[0][2], letters[-1][2]
    corners = [first[0], last[1], last[2], first[3]]
    return Word(
        corners=[(float(x), float(y)) for x, y in corners],
        text="".join(letter for letter, _, _ in letters),
        confidence=min(float(sure) for _, sure, _ in letters),
        is_joined=is_joined,
    )
