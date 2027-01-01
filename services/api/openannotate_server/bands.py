"""Boxes in time and frequency, such as the calls of birds and bats on a spectrogram."""

from collections.abc import Sequence
from typing import Any

import numpy as np
from numpy.typing import NDArray

Matrix = NDArray[np.float64]


def in_frequency(
    left: Sequence[dict[str, Any]],
    right: Sequence[dict[str, Any]],
    a: Matrix,
    b: Matrix,
    in_time: Matrix,
) -> Matrix:
    """Return how much boxes have in common: the area that two of them share over the joined one.

    A stretch without frequencies has those of the other, so only time counts between the two.

    Args:
        left: The payloads of segments.
        right: Those of the other person.
        a: When each segment of left starts and ends, one row for each.
        b: The same for right.
        in_time: How much they have in common in time alone, which is returned without any boxes.
    """
    if not any("low_hz" in data for data in (*left, *right)):
        return in_time
    low_a, high_a = _edges(left)
    low_b, high_b = _edges(right)
    low_a, low_b = _each_with_each(low_a, low_b)
    high_a, high_b = _each_with_each(high_a, high_b)
    time = np.minimum(a[:, None, 1], b[None, :, 1]) - np.maximum(a[:, None, 0], b[None, :, 0])
    height = np.minimum(high_a, high_b) - np.maximum(low_a, low_b)
    shared = np.clip(time, 0, None) * np.clip(height, 0, None)
    area_a = (a[:, 1] - a[:, 0])[:, None] * (high_a - low_a)
    area_b = (b[:, 1] - b[:, 0])[None] * (high_b - low_b)
    return np.where(np.isnan(height), in_time, shared / (area_a + area_b - shared))


def _edges(labels: Sequence[dict[str, Any]]) -> tuple[Matrix, Matrix]:
    rows = [(data.get("low_hz", np.nan), data.get("high_hz", np.nan)) for data in labels]
    low, high = np.array(rows, float).T
    return low, high


def _each_with_each(mine: Matrix, theirs: Matrix) -> tuple[Matrix, Matrix]:
    """Return both as matrices. What one does not say is what the other says."""
    rows, columns = np.broadcast_arrays(mine[:, None], theirs[None])
    return np.where(np.isnan(rows), columns, rows), np.where(np.isnan(columns), rows, columns)
