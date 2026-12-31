"""Finding everything that looks like an example, from what a detector knows about a picture.

The editor does the same with a smaller model in the browser, see search.ts in services/web.
"""

from collections.abc import Sequence
from dataclasses import dataclass

import numpy as np
from numpy.typing import NDArray

Floats = NDArray[np.float64]
Part = tuple[int, int, int, int]  # x0, y0, x1, y1 in pixels

# Chosen on 114 photos, aerial pictures and pictures of cells with one random object as example.
_BY_NAME = 0.3  # how much the name counts, next to how alike two things look
_SHARE, _LEAST, _MOST = 0.9, 0.5, 0.7  # shown first: as good as this share of the best
_VIEW = 800  # pixels that the detector sees of a part, about
_ENOUGH = 28  # of them for a thing to be recognized
_MOST_PARTS = 16
_MOST_FOUND = 300


@dataclass(frozen=True)
class Seen:
    """What the detector said about a part of a picture, for each place it proposes."""

    boxes: Floats  # x0, y0, x1, y1 in pixels of the picture
    names: Floats  # how well the name fits, from 0 to 1
    things: Floats  # how well the name or "object" fits
    looks: Floats  # numbers that describe what is there


def overlaps(a: Floats, b: Floats) -> tuple[Floats, Floats]:
    """Return how much of each pair of boxes is the same, and how much of the smaller is inside."""
    low = np.maximum(a[:, None, :2], b[None, :, :2])
    high = np.minimum(a[:, None, 2:], b[None, :, 2:])
    both = np.prod(np.clip(high - low, 0, None), axis=2)
    size_a, size_b = (np.prod(boxes[:, 2:] - boxes[:, :2], axis=1) for boxes in (a, b))
    either = size_a[:, None] + size_b[None] - both
    return both / np.maximum(either, 1e-9), both / np.maximum(
        np.minimum(size_a[:, None], size_b[None]), 1e-9
    )


def _to_unit(looks: Floats) -> Floats:
    return looks / np.maximum(np.linalg.norm(looks, axis=-1, keepdims=True), 1e-9)


def _distinct(looks: Floats) -> Floats:
    """Return the looks without what all places of the picture have in common."""
    return _to_unit(looks - looks.mean(axis=0))


def likeness(seen: Seen, examples: Floats) -> Floats:
    """Return what the examples look like to the detector."""
    looks = _distinct(seen.looks)
    fits = overlaps(examples, seen.boxes)[0]
    total = np.zeros(looks.shape[1])
    for fit in fits:
        good = fit > 0.6
        if not good.any():
            good = np.arange(len(fit)) == np.argmax(fit + 0.1 * seen.things)
        total += _to_unit((looks * (good * fit * seen.things)[:, None]).sum(axis=0))
    return _to_unit(total)


def scores(seen: Seen, like: Floats) -> Floats:
    """Return for each place how much it is like the examples."""
    alike = np.clip(_distinct(seen.looks) @ like, 0, None)
    return _BY_NAME * seen.names + (1 - _BY_NAME) * alike


def best_of(boxes: Floats, rated: Floats, examples: Floats) -> tuple[list[int], Floats]:
    """Leave the best of those that are about the same thing, without the examples.

    Returns which ones, the best first, and how sure each is: 0.5 is good enough to be shown.
    """
    is_example = (overlaps(boxes, examples)[1] > 0.6).any(axis=1)
    left: list[int] = []
    for i in np.argsort(-rated):
        if is_example[i]:
            continue
        same, inside = overlaps(boxes[[i]], boxes[left])
        if (same > 0.5).any() or (inside > 0.8).any():
            continue
        left.append(int(i))
        if len(left) == _MOST_FOUND:
            break
    if not left:
        return [], np.zeros(0)
    ordered = rated[left]
    first = float(np.clip(_SHARE * ordered[0], _LEAST, _MOST))
    below = 0.5 * ordered / first
    above = 0.5 + 0.5 * (ordered - first) / (1 - first)
    return left, np.where(ordered < first, below, above)


# --- Parts of the picture ----------------------------------------------------------------


def _placed(x: float, y: float, side: float, size: tuple[int, int]) -> Part:
    w, h = (min(all_, int(np.ceil(side))) for all_ in size)
    x0 = round(min(max(x - w / 2, 0), size[0] - w))
    y0 = round(min(max(y - h / 2, 0), size[1] - h))
    return x0, y0, x0 + w, y0 + h


def parts_for(example: Sequence[float], size: tuple[int, int]) -> list[Part]:
    """Return which parts of a picture to look at. The first has the example in its middle.

    That is all of the picture, or parts that overlap when the example would be too small.
    """
    x0, y0, x1, y1 = example
    width, height = size
    thing = np.sqrt((x1 - x0) * (y1 - y0))
    side = max(_VIEW * 0.8, thing * _VIEW / _ENOUGH, np.sqrt(width * height * 1.6 / _MOST_PARTS))
    if max(size) < side * 1.25:
        return [(0, 0, width, height)]
    reach = min(side / 3, max(x1 - x0, y1 - y0) * 1.5)

    def middles(whole: int) -> list[float]:
        if whole <= side:
            return [whole / 2]
        steps = int(np.ceil((whole - side) / (side - reach)))
        return [side / 2 + (whole - side) * i / steps for i in range(steps + 1)]

    first = _placed((x0 + x1) / 2, (y0 + y1) / 2, side, size)
    return [first, *(_placed(x, y, side, size) for y in middles(height) for x in middles(width))]


def wholly_in(boxes: Floats, part: Part, size: tuple[int, int]) -> NDArray[np.bool_]:
    """Return which boxes the edge of a part does not cut off. Another part has those whole."""
    near = (part[2] - part[0]) * 0.004
    left, top = (part[i] == 0 or boxes[:, i] > part[i] + near for i in (0, 1))
    right, bottom = (part[i + 2] == size[i] or boxes[:, i + 2] < part[i + 2] - near for i in (0, 1))
    return np.broadcast_to(left & top & right & bottom, len(boxes))


def close_ups(boxes: Floats, size: tuple[int, int]) -> list[tuple[Part, list[int]]]:
    """Return parts to look at so that small things get fine outlines, and the boxes in each."""
    sides = (boxes[:, 2:] - boxes[:, :2]).max(axis=1)
    if np.median(sides) > 0.08 * max(size):
        return [((0, 0, *size), list(range(len(boxes))))]
    left = dict.fromkeys(range(len(boxes)))
    parts = []
    while left:
        i = next(iter(left))
        x0, y0, x1, y1 = boxes[i]
        part = _placed((x0 + x1) / 2, (y0 + y1) / 2, max(256, sides[i] * 6), size)
        fits = wholly_in(boxes, part, size) & (sides > sides[i] / 2.5)
        inside = [j for j in left if j == i or fits[j]]
        for j in inside:
            del left[j]
        parts.append((part, inside))
    return parts
