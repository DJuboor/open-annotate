"""Finds the places in recordings that look like one that somebody marked.

"Find the rest" in the editor does the same for the recording that is open, in the browser
(services/web/src/editor/series/alike.ts). Both measure alike, and a test holds them together, so
that a place is as much alike on the server as it was in the editor.

At every place the shape is compared after taking out how high it lies and how strong it is, which
is the z-normalized distance that matrix profiles use, computed with the Fourier transform. Being
much weaker or stronger costs a little, because flat noise can have any shape.
"""

from collections.abc import Iterable
from dataclasses import dataclass
from math import ceil, log2, sqrt

import numpy as np
from numpy.typing import NDArray

Values = NDArray[np.float64]
Channel = tuple[str, Values, float]  # its name, its samples, and the milliseconds between them

# In samples. A moment has no length, so the one with which its likes stand out most is taken.
WIDTHS = (48, 72, 96, 144, 216)
_WIDER = 0.01  # what twice the width must win, because a wide one sees the neighbors as well
_SHORTEST = 16  # samples: with fewer, everything looks alike
_LEAST = 0.3  # nothing below is offered
_EMPTY = (45, 80)  # percent between which good matches end
_MISSING = 0.1  # of the samples of a place at most
_LONGEST = 1024  # samples of a pattern. Longer ones are compared with fewer samples
_REDUCED = 8  # samples that become one then, as in the copy for the editor
_COARSEST = 4096  # samples at least that are left of the whole recording
_AT_ONCE = 1 << 17  # samples that are transformed together
# How much of what the pattern shows a recording must have: the weight of its channels of all.
_ENOUGH = 0.5
_FEWEST = 8  # samples of a pattern in a recording with a lower rate


@dataclass(frozen=True)
class _Part:
    """What the pattern looks like on one channel."""

    shape: Values  # around zero
    spread: float
    weight: float  # near 1 for a shape, and near 0 for noise


@dataclass(frozen=True)
class Pattern:
    """What somebody marked, as it is looked for in any recording."""

    parts: dict[str, _Part]  # by the names of their channels
    width: int  # samples
    step: float  # milliseconds from one sample to the next
    level: int  # how many times eight samples became one
    begins: int  # samples from its first one to where the label starts
    apart: int  # samples that two places are away from each other at least
    extra: float  # what its width costs when several are compared

    @property
    def strongest(self) -> str:
        """Return the channel that shows most of it."""
        return max(self.parts, key=lambda name: self.parts[name].weight)


@dataclass(frozen=True)
class Places:
    """Where a recording looks like a pattern, the most alike first."""

    at: NDArray[np.int64]  # the sample where a label starts
    scores: NDArray[np.float32]  # from 0.3 to 1
    step: float  # milliseconds from one sample to the next


def level_for(samples: float, count: int) -> int:
    """Return how many times to reduce a recording, for a pattern of this many samples."""
    level, left = 0, count
    while samples / _REDUCED**level > _LONGEST and left > _COARSEST:
        left = -(-left // _REDUCED)
        level += 1
    return level


def reduced(values: Values, level: int) -> Values:
    """Return the middle between the lowest and the highest of every 8, 64 or more samples."""
    if not level:
        return values
    lows, highs = values, values
    for _ in range(level):
        whole = -(-len(lows) // _REDUCED) * _REDUCED
        rows = [np.pad(v, (0, whole - len(v)), constant_values=np.nan) for v in (lows, highs)]
        lows = np.fmin.reduce(rows[0].reshape(-1, _REDUCED), axis=1)
        highs = np.fmax.reduce(rows[1].reshape(-1, _REDUCED), axis=1)
    return (lows + highs) / 2


def pattern_at(
    channels: dict[str, Values], step: float, level: int, start: int, end: int, width: int
) -> Pattern | None:
    """Return the pattern of a label, or None when nothing happens there or there is no room.

    Args:
        channels: Samples of the channels that count, all taken at the same times, after reducing.
        step: Milliseconds from one of them to the next.
        level: How many times they were reduced.
        start: The first sample of the label.
        end: The sample after it. The same for a moment.
        width: One of WIDTHS for a moment.
    """
    own = end - start
    width = width if own == 0 else max(own, _SHORTEST)
    length = len(next(iter(channels.values())))
    if width > length:
        return None
    middle = start + own / 2
    first = max(0, min(length - width, _rounded(middle - width / 2)))
    parts = {}
    for name, values in channels.items():
        shape = _filled(values)[0][first : first + width]
        mean = shape.mean()
        shape = shape - mean
        energy = float((shape**2).sum())
        spread = sqrt(energy / width)
        if spread < 1e-9 * (1 + abs(mean)):
            continue  # a flat line looks like nothing
        steps = float((np.diff(shape) ** 2).sum())
        parts[name] = _Part(shape, spread, max(0.01, 1 - steps / (2 * energy)))
    if not parts:
        return None
    extra = _WIDER * log2(width / WIDTHS[0]) if own == 0 else 0.0
    return Pattern(parts, width, step, level, start - first, max(1, width >> 1), extra)


def places_in(channels: Iterable[Channel], pattern: Pattern) -> Places | None:
    """Return where a recording looks like a pattern.

    Args:
        channels: They are reduced as often as the pattern, and read one after the other, as a
            recording can be very long. Those that have another rate than the first do not count.
        pattern: What to look for. Where a recording has other rates, it is stretched to them.

    Returns:
        None when the recording lacks the channels that matter, or has too few samples.
    """
    used, step, ratio, width, scores = 0.0, 0.0, 1.0, 0, np.zeros(0)
    for name, samples, own_step in channels:
        part = pattern.parts.get(name)
        if part is None or step not in (0, own_step):
            continue
        if not step:
            step = own_step
            ratio = ratio_to(pattern, step)
            width = _rounded(pattern.width * ratio)
            if width < _FEWEST or width > len(samples):
                return None
            scores = np.zeros(len(samples) - width + 1)
        shape = part.shape
        if ratio != 1:
            shape = np.interp(np.arange(width) / ratio, np.arange(len(shape)), shape)
            shape = shape - shape.mean()
        values, holes = _filled(samples)
        _compare(values, shape, part, scores)
        if holes is not None:
            scores[holes[width:] - holes[:-width] > _MISSING * width] = -np.inf
        used += part.weight
    if not used or used < _ENOUGH * sum(part.weight for part in pattern.parts.values()):
        return None
    similar = (scores / used).astype(np.float32)
    at = _peaks(similar, max(1, _rounded(pattern.apart * ratio)))
    return Places(at + _rounded(pattern.begins * ratio), similar[at], step)


def ratio_to(pattern: Pattern, step: float) -> float:
    """Return how many samples of a recording there are for each of a pattern."""
    ratio = pattern.step / step
    return 1.0 if abs(ratio - 1) < 1e-3 else ratio


def cut(scores: NDArray[np.float32]) -> tuple[int, float]:
    """Return how many of the scores, from high to low, are likely right.

    Good matches end at the score that fewest places have, because what is alike and what is not lie
    on both sides of it. Also returns how empty it is there, compared to what is above.
    """
    percents = np.floor(scores.astype(np.float64) * 100 + 0.5).astype(int).clip(0, 100)
    bins = np.bincount(percents, minlength=101)
    near = np.arange(-7, 8)
    weights = np.minimum(1, (8 - np.abs(near)) / 5)
    around = [
        float(bins[np.minimum(100, score + near)] @ weights)
        for score in range(_EMPTY[0], _EMPTY[1] + 1)
    ]
    least = min(around)
    emptiest = [n for n, count in enumerate(around) if count <= least + 0.5]
    limit = (_EMPTY[0] + emptiest[len(emptiest) >> 1]) / 100
    likely = int((scores.astype(np.float64) >= limit).sum())
    return likely, least / max(1, likely)


def quality(pattern: Pattern, likely: int, empty: float) -> float:
    """Return how well a pattern tells good places from others, to choose between its widths.

    With only itself above the gap, this width says nothing about the others.
    """
    return (-empty if likely > 1 else -1) - pattern.extra


def find_alike(
    channels: dict[str, Values], step: float, level: int, start: int, end: int
) -> tuple[Pattern, Places, int] | None:
    """Return what looks like a label in its own recording, as the editor does.

    Returns:
        The pattern with the width that tells most, the places, and how many of them are likely.
    """
    best: tuple[float, Pattern, Places, int] | None = None
    for width in WIDTHS if start == end else WIDTHS[:1]:
        pattern = pattern_at(channels, step, level, start, end, width)
        places = pattern and places_in([(n, v, step) for n, v in channels.items()], pattern)
        if not pattern or not places:
            continue
        likely, empty = cut(places.scores)
        good = quality(pattern, likely, empty)
        if best is None or good > best[0]:
            best = (good, pattern, places, likely)
    return best and best[1:]


def _rounded(value: float) -> int:
    return int(np.floor(value + 0.5))


def _filled(values: Values) -> tuple[Values, NDArray[np.int64] | None]:
    """Return samples without holes, and how many were missing until each of them.

    What is missing repeats what came before.
    """
    missing = np.isnan(values)
    if not missing.any():
        return values, None
    if missing.all():
        return np.zeros(len(values)), None
    last = np.where(missing, 0, np.arange(len(values)))
    last[: np.argmin(missing)] = np.argmin(missing)
    filled = values[np.maximum.accumulate(last)]
    return filled, np.concatenate([[0], np.cumsum(missing)])


def _compare(values: Values, shape: Values, part: _Part, scores: Values) -> None:
    """Add to the scores how much every place of a channel looks like a shape, times its weight."""
    width, places = len(shape), len(scores)
    size = max(_AT_ONCE, 1 << ceil(log2(width * 6)))
    size = min(size, 1 << ceil(log2(max(places + width, 2))))  # no larger than the recording
    hop = size - width + 1
    against = np.conj(np.fft.rfft(shape, size))
    for start in range(0, places, hop):
        end = min(places, start + hop)
        piece = values[start : end + width - 1]
        piece = piece - piece[0]
        found = np.fft.irfft(np.fft.rfft(piece, size) * against, size)[: end - start]
        one, two = (
            np.concatenate([[0.0], np.cumsum(v, dtype=np.float64)]) for v in (piece, piece**2)
        )
        mean = (one[width:] - one[:-width]) / width
        spread = np.sqrt(np.maximum(0, (two[width:] - two[:-width]) / width - mean**2))
        there = spread > 1e-6 * part.spread
        spread = np.where(there, spread, 1)
        alike = np.minimum(1, found / (width * spread * part.spread))
        ratio = np.minimum(part.spread / spread, spread / part.spread)
        scores[start:end] += np.where(there, part.weight * alike * np.sqrt(ratio), 0)


def _peaks(scores: NDArray[np.float32], apart: int) -> NDArray[np.int64]:
    """Return places that look more alike than all others around them, never closer than this."""
    # The highest of each stretch is found first, so that only few places have to be sorted.
    whole = -(-len(scores) // apart)
    rows = np.pad(scores, (0, whole * apart - len(scores)), constant_values=-np.inf)
    best = rows.reshape(whole, apart).argmax(1) + np.arange(whole) * apart
    wide = np.pad(scores, 1, constant_values=-1)
    some = best[
        (scores[best] >= _LEAST) & (scores[best] >= wide[best]) & (scores[best] >= wide[best + 2])
    ]
    some = some[np.argsort(-scores[some], kind="stable")]
    taken: dict[int, int] = {}
    found = []
    for at in some.tolist():
        stretch = at // apart
        if any(
            abs(at - taken.get(near, -apart - at - 1)) <= apart
            for near in (stretch - 1, stretch + 1)
        ):
            continue
        taken[stretch] = at
        found.append(at)
    return np.array(found, dtype=np.int64)
