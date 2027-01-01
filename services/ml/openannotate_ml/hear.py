"""Sounds in recordings, found by their names, each with its start and its end.

PE-A-Frame compares every 40 milliseconds with any words. BirdNET+ knows 11,709 animals by their
names in Latin and in 31 languages, and hears three seconds at a time.
"""

import csv
from collections import defaultdict
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from pathlib import Path

import numpy as np
import onnxruntime
import torch
from numpy.typing import NDArray
from transformers import AutoTokenizer, PeAudioFrameLevelModel

from openannotate_ml.runtime import Runtime

_LEAST = 0.05  # less sure than this is a guess, whatever somebody asks for
# PE-A-Frame says 0.9 where it is right half of the time. This much less, in log odds, makes that
# 0.3, from which suggestions are kept: 84% of the seconds with a sound were found as before, and
# 62% instead of 35% were right, in 20 recordings of rooms (STARSS23).
_TOO_SURE = 3.0
_PAUSE_MS = 200  # a sound that stops for less goes on
_NO_ANIMALS = ("Anthropogenic", "Geophony", "Music")  # such as engines, for the other model
_AT_ONCE = 8  # windows of BirdNET


@dataclass(frozen=True)
class Heard:
    """A sound: which of the names, and its time in milliseconds from the start."""

    name: int
    start_ms: int
    end_ms: int
    confidence: float


class Listener:
    """PE-A-Frame: how well each moment goes with each text."""

    rate = 48_000
    _frame = 1920  # samples, which are 40 milliseconds
    _window, _margin = 250, 25  # frames that it hears at once, and those that the next hears again

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime, self._device = runtime, device
        self._dtype = torch.float32 if device.type == "cpu" else torch.float16
        model = PeAudioFrameLevelModel.from_pretrained(folder, dtype=self._dtype)
        self._model = model.to(device).eval()
        self._tokenizer = AutoTokenizer.from_pretrained(folder)

    def knows(self, name: str) -> bool:
        """Return True. It compares with any words."""
        return True

    def __call__(
        self, sound: Iterator[NDArray], names: Sequence[str], least: float
    ) -> Iterator[Heard]:
        """Yield where the sounds of these names are, for one channel of 48,000 samples a second."""
        words = self._runtime.compute(lambda: self._read(names))
        sure = []
        size, margin = self._window * self._frame, self._margin * self._frame
        for window, begin, is_last in windows(sound, size, size - 2 * margin):
            padded = np.pad(window, (0, -len(window) % self._frame))
            heard = self._runtime.compute(lambda padded=padded: self._hear(padded, words))
            sure.append(heard[self._margin if begin else 0 : None if is_last else -self._margin])
            length = (begin + len(window)) * 1000 // self.rate
        if sure:
            yield from stretches(np.concatenate(sure), 40, least, length)

    def _read(self, names: Sequence[str]) -> torch.Tensor:
        tokens = self._tokenizer(
            list(names), padding=True, truncation=True, max_length=77, return_tensors="pt"
        ).to(self._device)
        said = self._model.text_model(**tokens, output_hidden_states=True)
        return self._model.text_audio_head(said.hidden_states[-1][:, 0])

    def _hear(self, window: NDArray, words: torch.Tensor) -> NDArray:
        samples = torch.from_numpy(window)[None, None].to(self._device, self._dtype)
        model = self._model
        alike = (model.get_audio_embeds(samples)[0] @ words.T).float()
        scale, bias = model.text_audio_logit_scale.float(), model.text_audio_logit_bias.float()
        return torch.sigmoid(alike * scale + bias - _TOO_SURE).cpu().numpy()


class AnimalListener:
    """BirdNET+ V3.0. It runs on the processor."""

    rate = 32_000
    _window = 3 * rate

    def __init__(self, runtime: Runtime, folder: Path, device: torch.device) -> None:
        self._runtime = runtime
        [model] = folder.glob("*.onnx")
        [table] = folder.glob("*.csv")
        self._model = onnxruntime.InferenceSession(model, providers=["CPUExecutionProvider"])
        self._places: dict[str, set[int]] = defaultdict(set)
        with table.open(encoding="utf-8-sig", newline="") as file:
            for row in csv.DictReader(file):
                if row["taxon_group"] in _NO_ANIMALS:
                    continue
                for column, name in row.items():
                    if name and (column == "scientific_name" or column.startswith("common_name")):
                        self._places[_plain(name)].add(int(row["ix"]))

    def knows(self, name: str) -> set[int]:
        """Return where the answers for a name are: "Amsel", "Turdus merula", or one in brackets."""
        first, _, second = name.partition("(")
        for part in (name, second.rstrip(" )"), first):
            if found := self._places.get(_plain(part)):
                return found
        return set()

    def __call__(
        self, sound: Iterator[NDArray], names: Sequence[str], least: float
    ) -> Iterator[Heard]:
        """Yield where these animals are, for one channel of 32,000 samples a second."""
        places = [sorted(self.knows(name)) for name in names]
        sure: list[NDArray] = []
        waiting: list[NDArray] = []

        def hear() -> None:
            batch = np.stack(waiting)
            said = self._runtime.compute(
                lambda: self._model.run(["predictions"], {"input": batch})[0], on_processor=True
            )
            sure.append(np.stack([said[:, own].max(axis=1) for own in places], axis=1))
            waiting.clear()

        for window, begin, _ in windows(sound, self._window, self.rate):
            waiting.append(np.pad(window, (0, self._window - len(window))))
            length = (begin + len(window)) * 1000 // self.rate
            if len(waiting) == _AT_ONCE:
                hear()
        if waiting:
            hear()
        if sure:
            yield from stretches(_each_second(np.concatenate(sure)), 1000, least, length)


def _each_second(sure: NDArray) -> NDArray:
    """Turn how sure it is of windows of three seconds, one a second, into that of each second."""
    around = np.pad(sure, ((2, 2), (0, 0)), mode="edge")
    return np.stack([around[n : n + len(sure) + 2] for n in range(3)]).mean(axis=0)


def _plain(name: str) -> str:
    return " ".join(name.replace("\u2019", "'").casefold().split())


def windows(sound: Iterator[NDArray], size: int, step: int) -> Iterator[tuple[NDArray, int, bool]]:
    """Yield pieces of this size, each a step after the last, where it begins and if it is last."""
    buffer, begin = np.empty(0, np.float32), 0
    while True:
        while len(buffer) <= size and (piece := next(sound, None)) is not None:
            buffer = np.concatenate([buffer, piece])
        is_last = len(buffer) <= size
        if len(buffer):
            yield buffer[:size], begin, is_last
        if is_last:
            return
        buffer, begin = buffer[step:], begin + step


def stretches(sure: NDArray, step_ms: int, least: float, length_ms: int) -> Iterator[Heard]:
    """Yield where each name is sure enough without a pause, and how sure it is at the surest.

    Args:
        sure: How sure each step in time is of each name.
        step_ms: How long a step is.
        least: How sure it has to be.
        length_ms: How long the recording is. The last step can go on after its end.
    """
    sure = sure[: -(-length_ms // step_ms)]
    for name, line in enumerate(sure.T):
        loud = np.flatnonzero(line >= max(least, _LEAST))
        if not len(loud):
            continue
        breaks = np.flatnonzero((np.diff(loud) - 1) * step_ms >= max(_PAUSE_MS, step_ms)) + 1
        for part in np.split(loud, breaks):
            first, last = int(part[0]), int(part[-1]) + 1
            end = min(last * step_ms, length_ms)
            yield Heard(name, first * step_ms, end, float(line[first:last].max()))
