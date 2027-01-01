"""How loud each pitch is at each moment of a sound, which is what models for sounds hear."""

from functools import cache

import numpy as np


def _pitch(hertz: np.ndarray) -> np.ndarray:
    """Return where frequencies lie on the mel scale of Slaney: even up to 1 kHz, then in ratios."""
    ratios = 15 + 27 * np.log(np.maximum(hertz, 1000) / 1000) / np.log(6.4)
    return np.where(hertz < 1000, hertz * 3 / 200, ratios)


@cache
def _bands(rate: int, window: int, count: int, lowest: float, highest: float) -> np.ndarray:
    """Return how much of each frequency is in each band. They are triangles of the same area."""
    pitches = np.linspace(*_pitch(np.array([lowest, highest])), count + 2)
    edges = np.where(pitches < 15, pitches * 200 / 3, 1000 * 6.4 ** ((pitches - 15) / 27))
    hertz = np.linspace(0, rate / 2, window // 2 + 1)[:, None]
    rising = (hertz - edges[:-2]) / np.diff(edges)[:-1]
    falling = (edges[2:] - hertz) / np.diff(edges)[1:]
    return np.maximum(0, np.minimum(rising, falling)) * 2 / (edges[2:] - edges[:-2])


def loudness(
    samples: np.ndarray,
    rate: int,
    *,
    window: int,
    hop: int,
    bands: int,
    lowest: float = 0,
    highest: float,
) -> np.ndarray:
    """Return the power of a sound in each band at each step, as float64 [steps, bands].

    Args:
        samples: One channel.
        rate: Samples a second.
        window: How many samples are looked at together. The first ones are around the beginning.
        hop: Samples from one step to the next.
        bands: How many bands, from the lowest to the highest frequency.
        lowest: In hertz.
        highest: In hertz.
    """
    padded = np.pad(samples.astype(np.float64), window // 2, mode="reflect")
    frames = np.lib.stride_tricks.sliding_window_view(padded, window)[::hop]
    hann = 0.5 - 0.5 * np.cos(2 * np.pi * np.arange(window) / window)
    power = np.abs(np.fft.rfft(frames * hann)) ** 2
    return power @ _bands(rate, window, bands, lowest, highest)
