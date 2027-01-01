"""Finding what a sentence describes, such as "the person holding an umbrella", with Falcon.

A detector knows names. In a longer text it looks for the words, and finds every person and every
umbrella. Falcon Perception reads the sentence, but is worse at names. So each gets what it is good
at, and is_sentence decides.
"""

import json
from collections.abc import Sequence
from itertools import batched
from pathlib import Path

import numpy as np
import torch
from PIL import Image
from safetensors import safe_open
from tokenizers import Tokenizer
from torchvision.ops import nms

from openannotate_ml.detect import SAME_OBJECT, Found
from openannotate_ml.falcon import Falcon, Picture, Questions, Shape
from openannotate_ml.protocol import SENTENCE_WORDS
from openannotate_ml.runtime import Line, Runtime

_LONG_SIDE = 1024  # in smaller pictures it finds less, so they are enlarged
_MOST_OBJECTS = 200  # of one sentence; each of them is a step
_AT_ONCE = 32  # sentences
_REMEMBERED = 1000  # answers
# It says too easily that a thing is there, and was right most often from 0.7 on, see README.md.
# Raised to this power, 0.7 becomes 0.3, which is the usual limit in OpenAnnotate.
_DOUBT = 3.4
_Box = tuple[float, float, float, float]
_ASKED = "Segment these expressions in the image:<|start_of_query|>{}<|REF_SEG|>"


def is_sentence(name: str) -> bool:
    """Return whether the model for sentences gets it: when it has three words or more."""
    return len(name.split()) >= SENTENCE_WORDS


class SentenceReader:
    """Falcon Perception. It reads a picture once, and then all sentences about it together."""

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime, self._device = runtime, device
        # Graphics cards find the same in half precision, in less time.
        dtype = torch.float32 if device.type == "cpu" else torch.float16
        shape = Shape.of(json.loads((folder / "config.json").read_text()))
        with torch.device("meta"):
            model = Falcon(shape)
        with safe_open(folder / "model.safetensors", "pt") as file:
            weights = {name: file.get_tensor(name).to(device, dtype) for name in model.state_dict()}
        model.load_state_dict(weights, assign=True)
        self._model = model.eval()
        self._tokenizer = Tokenizer.from_file(str(folder / "tokenizer.json"))
        # What it knows of one picture takes 630 MB. So there is one at a time, which is remembered.
        self._one_picture = Line()
        self._last: tuple[str, Picture] | None = None
        # OpenAnnotate asks again for classes with fewer wordings than others, about many at a time.
        self._answers: dict[tuple[str, str, float], list[tuple[_Box, float]]] = {}

    def __call__(
        self, key: str, image: Image.Image, sentences: Sequence[str], min_confidence: float
    ) -> list[Found]:
        """Return what the sentences describe in an image.

        The confidence is how sure the model is that there is any such thing, so it is the same for
        all objects of a sentence. An image is not read again when it was the last with this key,
        and neither is one about which the same was asked not long ago.
        """
        found = {}
        with self._one_picture:
            new = []
            for text in dict.fromkeys(sentences):
                known = self._answers.get((key, text, min_confidence))
                if known is None:
                    new.append(text)
                else:
                    found[text] = known
            picture = self._read(key, image) if new else None
            for some in batched(new, _AT_ONCE):
                asked = Questions(self._model, picture, [self._tokens(text) for text in some])
                least = min_confidence ** (1 / _DOUBT)
                self._runtime.compute(lambda asked=asked, least=least: asked.begin(least))
                for _ in range(_MOST_OBJECTS):
                    if asked.is_done:
                        break
                    self._runtime.compute(asked.next)
                for text, boxes, sure in zip(some, asked.boxes, asked.there, strict=True):
                    found[text] = [(box, sure**_DOUBT) for box in _each_once(boxes)]
                    self._answers[key, text, min_confidence] = found[text]
            for old in list(self._answers)[:-_REMEMBERED]:
                del self._answers[old]
        return [Found(i, *one) for i, text in enumerate(sentences) for one in found[text]]

    def _read(self, key: str, image: Image.Image) -> Picture:
        if self._last and self._last[0] == key:
            return self._last[1]
        self._last = None
        pixels = self._pixels(image)
        picture = self._runtime.compute(lambda: self._model.read(pixels.to(self._device)))
        self._last = key, picture
        return picture

    def _pixels(self, image: Image.Image) -> torch.Tensor:
        """Return an image in the size and form that the model takes."""
        patch = self._model.shape.patch
        scale = _LONG_SIDE / max(image.size)
        width, height = (max(1, round(side * scale / patch)) * patch for side in image.size)
        small = image.resize((width, height), Image.Resampling.BICUBIC, reducing_gap=3)
        return torch.from_numpy(np.array(small, np.float32) / 127.5 - 1)

    def _tokens(self, sentence: str) -> list[int]:
        said = " ".join(sentence.split()).replace("<|", "").replace("|>", "")
        return [self._model.words.end_image, *self._tokenizer.encode(_ASKED.format(said)).ids]


def _each_once(boxes: Sequence[_Box]) -> list[_Box]:
    """Return boxes cut off at the edges of the picture, without those of an object named before."""
    if not boxes:
        return []
    low, size = torch.tensor(boxes, dtype=torch.float64).split(2, 1)
    corners = torch.cat([low, low + size], 1).clamp(0, 1)
    first = nms(corners, torch.linspace(1, 0, len(boxes), dtype=torch.float64), SAME_OBJECT)
    return [(x0, y0, x1 - x0, y1 - y0) for x0, y0, x1, y1 in corners[first].tolist()]
