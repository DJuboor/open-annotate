"""Curves as numbers: what moves alike is close, whatever the unit, the rate and the gaps."""

import numpy as np
import pytest

from openannotate_server.alike.shape import SIZE, shape

TIME = np.arange(3000) / 100


def wave(hertz: float, start: float = 0) -> np.ndarray:
    return np.sin(2 * np.pi * (hertz * TIME + start))


def far(one: list[np.ndarray], other: list[np.ndarray]) -> float:
    """Return how far two series with a hundred samples a second are from each other."""
    return 1 - float(shape((c, 100) for c in one) @ shape((c, 100) for c in other))


def test_the_same_rhythm_is_closer_than_another_one():
    """Given waves that begin elsewhere, the one with the same rhythm is the closest."""
    assert far([wave(1.2)], [wave(1.2, 0.3)]) < 0.3 * far([wave(1.2)], [wave(5)])


def test_gaps_hardly_move_it():
    """Given a wave of which a second is missing, it stays next to the whole one."""
    holes = wave(1.2)
    holes[500:620] = np.nan
    assert far([wave(1.2)], [holes]) < 0.02


def test_channels_are_compared_with_the_same_channel():
    """Given the same two curves in the other order, the series differ."""
    one, other = wave(1.2), np.sign(wave(7))
    assert far([one, other], [other, one]) > 0.1


@pytest.mark.parametrize("unit", [1e-12, 1, 1e9])
def test_any_unit_is_read(unit: float):
    """Given a wave in a very small or a very large unit, it is no flat line."""
    assert far([wave(1.2) * unit], [np.full(3000, unit)]) > 0.3


@pytest.mark.parametrize("rate", [1e-5, 1, 360, 1e6])
@pytest.mark.parametrize(
    "channels",
    [
        [np.zeros(50)],
        [np.full(50, 0.1)] * 2,
        [np.array([1.0, 2.0, 4.0])],
        [np.array([np.nan, 1.0, np.inf, 2.0, 5.0, np.nan])],
        [np.array([1e300, 1.0, 2.0, 5.0, -1e300])],
        [np.full(60, np.nan), np.arange(60)],
        [*np.random.default_rng(0).normal(size=(64, 5000))],
        [np.arange(20_000) % 2],
    ],
)
def test_whatever_was_measured_has_a_vector(channels: list[np.ndarray], rate: float):
    """Given flat, short, broken or long channels at any rate, the vector has length one."""
    found = shape((c, rate) for c in channels)
    assert found.shape == (SIZE,) and found.dtype == np.float32
    assert np.linalg.norm(found) == pytest.approx(1, abs=1e-5)


def test_nothing_was_measured():
    """Given channels without a value, or no channel, there is no vector."""
    assert shape([(np.full(100, np.nan), 1)] * 3) is None
    assert shape([]) is None
