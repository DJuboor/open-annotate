"""Numbers that say how a time series moves, so that similar curves are close to each other.

They are computed, not learned: no model, no download, and the same result everywhere. Each channel
gets SIZE numbers in seven parts, each with a weight that was found by measuring:

    course      the curve itself as 64 means, which counts less when the curve is finer than that
    rhythm      how much of the movement is in each quarter of an octave, by frequency in hertz
    bursts      the same for how busy it is, such as the pulse in the spikes of an ECG
    forms       how often short forms occur, such as a peak, a slope or a step, at six widths
    values      how the values are spread, apart from their level and range
    changes     how the steps from one sample to the next are spread
    level       where the values lie and how far they range, in the unit of the channel

Frequencies and widths lie on a ring, where very fast and very slow share a place. So series of any
rate fit, and one place means the same in all of them.

Several channels are added up in the same SIZE numbers, each turned in its own direction first, so
that channel three of one series is compared with channel three of another. Two that are turned
differently hardly touch: by about 1 / sqrt(SIZE).
"""

from collections.abc import Iterable
from functools import cache
from itertools import combinations

import numpy as np

MODEL = "computed-1"  # series are read again when it changes
SIZE = 768

_COURSE, _BANDS, _WIDTHS, _QUANTILES = 64, 80, 8, 16
_PER_OCTAVE = 4
_PIECE, _PIECES = 2048, 16  # samples in a piece of a long series, and how many of them
_FEWEST = 3  # samples that a channel needs to count
_LARGEST = 1e100  # what is beyond it, such as infinity, was not measured
_BINS = 9  # samples that a form is compared with
_FORMS = np.array(list(combinations(range(_BINS), 3))[::4])  # which three of them are high
_ABOVE = (-0.5, 0.0, 0.5)
_USUAL = (0.69, 0.5, 0.31)  # how much of noise is above each of those
_WEIGHTS = {
    "course": 0.5,
    "rhythm": 0.9,
    "bursts": 0.9,
    "forms": 0.5,
    "values": 0.7,
    "changes": 1.0,
    "level": 1.0,
}


def _unit(vector: np.ndarray) -> np.ndarray:
    length = np.linalg.norm(vector)
    return vector / length if length > 1e-9 else np.zeros_like(vector)


def _range(values: np.ndarray) -> float:
    """Return the standard deviation, or 0 when it is no more than the rounding of the numbers."""
    spread = float(values.std())
    return spread if spread > 1e-12 * np.abs(values).max() else 0.0


def _even(values: np.ndarray) -> np.ndarray:
    """Return values with mean 0 and spread 1, or zeros when they do not change."""
    spread = _range(values)
    return (values - values.mean()) / spread if spread else np.zeros_like(values)


def _filled(values: np.ndarray) -> np.ndarray:
    """Return the values with straight lines across the gaps, and without what is far outside."""
    there = ~np.isnan(values)
    if not there.all():
        places = np.arange(len(values))
        values = np.interp(places, places[there], values[there])
    low, high = np.quantile(values, (0.005, 0.995))
    return np.clip(values, low - (high - low), high + (high - low)) if high > low else values


def _means(values: np.ndarray, count: int) -> np.ndarray:
    """Return the means of equal stretches, which may begin and end between two samples."""
    sums = np.concatenate([[0.0], np.cumsum(values)])
    edges = np.linspace(0, len(values), count + 1)
    return np.diff(np.interp(edges, np.arange(len(sums)), sums)) / (len(values) / count)


def _spectrum(values: np.ndarray, rate: float) -> np.ndarray:
    """Return the root of the share of each band in the movement. The bands lie on a ring."""
    length = 2 * len(values)
    power = np.abs(np.fft.rfft(_even(values) * np.hanning(len(values)), length)[1:]) ** 2
    hertz = np.arange(1, len(power) + 1) * rate / length
    bands = np.floor(_PER_OCTAVE * np.log2(hertz) + 1e-6).astype(int) % _BANDS
    return np.sqrt(np.bincount(bands, power, _BANDS) / max(power.sum(), 1e-12))


def _forms(values: np.ndarray, rate: float) -> np.ndarray:
    """Return how often each form occurs at each width, compared with noise.

    The forms are those of MiniRocket (Dempster et al., 2021): of nine samples, three are high and
    six are low. Here nothing is learned from other series, so a vector never depends on them.
    """
    found = np.zeros((_WIDTHS, len(_FORMS), len(_ABOVE)))
    finest = int(np.ceil(-np.log2(rate) - 0.5))  # as a power of two of a second
    for octave in range(finest, finest + _WIDTHS - 2):
        apart = max(1, round(rate * 2.0**octave))
        if (_BINS - 1) * apart >= len(values):
            break
        padded = np.pad(values, (_BINS // 2) * apart, mode="edge")
        shifted = np.lib.stride_tricks.sliding_window_view(padded, (_BINS - 1) * apart + 1)
        shifted = shifted[:, ::apart].T
        fits = 3 * shifted[_FORMS].sum(1) - shifted.sum(0)
        spread = fits.std(1, keepdims=True)
        found[octave % _WIDTHS] = np.stack(
            [(fits > a * spread).mean(1) - u for a, u in zip(_ABOVE, _USUAL, strict=True)], 1
        )
    return found.ravel()


def _spread(values: np.ndarray) -> np.ndarray:
    return np.quantile(values, (np.arange(_QUANTILES) + 0.5) / _QUANTILES)


def _level(values: np.ndarray) -> np.ndarray:
    """Return where the values lie, as angles, so that no unit is more important than another."""
    middle = float(np.median(values))
    spread = _range(values) or abs(middle) or 1.0
    range_, place = np.log10(spread), np.arcsinh(middle / spread) / 2
    return np.array([np.cos(range_), np.sin(range_), np.cos(place), np.sin(place)])


def _pieces(values: np.ndarray) -> list[np.ndarray]:
    """Return a short series as it is, and of a long one pieces from the beginning to the end."""
    if len(values) <= 2 * _PIECE:
        return [values]
    count = min(_PIECES, len(values) // _PIECE)
    starts = np.linspace(0, len(values) - _PIECE, count).astype(int)
    return [values[i : i + _PIECE] for i in starts]


def _channel(values: np.ndarray, rate: float) -> np.ndarray:
    values = _filled(values)
    even = _even(values)
    pieces = _pieces(even)
    parts = {
        "course": _means(even, _COURSE) / np.sqrt(_COURSE),
        "rhythm": _unit(np.mean([_spectrum(p, rate) for p in pieces], 0)),
        "bursts": _unit(np.mean([_spectrum(np.abs(np.diff(p)), rate) for p in pieces], 0)),
        "forms": _unit(np.mean([_forms(p, rate) for p in pieces], 0)),
        "values": _unit(_spread(even - np.median(even))),
        "changes": _unit(_spread(_even(np.diff(even)))),
        "level": _level(values) / np.sqrt(2),
    }
    vector = np.concatenate([_WEIGHTS[name] * part for name, part in parts.items()])
    return np.pad(vector, (0, SIZE - len(vector)))


@cache
def _turn(channel: int) -> np.ndarray:
    """Return the rotation of a channel, as factors for its Fourier transform. Lengths stay."""
    angles = np.random.RandomState(channel).uniform(0, 2 * np.pi, SIZE // 2 + 1)
    angles[[0, -1]] = 0  # these two have no angle in the transform of real numbers
    return np.exp(1j * angles * (channel > 0))


def shape(channels: Iterable[tuple[np.ndarray, float]]) -> np.ndarray | None:
    """Return the vector of a series, or None when nothing was measured.

    Args:
        channels: The samples of each channel at even distances, where NaN is no value, and how many
            there are in a second.

    Returns:
        SIZE numbers of length 1. The product of two of them says how similar the series are.
    """
    total = np.zeros(SIZE)
    for channel, (values, rate) in enumerate(channels):
        one = np.array(values, np.float64)
        one[~(np.abs(one) < _LARGEST)] = np.nan
        if np.count_nonzero(~np.isnan(one)) >= _FEWEST:
            turned = np.fft.rfft(_channel(one, rate)) * _turn(channel)
            total += np.fft.irfft(turned, SIZE)
    return _unit(total).astype(np.float32) if total.any() else None
