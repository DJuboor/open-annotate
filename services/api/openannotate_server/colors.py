"""Colors for classes that come without one. They can be told apart, also with color blindness.

The web app chooses the same ones: services/web/src/pages/schemas/colors.ts says why these. The
tests of both compare them with services/api/tests/files/class_colors.json.
"""

import re
from collections.abc import Iterable
from functools import cache

import numpy as np
from numpy.typing import NDArray

# Normal sight, protanopia and deuteranopia, from Machado, Oliveira and Fernandes (2009).
_SIGHTS = np.array(
    [
        [[1, 0, 0], [0, 1, 0], [0, 0, 1]],
        [
            [0.152286, 1.052583, -0.204868],
            [0.114503, 0.786281, 0.099216],
            [-0.003882, -0.048116, 1.051998],
        ],
        [
            [0.367322, 0.860646, -0.227968],
            [0.280085, 0.672501, 0.047413],
            [-0.01182, 0.04294, 0.968881],
        ],
    ]
)
_TO_CONES = np.array(
    [
        [0.41222147, 0.53633254, 0.05144599],
        [0.2119035, 0.6806995, 0.10739696],
        [0.08830246, 0.28171884, 0.6299787],
    ]
)
_TO_LAB = np.array(
    [
        [0.21045426, 0.79361779, -0.00407205],
        [1.9779985, -2.42859221, 0.45059371],
        [0.02590404, 0.78277177, -0.80867577],
    ]
)
_FIRST = ["#0072B2", "#E69F00", "#009E73", "#D55E00", "#56B4E9", "#CC79A7", "#F0E442"]
_SATURATIONS = (0.55, 0.95)


def _hex(hue: float, saturation: float, light: float) -> str:
    a = saturation * min(light, 1 - light)
    turned = [(n + hue / 30) % 12 for n in (0, 8, 4)]
    parts = [light - a * max(-1, min(k - 3, 9 - k, 1)) for k in turned]
    return "#" + "".join(f"{int(v * 255 + 0.5):02X}" for v in parts)


def _wheel(lights: Iterable[float], step: float) -> list[str]:
    hues = [i * step for i in range(round(360 / step))]
    return [_hex(h, s, light) for light in lights for s in _SATURATIONS for h in hues]


@cache
def _pools() -> list[tuple[list[str], NDArray[np.float64]]]:
    """Return the colors to choose from: a few that differ much, and then many between them."""
    few = [*_FIRST, *_wheel((0.36, 0.48, 0.6, 0.72, 0.82), 15)]
    many = _wheel((0.42, 0.54, 0.66, 0.77), 7.5)
    return [(pool, _seen(pool)) for pool in (few, many)]


def _seen(colors: list[str]) -> NDArray[np.float64]:
    """Return colors in OKLab, once for every kind of sight: (color, sight, 3)."""
    rgb = np.array([list(bytes.fromhex(c[1:])) for c in colors]).reshape(-1, 3) / 255
    linear = np.where(rgb <= 0.04045, rgb / 12.92, ((rgb + 0.055) / 1.055) ** 2.4)
    views = np.clip(np.einsum("sij,cj->csi", _SIGHTS, linear), 0, 1)
    return np.cbrt(views @ _TO_CONES.T) @ _TO_LAB.T


def _distances(pool: NDArray[np.float64], colors: NDArray[np.float64]) -> NDArray[np.float64]:
    """Return how well colors can be told apart. What most people see counts most."""
    apart = np.linalg.norm(pool[:, None] - colors[None], axis=-1)
    return np.minimum(apart[..., 0], 1.8 * apart[..., 1:].min(axis=-1))


def next_colors(used: Iterable[str | None], count: int) -> list[str]:
    """Return colors that differ as much as possible from those in use and from each other."""
    taken = [c.upper() for c in used if c and re.fullmatch("#[0-9a-fA-F]{6}", c)]
    found: list[str] = []
    pools = iter(_pools())
    pool, seen = next(pools)
    nearest = np.full(len(pool), 9.0)
    if taken:
        nearest = _distances(seen, _seen(taken)).min(axis=1)
    while len(found) < count:
        if nearest.max() == 0:  # every color of the pool is in use
            if (another := next(pools, None)) is not None:
                pool, seen = another
                nearest = _distances(seen, _seen([*taken, *found])).min(axis=1)
            else:
                nearest[:] = 9
            continue
        first = np.flatnonzero(nearest[: len(_FIRST)] > 0.1) if pool[0] == _FIRST[0] else []
        best = int(first[0]) if len(first) else int(nearest.argmax())
        found.append(pool[best])
        nearest = np.minimum(nearest, _distances(seen, seen[best : best + 1])[:, 0])
    return found
