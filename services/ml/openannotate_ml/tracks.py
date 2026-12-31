"""Turning an object's outline in every frame into a track with few keyframes.

Between keyframes, OpenAnnotate moves boxes and polygons evenly, and polygons only when both have
the same rings with the same number of points; masks stay as they were. So a keyframe is needed
where an even movement would be off by more than about a pixel. For polygons this also means that
the points must stay on the same spots of the object. That is what most of this file does.
"""

from collections.abc import Iterator, Sequence

import cv2
import numpy as np
from numpy.typing import NDArray

from openannotate_ml.shapes import (
    Bitmap,
    Data,
    Ring,
    clean,
    detail_of,
    outlines,
    simplify,
    to_box,
    to_mask,
)

Floats = NDArray[np.float64]
_SAMPLES = 128  # points compared to find how an outline moved to the next frame


class TrackBuilder:
    """Collects an object frame by frame, in either direction, and builds its track."""

    def __init__(self, kind: str) -> None:
        self._kind = kind
        self._seen: dict[int, Data | list[Ring] | None] = {}
        self._pixel = 1.0  # what counts as one, in very large videos

    def add(self, frame: int, bitmap: Bitmap) -> None:
        """Add what the object covers in a frame. An empty bitmap means that it is hidden."""
        self._pixel = detail_of(bitmap.shape)
        bitmap = clean(bitmap)
        if not bitmap.any():
            self._seen[frame] = None
        elif self._kind == "bbox":
            self._seen[frame] = to_box(bitmap)
        elif self._kind == "polygon":
            self._seen[frame] = outlines(bitmap)
        else:
            self._seen[frame] = to_mask(bitmap)

    def build(self) -> Data | None:
        """Return the track, or None when the object was never seen."""
        keyframes: list[Data] = []
        for frames, shapes in self._stretches():
            if shapes:
                keyframes += [
                    {"frame": frames[i], "shape": shape} for i, shape in self._thin(shapes)
                ]
            elif keyframes:
                keyframes.append(
                    {"frame": frames[0], "shape": keyframes[-1]["shape"], "hidden": True}
                )
        return {"keyframes": keyframes, "end_frame": max(self._seen)} if keyframes else None

    def _stretches(self) -> Iterator[tuple[list[int], list]]:
        """Split the frames where the object disappears, comes back, or changes its rings."""
        frames: list[int] = []
        shapes: list = []
        before = None
        for frame in sorted(self._seen):
            shape = self._seen[frame]
            now = len(shape) if isinstance(shape, list) else shape is not None
            if frames and now != before:
                yield frames, shapes
                frames, shapes = [], []
            before = now
            frames.append(frame)
            if shape is not None:
                shapes.append(shape)
        if frames:
            yield frames, shapes

    def _thin(self, shapes: list) -> list[tuple[int, Data]]:
        if self._kind == "mask":
            return [(i, shapes[i]) for i in _changes(shapes)]
        if self._kind == "bbox":
            edges = np.array([[b["x"], b["y"], b["x"] + b["w"], b["y"] + b["h"]] for b in shapes])
            edges = steady(edges, self._pixel)
            keep = keyframes_of(len(shapes), _off_by(edges), 1.5 * self._pixel)
            return [(i, _box(*edges[i].tolist())) for i in keep]
        followed = [
            steady(follow(rings, 1.5 * self._pixel), self._pixel) for rings in _same_rings(shapes)
        ]
        points = np.concatenate(followed, axis=1)
        across = np.concatenate([_across(ring) for ring in followed], axis=1)
        keep = keyframes_of(len(shapes), _off_by(points, across), 1.5 * self._pixel)
        if len(keep) > len(shapes) / 2:
            # It changes all the time, like a dancer. Then every frame gets its own outline, which
            # has fewer points than one that fits all of them.
            return [
                (i, {"rings": [_plain(simplify(ring, 1.5 * self._pixel)) for ring in rings]})
                for i, rings in enumerate(shapes)
            ]
        return [(i, {"rings": [_plain(ring[i]) for ring in followed]}) for i in keep]


def _box(x: float, y: float, right: float, bottom: float) -> Data:
    w, h = max(right - x, 1), max(bottom - y, 1)
    return {"x": round(x, 2), "y": round(y, 2), "w": round(w, 2), "h": round(h, 2)}


def _plain(ring: Ring) -> list[list[float]]:
    return ring.round(2).tolist()


# --- Which frames to keep ----------------------------------------------------------------


def _off_by(values: Floats, across: Floats | None = None):  # noqa: ANN202
    """Return a function that says how far frames are from an even movement between two others.

    Args:
        values: What moves, one row per frame.
        across: For points on an outline, the directions across its two edges. A point that
            slides along a straight edge does not change the shape, so only these count.
    """

    def off_by(first: int, last: int) -> Floats:
        inside = np.arange(first + 1, last)
        share = ((inside - first) / (last - first)).reshape(-1, *[1] * (values.ndim - 1))
        off = values[first] + (values[last] - values[first]) * share - values[inside]
        if across is not None:
            off = np.einsum("fpc,fpec->fpe", off, across[inside])
        return np.abs(off).reshape(len(inside), -1).max(axis=1)

    return off_by


def steady(values: Floats, most: float) -> Floats:
    """Calm positions that tremble by a pixel from frame to frame, given one row per frame.

    Each becomes the average of the frames around it, but never moves by more than a limit.
    """
    calm = np.empty_like(values)
    for i in range(len(values)):
        reach = min(i, len(values) - 1 - i, 3)
        calm[i] = values[i - reach : i + reach + 1].mean(axis=0)
    return np.clip(calm, values - most, values + most)


def keyframes_of(count: int, off_by, tolerance: float) -> list[int]:  # noqa: ANN001
    """Return the frames to keep: add the worst one until every frame is within the tolerance."""
    keep = {0, count - 1}
    spans = [(0, count - 1)]
    while spans:
        first, last = spans.pop()
        if last - first < 2:
            continue
        off = off_by(first, last)
        worst = int(off.argmax())
        if off[worst] > tolerance:
            middle = first + 1 + worst
            keep.add(middle)
            spans += [(first, middle), (middle, last)]
    return sorted(keep)


def _changes(masks: Sequence[Data]) -> list[int]:
    """Return the masks that differ from the one kept before them by more than an outline."""
    keep: list[int] = []
    kept = None
    for i, mask in enumerate(masks):
        bitmap = to_bitmap(mask)
        # What is left after shaving a pixel off every side was at least three pixels thick.
        if kept is None or cv2.erode((bitmap != kept).astype(np.uint8), np.ones((3, 3))).any():
            keep.append(i)
            kept = bitmap
    return keep


def to_bitmap(mask: Data) -> Bitmap:
    """Decode a mask that shapes.to_mask encoded."""
    runs: list[int] = []
    number = place = 0
    for letter in mask["counts"].encode("ascii"):
        digit = letter - 48
        number |= (digit & 0x1F) << (5 * place)
        place += 1
        if not digit & 0x20:
            if digit & 0x10:
                number -= 1 << (5 * place)
            runs.append(number + (runs[-2] if len(runs) > 2 else 0))
            number = place = 0
    values = np.arange(len(runs)) % 2 == 1
    height, width = mask["size"]
    return np.repeat(values, runs).reshape((height, width), order="F")


# --- Points that stay on the same spot of an outline -------------------------------------


def _same_rings(shapes: Sequence[list[Ring]]) -> list[list[Ring]]:
    """Return the history of each ring, given the rings of every frame in any order."""
    histories = [[ring] for ring in shapes[0]]
    for rings in shapes[1:]:
        left = list(rings)
        for history in histories:
            center = history[-1].mean(axis=0)
            near = min(
                range(len(left)), key=lambda i: float(np.hypot(*(left[i].mean(axis=0) - center)))
            )
            history.append(left.pop(near))
    return histories


def follow(rings: Sequence[Ring], tolerance: float) -> Floats:
    """Describe an outline in every frame by the same few points: [frame, point, x or y].

    Each spot of the object's outline has a name, which is where it was along the outline in the
    first frame, from 0 to 1. Every frame knows where along its own outline each spot is. The
    spots to keep are corners, added until every frame is described within the tolerance.
    """
    outlines_ = [_Outline(rings[0], tolerance)]
    for ring in rings[1:]:
        outlines_.append(_Outline(ring, tolerance, outlines_[-1]))
    spots = outlines_[0].corner_spots
    if len(spots) < 3:
        spots = np.union1d(spots, np.arange(4) / 4)
    for outline in outlines_:
        for _ in range(8):  # each round at least halves what is missing
            missing = outline.missing(spots, tolerance)
            if not len(missing):
                break
            spots = np.union1d(spots, missing)
    return np.stack([outline.at(spots) for outline in outlines_])


class _Outline:
    """A ring, and which spot of the object is where along it.

    The corners pin it down: a corner is the same spot as the corner that was closest to it in the
    frame before. Between corners, spots are spread evenly.
    """

    def __init__(self, ring: Ring, tolerance: float, before: "_Outline | None" = None) -> None:
        self._points = np.vstack([ring, ring[:1]])
        lengths = np.hypot(*np.diff(self._points, axis=0).T)
        self._length = float(lengths.sum())
        self._places = np.concatenate([[0], np.cumsum(lengths)]) / self._length
        self._corners = self._places_of(_sharp_corners(ring, tolerance))
        self.corner_spots = self._corners
        if before is not None:
            self._match(before, 4 * tolerance)

    def _match(self, before: "_Outline", reach: float) -> None:
        """Name the corners after those of the frame before, up to reach pixels away."""
        shift = before._shift_to(self)
        expected = (before._corners + shift) % 1
        if not len(expected) or not len(self._corners):
            self._corners, self.corner_spots = expected, before.corner_spots
            return
        # Without a partner, a corner gets the name of the spot that was there before.
        spots = before._spot_at((self._corners - shift) % 1)
        distance = np.abs(_around(self._corners[:, None] - expected))
        nearest = distance.argmin(axis=1)
        mutual = distance.argmin(axis=0)[nearest] == np.arange(len(nearest))
        near = distance.min(axis=1) * self._length < max(reach, 0.03 * self._length)
        spots = np.where(mutual & near, before.corner_spots[nearest], spots)
        # Names must go around in the same order as the corners.
        ahead = _around(np.roll(spots, -1) - spots) > 0
        if ahead.any():
            self._corners, spots = self._corners[ahead], spots[ahead]
        self.corner_spots = spots

    def at(self, spots: Floats) -> Floats:
        """Return the points of some spots."""
        offset = _around(self._corners - self.corner_spots)
        order = np.argsort(self.corner_spots)
        offsets = np.interp(spots, self.corner_spots[order], offset[order], period=1)
        return self._point_at((spots + offsets) % 1)

    def _spot_at(self, places: Floats) -> Floats:
        offset = _around(self.corner_spots - self._corners)
        order = np.argsort(self._corners)
        return (places + np.interp(places, self._corners[order], offset[order], period=1)) % 1

    def _point_at(self, places: Floats) -> Floats:
        return np.stack([np.interp(places, self._places, axis) for axis in self._points.T], axis=1)

    def _places_of(self, points: Ring) -> Floats:
        """Return how far along the ring some of its points are, in order."""
        distance = np.abs(self._points[None, :-1] - points[:, None]).sum(axis=2)
        return np.unique(self._places[distance.argmin(axis=1)])

    def missing(self, spots: Floats, tolerance: float) -> Floats:
        """Return the spots that are furthest from the shape that some spots describe, if any."""
        corners = self.at(spots)
        inner = self._spot_at(self._places[:-1])
        after = np.searchsorted(spots, inner, side="right") % len(spots)
        a, b = corners[after - 1], corners[after]
        edge = b - a
        length = np.maximum((edge**2).sum(axis=1), 1e-12)
        share = np.clip(((self._points[:-1] - a) * edge).sum(axis=1) / length, 0, 1)
        off = np.hypot(*(a + edge * share[:, None] - self._points[:-1]).T)
        far = np.flatnonzero(off > tolerance)
        if not len(far):
            return np.empty(0)
        order = far[np.lexsort((-off[far], after[far]))]  # by edge, the worst of each first
        first = np.unique(after[order], return_index=True)[1]
        return inner[order[first]]

    def _shift_to(self, other: "_Outline") -> float:
        """Return how much further along another outline the same spots are, on the whole."""
        places = np.arange(_SAMPLES) / _SAMPLES
        mine, its = self._point_at(places), other._point_at(places)
        mine, its = mine - mine.mean(axis=0), its - its.mean(axis=0)
        # The shift with the smallest distance is the one with the largest product.
        shifts = (np.arange(_SAMPLES)[:, None] + np.arange(_SAMPLES)) % _SAMPLES
        products = np.einsum("pc,spc->s", mine, its[shifts])
        best = int(products.argmax())
        left, middle, right = products[best - 1], products[best], products[(best + 1) % _SAMPLES]
        bend = left - 2 * middle + right  # a parabola through three samples, for the part between
        between = 0.5 * (left - right) / bend if bend else 0.0
        return ((best + between) / _SAMPLES) % 1


def _around(difference: Floats) -> Floats:
    """Return a difference between places on a ring the short way around, from -0.5 to 0.5."""
    return (difference + 0.5) % 1 - 0.5


def _sharp_corners(ring: Ring, tolerance: float) -> Ring:
    """Return the points where an outline turns by more than 25 degrees."""
    points = simplify(ring, 1.5 * tolerance)
    ahead = np.roll(points, -1, axis=0) - points
    behind = np.roll(ahead, 1, axis=0)
    cross = behind[:, 0] * ahead[:, 1] - behind[:, 1] * ahead[:, 0]
    turn = np.abs(np.degrees(np.arctan2(cross, (ahead * behind).sum(axis=1))))
    return points[turn > 25]


def _across(ring: Floats) -> Floats:
    """Return, per frame and point, the unit vectors across the edges before and after it."""
    edges = np.roll(ring, -1, axis=1) - ring
    normals = np.stack([-edges[..., 1], edges[..., 0]], axis=-1)
    normals /= np.maximum(np.linalg.norm(normals, axis=-1, keepdims=True), 1e-9)
    return np.stack([np.roll(normals, 1, axis=1), normals], axis=2)
