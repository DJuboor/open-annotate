"""How much two objects have in common, from 0 to 1, for every kind of label.

Every measure compares all objects of one list with all objects of another and returns a matrix.
Agreement between people and the evaluation of models are both built on these matrices.

    boxes, polygons, masks   intersection over union (IoU), in any mix
    keypoints                object keypoint similarity (OKS) over the points either side placed
    polylines                1 at no distance, 0 at a mean distance of a tenth of the length
    spans, segments          shared length over total length. Of boxes in time and frequency it is
                             the shared area over the joined one, see bands.py
    moments                  the same up to 150 ms apart, which is how far two marks of one beat of
                             the heart may be in the standard for testing (EC57); nothing beyond
    tables                   the mean of how alike their rows, columns and cells are, and what
                             these say, see table_similarity.py. 0 for tables in other places: where
                             they share less than half of the smaller one
    cuboids                  3D IoU of upright boxes: yaw counts, roll and pitch are ignored. Where
                             the front is does not change it, see heading_between
    tracks, scans            shared area over all frames or slices, over the joined area of all of
                             them. Cuboids, skeletons and lines: the mean over the frames in which
                             either side shows the object
"""

import math
from collections.abc import Sequence
from dataclasses import dataclass
from functools import cached_property
from itertools import combinations
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from openannotate_server.bands import in_frequency
from openannotate_server.checks import is_empty, value_problem
from openannotate_server.geometry import (
    Bounds,
    Data,
    Runs,
    bounds_of,
    corners,
    covered_by,
    rasterize,
    runs_in,
    runs_of,
    shape_at,
    to_region,
)
from openannotate_server.labels import Attribute, Question
from openannotate_server.table_similarity import compare_tables
from openannotate_server.wording import edits, spoken, words_of

Matrix = NDArray[np.float64]

# Shapes of one family can be compared with each other.
FAMILIES = {
    "bbox": "region",
    "polygon": "region",
    "mask": "region",
    "keypoints": "keypoints",
    "polyline": "polyline",
    "cuboid": "cuboid",
    "table": "table",
    "span": "range",
    "segment": "range",
}
# How far, relative to the size of the object, a keypoint may be off. COCO measured 0.05 to 0.21
# for the joints of people; one value in between serves skeletons nobody has measured.
_KEYPOINT_TOLERANCE = 0.14
_SMALLEST_OBJECT = 32.0**2  # square pixels; without it a skeleton with one point has no size
_POLYLINE_TOLERANCE = 0.1
_POLYLINE_SAMPLES = 33
# Fronts of cuboids that differ by more degrees than this are at opposite ends of the object.
TURNED = 90
MOMENTS_APART = 150  # milliseconds
# Tracks that together have more frames than this are compared at some of them: at this many that
# are spread evenly, and at no fewer than _OWN_FRAMES of each track.
_ALL_FRAMES = 30_000
_FRAMES = 100
_OWN_FRAMES = 20
# Tracks are in the same place in a frame when they share this much there, as for IDF1.
TOGETHER = 0.5


class Shape:
    """One shape, which remembers what is expensive to derive from it."""

    def __init__(self, kind: str, data: Data) -> None:
        self.kind, self.data = kind, data
        self.family = FAMILIES[kind]
        if kind == "segment" and data["start_ms"] == data["end_ms"]:
            self.family = "moment"
        # What it lies on: a page of a document or a part of a chat.
        self.place = data.get("target") if kind == "span" else data.get("page")
        self._runs: dict[tuple[int, int], Runs] = {}

    @cached_property
    def is_upright_box(self) -> bool:
        """Return whether four numbers say everything about this shape."""
        return self.kind == "bbox" and not self.data.get("r")

    @cached_property
    def bounds(self) -> Bounds:
        """Return the smallest upright box around the shape."""
        if self.kind != "mask":
            return bounds_of(self.kind, self.data)
        starts, ends = self.runs_on(self.data["size"])
        if not starts.size:
            return 0, 0, 0, 0
        height = self.data["size"][0]
        left, right = int(starts[0]) // height, (int(ends[-1]) - 1) // height + 1
        if (starts // height != (ends - 1) // height).any():
            return left, 0, right, height  # a run that continues in the next column
        return left, int((starts % height).min()), right, int(((ends - 1) % height).max()) + 1

    @cached_property
    def region(self) -> shapely.Geometry:
        """Return the shape as a region of the plane."""
        return to_region(self.kind, self.data)

    @cached_property
    def area(self) -> float:
        """Return how much of the plane it covers."""
        if self.kind == "bbox":
            return self.data["w"] * self.data["h"]
        if self.kind == "polygon":
            return self.region.area
        starts, ends = self.runs_on(self.data["size"])
        return float((ends - starts).sum())

    def runs_on(self, size: Sequence[int]) -> Runs:
        """Return the pixels covered on an image of (height, width), counted down the columns."""
        key = (size[0], size[1])
        if key not in self._runs:
            self._runs[key] = self._find_runs(*key)
        return self._runs[key]

    def _find_runs(self, height: int, width: int) -> Runs:
        if self.kind == "mask" and tuple(self.data["size"]) == (height, width):
            edges = np.cumsum(runs_of(self.data["counts"]))
            starts, ends = edges[:-1:2], edges[1::2]
            return starts[ends > starts], ends[ends > starts]
        if self.kind == "mask":
            return runs_in(rasterize("mask", self.data, (height, width)), height, 0, 0)
        # Drawing only the part of the image around the shape keeps large images fast.
        x0, y0, x1, y1 = self.bounds
        left, top = max(math.floor(x0), 0), max(math.floor(y0), 0)
        right, bottom = min(math.ceil(x1), width), min(math.ceil(y1), height)
        if right <= left or bottom <= top:
            return np.zeros(0, np.int64), np.zeros(0, np.int64)
        rings = [corners(self.data)] if self.kind == "bbox" else self.data["rings"]
        moved = {"rings": [[(x - left, y - top) for x, y in ring] for ring in rings]}
        window = rasterize("polygon", moved, (bottom - top, right - left))
        return runs_in(window, height, left, top)

    @cached_property
    def range(self) -> tuple[int, int]:
        """Return the start and end of a span or segment."""
        if self.kind == "span":
            return self.data["start"], self.data["end"]
        return self.data["start_ms"], self.data["end_ms"]

    @cached_property
    def footprint(self) -> shapely.Geometry:
        """Return a cuboid seen from above."""
        (x, y, _), (w, h, _) = self.data["center"], self.data["size"]
        yaw = (self.data.get("rotation") or (0, 0, 0))[2]
        return shapely.Polygon(corners({"x": x - w / 2, "y": y - h / 2, "w": w, "h": h, "r": yaw}))

    @cached_property
    def samples(self) -> NDArray[Any]:
        """Return points spread evenly along a path."""
        along = np.linspace(0, 1, _POLYLINE_SAMPLES)
        return shapely.line_interpolate_point(self.region, along, normalized=True)


class TrackShape:
    """An object followed through a video."""

    def __init__(self, kind: str, data: Data) -> None:
        self.kind, self.data = kind, data
        self.family = f"track of {FAMILIES[kind]}"
        self.first = data["keyframes"][0]["frame"]
        end = data.get("end_frame")
        self.last = data["keyframes"][-1]["frame"] if end is None else end
        self._shown: dict[int, tuple[Shape, dict[str, Any]] | None] = {}

    def at(self, frame: int) -> tuple[Shape, dict[str, Any]] | None:
        """Return the shape and attributes at a frame, or None while it is not visible."""
        if frame not in self._shown:
            found = shape_at(self.data, frame)
            self._shown[frame] = (Shape(self.kind, found[0]), found[1]) if found else None
        return self._shown[frame]

    @cached_property
    def _drawn(self) -> tuple[Runs, NDArray[np.int64]]:
        """Return the runs of every mask that was drawn, and where those of each one begin."""
        runs, mask = covered_by([k["shape"] for k in self.data["keyframes"]])
        return runs, np.searchsorted(mask, np.arange(len(self.data["keyframes"]) + 1))

    def runs_over(self, frames: NDArray[np.int64]) -> tuple[Runs, NDArray[np.int64], Any]:
        """Return the pixels of masks over several frames, which lie one behind the other.

        With them come the place in frames that each run belongs to, and where it is visible.
        """
        keyframes = self.data["keyframes"]
        height, width = keyframes[0]["shape"]["size"]
        begins = np.array([k["frame"] for k in keyframes])
        hidden = np.array([bool(k.get("hidden")) for k in keyframes])
        drawn = np.searchsorted(begins, frames, side="right") - 1
        is_shown = (drawn >= 0) & (frames <= self.last) & ~hidden[drawn]
        if self.data.get("end_frame") is None:  # the last one stays
            is_shown = (drawn >= 0) & ~hidden[drawn]
        (starts, ends), first = self._drawn
        drawn, place = drawn[is_shown], np.flatnonzero(is_shown)
        count = first[drawn + 1] - first[drawn]
        which = np.repeat(place, count)
        run = np.arange(which.size) + np.repeat(first[drawn] - (np.cumsum(count) - count), count)
        offset = which * height * width
        return (starts[run] + offset, ends[run] + offset), which, is_shown


def heading_between(
    a: Shape | TrackShape, b: Shape | TrackShape, frames: Sequence[int]
) -> float | None:
    """Return by how many degrees the fronts of two cuboids differ, from 0 to 180.

    For tracks it is the mean over the frames in which both are there; None when there is none.
    """

    def heading(shape: Shape) -> float:
        return (shape.data.get("rotation") or (0, 0, 0))[2]

    if isinstance(a, TrackShape) or isinstance(b, TrackShape):
        assert isinstance(a, TrackShape) and isinstance(b, TrackShape)
        both = [(x[0], y[0]) for f in frames if (x := a.at(f)) and (y := b.at(f))]
    else:
        both = [(a, b)]
    apart = [abs((heading(x) - heading(y) + 180) % 360 - 180) for x, y in both]
    return sum(apart) / len(apart) if apart else None


def shape_of(kind: str, data: Data) -> Shape | TrackShape:
    """Return a payload as something that can be compared."""
    return TrackShape(kind, data) if "keyframes" in data else Shape(kind, data)


def frames_of(shapes: Sequence[Shape | TrackShape]) -> list[int]:
    """Return the frames at which tracks are compared: all of them, or some for long videos.

    With the frames just before and after a track, each of its own stands for as many as it should.
    """
    tracks = [s for s in shapes if isinstance(s, TrackShape)]
    if not tracks:
        return []
    first, last = min(t.first for t in tracks), max(t.last for t in tracks)
    if sum(t.last - t.first + 1 for t in tracks) <= _ALL_FRAMES:
        return sorted({f for t in tracks for f in range(max(t.first - 1, 0), t.last + 2)})
    chosen = _spread(first, last, _FRAMES)
    for first, last in {(t.first, t.last) for t in tracks}:
        chosen = np.union1d(chosen, [max(first - 1, 0), first, last, last + 1])
        own = np.searchsorted(chosen, [first, last + 1])
        if own[1] - own[0] < min(_OWN_FRAMES, last - first + 1):
            chosen = np.union1d(chosen, _spread(first, last, _OWN_FRAMES))
    return chosen.tolist()


def _spread(first: int, last: int, count: int) -> NDArray[np.int64]:
    """Return frames that are evenly spread, or all when there are no more."""
    count = min(last - first + 1, count)
    return np.unique(np.linspace(first, last, count).round().astype(np.int64))


def _stands_for(frames: Sequence[int]) -> Matrix:
    """Return for how many frames each one counts: those that are nearer to it than to others."""
    at = np.array(frames, float)
    middle = (at[1:] + at[:-1]) / 2
    return np.diff(np.concatenate([[at[0] - 0.5], middle, [at[-1] + 0.5]]))


# --- Matrices ----------------------------------------------------------------------------


def similarity(
    left: Sequence[Shape | TrackShape], right: Sequence[Shape | TrackShape], frames: Sequence[int]
) -> Matrix:
    """Return how similar every object on the left is to every object on the right.

    Args:
        left: Objects of one family.
        right: Objects of the same family.
        frames: Where to compare tracks, from frames_of.
    """
    if not left or not right:
        return np.zeros((len(left), len(right)))
    if isinstance(left[0], TrackShape):
        return over_time(left, right, frames).score  # type: ignore[arg-type]
    found = _MEASURES[left[0].family](left, right)
    places = {s.place for s in (*left, *right)}
    if len(places) > 1:
        code = {place: i for i, place in enumerate(places)}
        on_left = np.array([code[s.place] for s in left])  # type: ignore[union-attr]
        on_right = np.array([code[s.place] for s in right])  # type: ignore[union-attr]
        found[on_left[:, None] != on_right[None]] = 0
    return found


def _tables(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    found = np.zeros((len(left), len(right)))
    for i, a in enumerate(left):
        for j, b in enumerate(right):
            smaller = min(a.region.area, b.region.area)
            if a.place == b.place and a.region.intersection(b.region).area * 2 >= smaller:
                structure, text = compare_tables(a.data, b.data)
                found[i, j] = structure if text is None else (structure + text) / 2
    return found


def _regions(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    shared, joined = _areas(left, right)
    return np.divide(shared, joined, out=np.zeros_like(shared), where=joined > 0)


def _areas(left: Sequence[Shape], right: Sequence[Shape]) -> tuple[Matrix, Matrix]:
    """Return the area that every two regions share, and the area that they cover together."""
    a, b = np.array([s.bounds for s in left], float), np.array([s.bounds for s in right], float)
    sides = np.minimum(a[:, None, 2:], b[None, :, 2:]) - np.maximum(a[:, None, :2], b[None, :, :2])
    sides = np.clip(sides, 0, None)
    shared = sides[..., 0] * sides[..., 1]
    own = np.array([s.area for s in left])[:, None], np.array([s.area for s in right])[None]
    upright_a = np.array([s.is_upright_box for s in left])
    upright_b = np.array([s.is_upright_box for s in right])
    if upright_a.all() and upright_b.all():
        return shared, own[0] + own[1] - shared
    # Whatever is not an upright box is compared exactly, where the boxes around it touch.
    rows, columns = np.nonzero((shared > 0) & ~(upright_a[:, None] & upright_b[None]))
    drawn_a = np.array([s.kind == "mask" for s in left])[rows]
    drawn = drawn_a | np.array([s.kind == "mask" for s in right])[columns]
    plain, others = (rows[~drawn], columns[~drawn]), (rows[drawn], columns[drawn])
    if plain[0].size:
        regions_a = np.array([left[i].region for i in plain[0]], object)
        regions_b = np.array([right[j].region for j in plain[1]], object)
        shared[plain] = shapely.area(shapely.intersection(regions_a, regions_b))
    joined = own[0] + own[1] - shared
    for i, j in zip(*others, strict=True):
        shared[i, j], joined[i, j] = _pixels(left[i], right[j])
    return shared, joined


def _pixels(a: Shape, b: Shape) -> tuple[float, float]:
    """Return how many pixels two shapes share, and how many they cover together."""
    size = (a if a.kind == "mask" else b).data["size"]
    of_a, of_b = a.runs_on(size), b.runs_on(size)
    shared = float(_shared_by_run(of_a, of_b).sum())
    return shared, float((of_a[1] - of_a[0]).sum() + (of_b[1] - of_b[0]).sum()) - shared


def _shared_by_run(a: Runs, b: Runs) -> Matrix:
    """Return how many pixels of each run of a are in b."""
    (starts_a, ends_a), (starts_b, ends_b) = a, b
    if not starts_a.size or not starts_b.size:
        return np.zeros(starts_a.size)
    # How many pixels of b come before each pixel is a line that rises only inside its runs.
    lengths = ends_b - starts_b
    before = np.cumsum(lengths) - lengths
    at = np.stack([starts_b, ends_b], 1).ravel()
    covered = np.stack([before, before + lengths], 1).ravel()
    return np.interp(ends_a, at, covered) - np.interp(starts_a, at, covered)


def _keypoints(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    names = sorted({name for s in (*left, *right) for name in s.data["points"]})
    a, b = _points(left, names), _points(right, names)
    has_a, has_b = ~np.isnan(a[..., 0]), ~np.isnan(b[..., 0])
    area = (_extent(a)[:, None] + _extent(b)[None]) / 2
    squares = ((a[:, None] - b[None]) ** 2).sum(-1)
    near = np.exp(-squares / (2 * area[..., None] * _KEYPOINT_TOLERANCE**2))
    either = (has_a[:, None] | has_b[None]).sum(-1)
    return np.nan_to_num(near).sum(-1) / either


def _points(shapes: Sequence[Shape], names: Sequence[str]) -> Matrix:
    missing = (np.nan, np.nan, 0)
    rows = [[s.data["points"].get(n, missing)[:2] for n in names] for s in shapes]
    return np.array(rows, float)


def _extent(points: Matrix) -> Matrix:
    """Return the area of the box around each skeleton."""
    sides = np.nanmax(points, 1) - np.nanmin(points, 1)
    return np.maximum(sides[:, 0] * sides[:, 1], _SMALLEST_OBJECT)


def _polylines(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    a, b = np.array([s.bounds for s in left], float), np.array([s.bounds for s in right], float)
    length_a = np.array([shapely.length(s.region) for s in left])
    length_b = np.array([shapely.length(s.region) for s in right])
    allowed = np.maximum((length_a[:, None] + length_b[None]) / 2 * _POLYLINE_TOLERANCE, 1)
    gap = np.maximum(a[:, None, :2] - b[None, :, 2:], b[None, :, :2] - a[:, None, 2:]).max(-1)
    found = np.zeros(gap.shape)
    for i, j in zip(*np.nonzero(gap < allowed), strict=True):
        there = shapely.distance(left[i].samples, right[j].region).mean()
        back = shapely.distance(right[j].samples, left[i].region).mean()
        found[i, j] = max(1 - (there + back) / 2 / allowed[i, j], 0)
    return found


def _ranges(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    a, b = np.array([s.range for s in left], float), np.array([s.range for s in right], float)
    shared = np.minimum(a[:, None, 1], b[None, :, 1]) - np.maximum(a[:, None, 0], b[None, :, 0])
    shared = np.clip(shared, 0, None)
    total = (a[:, 1] - a[:, 0])[:, None] + (b[:, 1] - b[:, 0])[None] - shared
    found = in_frequency([s.data for s in left], [s.data for s in right], a, b, shared / total)
    return _where_heard(left, right, found)


def _moments(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    a, b = np.array([s.range[0] for s in left], float), np.array([s.range[0] for s in right], float)
    apart = np.abs(a[:, None] - b[None])
    # They are the same. A billionth less for each millisecond only has the nearest matched first.
    return _where_heard(left, right, np.where(apart <= MOMENTS_APART, 1 - apart * 1e-9, 0))


def _where_heard(left: Sequence[Shape], right: Sequence[Shape], found: Matrix) -> Matrix:
    """Leave out labels of a time series that are about different channels."""
    if any(s.data.get("channels") for s in (*left, *right)):
        found[~_on_one_channel(left, right)] = 0
    return found


def _on_one_channel(left: Sequence[Shape], right: Sequence[Shape]) -> NDArray[np.bool_]:
    """Return which labels of a time series are about a channel that both name, or about all."""
    of_left, of_right = [
        [set(s.data.get("channels") or ()) for s in side] for side in (left, right)
    ]
    return np.array([[not a or not b or not a.isdisjoint(b) for b in of_right] for a in of_left])


def _cuboids(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    a = np.array([[*s.data["center"], *s.data["size"]] for s in left], float)
    b = np.array([[*s.data["center"], *s.data["size"]] for s in right], float)
    low = np.maximum((a[:, 2] - a[:, 5] / 2)[:, None], (b[:, 2] - b[:, 5] / 2)[None])
    high = np.minimum((a[:, 2] + a[:, 5] / 2)[:, None], (b[:, 2] + b[:, 5] / 2)[None])
    seen_a = np.array([s.footprint for s in left], object)
    seen_b = np.array([s.footprint for s in right], object)
    shared = np.zeros(low.shape)
    rows, columns = np.nonzero((high > low) & shapely.intersects(seen_a[:, None], seen_b[None]))
    ground = shapely.area(shapely.intersection(seen_a[rows], seen_b[columns]))
    shared[rows, columns] = ground * (high - low)[rows, columns]
    volume_a, volume_b = a[:, 3:].prod(1), b[:, 3:].prod(1)
    return shared / (volume_a[:, None] + volume_b[None] - shared)


@dataclass
class OverTime:
    """How tracks compare over the frames of a video, or outlines over the slices of a scan."""

    score: Matrix  # how similar every two are
    together: Matrix  # in how many frames every two are in the same place
    shown: tuple[Matrix, Matrix]  # in how many frames each of them is visible
    shared: Matrix  # the area that every two share, added up over the frames; only for regions
    areas: tuple[Matrix, Matrix]  # the area of each, added up in the same way


def over_time(
    left: Sequence[TrackShape], right: Sequence[TrackShape], frames: Sequence[int]
) -> OverTime:
    """Compare every track on the left with every track on the right."""
    sizes = {
        tuple(k["shape"].get("size", ())) if t.kind == "mask" else None
        for t in (*left, *right)
        for k in t.data["keyframes"]
    }
    if len(sizes) == 1 and None not in sizes:
        return _masks_over_time(left, right, frames)
    shape = len(left), len(right)
    total, both, together = np.zeros(shape), np.zeros(shape), np.zeros(shape)
    shared, joined = np.zeros(shape), np.zeros(shape)
    shown = np.zeros(shape[0]), np.zeros(shape[1])
    areas = np.zeros(shape[0]), np.zeros(shape[1])
    is_region = (*left, *right)[0].family == "track of region"
    for frame, count in zip(frames, _stands_for(frames), strict=True):
        shown_a = {i: found[0] for i, t in enumerate(left) if (found := t.at(frame))}
        shown_b = {j: found[0] for j, t in enumerate(right) if (found := t.at(frame))}
        rows, columns = list(shown_a), list(shown_b)
        shown[0][rows] += count
        shown[1][columns] += count
        if is_region:
            areas[0][rows] += [count * s.area for s in shown_a.values()]
            areas[1][columns] += [count * s.area for s in shown_b.values()]
        if not rows or not columns:
            continue
        here, there, where = list(shown_a.values()), list(shown_b.values()), np.ix_(rows, columns)
        both[where] += count
        if is_region:
            common, either = _areas(here, there)
            shared[where] += count * common
            own = np.array([s.area for s in here])[:, None] + np.array([s.area for s in there])
            joined[where] += count * (either - own)
            alike = np.divide(common, either, out=np.zeros_like(common), where=either > 0)
        else:
            alike = similarity(here, there, ())
            total[where] += count * alike
        together[where] += count * (alike >= TOGETHER)
    if is_region:
        joined += areas[0][:, None] + areas[1][None]
    else:
        joined = shown[0][:, None] + shown[1][None] - both
    score = shared if is_region else total
    score = np.divide(score, joined, out=np.zeros(shape), where=joined > 0)
    return OverTime(score, together, shown, shared, areas)


def _masks_over_time(
    left: Sequence[TrackShape], right: Sequence[TrackShape], frames: Sequence[int]
) -> OverTime:
    """Compare masks over many slices at once, as if these were one picture."""
    at, counts = np.array(frames, np.int64), _stands_for(frames)
    sides = [[t.runs_over(at) for t in side] for side in (left, right)]
    pixels = [
        np.array([np.bincount(which, runs[1] - runs[0], at.size) for runs, which, _ in side])
        for side in sides
    ]
    shape = len(left), len(right)
    shared, together = np.zeros(shape), np.zeros(shape)
    for i, (runs, which, _) in enumerate(sides[0]):
        for j, (others, _, _) in enumerate(sides[1]):
            common = np.bincount(which, _shared_by_run(runs, others), at.size)
            shared[i, j] = common @ counts
            either = pixels[0][i] + pixels[1][j] - common
            together[i, j] = counts[(common > 0) & (common >= TOGETHER * either)].sum()
    areas, shown = (
        [(np.reshape(each, (-1, at.size)) * counts).sum(1) for each in of]
        for of in (pixels, [np.array([s for _, _, s in side], bool) for side in sides])
    )
    joined = areas[0][:, None] + areas[1][None] - shared
    score = np.divide(shared, joined, out=np.zeros(shape), where=joined > 0)
    return OverTime(score, together, (shown[0], shown[1]), shared, (areas[0], areas[1]))


_MEASURES = {
    "region": _regions,
    "keypoints": _keypoints,
    "polyline": _polylines,
    "range": _ranges,
    "moment": _moments,
    "cuboid": _cuboids,
    "table": _tables,
}


def shared_time(left: Sequence[Shape], right: Sequence[Shape]) -> float:
    """Return for how long segments of both lists last at once, in milliseconds."""
    a, b = (np.array([s.range for s in side], float) for side in (left, right))

    def passed(edges: Matrix, at: Matrix) -> Matrix:
        """Add up how long ago each of these edges was, for those that were before."""
        edges = np.sort(edges)
        count = np.searchsorted(edges, at)
        return count * at - np.append(0, np.cumsum(edges))[count]

    def lasted(at: Matrix) -> Matrix:
        return passed(b[:, 0], at) - passed(b[:, 1], at)

    return float((lasted(a[:, 1]) - lasted(a[:, 0])).sum())


def shared_by_time(left: Sequence[Shape], right: Sequence[Shape]) -> Matrix:
    """Return for how long every two segments last at once, in milliseconds."""
    a, b = np.array([s.range for s in left], float), np.array([s.range for s in right], float)
    shared = np.minimum(a[:, None, 1], b[None, :, 1]) - np.maximum(a[:, None, 0], b[None, :, 0])
    return np.clip(shared, 0, None)


def assign(gain: Matrix) -> list[int]:
    """Give every row a column of its own so that the sum of what they gain is the highest.

    The Hungarian method for a square matrix, which adds one row at a time along the shortest path.
    Unlike match, it gives up a good pair where that makes two others better.
    """
    cost = gain.max(initial=0) - gain
    n = len(cost)
    of_row, of_column = np.zeros(n + 1), np.zeros(n + 1)
    row_in = np.full(n + 1, -1)  # which row has a column; the last one is where a path begins
    for row in range(n):
        row_in[n], column = row, n
        distance, before = np.full(n, np.inf), np.full(n, n)
        done = np.zeros(n + 1, bool)
        while row_in[column] >= 0:
            done[column] = True
            here = row_in[column]
            through = cost[here] - of_row[here] - of_column[:n]
            is_shorter = ~done[:n] & (through < distance)
            distance[is_shorter], before[is_shorter] = through[is_shorter], column
            following = int(np.where(done[:n], np.inf, distance).argmin())
            step = distance[following]
            of_row[row_in[done]] += step
            of_column[done] -= step
            distance[~done[:n]] -= step
            column = following
        while column != n:
            row_in[column] = row_in[before[column]]
            column = before[column]
    found = [0] * n
    for column, row in enumerate(row_in[:n].tolist()):
        found[row] = column
    return found


def match(matrix: Matrix) -> list[tuple[int, int, float]]:
    """Pair rows with columns one to one, the most similar first."""
    rows, columns = np.nonzero(matrix > 0)
    values = matrix[rows, columns]
    order = np.argsort(-values, kind="stable")
    free_rows, free_columns = [True] * matrix.shape[0], [True] * matrix.shape[1]
    pairs: list[tuple[int, int, float]] = []
    for i, j, value in zip(
        rows[order].tolist(), columns[order].tolist(), values[order].tolist(), strict=True
    ):
        if free_rows[i] and free_columns[j]:
            free_rows[i] = free_columns[j] = False
            pairs.append((i, j, value))
            if len(pairs) == min(matrix.shape):
                break
    return pairs


# --- Values: answers and attributes ------------------------------------------------------


def similarity_of_values(field: Question | Attribute, a: Any, b: Any) -> float:
    """Return how close two answers to a question, or two values of an attribute, are."""
    if is_empty(a) or is_empty(b):
        return float(is_empty(a) and is_empty(b))
    if field.type == "text":
        # Nobody writes the same answer twice, but what stands in a picture can be read only once.
        x, y = " ".join(a.split()), " ".join(b.split())
        is_read = isinstance(field, Attribute)
        return 1 - edits(x, y) / max(len(x), len(y)) if is_read and x != y else float(x == y)
    if field.type == "rubric":  # the criteria that both have, with the same points
        mine, theirs = ({(c["criterion"], c.get("points", 1)) for c in r} for r in (a, b))
        return len(mine & theirs) / len(mine | theirs)
    if field.type == "multiselect":
        return len(set(a) & set(b)) / len(set(a) | set(b))
    if field.type == "ranking":
        return _similarity_of_rankings(a, b)
    if field.type in ("rating", "number", "preference") and a != b:
        low, high = scale_of(field)
        # Without a scale, the distance is relative to the numbers themselves.
        size = high - low if low is not None and high is not None else max(abs(a), abs(b))
        return max(1 - abs(a - b) / size, 0.0)
    return float(a == b)


def preferred(value: float) -> int:
    """Return whom an answer to a comparison prefers: -1 the first, 1 the second, 0 neither.

    Two judgements agree when they prefer the same one, whoever compares them: people or a model.
    How much better it is, is a matter of taste.
    """
    return (value > 0) - (value < 0)


def scale_of(field: Question | Attribute) -> tuple[float | None, float | None]:
    """Return the lowest and highest value a numeric field can have, where there is one."""
    return (field.min, field.max) if isinstance(field, Question) else (None, None)


def order_of_pairs(ranking: Sequence[Sequence[str]]) -> dict[tuple[str, str], int]:
    """Return for every two responses whether the first is better (1), worse (-1) or tied (0)."""
    place = {response: i for i, group in enumerate(ranking) for response in group}
    return {
        (a, b): (place[a] < place[b]) - (place[a] > place[b])
        for a, b in combinations(sorted(place), 2)
    }


def _similarity_of_rankings(a: Sequence[Sequence[str]], b: Sequence[Sequence[str]]) -> float:
    """Return Kendall's rank correlation, moved from -1..1 to 0..1.

    Two responses in the same order count 1, in opposite order 0, and tied on one side only 0.5.
    """
    first, second = order_of_pairs(a), order_of_pairs(b)
    shared = first.keys() & second.keys()
    if not shared:
        return float(list(a) == list(b))
    return sum(1 - abs(first[p] - second[p]) / 2 for p in shared) / len(shared)


def similarity_of_texts(a: str | None, b: str | None) -> float:
    """Return the share of words that two transcripts have in common, in the same order."""
    left, right = words_of(spoken(a or "")), words_of(spoken(b or ""))
    return 1 - edits(left, right) / max(len(left), len(right), 1)


def similarity_of_attributes(
    fields: Sequence[Attribute], a: dict[str, Any], b: dict[str, Any]
) -> float | None:
    """Return the mean over the attributes that either side set, or None when there are none."""
    scores = []
    for field in fields:
        x, y = a.get(field.id), b.get(field.id)
        if is_empty(x) and is_empty(y):
            continue
        if field.type == "boolean":
            x, y = bool(x), bool(y)  # a box nobody ticked means no
        if any(not is_empty(v) and value_problem(field, v) for v in (x, y)):
            continue  # labeled with an older version of the label schema
        scores.append(similarity_of_values(field, x, y))
    return sum(scores) / len(scores) if scores else None


# --- Labels ------------------------------------------------------------------------------


@dataclass(frozen=True)
class Marked:
    """An object somebody marked, ready to be compared."""

    id: str
    class_id: str
    shape: Shape | TrackShape
    attributes: dict[str, Any]
    confidence: float | None = None

    @property
    def transcript(self) -> str | None:
        """Return what is said in a segment."""
        return self.shape.data.get("text")


def similarity_of_details(
    fields: Sequence[Attribute], a: Marked, b: Marked, frames: Sequence[int]
) -> float | None:
    """Return how well what was written about two matched objects agrees.

    That is their attributes, over time for tracks, the transcript of a segment, and for skeletons
    which joints are hidden. Cuboids whose fronts are at opposite ends differ in this as well. None
    means nothing was written.
    """
    scores = [attributes_over_time(fields, a, b, frames)]
    if a.shape.family.endswith("keypoints"):
        scores.append(similarity_of_hidden(a.shape, b.shape, frames))
    if a.shape.family.endswith("cuboid"):
        heading = heading_between(a.shape, b.shape, frames)
        if heading is not None and heading > TURNED:
            scores.append(0)
    if a.transcript or b.transcript:
        scores.append(similarity_of_texts(a.transcript, b.transcript))
    known = [s for s in scores if s is not None]
    return sum(known) / len(known) if known else None


def attributes_over_time(
    fields: Sequence[Attribute], a: Marked, b: Marked, frames: Sequence[int]
) -> float | None:
    """Return how alike the attributes of two objects are, over the frames that show both."""
    if not any(f.per_frame for f in fields) or not isinstance(a.shape, TrackShape):
        return similarity_of_attributes(fields, a.attributes, b.attributes)
    assert isinstance(b.shape, TrackShape)
    scores = []
    for frame in frames:
        here, there = a.shape.at(frame), b.shape.at(frame)
        if here and there:
            scores.append(
                similarity_of_attributes(fields, a.attributes | here[1], b.attributes | there[1])
            )
    known = [s for s in scores if s is not None]
    return sum(known) / len(known) if known else None


def similarity_of_hidden(
    a: Shape | TrackShape, b: Shape | TrackShape, frames: Sequence[int]
) -> float | None:
    """Return of how many joints that both placed they say the same: visible or hidden.

    None when neither called one hidden, because then nobody said anything about it.
    """
    if isinstance(a, TrackShape) or isinstance(b, TrackShape):
        assert isinstance(a, TrackShape) and isinstance(b, TrackShape)
        both = [(x[0], y[0]) for f in frames if (x := a.at(f)) and (y := b.at(f))]
    else:
        both = [(a, b)]
    said = []
    for x, y in both:
        here, there = x.data["points"], y.data["points"]
        said += [(here[name][2], there[name][2]) for name in here.keys() & there.keys()]
    if all(v == (2, 2) for v in said):
        return None
    return sum(v == w for v, w in said) / len(said)
