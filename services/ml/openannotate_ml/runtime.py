"""Sharing one device between models and requests without running out of memory.

A model is loaded when it is first asked for, and stays. When the next one does not fit, the
model that was idle the longest makes room. Two things wait their turn, in the order they came:
requests to the same model, and single computations of any model. The second keeps the peaks of
different models from adding up, and lets a click in the editor slip in between two frames of a
long video.
"""

import gc
import logging
import threading
import time
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from statistics import median
from typing import Any

import psutil
import torch
from fastapi import HTTPException

from openannotate_ml.registry import Model
from openannotate_ml.serving import stop_if_nobody_waits
from openannotate_ml.settings import Settings

log = logging.getLogger("openannotate_ml")
_SPARE = 1024**3  # what a computation may need besides the weights


class Line:
    """A lock that lets threads in in the order they came, which threading.Lock does not."""

    def __init__(self) -> None:
        self._mutex = threading.Lock()
        self._waiting: deque[threading.Event] = deque()
        self._busy = False

    def __enter__(self) -> None:
        with self._mutex:
            if not self._busy:
                self._busy = True
                return
            turn = threading.Event()
            self._waiting.append(turn)
        turn.wait()

    def __exit__(self, *_: object) -> None:
        with self._mutex:
            if self._waiting:
                self._waiting.popleft().set()  # handed over, so it stays busy
            else:
                self._busy = False

    def enter_if_free(self) -> bool:
        """Enter without waiting, or return False."""
        with self._mutex:
            free, self._busy = not self._busy, True
            return free


@dataclass
class _Slot:
    """A model that can be loaded, and how it has been doing."""

    model: Model
    load: Callable[[Path, torch.device], Any]
    line: Line = field(default_factory=Line)
    loaded: Any = None
    last_used: float = 0.0
    seconds: deque[float] = field(default_factory=lambda: deque(maxlen=20))


class Runtime:
    """The device, and the models that take turns on it."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self.device = torch.device(_best_device() if settings.device == "auto" else settings.device)
        self._computing = Line()
        self._loading = threading.Lock()
        self._spent = threading.local()
        self._slots: dict[str, _Slot] = {}

    def register(self, name: str, model: Model, load: Callable[[Path, torch.device], Any]) -> None:
        """Say how to load a model. load gets the folder of its files and the device."""
        self._slots[name] = _Slot(model, load)

    def knows(self, name: str) -> bool:
        """Return whether a model was registered."""
        return name in self._slots

    def forget(self, name: str) -> None:
        """Take a model out, after the request that is using it."""
        if slot := self._slots.get(name):
            with slot.line:
                self._slots.pop(name, None)
                slot.loaded = None

    def loaded(self) -> list[str]:
        """Return the names of the models in memory."""
        return [name for name, slot in self._slots.items() if slot.loaded is not None]

    def peek(self, name: str) -> Any:
        """Return a model if it is in memory, to look at what it remembers without waiting."""
        return self._slots[name].loaded

    @contextmanager
    def use(self, name: str, *, parts: int = 1) -> Iterator[Any]:
        """Wait for a model, load it if necessary, and have it alone until the end.

        Args:
            name: The name it was registered with.
            parts: Into how many equal parts the work divides, such as the frames of a video.
                How quick the model is counts per part.
        """
        slot = self._slots[name]
        with slot.line:
            stop_if_nobody_waits()
            if slot.loaded is None:
                slot.loaded = self._load(slot)
            self._spent.seconds = 0.0
            try:
                yield slot.loaded
            finally:
                slot.last_used = time.monotonic()
            slot.seconds.append(self._spent.seconds / parts)

    def is_quick(self, name: str, *, expected: bool, within: float = 2.0) -> bool:
        """Return whether somebody can wait for this model while labeling.

        The computations it did so far decide. Before the first, it is as expected.
        """
        seconds = self._slots[name].seconds
        if seconds:
            return median(seconds) < within
        return expected

    def compute[Result](self, step: Callable[[], Result]) -> Result:
        """Run one step of a model when it is its turn. Long work consists of many steps."""
        with self._computing, torch.inference_mode():
            stop_if_nobody_waits()
            start = time.perf_counter()
            try:
                return step()
            except RuntimeError as error:
                if not is_out_of_memory(error):
                    raise
            finally:
                self._spent.seconds = getattr(self._spent, "seconds", 0) + (
                    time.perf_counter() - start
                )
            log.warning("out of memory, unloading idle models and trying again")
            while self._unload_one():
                pass
            _give_back_memory(self.device)
            try:
                return step()
            except RuntimeError as error:
                if not is_out_of_memory(error):
                    raise
                raise HTTPException(
                    503, "The model server is out of memory. Choose a smaller model for it."
                ) from error

    def _load(self, slot: _Slot) -> Any:
        model = slot.model
        if not model.is_installed(self._settings):
            if self._settings.offline:
                raise HTTPException(
                    503,
                    f"{model.name} is not on this server, and it may not download it. "
                    "Run `openannotate-ml download` where there is internet access.",
                )
            model.download(self._settings)
        with self._loading:
            needed = model.size_mb * 1024**2 + _SPARE
            while _free_memory(self.device) < needed and self._unload_one():
                pass
            start = time.perf_counter()
            loaded = self.compute(lambda: slot.load(model.folder(self._settings), self.device))
            log.info("loaded %s in %.1f s", model.name, time.perf_counter() - start)
            return loaded

    def _unload_one(self) -> bool:
        """Unload the model that was idle the longest. Models at work are left alone."""
        for slot in sorted(self._slots.values(), key=lambda s: s.last_used):
            if slot.loaded is not None and slot.line.enter_if_free():
                log.info("unloading %s", slot.model.name)
                slot.loaded = None
                slot.line.__exit__()
                _give_back_memory(self.device)
                return True
        return False


def _best_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def _free_memory(device: torch.device) -> int:
    """Return the free bytes of the device. Macs share memory between the CPU and the GPU."""
    if device.type == "cuda":
        return torch.cuda.mem_get_info(device)[0]
    free = psutil.virtual_memory().available
    limit = Path("/sys/fs/cgroup/memory.max")  # a container sees all memory but gets this much
    if limit.exists() and (most := limit.read_text().strip()) != "max":
        used = int(limit.with_name("memory.current").read_text())
        for line in limit.with_name("memory.stat").read_text().splitlines():
            if line.startswith("inactive_file "):  # cached files, dropped when memory is needed
                used -= int(line.split()[1])
        free = min(free, int(most) - used)
    return free


def _give_back_memory(device: torch.device) -> None:
    gc.collect()
    if device.type == "cuda":
        torch.cuda.empty_cache()
    elif device.type == "mps":
        torch.mps.empty_cache()


def is_out_of_memory(error: RuntimeError) -> bool:
    """Return whether a computation failed because the device has too little memory."""
    text = str(error).lower()
    return isinstance(error, torch.OutOfMemoryError) or (
        "out of memory" in text or "can't allocate memory" in text
    )
