"""Who speaks when in a recording with one microphone, without knowing who these people are.

Two small models and a comparison, all on the processor. The first hears ten seconds at a time and
says when up to three people speak in them, also at the same time. The second turns what each of
them says alone into 192 numbers, which are close for the same voice. Voices that are close become
one, and where windows overlap, they decide together.
"""

import os
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from pathlib import Path

import lap
import numpy as np
import onnxruntime
from numpy.typing import NDArray

from openannotate_ml.media import LOUD_MS, SAMPLE_RATE
from openannotate_ml.runtime import Runtime

_WINDOW = 10 * SAMPLE_RATE
_STEP = 5 * SAMPLE_RATE // 2  # from one window to the next, so each moment is heard four times
_FRAME = 270  # samples from one answer of the first model to the next
_FIRST = 495  # samples to the middle of the first
_AT_ONCE = 8  # windows
_THREADS = 4  # more are hardly faster
# What the seven numbers of a frame stand for: nobody, one of three people, or two of them.
_WHO = np.array([[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0], [1, 0, 1], [0, 1, 1]], bool)
_SHORTEST = SAMPLE_RATE // 2  # less than this says nothing about who it is
_LONG = 2 * SAMPLE_RATE  # from here on, a voice is heard well enough to compare it with all others
_LONGEST = 8 * SAMPLE_RATE  # more does not make it clearer
_ALIKE = 0.5  # mean similarity of what the same person says in two places
_MOST = 3000  # places that are compared with each other; the others join who is closest
_LEAST_MS = 3_000  # who speaks for less than this, in all, is probably somebody else of them
_PAUSE_MS = 250  # shorter pauses are part of a turn
_BRIEF_MS = 100  # shorter turns are noise
_LOUDER = 1.4  # where another microphone hears this much more, it is theirs
_MOMENTS = 30  # of 20 ms, over which that is compared


@dataclass(frozen=True)
class Turn:
    """Somebody speaks. Turns of different voices can overlap."""

    start_ms: int
    end_ms: int
    voice: int


class TurnFinder:
    """Says when people speak in ten seconds of sound, and when they do so together."""

    def __init__(self, runtime: Runtime, folder: Path) -> None:
        self._runtime = runtime
        self._model = _session(folder / "onnx" / "model.onnx")

    def __call__(self, windows: NDArray) -> NDArray:
        """Return for each window and frame which of three people speak."""
        given = {"input_values": windows[:, None].astype(np.float32)}
        [scores] = self._runtime.compute(lambda: self._model.run(None, given), on_processor=True)
        return _WHO[scores.argmax(-1)]


class VoiceReader:
    """Turns a voice into 192 numbers."""

    def __init__(self, runtime: Runtime, folder: Path) -> None:
        self._runtime = runtime
        self._model = _session(next((folder / "fp32").glob("*.onnx")))

    def __call__(self, samples: NDArray) -> NDArray:
        """Return the numbers, as a vector of length 1."""
        given = {"input_values": samples[None].astype(np.float32)}
        [[found]] = self._runtime.compute(
            lambda: self._model.run(["embedding"], given), on_processor=True
        )
        return found / max(float(np.linalg.norm(found)), 1e-9)


def _session(file: Path) -> onnxruntime.InferenceSession:
    options = onnxruntime.SessionOptions()
    options.intra_op_num_threads = min(_THREADS, os.cpu_count() or 1)
    # Waiting threads would keep a processor busy that others need.
    options.add_session_config_entry("session.intra_op.allow_spinning", "0")
    return onnxruntime.InferenceSession(file, options, providers=["CPUExecutionProvider"])


def turns_in(sound: Iterator[NDArray], find: TurnFinder, read: VoiceReader) -> list[Turn]:
    """Return who speaks when, in order. Voices are numbered as they first speak.

    Args:
        sound: One channel of 16,000 samples a second, in pieces of any length.
        find: Says when people speak.
        read: Says what a voice is like.
    """
    speaking, heard, voices, length = _listen(sound, find, read)
    if not voices:
        return []
    places = np.array(list(voices))
    at = (places[:, 0], places[:, 1])
    names = np.full(heard.shape, -1)
    names[at] = _names(places, np.stack(list(voices.values())), heard[at])
    return _turns(_together(speaking, names), length)


def turns_on(loud: NDArray, sounds: Sequence[Iterator[NDArray]], find: TurnFinder) -> list[Turn]:
    """Return who speaks when if everybody has a microphone, so that each channel is a voice.

    Microphones hear the others too. A channel counts where somebody speaks on it, and where
    nobody else is much louder on theirs.

    Args:
        loud: How loud each moment of each channel is, as media.loudness returns it.
        sounds: The channels, each as turns_in takes it.
        find: Says when people speak.
    """
    found = []
    around = np.stack([np.convolve(one, np.ones(_MOMENTS) / _MOMENTS, "same") for one in loud])
    for channel, sound in enumerate(sounds):
        speaking, _, _, length = _listen(sound, find, None)
        if not len(speaking):
            continue
        # Whoever of the three it is: on this microphone they are one.
        speaks = _together(speaking.any(2, keepdims=True), np.zeros((len(speaking), 1), int))
        at = np.arange(len(speaks)) * _FRAME // (SAMPLE_RATE * LOUD_MS // 1000)
        at = np.minimum(at, loud.shape[1] - 1)
        is_own = around.max(0)[at] <= _LOUDER * around[channel][at]
        found += [replace(turn, voice=channel) for turn in _turns(speaks & is_own[:, None], length)]
    return sorted(found, key=lambda turn: (turn.start_ms, turn.end_ms))


def _listen(
    sound: Iterator[NDArray], find: TurnFinder, read: VoiceReader | None
) -> tuple[NDArray, NDArray, dict[tuple[int, int], NDArray], int]:
    """Go through the sound once.

    Without somebody who reads voices, there are none.

    Returns:
        Who of three people speaks in each frame of each window, in how many samples each of them
        does so alone, the voice by window and person, and how many samples there are in all.
    """
    found: list[NDArray] = []
    alone: list[list[int]] = []
    voices: dict[tuple[int, int], NDArray] = {}
    total = 0
    for some in _windows(sound):
        for (samples, length), who in zip(some, find(np.stack([s for s, _ in some])), strict=True):
            total = len(found) * _STEP + length
            own = np.repeat(who & (who.sum(1, keepdims=True) == 1), _FRAME, axis=0)
            part = samples[_FIRST - _FRAME // 2 :][: len(own)]
            parts = [part[own[: len(part), person]] for person in range(3)]
            for person, heard in enumerate(parts):
                if read and len(heard) >= _SHORTEST:
                    voices[len(found), person] = read(heard[:_LONGEST])
            alone.append([len(heard) for heard in parts])
            found.append(who)
    return np.array(found), np.array(alone), voices, total


def _windows(sound: Iterator[NDArray]) -> Iterator[list[tuple[NDArray, int]]]:
    """Yield windows, some at a time, each with how many samples of it are sound."""
    buffer, some, is_first = np.empty(0, np.float32), [], True
    while True:
        while len(buffer) < _WINDOW and (piece := next(sound, None)) is not None:
            buffer = np.concatenate([buffer, piece])
        is_last = len(buffer) < _WINDOW
        # The window before heard these seconds already, unless there is none.
        if len(buffer) > (0 if is_first else _WINDOW - _STEP):
            length = min(len(buffer), _WINDOW)
            some.append((np.pad(buffer[:_WINDOW], (0, _WINDOW - length)), length))
        if some and (is_last or len(some) == _AT_ONCE):
            yield some
            some = []
        if is_last:
            return
        buffer, is_first = buffer[_STEP:], False


def _names(places: NDArray, vectors: NDArray, heard: NDArray) -> NDArray:
    """Return a number for each voice, the same for the same person.

    What was heard well is compared with each other first. The rest joins who is closest, and
    people who speak in the same window are different ones.
    """
    good = np.flatnonzero(heard >= _LONG)
    if not len(good):
        good = np.arange(len(vectors))
    if len(good) > _MOST:
        good = good[np.linspace(0, len(good) - 1, _MOST).round().astype(int)]
    groups = alike(vectors[good], _ALIKE)
    seconds = np.bincount(groups, heard[good]) * len(vectors) / len(good) / SAMPLE_RATE
    enough = seconds * _STEP / _WINDOW * 1000 >= _LEAST_MS  # as windows overlap
    enough[seconds.argmax()] = True
    centers = np.stack([vectors[good][groups == g].sum(0) for g in np.flatnonzero(enough)])
    centers /= np.linalg.norm(centers, axis=1, keepdims=True)
    far = 1 - (vectors @ centers.T).astype(np.float64)
    names = np.full(len(vectors), -1)
    for window in np.unique(places[:, 0]):
        inside = np.flatnonzero(places[:, 0] == window)
        names[inside] = lap.lapjv(far[inside], extend_cost=True)[1]
    return names


def alike(vectors: NDArray, least: float) -> NDArray:
    """Return groups of vectors whose mean similarity to each other is at least this.

    The two groups that are most alike become one, until none are.
    """
    near = (vectors @ vectors.T).astype(np.float64)
    np.fill_diagonal(near, -np.inf)
    each = np.arange(len(vectors))
    sizes, group, best = np.ones(len(vectors)), each.copy(), near.argmax(1)
    while len(vectors) > 1:
        a = int(near[each, best].argmax())
        b = int(best[a])
        if near[a, b] < least:
            break
        # Every pair counts the same, so a large group counts more than a small one.
        near[a] = near[:, a] = (sizes[a] * near[a] + sizes[b] * near[b]) / (sizes[a] + sizes[b])
        near[a, a] = near[b] = near[:, b] = -np.inf
        sizes[a] += sizes[b]
        group[group == b] = a
        changed = np.flatnonzero((best == a) | (best == b) | (each == a))
        best[changed] = near[changed].argmax(1)
        best[near[:, a] > near[each, best]] = a
    return np.unique(group, return_inverse=True)[1]


def _together(speaking: NDArray, names: NDArray) -> NDArray:
    """Return whether each voice speaks in each frame, as the windows that heard it say."""
    windows, frames, _ = speaking.shape
    starts = np.round(np.arange(windows) * _STEP / _FRAME).astype(int)
    said = np.zeros((starts[-1] + frames, names.max() + 1))
    people, seen = np.zeros(len(said)), np.zeros(len(said))
    for start, who, name in zip(starts, speaking, names, strict=True):
        part = slice(start, start + frames)
        known = name >= 0
        seen[part] += 1
        people[part] += who[:, known].sum(1)
        said[part, name[known]] += who[:, known]
    rank = np.argsort(np.argsort(-said, axis=1, kind="stable"), axis=1)
    return (rank < np.round(people / seen)[:, None]) & (said > 0)


def _turns(speaks: NDArray, samples: int) -> list[Turn]:
    """Return the turns of each voice, without short pauses and very short turns."""
    found: list[tuple[list[int], int]] = []
    for voice in range(speaks.shape[1]):
        edges = np.diff(np.pad(speaks[:, voice].astype(int), 1))
        last = None
        for begin, end in zip(np.flatnonzero(edges > 0), np.flatnonzero(edges < 0), strict=True):
            times = [_ms(begin), min(_ms(end), samples * 1000 // SAMPLE_RATE)]
            if last and times[0] - last[1] < _PAUSE_MS:
                last[1] = times[1]
            else:
                found.append((last := times, voice))
    found = sorted((t, voice) for t, voice in found if t[1] - t[0] >= _BRIEF_MS)
    order = list(dict.fromkeys(voice for _, voice in found))
    return [Turn(start, end, order.index(voice)) for (start, end), voice in found]


def _ms(frame: int) -> int:
    """Return when a frame begins."""
    return round((_FIRST + (int(frame) - 0.5) * _FRAME) * 1000 / SAMPLE_RATE)
