"""How large things in medical images are, as numbers for a study, and how far readers agree.

Lengths are in millimeters between places in the patient, never in pixels. A skeleton of two lines
measures itself: the longer one is the length, the shorter one the width, as for the diameters of a
lesion in RECIST. Of an outline or a mask the length is the longest diameter on the slice where it
is largest, and the width how wide it is across that.
"""

import math
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, field
from itertools import combinations, pairwise
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray

from openannotate_server import geometry
from openannotate_server.formats.base import ExportItem, ExportLabel
from openannotate_server.formats.common import AREAS, drawn, every_frame
from openannotate_server.labels import Kind, Skeleton
from openannotate_server.media.volumes import header_of, slice_of, values_at

# What is compared between readers, with the unit. That of values is the one of the scan.
MEASURES = {
    **{"length_mm": "mm", "width_mm": "mm", "area_mm2": "mm²", "volume_ml": "ml"},
    **{"mean": "", "lowest": "", "highest": ""},
}
_NEAR = 10.0  # millimeters: two small marks closer than this are of the same thing
_MOST_TRIES = 1000  # drawings of other items, for the range of the correlation


@dataclass
class Measured:
    """The numbers of one label. Those that the label or the scan does not have are missing."""

    slice: int  # counted from 0: where it was measured
    slices: int = 1
    numbers: dict[str, float] = field(default_factory=dict)
    unit: str | None = None  # of mean, lowest and highest
    suv_from: str | None = None  # the name of the PET that the SUV by body weight is from
    middle: tuple[float, float, float] = (0, 0, 0)  # in millimeters, from the first voxel


def is_two_lines(skeleton: Skeleton | None) -> bool:
    """Return whether a skeleton is two lines that share no point, such as two diameters."""
    if skeleton is None or len(skeleton.edges) != 2:
        return False
    return len({p for edge in skeleton.edges for p in edge}) == 4 == len(skeleton.points)


def measure(label: ExportLabel, item: ExportItem, skeleton: Skeleton | None) -> Measured | None:
    """Return how large a label is, or None for one that has no size.

    Args:
        label: A label of a medical image.
        item: The image. With a copy, its values inside of an area are measured too, and the uptake
            in the first PET among the scans beside it when it is none itself.
        skeleton: That of the class.
    """
    spacing = [*(item.origin.spacing or [])] if item.origin and item.origin.spacing else []
    if not spacing:
        return None
    x, y = spacing[:2]
    z = spacing[2] if len(spacing) > 2 else 0.0
    if label.kind in AREAS:
        found = _area(label, item, x, y, z)
    elif label.kind is Kind.POLYLINE or is_two_lines(skeleton):
        found = _lines(label, skeleton, x, y)
    else:
        return None
    if found:
        found.middle = (found.middle[0] * x, found.middle[1] * y, found.slice * z)
    return found


def _lines(label: ExportLabel, skeleton: Skeleton | None, x: float, y: float) -> Measured | None:
    frame, shape = _first_shape(label)
    points: Any = shape["points"]
    if label.kind is Kind.POLYLINE:
        lengths = [sum(_apart(a, b, x, y) for a, b in pairwise(points))]
        ends = [(p[0], p[1]) for p in points]
    else:
        assert skeleton is not None
        lines = [(points[a], points[b]) for a, b in skeleton.edges if a in points and b in points]
        lengths = sorted((_apart(a, b, x, y) for a, b in lines), reverse=True)
        ends = [(p[0], p[1]) for p in points.values()]
    if not lengths:
        return None
    middle = np.mean(ends, axis=0)
    numbers = dict(zip(("length_mm", "width_mm"), lengths, strict=False))
    return Measured(frame, numbers=numbers, middle=(float(middle[0]), float(middle[1]), 0))


def _first_shape(label: ExportLabel) -> tuple[int, dict[str, Any]]:
    keyframes = label.data.get("keyframes")
    return (keyframes[0]["frame"], keyframes[0]["shape"]) if keyframes else (0, label.data)


def _apart(a: Sequence[float], b: Sequence[float], x: float, y: float) -> float:
    return math.hypot((a[0] - b[0]) * x, (a[1] - b[1]) * y)


def _area(label: ExportLabel, item: ExportItem, x: float, y: float, z: float) -> Measured | None:
    count = item.frame_count or 1
    shapes = [(0, label.data)]
    if "keyframes" in label.data:
        moments = every_frame(label.data, count)
        shapes = [(m.frame, m.shape) for m in moments if not m.is_hidden and m.frame < count]
    areas = [(geometry.area(label.kind, shape), n, shape) for n, shape in shapes]
    areas = [a for a in areas if a[0] > 0]
    if not areas:
        return None
    largest, n, shape = max(areas, key=lambda a: (a[0], -a[1]))
    length, width, middle = _diameters(_outline(label.kind, shape), x, y)
    found = Measured(n, len(areas), middle=(*middle, 0))
    found.numbers = {"length_mm": length, "width_mm": width, "area_mm2": largest * x * y}
    if z and count > 1:
        found.numbers["volume_ml"] = sum(a[0] for a in areas) * x * y * z / 1000
    if item.copy:
        _add_values(found, label, item)
    return found


def _outline(kind: Kind, shape: dict[str, Any]) -> NDArray[np.float64]:
    if kind is Kind.MASK:
        rings = geometry.outlines_of(shape)
    else:
        rings = [geometry.corners(shape)] if kind is Kind.BBOX else shape["rings"]
    return np.array([p for ring in rings for p in ring], np.float64)


def _diameters(
    points: NDArray[np.float64], x: float, y: float
) -> tuple[float, float, tuple[float, float]]:
    """Return the longest distance between points, how wide they are across it, and the middle."""
    hull = shapely.convex_hull(shapely.multipoints(points * (x, y)))
    corners = np.array(getattr(hull, "exterior", hull).coords)
    apart = np.linalg.norm(corners[:, None] - corners[None], axis=-1)
    a, b = np.unravel_index(int(apart.argmax()), apart.shape)
    along = (corners[b] - corners[a]) / max(float(apart.max()), 1e-9)
    across = corners @ np.array([-along[1], along[0]])
    middle = points.mean(0)
    return float(apart.max()), float(np.ptp(across)), (float(middle[0]), float(middle[1]))


def _add_values(found: Measured, label: ExportLabel, item: ExportItem) -> None:
    assert item.copy is not None
    copy = item.copy()
    header, _ = header_of(copy)
    if header["color"]:
        return
    size = header["height"], header["width"]
    areas = [(n, inside) for n, inside in drawn(label, size, header["slices"]) if inside.any()]
    if not areas:
        return
    values = np.concatenate([slice_of(copy, n)[inside] for n, inside in areas])
    found.numbers |= _three(values)
    found.unit = header.get("unit")
    if header.get("suv"):
        found.numbers |= _three(values * header["suv"], "suv_")
        found.suv_from = item.series_name or ""
        return
    for other in item.beside:
        copy = other.copy()
        if not (suv := header_of(copy)[0].get("suv")):
            continue
        lead, parts = np.array(other.lead), []
        for n, inside in areas:
            rows, columns = np.nonzero(inside)
            at = np.stack([columns, rows, np.full(len(rows), n), np.ones(len(rows))])
            parts.append(values_at(copy, (lead @ at)[:3]))
        if (taken := np.concatenate(parts)).size:
            found.numbers |= _three(taken * suv, "suv_")
            found.suv_from = other.name
            return


def _three(values: NDArray[Any], start: str = "") -> dict[str, float]:
    found = {"mean": values.mean(), "lowest": values.min(), "highest": values.max()}
    return {f"{start}{name}": float(value) for name, value in found.items()}


# --- Between readers ---------------------------------------------------------------------


@dataclass(frozen=True)
class Reading:
    """What one reader measured of one thing."""

    item: str
    class_id: str
    reader: str
    measured: Measured


@dataclass(frozen=True)
class Pair:
    """How two readers differ: the first one minus the second one (Bland and Altman)."""

    first: str
    second: str
    points: list[tuple[float, float]]  # the mean of both, and their difference
    bias: float  # the mean difference
    low: float  # 95 of 100 differences are expected between these
    high: float


@dataclass(frozen=True)
class Agreement:
    """How far readers agree on one measure of a class."""

    class_id: str
    measure: str
    things: int
    readers: int
    # The intraclass correlation: how much of the variation is between things and not between
    # readers. 1 is the best. It counts single readings, and a reader who always measures more
    # lowers it. None when all things are equally large.
    correlation: float | None
    low: float | None
    high: float | None
    same_readers: bool  # everybody measured every thing, so that this is ICC(2,1), else ICC(1,1)
    pairs: list[Pair]


def agreement(readings: Sequence[Reading], measures: Sequence[str]) -> list[Agreement]:
    """Return how far readers agree, for every class and measure with at least three things."""
    found = []
    by_class: dict[str, list[Reading]] = defaultdict(list)
    for reading in readings:
        by_class[reading.class_id].append(reading)
    for class_id, group in by_class.items():
        things = [t for t in _things(group) if len(t) > 1]
        for name in measures:
            rows = [
                {r: m.numbers[name] for r, m in thing.items() if name in m.numbers}
                for thing in things
            ]
            rows = [row for row in rows if len(row) > 1]
            if len(rows) >= 3:
                found.append(_agreement(class_id, name, rows))
    return found


def _things(readings: Sequence[Reading]) -> Iterator[dict[str, Measured]]:
    """Yield what readers measured of the same thing: marks of an item that lie close together."""
    by_item: dict[str, list[Reading]] = defaultdict(list)
    for reading in readings:
        by_item[reading.item].append(reading)
    for group in by_item.values():
        pairs = []
        for a, b in combinations(range(len(group)), 2):
            one, two = group[a].measured, group[b].measured
            apart = math.dist(one.middle, two.middle)
            reach = max(one.numbers["length_mm"], two.numbers["length_mm"]) / 2 + _NEAR
            if group[a].reader != group[b].reader and apart <= reach:
                pairs.append((apart, a, b))
        things = {n: {r.reader: r.measured} for n, r in enumerate(group)}
        place = list(range(len(group)))
        for _, a, b in sorted(pairs):  # the closest ones first
            one, two = place[a], place[b]
            if one != two and not things[one].keys() & things[two].keys():
                things[one] |= things.pop(two)
                place = [one if p == two else p for p in place]
        yield from things.values()


def _agreement(class_id: str, name: str, rows: list[dict[str, float]]) -> Agreement:
    readers = sorted({reader for row in rows for reader in row})
    is_same = all(len(row) == len(readers) for row in rows)
    estimate: Callable[[Sequence[dict[str, float]]], float | None] = (
        _two_way if is_same else _one_way
    )
    correlation = estimate(rows)
    drawn_ = np.random.default_rng(0).integers(0, len(rows), (_MOST_TRIES, len(rows)))
    tried = [v for pick in drawn_ if (v := estimate([rows[i] for i in pick])) is not None]
    ends = np.percentile(tried, (2.5, 97.5)) if tried and correlation is not None else None
    pairs = [
        pair
        for a, b in combinations(readers, 2)
        if (pair := _pair(a, b, [(r[a], r[b]) for r in rows if a in r and b in r]))
    ]
    return Agreement(
        class_id=class_id,
        measure=name,
        things=len(rows),
        readers=len(readers),
        correlation=correlation,
        low=float(ends[0]) if ends is not None else None,
        high=float(ends[1]) if ends is not None else None,
        same_readers=is_same,
        pairs=sorted(pairs, key=lambda p: -len(p.points)),
    )


def _two_way(rows: Sequence[dict[str, float]]) -> float | None:
    """Return ICC(2,1) of Shrout and Fleiss: absolute agreement of single readers."""
    table = np.array([[row[r] for r in sorted(row)] for row in rows])
    n, k = table.shape
    whole = table.mean()
    between = k * ((table.mean(1) - whole) ** 2).sum() / (n - 1)
    readers = n * ((table.mean(0) - whole) ** 2).sum() / (k - 1)
    rest = ((table - table.mean(1, keepdims=True) - table.mean(0) + whole) ** 2).sum()
    error = rest / ((n - 1) * (k - 1))
    below = between + (k - 1) * error + k * (readers - error) / n
    return float((between - error) / below) if below > 1e-12 else None


def _one_way(rows: Sequence[dict[str, float]]) -> float | None:
    """Return ICC(1,1), for things that not all readers measured."""
    groups = [np.array(list(row.values())) for row in rows]
    sizes = np.array([len(g) for g in groups])
    total, n = sizes.sum(), len(groups)
    whole = np.concatenate(groups).mean()
    between = sum(len(g) * (g.mean() - whole) ** 2 for g in groups) / (n - 1)
    within = sum(((g - g.mean()) ** 2).sum() for g in groups) / (total - n)
    k = (total - (sizes**2).sum() / total) / (n - 1)
    below = between + (k - 1) * within
    return float((between - within) / below) if below > 1e-12 else None


def _pair(first: str, second: str, both: list[tuple[float, float]]) -> Pair | None:
    if len(both) < 3:
        return None
    a, b = np.array(both).T
    apart = a - b
    bias, spread = float(apart.mean()), 1.96 * float(apart.std(ddof=1))
    points = [(float(m), float(d)) for m, d in zip((a + b) / 2, apart, strict=True)]
    return Pair(first, second, points, bias, bias - spread, bias + spread)
