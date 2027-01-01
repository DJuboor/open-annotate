"""Sharing one device between models and requests without running out of memory.

A model is loaded when it is first asked for, and stays. When the next one does not fit, the
model that was idle the longest makes room. Requests share a model, and only single computations
wait their turn: one at a time, so that the peaks of different models do not add up. People go
first. What a run over a project asks waits while somebody who clicks is served, so a click waits
for one computation at most.

The same computation for several requests is done at once (Together), which a fast card does in
little more time than for one. While people click, only as much is done at once as they hardly
notice.
"""

import gc
import logging
import threading
import time
from collections import deque
from collections.abc import Callable, Hashable, Iterator, Sequence
from contextlib import contextmanager
from contextvars import ContextVar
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
_STAYS = 30.0  # seconds after a question of somebody in which they probably ask again
_SHORT = 0.15  # seconds that a computation for several requests takes at most meanwhile

# Whether the request of this thread belongs to a run, so that nobody in front of a screen waits.
is_run: ContextVar[bool] = ContextVar("is_run", default=False)


class Line:
    """A lock that lets threads in in the order they came, those of people before those of runs."""

    def __init__(self) -> None:
        self._mutex = threading.Lock()
        self._people: deque[threading.Event] = deque()
        self._runs: deque[threading.Event] = deque()
        self._busy = False

    def __enter__(self) -> None:
        with self._mutex:
            if not self._busy:
                self._busy = True
                return
            turn = threading.Event()
            (self._runs if is_run.get() else self._people).append(turn)
        turn.wait()

    def __exit__(self, *_: object) -> None:
        with self._mutex:
            if waiting := self._people or self._runs:
                waiting.popleft().set()  # handed over, so it stays busy
            else:
                self._busy = False


@dataclass
class _Slot:
    """A model that can be loaded, and how it has been doing."""

    model: Model
    load: Callable[[Path, torch.device], Any]
    loading: Line = field(default_factory=Line)
    loaded: Any = None
    users: int = 0  # requests that are using it
    last_used: float = 0.0
    seconds: deque[float] = field(default_factory=lambda: deque(maxlen=20))


class Runtime:
    """The device, and the models that take turns on it."""

    def __init__(self, settings: Settings) -> None:
        self._settings = settings
        self.device = torch.device(_best_device() if settings.device == "auto" else settings.device)
        self._computing = Line()
        self._on_processor = Line()
        self._loading = threading.Lock()
        self._counting = threading.Lock()
        self._asked_at = -_STAYS  # when somebody, and not a run, last asked for a computation
        self._spent = threading.local()
        self._slots: dict[str, _Slot] = {}

    def register(self, name: str, model: Model, load: Callable[[Path, torch.device], Any]) -> None:
        """Say how to load a model. load gets the folder of its files and the device."""
        self._slots[name] = _Slot(model, load)

    def knows(self, name: str) -> bool:
        """Return whether a model was registered."""
        return name in self._slots

    def forget(self, name: str) -> None:
        """Take a model out. Requests that are using it still finish."""
        if slot := self._slots.pop(name, None):
            slot.loaded = None

    def loaded(self) -> list[str]:
        """Return the names of the models in memory."""
        return [name for name, slot in self._slots.items() if slot.loaded is not None]

    @contextmanager
    def use(self, name: str, *, parts: int = 1) -> Iterator[Any]:
        """Have a model in memory until the end, which loads it if necessary.

        Others can use it at the same time, so whatever it does on the device goes through compute.

        Args:
            name: The name it was registered with.
            parts: Into how many equal parts the work divides, such as the frames of a video.
                How quick the model is counts per part.
        """
        slot = self._slots[name]
        with self._counting:
            slot.users += 1
        try:
            with slot.loading:
                stop_if_nobody_waits()
                if (loaded := slot.loaded) is None:
                    loaded = slot.loaded = self._load(slot)
            self._spent.seconds = 0.0
            yield loaded
            slot.seconds.append(self._spent.seconds / parts)
        finally:
            slot.last_used = time.monotonic()
            with self._counting:
                slot.users -= 1

    def is_quick(self, name: str, *, expected: bool, within: float = 2.0) -> bool:
        """Return whether somebody can wait for this model while labeling.

        The computations it did so far decide. Before the first, it is as expected.
        """
        seconds = self._slots[name].seconds
        if seconds:
            return median(seconds) < within
        return expected

    def compute[Result](self, step: Callable[[], Result], *, on_processor: bool = False) -> Result:
        """Run one step of a model when it is its turn. Long work consists of many steps.

        Args:
            step: What to compute.
            on_processor: Whether it never uses the graphics card, and may run beside what does.
        """
        beside = on_processor and self.device.type != "cpu"
        with self.turn(self._on_processor if beside else None):
            start = time.perf_counter()
            try:
                return self.carefully(step)
            finally:
                self.count(time.perf_counter() - start)

    @contextmanager
    def turn(self, line: Line | None = None) -> Iterator[None]:
        """Wait until the device is free, and have it alone until the end."""
        if not is_run.get():
            self._asked_at = time.monotonic()
        with line or self._computing, torch.inference_mode():
            stop_if_nobody_waits()
            yield

    def pictures_at_once(self) -> int:
        """Return how many large pictures a model should look at in one computation.

        On a card of NVIDIA that is meant to pay off, and was not measured. On the GPU of an M1 Max,
        four at once took as long as one after the other, and 2.7 GB more for each of them.
        """
        return 4 if self.device.type == "cuda" else 1

    def count(self, seconds: float) -> None:
        """Add to the time that the request of this thread has used the device."""
        self._spent.seconds = getattr(self._spent, "seconds", 0) + seconds

    def people_ask(self) -> bool:
        """Return whether somebody in front of a screen asked something a moment ago."""
        return time.monotonic() - self._asked_at < _STAYS

    def carefully[Result](self, step: Callable[[], Result]) -> Result:
        """Run a step, and once more without the idle models when memory ran out."""
        try:
            return self._to_the_end(step)
        except RuntimeError as error:
            if not is_out_of_memory(error):
                raise
        log.warning("out of memory, unloading idle models and trying again")
        while self._unload_one():
            pass
        _give_back_memory(self.device)
        try:
            return self._to_the_end(step)
        except RuntimeError as error:
            if not is_out_of_memory(error):
                raise
            raise HTTPException(
                503, "The model server is out of memory. Choose a smaller model for it."
            ) from error

    def _to_the_end[Result](self, step: Callable[[], Result]) -> Result:
        """Run a step, and wait until the card has done all of it."""
        result = step()
        if self.device.type == "cuda":
            torch.cuda.synchronize(self.device)
        elif self.device.type == "mps":
            torch.mps.synchronize()
        return result

    def memory_mb(self) -> int:
        """Return how much memory the models and their computations hold."""
        if self.device.type == "cuda":
            return torch.cuda.memory_reserved(self.device) // 1024**2
        if self.device.type == "mps":
            return torch.mps.driver_allocated_memory() // 1024**2
        return psutil.Process().memory_info().rss // 1024**2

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
            with self._counting:
                if slot.loaded is None or slot.users:
                    continue
                log.info("unloading %s", slot.model.name)
                slot.loaded = None
            _give_back_memory(self.device)
            return True
        return False


@dataclass(eq=False)
class _Wish[Given, Made]:
    """One thing to compute, and what came of it."""

    given: Given
    is_run: bool
    made: Made | None = None
    error: Exception | None = None
    is_done: bool = False


class Together[Given, Made]:
    """A step of a model that is done at once for everything that waits for it.

    Whoever gets their turn computes for the others as well: what came first, what people asked
    before what runs asked, and only what fits together.
    """

    def __init__(
        self,
        runtime: Runtime,
        step: Callable[[list[Given]], list[Made]],
        most: int,
        fits: Callable[[Given], Hashable] = lambda given: None,
    ) -> None:
        """Say what to compute.

        Args:
            runtime: The device.
            step: Gets some of what was asked for, and returns what it made of each.
            most: How many it takes at once. It becomes fewer when memory runs out.
            fits: Only what this returns the same for can be computed at once.
        """
        self._runtime, self._step, self._most, self._fits = runtime, step, most, fits
        self._waiting: list[_Wish[Given, Made]] = []
        self._mutex = threading.Lock()
        self._seconds = 0.0  # that one of them took lately

    def __call__(self, given: Sequence[Given]) -> list[Made]:
        """Return what the step makes of each of these."""
        mine = [_Wish[Given, Made](one, is_run.get()) for one in given]
        with self._mutex:
            self._waiting += mine
        try:
            while not all(wish.is_done for wish in mine):
                with self._runtime.turn():
                    if not all(wish.is_done for wish in mine):
                        self._go_on()
        finally:
            with self._mutex:  # nothing is left of them, unless nobody waits for the answer
                self._waiting = [wish for wish in self._waiting if wish not in mine]
        for wish in mine:
            if wish.error:
                raise wish.error
        self._runtime.count(len(mine) * self._seconds)
        return [wish.made for wish in mine]  # type: ignore[misc]

    def _go_on(self) -> None:
        """Compute what is first in line."""
        most = self._most
        if self._runtime.people_ask() and self._seconds:
            most = min(most, max(1, int(_SHORT / self._seconds)))
        with self._mutex:
            first, *others = sorted(self._waiting, key=lambda wish: wish.is_run)
            kind = self._fits(first.given)
            some = [first, *(w for w in others if self._fits(w.given) == kind)][:most]
            self._waiting = [wish for wish in self._waiting if wish not in some]
        start = time.perf_counter()
        try:
            made = self._runtime.carefully(lambda: self._step([wish.given for wish in some]))
        except Exception as error:
            if isinstance(error, HTTPException) and len(some) > 1:  # too much memory at once
                self._most = len(some) // 2
                log.warning("computing %d at once from now on", self._most)
                with self._mutex:
                    self._waiting = some + self._waiting
                return
            for wish in some:
                wish.error, wish.is_done = error, True
            return
        self._seconds = (time.perf_counter() - start) / len(some)
        for wish, one in zip(some, made, strict=True):
            wish.made, wish.is_done = one, True


def _best_device() -> str:
    if torch.cuda.is_available():
        return "cuda"
    return "mps" if torch.backends.mps.is_available() else "cpu"


def _free_memory(device: torch.device) -> int:
    """Return the free bytes of the device.

    Macs share memory between the CPU and the GPU. So does a DGX Spark, whose driver does not count
    what the system would give back, such as files that it keeps in memory.
    """
    if device.type == "cuda" and not torch.cuda.get_device_properties(device).is_integrated:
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
