"""The models inside the server that turn pictures and texts into numbers which say what is similar.

They need no graphics card, no other server and no internet, so finding by meaning works on a
laptop right after the installation. A connected model server is better, and wins over them.

Everything is in one space of 768 numbers, called MODEL. The first 512 are for what is seen (CLIP
ViT-B/32), the other 256 for what is read (all-MiniLM-L6-v2). An item is a picture or a text, so
one of its halves is zero. A description fills both, so one vector finds pictures and texts.

Items go through a model one by one. These models are quantized to 8 bits with one range for all
the numbers that are computed together, so in a group the vector of a picture would depend on the
pictures next to it, and groups are no faster. Several items are worked on at the same time
instead, each by one thread.
"""

import asyncio
import io
import os
import threading
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from functools import cache
from typing import TYPE_CHECKING, Any

import numpy as np
from PIL import Image

from openannotate_server import model_files
from openannotate_server.tokens import BytePairs, WordPieces

if TYPE_CHECKING:
    from onnxruntime import InferenceSession

MODEL = "built-in-1"  # items are indexed again when it changes
SEEN, READ = 512, 256  # numbers in the two halves

_PICTURES, _TEXTS = "clip", "minilm"
_SIDE = 224
_MEAN = np.array([0.48145466, 0.4578275, 0.40821073], np.float32)
_STD = np.array([0.26862954, 0.26130258, 0.27577711], np.float32)


def _threads() -> int:
    """Return half of the processors that this process may use."""
    usable = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()
    return max(1, (usable or 1) // 2)


# One thread is kept for what somebody waits for, who is not behind thousands of items then.
_for_items = ThreadPoolExecutor(max(1, _threads() - 1), "embed-items")
_for_people = ThreadPoolExecutor(1, "embed-soon")
_loading = threading.Lock()


def is_installed() -> bool:
    """Return whether the files of the models are there."""
    return {_PICTURES, _TEXTS} <= model_files.installed("server").keys()


# --- The models --------------------------------------------------------------------------


@cache
def _open(model_id: str, name: str, how: Callable[[Any], Any]) -> Any:
    _, folder = model_files.installed("server")[model_id]
    return how(folder / name)


def _loaded(model_id: str, name: str, how: Callable[[Any], Any]) -> Any:
    """Return what is made from a file of a model. The first call loads it, others wait for that."""
    with _loading:
        return _open(model_id, name, how)


def _session(path: os.PathLike[str]) -> "InferenceSession":
    import onnxruntime  # takes a moment, and most processes never need it

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = 1
    # Without it every thread would keep the most memory that it ever needed.
    options.enable_cpu_mem_arena = False
    return onnxruntime.InferenceSession(path, options, providers=["CPUExecutionProvider"])


def _unit(vector: np.ndarray) -> np.ndarray:
    return vector / np.linalg.norm(vector)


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
            # All of it, squeezed into a square, so that nothing at the edges is lost.
            picture = opened.convert("RGB").resize((_SIDE, _SIDE), Image.Resampling.BICUBIC)
    except (OSError, ValueError, SyntaxError, Image.DecompressionBombError):
        return None
    pixels = (np.asarray(picture, np.float32) / 255 - _MEAN) / _STD
    model = _loaded(_PICTURES, "vision_model_int8.onnx", _session)
    return _unit(
        model.run(["image_embeds"], {"pixel_values": pixels.transpose(2, 0, 1)[None]})[0][0]
    )


def _describe(words: str) -> np.ndarray:
    """Return the 512 numbers of the pictures that a description fits."""
    ids = _loaded(_PICTURES, "merges.txt", BytePairs).encode(words)
    model = _loaded(_PICTURES, "text_model_int8.onnx", _session)
    return _unit(model.run(["text_embeds"], {"input_ids": np.array([ids])})[0][0])


def _read(words: str) -> np.ndarray:
    """Return the 256 numbers of a text."""
    ids = np.array([_loaded(_TEXTS, "vocab.txt", WordPieces).encode(words)])
    given = {
        "input_ids": ids,
        "attention_mask": np.ones_like(ids),
        "token_type_ids": np.zeros_like(ids),
    }
    model = _loaded(_TEXTS, "model_int8.onnx", _session)
    return _unit(_cosines() @ _unit(model.run(["last_hidden_state"], given)[0][0].mean(0)))


# --- Vectors of 768 numbers --------------------------------------------------------------


def _picture(file: bytes) -> np.ndarray | None:
    seen = _look(file)
    return None if seen is None else np.concatenate([seen, np.zeros(READ, np.float32)])


def _text(words: str) -> np.ndarray:
    return np.concatenate([np.zeros(SEEN, np.float32), _read(words)])


def _description(words: str) -> np.ndarray:
    return _unit(np.concatenate([_describe(words), _read(words)]))


async def _each[T, R](how: Callable[[T], R], given: Sequence[T], soon: bool) -> list[R]:
    loop = asyncio.get_running_loop()
    if soon:  # one at a time, so that a search in between waits for one of them only
        return [await loop.run_in_executor(_for_people, how, one) for one in given]
    tasks = (loop.run_in_executor(_for_items, how, one) for one in given)
    return list(await asyncio.gather(*tasks))


async def pictures(files: Sequence[bytes], soon: bool = False) -> list[np.ndarray | None]:
    """Return the vector of each picture, None for files that are not one."""
    return await _each(_picture, files, soon)


async def texts(given: Sequence[str], soon: bool = False) -> list[np.ndarray]:
    """Return the vector of each text."""
    return await _each(_text, given, soon)


async def descriptions(words: Sequence[str]) -> list[np.ndarray]:
    """Return for each description the vector that finds pictures and texts it fits."""
    return await _each(_description, words, soon=len(words) == 1)
