"""How the models inside this server run: on the processor, without a graphics card or internet.

Items go through a model one by one. These models are quantized to 8 bits with one range for all
the numbers that are computed together, so in a group the vector of a picture would depend on the
pictures next to it, and groups are no faster. Several items are worked on at the same time
instead, each by one thread.
"""

import asyncio
import os
import threading
from collections.abc import Callable, Sequence
from concurrent.futures import Future, ThreadPoolExecutor
from functools import cache
from itertools import count
from pathlib import Path
from queue import PriorityQueue
from typing import TYPE_CHECKING, Any

import numpy as np

from openannotate_server import model_files
from openannotate_server.protocol import EMBEDDING_SIZE
from openannotate_server.queue import is_awaited

if TYPE_CHECKING:
    from onnxruntime import InferenceSession


def _threads() -> int:
    """Return half of the processors that this process may use."""
    usable = len(os.sched_getaffinity(0)) if hasattr(os, "sched_getaffinity") else os.cpu_count()
    return max(1, (usable or 1) // 2)


# One thread is kept for what somebody waits for, who is not behind thousands of items then.
AT_ONCE = max(1, _threads() - 1)
_for_items = ThreadPoolExecutor(AT_ONCE, "read-items")
_for_people = ThreadPoolExecutor(1, "read-soon")
# What the threads for items do next: what somebody waits for, and then what came first.
_line: PriorityQueue[tuple[bool, int, Future[Any], Callable[[Any], Any], Any]] = PriorityQueue()
_number = count()
_loading = threading.Lock()


def is_installed(*model_ids: str) -> bool:
    """Return whether the files of these models are there."""
    return set(model_ids) <= model_files.installed("server").keys()


@cache
def _open(model_id: str, name: str, how: Callable[[Path], Any]) -> Any:
    _, folder = model_files.installed("server")[model_id]
    return how(folder / name)


def loaded[T](model_id: str, name: str, how: Callable[[Path], T]) -> T:
    """Return what is made from a file of a model. The first call loads it, others wait for that."""
    with _loading:
        return _open(model_id, name, how)


def session(path: Path) -> "InferenceSession":
    """Open a model that runs on one thread."""
    import onnxruntime  # takes a moment, and most processes never need it

    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = 1
    # Without it every thread would keep the most memory that it ever needed.
    options.enable_cpu_mem_arena = False
    # Some models compute numbers so small that Intel processors take twice as long for them.
    options.add_session_config_entry("session.set_denormal_as_zero", "1")
    return onnxruntime.InferenceSession(path, options, providers=["CPUExecutionProvider"])


def _do_next() -> None:
    """Do what is first in line, which need not be what this thread was called for."""
    _, _, done, how, one = _line.get()
    if done.set_running_or_notify_cancel():
        try:
            done.set_result(how(one))
        except BaseException as exc:  # for whoever waits for it
            done.set_exception(exc)


def _in_line[T, R](how: Callable[[T], R], one: T) -> asyncio.Future[R]:
    done: Future[R] = Future()
    _line.put((not is_awaited.get(), next(_number), done, how, one))
    _for_items.submit(_do_next)
    return asyncio.wrap_future(done)


async def each[T, R](how: Callable[[T], R], given: Sequence[T], soon: bool = False) -> list[R]:
    """Return what a function that runs a model makes of each of these, in their order."""
    if soon:  # one at a time, so that a search in between waits for one of them only
        loop = asyncio.get_running_loop()
        return [await loop.run_in_executor(_for_people, how, one) for one in given]
    return list(await asyncio.gather(*(_in_line(how, one) for one in given)))


def unit(vector: np.ndarray) -> np.ndarray:
    """Return a vector of length one in the same direction."""
    return vector / np.linalg.norm(vector)


def together(vectors: Sequence[np.ndarray]) -> np.ndarray:
    """Return the one vector that stands for several."""
    return unit(np.mean(vectors, axis=0))


def filled(vector: np.ndarray) -> np.ndarray:
    """Return a vector with zeros behind it, so that it has the size that is stored."""
    return np.pad(vector, (0, EMBEDDING_SIZE - len(vector))).astype(np.float32)
