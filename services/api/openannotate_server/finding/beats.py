"""Finds heartbeats in ECGs, without a graphics card and without anything that was learned.

What marks a beat is how steep it is. So each channel is reduced to the frequencies of a QRS complex
(5 to 20 Hz) and to how fast it changes there, over a tenth of a second, as Pan and Tompkins did it
in 1985. They had to decide at once. Here the whole recording is known, so how high a beat has to
be follows from the seconds before and after it, and the channels that show beats best at a moment
count most. A mark lies on the highest point of the QRS complex, or on the lowest one where that is
further from the line, as in an ECG that is upside down.

How sure it is of a beat says how much it is like the others of its recording: its shape, and how
long after the last one it came. So those that are not normal have the lowest numbers.

What it finds of the beats of public databases is in docs/models.md, and bench/beats.py measures it.
"""

import itertools
import re
from collections.abc import Iterable
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray

Values = NDArray[np.float64]
Places = NDArray[np.int64]

_RATE = 250.0  # samples a second while looking for beats, whatever the recording has
_LOW, _HIGH = 5.0, 20.0  # Hz
_PIECE, _BESIDE = 120.0, 2.0  # seconds that are filtered at once, and that are seen on both sides
_STEEP = 0.1  # seconds over which it counts how steep a beat is
_CLOSEST = 0.2  # seconds between two beats. The heart cannot beat again before that
_HIGH_ENOUGH = 0.4  # of a usual beat around it
_MISSED = 1.5  # times the usual time between beats: then a lower one is taken that lies between
_T_WAVE = 0.36  # seconds after a beat, in which something half as steep belongs to it
_NEAR = 12  # beats on each side that say what is usual
_FEWEST = 3
_CLEAR = 3.0  # times higher than what lies between beats, where no name says that it is an ECG
_NONE = 3  # seconds without a beat, from which on a channel shows nothing
_SLOWEST, _FASTEST = 25, 240  # beats a minute
_QRS = 0.08  # seconds on each side of a beat where its peak is
_SHAPE = (0.1, 0.16)  # seconds before and after the peak that are compared
_EARLY = 6  # times earlier than beats here usually vary: then a beat is half as much like them

# What channels with an ECG are called: ECG, EKG1, MLII, II, aVR, V5.
_ECG = re.compile(
    r"(?<![a-z])(ecg|ekg|m?l?(i{1,3}|[1-3])|av[rlf]|m?v[1-9]?r?|m?cl ?[1-6])(?![a-z])", re.I
)


@dataclass
class Signal:
    """A channel of a recording, sampled evenly. NaN is no value."""

    name: str
    values: Values
    rate: float  # samples a second


@dataclass
class Beats:
    """What was found."""

    at: Values  # milliseconds
    sure: Values  # from 0 to 1: how much each is like the others
    channel: str | None  # the one that the marks lie on


@dataclass
class _Seen:
    """A channel that shows beats."""

    signal: Signal
    height: Values  # how steep it is at each moment
    weight: Values  # how much it counts there
    beats: Places
    clear: float


def is_ecg(name: str) -> bool:
    """Return whether a channel is called like one that shows the heart."""
    return bool(_ECG.search(name))


def find(signals: Iterable[Signal]) -> Beats:
    """Find the heartbeats of a recording. It finds none when no channel shows any.

    The channels can be read one after the other: of a day at 1,000 samples a second, only two are
    in memory at any time.
    """
    seen: list[_Seen] = []
    best = None
    for signal in signals:
        height = _steepness(signal)
        if height is None or len(beats := _beats(height)) < _FEWEST:
            continue
        clear = _clearness(height, beats)
        if not is_ecg(signal.name) and not _is_heart(beats, clear):
            continue
        one = _Seen(signal, height, clear**2, beats, float(np.median(clear)))
        seen.append(one)
        if best is None or one.clear > best.clear:
            best, other = one, best
        else:
            other = one
        if other:
            other.signal = Signal(other.signal.name, np.zeros(0), other.signal.rate)
    if best is None:
        return Beats(np.zeros(0), np.zeros(0), None)
    together = [one for one in seen if one is best or _go_together(one.beats, best.beats)]
    # The ends of channels with different rates can lie a sample apart.
    count = min(len(one.height) for one in together)
    weights = sum(one.weight[:count] for one in together)
    height = sum(one.height[:count] * one.weight[:count] for one in together)
    found = _beats(height / np.maximum(weights, 1e-9))
    near = found / _RATE
    at, sure = _look_at(best.signal, near)
    # Where only other channels showed a beat, it is known well enough where, but not how it looks.
    is_seen = best.weight[found] > 0
    at, sure = np.where(is_seen, at, near), np.where(is_seen, sure, 0.5)
    return Beats(at * 1000, sure, best.signal.name)


def _steepness(signal: Signal) -> Values | None:
    """Return how steep a channel is at each moment, as a part of a usual beat around it."""
    x = _filtered(_whole(signal.values), signal.rate, _LOW, _HIGH)
    if len(x) < 2 * _RATE:
        return None
    steep = np.sqrt(_mean(np.gradient(x) ** 2, int(_STEEP * _RATE)))
    hop = int(_RATE)
    highest = np.array([steep[i : i + 2 * hop].max() for i in range(0, len(steep) - hop, hop)])
    usual = _median(highest, 8)
    if not (middle := float(np.median(usual))):
        return None
    # Where an electrode was off, the little that is left is not made into beats.
    level = np.maximum(usual, 0.05 * middle)
    return steep / np.interp(np.arange(len(steep)), hop * (np.arange(len(level)) + 1), level)


def _whole(values: Values) -> Values:
    """Return values without holes: a line goes through them."""
    there = np.isfinite(values)
    if there.all() or not there.any():
        return values if there.all() else np.zeros(len(values))
    at = np.arange(len(values))
    return np.interp(at, at[there], values[there])


def _filtered(values: Values, rate: float, low: float, high: float) -> Values:
    """Return what lies between two frequencies, at _RATE samples a second and without delay."""
    beside = int(_BESIDE * rate)
    size = 1 << int(np.ceil(np.log2(_PIECE * rate)))
    hop = size - 2 * beside
    hertz = np.fft.rfftfreq(size, 1 / rate)
    passed = _rise(hertz, 0.4 * low, 1.2 * low) * (1 - _rise(hertz, 0.8 * high, 1.3 * high))
    found = np.empty(len(values))
    for start in range(0, len(values), hop):
        first = max(0, start - beside)
        part = values[first : start + hop + beside]
        padded = np.zeros(size)
        padded[: len(part)] = part - part.mean()
        whole = np.fft.irfft(np.fft.rfft(padded) * passed, size)
        end = min(len(values), start + hop)
        found[start:end] = whole[start - first : end - first]
    at = np.arange(int(len(values) / rate * _RATE)) / _RATE
    return np.interp(at, np.arange(len(values)) / rate, found)


def _rise(x: Values, start: float, end: float) -> Values:
    """Return 0 up to a start, 1 from an end on, and a smooth way between them."""
    share = np.clip((x - start) / (end - start), 0, 1)
    return share**2 * (3 - 2 * share)


def _mean(x: Values, width: int) -> Values:
    """Return the mean of the samples around each one."""
    total = np.cumsum(np.concatenate([[0.0], x]))
    at = np.arange(len(x))
    first, last = np.maximum(0, at - width // 2), np.minimum(len(x), at + width - width // 2)
    return (total[last] - total[first]) / (last - first)


def _median(x: Values, near: int) -> Values:
    """Return the median of each value and some on both sides."""
    padded = np.pad(x, near, mode="reflect" if len(x) > near else "edge")
    return np.median(np.lib.stride_tricks.sliding_window_view(padded, 2 * near + 1), axis=1)


def _beats(height: Values) -> Places:
    """Return where beats are, from how steep a recording is there."""
    tops = _tops(height, int(_CLOSEST * _RATE))
    is_high = height[tops] > _HIGH_ENOUGH
    found = tops[is_high]
    for _ in range(2):
        is_t_wave = np.zeros(len(found), bool)
        is_soon = np.diff(found) < _T_WAVE * _RATE
        is_t_wave[1:] = is_soon & (height[found[1:]] < 0.5 * height[found[:-1]])
        found = found[~is_t_wave]
    if len(found) < _FEWEST:
        return found
    lower = tops[~is_high & (height[tops] > 0.5 * _HIGH_ENOUGH)]
    usual = _median(np.diff(found).astype(np.float64), 5)
    missed = []
    for i in np.flatnonzero(np.diff(found) > _MISSED * usual):
        start, end = np.searchsorted(lower, [found[i] + 0.3 * _RATE, found[i + 1] - 0.3 * _RATE])
        if start < end:
            missed.append(lower[start:end][np.argmax(height[lower[start:end]])])
    return np.sort(np.concatenate([found, np.array(missed, np.int64)]))


def _tops(x: Values, apart: int) -> Places:
    """Return the highest places, none of which has a higher one closer than this."""
    tops = np.flatnonzero((x[1:-1] >= x[:-2]) & (x[1:-1] > x[2:])) + 1
    is_taken = np.zeros(len(x), bool)
    found = []
    for i in tops[np.argsort(-x[tops], kind="stable")].tolist():
        if not is_taken[i]:
            found.append(i)
            is_taken[max(0, i - apart) : i + apart + 1] = True
    return np.array(sorted(found), np.int64)


def _clearness(height: Values, beats: Places) -> Values:
    """Return at each moment how far beats stand out there, less where they come unevenly.

    It is 0 where there are none, such as after an electrode fell off.
    """
    beside = int(0.15 * _RATE)
    between = np.array(
        [
            height[a + beside : b - beside].max() if b - a > 2 * beside else 1.0
            for a, b in itertools.pairwise(beats)
        ]
    )
    own = np.minimum(height[beats[:-1]], height[beats[1:]])
    apart = np.diff(beats).astype(np.float64)
    uneven = np.abs(np.diff(apart)) / np.maximum(apart[1:], apart[:-1])
    uneven = np.concatenate([uneven[:1], uneven])
    clear = _median(own, _NEAR) / np.maximum(_median(between, _NEAR), 0.02)
    clear /= 1 + 2 * _median(uneven, _NEAR)
    at = np.arange(len(height))
    after = np.clip(np.searchsorted(beats, at), 1, len(beats) - 1)
    away = np.minimum(np.abs(beats[after] - at), np.abs(beats[after - 1] - at))
    return np.interp(at, (beats[1:] + beats[:-1]) / 2, clear) * (away < _NONE * _RATE)


def _is_heart(beats: Places, clear: Values) -> bool:
    """Return whether a channel without a name for it shows beats."""
    a_minute = 60 * _RATE / float(np.median(np.diff(beats)))
    return _SLOWEST < a_minute < _FASTEST and float(np.median(clear)) > _CLEAR


def _go_together(some: Places, best: Places) -> bool:
    """Return whether the beats of two channels come at the same time, unlike those of a pulse."""
    after = np.clip(np.searchsorted(some, best), 1, len(some) - 1)
    off = np.minimum(np.abs(some[after] - best), np.abs(some[after - 1] - best))
    return float(np.median(off)) < 0.04 * _RATE


def _look_at(signal: Signal, near: Values) -> tuple[Values, Values]:
    """Return the peak of each beat in seconds, and how much it is like the others."""
    values, rate = _whole(signal.values), signal.rate
    reach = max(1, int(_QRS * rate))
    middle = np.clip(np.round(near * rate).astype(np.int64), 0, len(values) - 1)
    beat = _around(values, middle, reach, reach)
    beat -= beat[:, [0, -1]].mean(axis=1, keepdims=True)
    usual = np.median(beat, axis=0)
    way = 1 if usual.max() >= -usual.min() else -1
    own, other = (way * beat).max(axis=1), (-way * beat).max(axis=1)
    ways = np.where(other > 2 * own, -way, way)[:, None]
    peak = np.clip(middle + (ways * beat).argmax(axis=1) - reach, 0, len(values) - 1)
    return peak / rate, _likeness(signal, values, peak)


def _around(values: Values, at: Places, before: int, after: int) -> Values:
    """Return the values around some places, one row for each of them."""
    return values[np.clip(at[:, None] + np.arange(-before, after + 1), 0, len(values) - 1)]


def _likeness(signal: Signal, values: Values, peak: Places) -> Values:
    """Return how much each beat is like the others: less for another shape, and when early."""
    x = _filtered(values, signal.rate, 1.0, 35.0)
    at = np.round(peak / signal.rate * _RATE).astype(np.int64)
    beat = _around(x, at, *(int(seconds * _RATE) for seconds in _SHAPE))
    beat -= beat.mean(axis=1, keepdims=True)
    size = np.linalg.norm(beat, axis=1) + 1e-12
    usual = np.median(beat / size[:, None], axis=0)
    usual /= np.linalg.norm(usual) + 1e-12
    alike = np.clip(beat @ usual / size, 0, 1)
    level = np.median(size)
    alike *= np.sqrt(np.minimum(size / level, level / size))
    apart = np.diff(peak).astype(np.float64)
    usual_time = _median(apart, _NEAR)
    spread = np.maximum(_median(np.abs(apart - usual_time), _NEAR), 0.03 * usual_time)
    early = np.concatenate([[0.0], np.clip((usual_time - apart) / spread, 0, None)])
    return alike / (1 + (early / _EARLY) ** 2)
