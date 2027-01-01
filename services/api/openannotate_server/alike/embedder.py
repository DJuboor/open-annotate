"""The models inside the server that turn pictures and texts into numbers which say what is similar.

They need no graphics card, no other server and no internet, so finding by meaning works on a
laptop right after the installation. A connected model server is better, and wins over them.

Everything is in one space of 768 numbers, called MODEL. The first 512 are for what is seen (CLIP
ViT-B/32), the other 256 for what is read (all-MiniLM-L6-v2). An item is compared by its looks or by
its words, so one of the halves is zero. A description fills both, so one vector finds either.
"""

import io
from collections.abc import Sequence
from functools import cache

import numpy as np
from PIL import Image

from openannotate_server.alike import running
from openannotate_server.alike.running import each, loaded, session, together, unit
from openannotate_server.tokens import BytePairs, WordPieces

MODEL = "built-in-1"  # items are indexed again when it changes
SEEN, READ = 512, 256  # numbers in the two halves

_PICTURES, _TEXTS = "clip", "minilm"
_SIDE = 224
_MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
_STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)


def is_installed() -> bool:
    """Return whether the files of the models are there."""
    return running.is_installed(_PICTURES, _TEXTS)


# --- The models --------------------------------------------------------------------------


@cache
def _cosines() -> np.ndarray:
    """Return the first rows of the orthonormal cosine transform (DCT-II) of 384 numbers.

    It turns the numbers without changing distances. Leaving out the last third then loses a
    little of everything, and unlike a learned reduction it needs no file and never changes.
    """
    size = 384
    rows, columns = np.arange(READ)[:, None], np.arange(size)
    matrix = np.sqrt(2 / size) * np.cos(np.pi * (columns + 0.5) * rows / size)
    matrix[0] /= np.sqrt(2)
    return matrix.astype(np.float32)


def _look(file: bytes) -> np.ndarray | None:
    """Return the 512 numbers of a picture, or None when it cannot be read."""
    try:
        with Image.open(io.BytesIO(file)) as opened:
            return _see(opened)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return None


def _see(picture: Image.Image) -> np.ndarray:
    # All of it, squeezed into a square, so that nothing at the edges is lost.
    square = picture.convert("RGB").resize((_SIDE, _SIDE), Image.Resampling.BICUBIC)
    pixels = (np.asarray(square, np.float32) / 255 - _MEAN) / _STD
    model = loaded(_PICTURES, "vision_model_int8.onnx", session)
    return unit(
        model.run(["image_embeds"], {"pixel_values": pixels.transpose(2, 0, 1)[None]})[0][0]
    )


def _describe(words: str) -> np.ndarray:
    """Return the 512 numbers of the pictures that a description fits."""
    ids = loaded(_PICTURES, "merges.txt", BytePairs).encode(words)
    model = loaded(_PICTURES, "text_model_int8.onnx", session)
    return unit(model.run(["text_embeds"], {"input_ids": np.array([ids])})[0][0])


def _read(words: str) -> np.ndarray:
    """Return the 256 numbers of a text."""
    ids = np.array([loaded(_TEXTS, "vocab.txt", WordPieces).encode(words)])
    given = {
        "input_ids": ids,
        "attention_mask": np.ones_like(ids),
        "token_type_ids": np.zeros_like(ids),
    }
    model = loaded(_TEXTS, "model_int8.onnx", session)
    return unit(_cosines() @ unit(model.run(["last_hidden_state"], given)[0][0].mean(0)))


# --- Vectors of 768 numbers --------------------------------------------------------------


def _picture(file: bytes) -> np.ndarray | None:
    seen = _look(file)
    return None if seen is None else np.concatenate([seen, np.zeros(READ, np.float32)])


def _text(words: str) -> np.ndarray:
    return np.concatenate([np.zeros(SEEN, np.float32), _read(words)])


def _description(words: str) -> np.ndarray:
    return unit(np.concatenate([_describe(words), _read(words)]))


async def pictures(files: Sequence[bytes], soon: bool = False) -> list[np.ndarray | None]:
    """Return the vector of each picture, None for files that are not one."""
    return await each(_picture, files, soon)


async def views(several: Sequence[Image.Image], soon: bool = False) -> np.ndarray:
    """Return the one vector of what several pictures show together, such as a video."""
    seen = await each(_see, several, soon)
    return np.concatenate([together(seen), np.zeros(READ, np.float32)])


async def texts(given: Sequence[str], soon: bool = False) -> list[np.ndarray]:
    """Return the vector of each text."""
    return await each(_text, given, soon)


async def descriptions(words: Sequence[str]) -> list[np.ndarray]:
    """Return for each description the vector that finds pictures and texts it fits."""
    return await each(_description, words, soon=len(words) == 1)
