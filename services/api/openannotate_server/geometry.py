"""Shapes as numbers: areas, overlap, and turning one kind of label into another.

Payloads are those of labels.py, as plain dicts. Masks are COCO compressed run-length encoding,
which counts pixels down the columns, starting with those outside the mask.
"""

import math
from bisect import bisect_right
from collections import defaultdict
from collections.abc import Sequence
from operator import itemgetter
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray
from PIL import Image
from shapely.geometry import MultiPolygon, Polygon
from shapely.geometry.base import BaseGeometry

Data = dict[str, Any]
Bounds = tuple[float, float, float, float]  # x0, y0, x1, y1
Ring = list[tuple[float, float]]
Runs = tuple[NDArray[np.int64], NDArray[np.int64]]  # where runs of pixels start and end
_BOXES = ("bbox", "table")  # a table is a box with lines and cells in it


# --- Run-length encoding -----------------------------------------------------------------


def runs_of(counts: str) -> NDArray[np.int64]:
    """Decode the text of a COCO mask to run lengths: outside, inside, outside, ..."""
    raw = np.frombuffer(counts.encode("ascii"), np.uint8).astype(np.int64) - 48
    if raw.size == 0 or raw.min() < 0 or raw.max() > 63 or raw[-1] & 0x20:
        raise ValueError("this is not a COCO compressed mask")
    is_last = (raw & 0x20) == 0  # each number is a group of 5-bit digits, lowest first
    ends = np.flatnonzero(is_last)
    starts = np.concatenate([[0], ends[:-1] + 1])
    place = np.arange(raw.size) - np.repeat(starts, ends - starts + 1)
    values = np.add.reduceat((raw & 0x1F) << (5 * place), starts)
    negative = (raw[ends] & 0x10) != 0
    values[negative] -= np.int64(1) << (5 * (ends - starts + 1)[negative])
    # From the fourth on, each run is stored as the difference to the one two before it.
    runs = values.copy()
    runs[1::2] = np.cumsum(values[1::2])
    if values.size > 2:
        runs[2::2] = np.cumsum(values[2::2])
    if runs.min() < 0:
        raise ValueError("this is not a COCO compressed mask")
    return runs


def covered_by(masks: Sequence[Data]) -> tuple[Runs, NDArray[np.int64]]:
    """Return where the runs inside many masks start and end, and which mask each belongs to.

    One pass over all of them, as the slices of a scan have thousands.
    """
    counts = [m["counts"] for m in masks]
    raw = np.frombuffer("".join(counts).encode("ascii"), np.uint8).astype(np.int64) - 48
    ends = np.flatnonzero((raw & 0x20) == 0)
    starts = np.concatenate([[0], ends[:-1] + 1])
    place = np.arange(raw.size) - np.repeat(starts, ends - starts + 1)
    values = np.add.reduceat((raw & 0x1F) << (5 * place), starts)
    negative = (raw[ends] & 0x10) != 0
    values[negative] -= np.int64(1) << (5 * (ends - starts + 1)[negative])
    lengths = np.array([len(c) for c in counts])
    first = np.searchsorted(ends, np.cumsum(lengths) - lengths)
    size = np.diff(np.append(first, ends.size))
    mask = np.repeat(np.arange(len(masks)), size)
    number = np.arange(ends.size) - np.repeat(first, size)
    # As in runs_of: from the third on, a run is stored as the difference to the one two before it.
    is_inside = number % 2 == 1
    sums = [np.cumsum(values * these) for these in (is_inside, ~is_inside & (number > 0))]
    inside, outside = (each - np.repeat(each[first], size) for each in sums)
    runs = np.where(is_inside, inside, np.where(number > 0, outside, values))
    edges = np.cumsum(runs)
    edges -= np.repeat(edges[first] - runs[first], size)
    is_run = is_inside & (runs > 0)
    return (edges[is_run] - runs[is_run], edges[is_run]), mask[is_run]


def text_of(runs: Sequence[int] | NDArray[np.int64]) -> str:
    """Encode run lengths as the text of a COCO mask."""
    out = bytearray()
    numbers = [int(r) for r in runs]
    for i, number in enumerate(numbers):
        x = number - numbers[i - 2] if i > 2 else number
        more = True
        while more:
            digit = x & 0x1F
            x >>= 5
            more = x != -1 if digit & 0x10 else x != 0
            out.append((digit | 0x20 if more else digit) + 48)
    return out.decode("ascii")


def decode(mask: Data) -> NDArray[np.bool_]:
    """Return the bitmap of a mask, indexed [row, column]."""
    height, width = mask["size"]
    runs = runs_of(mask["counts"])
    if runs.sum() != height * width:
        raise ValueError(f"the mask does not cover {width} by {height} pixels")
    values = np.zeros(runs.size, np.bool_)
    values[1::2] = True
    return np.repeat(values, runs).reshape((height, width), order="F")


def encode(bitmap: NDArray[Any]) -> Data:
    """Return the mask of a bitmap, indexed [row, column]."""
    flat = np.asarray(bitmap, np.bool_).ravel(order="F")
    changes = np.flatnonzero(flat[1:] != flat[:-1]) + 1
    edges = np.concatenate([[0], changes, [flat.size]])
    runs = np.diff(edges)
    if flat.size and flat[0]:
        runs = np.concatenate([[0], runs])
    return {"size": [int(bitmap.shape[0]), int(bitmap.shape[1])], "counts": text_of(runs)}


def runs_in(bitmap: NDArray[np.bool_], height: int, left: int, top: int) -> Runs:
    """Return the runs of a bitmap that is a window of an image with this height."""
    padded = np.pad(bitmap.T.astype(np.int8), ((0, 0), (1, 1)))
    changes = np.diff(padded, axis=1)
    column, row = np.nonzero(changes == 1)
    end_column, end_row = np.nonzero(changes == -1)
    starts = (column + left) * height + row + top
    return starts, (end_column + left) * height + end_row + top


def placed(
    bitmap: NDArray[np.bool_], left: int, top: int, size: tuple[int, int], *, scale: int = 1
) -> Data:
    """Return the mask of a picture of size (height, width) in which a bitmap lies here.

    Only the bitmap needs memory, so the picture can be as large as it wants to be.

    Args:
        bitmap: What is in the mask.
        left: The column of the picture where the bitmap begins.
        top: The row where it begins.
        size: Height and width of the picture.
        scale: How many pixels of the picture one of the bitmap covers on each side.
    """
    height, width = size
    starts, ends = runs_in(bitmap, height, left, top)
    if scale > 1:
        rows = bitmap.shape[0] + 1
        starts, ends = runs_in(bitmap, rows, 0, 0)
        columns = left + (starts // rows * scale)[:, None] + np.arange(scale)
        firsts = np.broadcast_to((top + starts % rows * scale)[:, None], columns.shape)
        lasts = np.broadcast_to((top + ends % rows * scale)[:, None], columns.shape)
        is_in = (columns < width) & (firsts < height)
        starts = (columns * height + firsts)[is_in]
        ends = (columns * height + np.minimum(lasts, height))[is_in]
        order = np.argsort(starts)
        starts, ends = starts[order], ends[order]
    # A run that ends at the bottom goes on at the top of the next column.
    is_new = np.ones(starts.size, np.bool_)
    is_new[1:] = starts[1:] != ends[:-1]
    starts, ends = starts[is_new], ends[np.append(is_new[1:], True)] if ends.size else ends
    edges = np.concatenate([[0], np.stack([starts, ends], 1).ravel(), [height * width]])
    runs = np.diff(edges)
    if runs.size > 1 and runs[-1] == 0:
        runs = runs[:-1]
    return {"size": [height, width], "counts": text_of(runs)}


def cropped(mask: Data) -> tuple[NDArray[np.bool_], int, int]:
    """Return only the part of a mask with something in it, and where its left and top are."""
    x0, y0, x1, y1 = (int(v) for v in _bounds_of_mask(mask))
    height, width = mask["size"]
    edges = np.cumsum(runs_of(mask["counts"]))
    if edges[-1] != height * width:
        raise ValueError(f"the mask does not cover {width} by {height} pixels")
    starts, ends = edges[:-1:2], edges[1::2]
    starts, ends = starts[ends > starts], ends[ends > starts]
    # One row more, where runs end that reach the bottom. One that goes on in the next column
    # reaches the top and the bottom of the picture, so it is cut into its columns first.
    first = starts // height
    count = (ends - 1) // height - first + 1
    run = np.repeat(np.arange(starts.size), count)
    column = first[run] + np.arange(run.size) - (np.cumsum(count) - count)[run]
    changes = np.zeros((x1 - x0, y1 - y0 + 1), np.int8)
    np.add.at(changes, (column - x0, np.maximum(starts[run] - column * height, 0) - y0), 1)
    np.add.at(changes, (column - x0, np.minimum(ends[run] - column * height, height) - y0), -1)
    return np.cumsum(changes[:, :-1], axis=1, dtype=np.int8).astype(np.bool_).T, x0, y0


# --- Shapes ------------------------------------------------------------------------------


def corners(box: Data) -> Ring:
    """Return the corners of a box, clockwise from the top left before it was rotated."""
    cx, cy = box["x"] + box["w"] / 2, box["y"] + box["h"] / 2
    angle = math.radians(box.get("r") or 0)
    cos, sin = math.cos(angle), math.sin(angle)
    half = [(-1, -1), (1, -1), (1, 1), (-1, 1)]
    offsets = [(a * box["w"] / 2, b * box["h"] / 2) for a, b in half]
    return [(cx + dx * cos - dy * sin, cy + dx * sin + dy * cos) for dx, dy in offsets]


def area_of_rings(rings: Sequence[Ring]) -> BaseGeometry:
    """Return the region of rings under the even-odd rule: a ring in a ring is a hole."""
    region: BaseGeometry = Polygon()
    for ring in rings:
        region = region.symmetric_difference(shapely.make_valid(Polygon(ring)))
    return region


def to_region(kind: str, data: Data) -> BaseGeometry:
    """Return a box, polygon or path as a region of the plane."""
    if kind in _BOXES:
        if not data.get("r"):
            return shapely.box(data["x"], data["y"], data["x"] + data["w"], data["y"] + data["h"])
        return Polygon(corners(data))
    if kind == "polygon":
        return area_of_rings(data["rings"])
    if kind == "polyline":
        return shapely.LineString(data["points"])
    if kind == "mask":
        return area_of_rings(outlines_of(data))
    raise ValueError(f"a {kind} has no region")


def bounds_of(kind: str, data: Data) -> Bounds:
    """Return the smallest upright box around a shape."""
    if kind in _BOXES and not data.get("r"):
        return data["x"], data["y"], data["x"] + data["w"], data["y"] + data["h"]
    if kind == "mask":
        return _bounds_of_mask(data)
    if kind in _BOXES:
        points = corners(data)
    elif kind == "polygon":
        points = [p for ring in data["rings"] for p in ring]
    elif kind == "keypoints":
        points = [(p[0], p[1]) for p in data["points"].values()]
    elif kind == "polyline":
        points = data["points"]
    else:
        raise ValueError(f"a {kind} has no bounds")
    xs, ys = [p[0] for p in points], [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def _bounds_of_mask(mask: Data) -> Bounds:
    """Return the box around a mask from its runs, which is far quicker than drawing it."""
    height = mask["size"][0]
    runs = runs_of(mask["counts"])
    ends = np.cumsum(runs)[1::2]
    lengths = runs[1::2]
    starts, ends = (ends - lengths)[lengths > 0], ends[lengths > 0]
    if not starts.size:
        return 0, 0, 0, 0
    first_column, last_column = starts // height, (ends - 1) // height
    # A run that goes on in the next column touches both the bottom and the top.
    goes_on = bool((first_column != last_column).any())
    top = 0 if goes_on else int((starts % height).min())
    bottom = height if goes_on else int(((ends - 1) % height).max()) + 1
    return float(first_column[0]), float(top), float(last_column[-1] + 1), float(bottom)


def scaled_table(data: Data, x: float, y: float) -> Data:
    """Return a table with its box and its lines at another size."""
    return data | {
        "x": data["x"] * x,
        "y": data["y"] * y,
        "w": data["w"] * x,
        "h": data["h"] * y,
        "row_lines": [at * y for at in data.get("row_lines") or ()],
        "column_lines": [at * x for at in data.get("column_lines") or ()],
    }


def area(kind: str, data: Data) -> float:
    """Return the area of a shape in square pixels."""
    if kind in _BOXES:
        return float(data["w"] * data["h"])
    if kind == "mask":
        return float(runs_of(data["counts"])[1::2].sum())
    return float(to_region(kind, data).area) if kind == "polygon" else 0.0


def rasterize(kind: str, data: Data, size: tuple[int, int]) -> NDArray[np.bool_]:
    """Draw a shape on a bitmap of size (height, width). Pixels count when their center is in."""
    height, width = size
    if kind == "mask":
        bitmap = decode(data)
        if bitmap.shape == (height, width):
            return bitmap
        image = Image.fromarray(bitmap).resize((width, height), Image.Resampling.NEAREST)
        return np.asarray(image, np.bool_)
    if kind in _BOXES:
        rings: Sequence[Ring] = [corners(data)]
    elif kind == "polygon":
        rings = data["rings"]
    else:
        raise ValueError(f"a {kind} cannot be drawn as a mask")
    return _fill(rings, height, width)


def to_mask(kind: str, data: Data, size: tuple[int, int]) -> Data:
    """Return a box, polygon or mask as a mask of a picture of size (height, width)."""
    height, width = size
    if kind == "mask":
        return data if tuple(data["size"]) == size else encode(rasterize(kind, data, size))
    # Drawing only the part of the picture around the shape keeps large pictures fast.
    x0, y0, x1, y1 = bounds_of(kind, data)
    left, top = min(max(math.floor(x0), 0), width), min(max(math.floor(y0), 0), height)
    right, bottom = max(min(math.ceil(x1), width), left), max(min(math.ceil(y1), height), top)
    rings = [corners(data)] if kind in _BOXES else data["rings"]
    moved = [[(x - left, y - top) for x, y in ring] for ring in rings]
    return placed(_fill(moved, bottom - top, right - left), left, top, size)


def _fill(rings: Sequence[Ring], height: int, width: int) -> NDArray[np.bool_]:
    """Fill rings with the even-odd rule, by counting the edges to the left of each pixel."""
    outlines = [np.asarray(ring, np.float64) for ring in rings]
    a = np.concatenate(outlines)
    b = np.concatenate([np.roll(ring, -1, axis=0) for ring in outlines])
    # Rows whose center lies between the ends of an edge. Level edges cross none.
    top, bottom = np.minimum(a[:, 1], b[:, 1]), np.maximum(a[:, 1], b[:, 1])
    first = np.clip(np.ceil(top - 0.5), 0, height).astype(np.int64)
    count = np.clip(np.ceil(bottom - 0.5), 0, height).astype(np.int64) - first
    edge = np.repeat(np.arange(len(a)), count)
    row = np.arange(edge.size) - np.repeat(np.cumsum(count) - count, count) + first[edge]
    share = (row + 0.5 - a[edge, 1]) / (b[edge, 1] - a[edge, 1])
    x = a[edge, 0] + share * (b[edge, 0] - a[edge, 0])
    column = np.clip(np.ceil(x - 0.5), 0, width).astype(np.int64)
    filled = np.zeros((height, width), np.bool_)
    step = max(1, 8_000_000 // (width + 1))  # rows at a time, as counting takes 8 bytes a pixel
    for start in range(0, height, step):
        rows = min(step, height - start)
        here = (row >= start) & (row < start + rows)
        places = (row[here] - start) * (width + 1) + column[here]
        crossings = np.bincount(places, minlength=rows * (width + 1))
        crossed = np.cumsum(crossings.reshape(rows, width + 1), axis=1)[:, :width]
        filled[start : start + rows] = crossed & 1
    return filled


# --- Tracing masks -----------------------------------------------------------------------


def trace(bitmap: NDArray[np.bool_]) -> list[Ring]:
    """Return the outlines of a bitmap along pixel edges, holes included.

    Filling the rings with the even-odd rule gives back exactly the same pixels.
    """
    padded = np.pad(np.asarray(bitmap, np.int8), 1)
    across = np.diff(padded, axis=0)[:, 1:-1]  # horizontal edges, above row i
    down = np.diff(padded, axis=1)[1:-1, :]  # vertical edges, left of column j
    # Walk every edge with the inside on the right, so outlines run clockwise and holes do not.
    following: dict[tuple[int, int], list[tuple[int, int]]] = defaultdict(list)
    for y, x in zip(*np.nonzero(across == 1), strict=True):
        following[int(x), int(y)].append((int(x) + 1, int(y)))
    for y, x in zip(*np.nonzero(across == -1), strict=True):
        following[int(x) + 1, int(y)].append((int(x), int(y)))
    for y, x in zip(*np.nonzero(down == 1), strict=True):
        following[int(x), int(y) + 1].append((int(x), int(y)))
    for y, x in zip(*np.nonzero(down == -1), strict=True):
        following[int(x), int(y)].append((int(x), int(y) + 1))

    rings: list[Ring] = []
    while following:
        start = next(iter(following))
        at, heading = start, (0, 0)
        ring: list[tuple[int, int]] = []
        while True:
            options = following[at]
            # Where two pixels touch at a corner, turn right, which keeps them apart.
            right = (at[0] - heading[1], at[1] + heading[0])
            to = right if len(options) > 1 and right in options else options[0]
            options.remove(to)
            if not options:
                del following[at]
            step = (to[0] - at[0], to[1] - at[1])
            if step != heading:
                ring.append(at)
            at, heading = to, step
            if at == start:
                break
        if len(ring) > 2 and _is_straight(ring[-1], ring[0], ring[1]):
            ring.pop(0)
        rings.append([(float(x), float(y)) for x, y in ring])
    return rings


def outlines_of(mask: Data) -> list[Ring]:
    """Return the outlines of a mask, see trace. The empty part of a picture costs nothing."""
    bitmap, left, top = cropped(mask)
    return [[(x + left, y + top) for x, y in ring] for ring in trace(bitmap)]


def _is_straight(a: tuple[int, int], b: tuple[int, int], c: tuple[int, int]) -> bool:
    return (a[0] == b[0] == c[0]) or (a[1] == b[1] == c[1])


def to_polygon(kind: str, data: Data, *, tolerance: float = 0) -> Data:
    """Return a shape as a polygon payload.

    Args:
        kind: What the shape is.
        data: Its payload.
        tolerance: How far, in pixels, the outline of a mask may be simplified.
    """
    if kind == "polygon":
        return data
    if kind in _BOXES:
        return {"rings": [corners(data)]}
    rings = outlines_of(data)
    if tolerance:
        simple = [list(Polygon(r).simplify(tolerance).exterior.coords)[:-1] for r in rings]
        rings = [r for r in simple if len(r) >= 3] or rings
    return {"rings": rings}


def parts_of(polygon: Data) -> list[list[Ring]]:
    """Split a polygon into separate parts, each an outline followed by its holes."""
    region = area_of_rings(polygon["rings"])
    pieces = region.geoms if isinstance(region, MultiPolygon) else [region]
    return [
        [[(x, y) for x, y in ring.coords[:-1]] for ring in (p.exterior, *p.interiors)]
        for p in pieces
        if isinstance(p, Polygon) and not p.is_empty
    ]


def within(kind: str, data: Data, width: float, height: float) -> Data | None:
    """Return a shape cut at the edge of a picture, or None when it lies outside.

    Points of skeletons move to the edge. Boxes that are turned and tables stay whole, as cutting
    them would make something else of them.
    """
    x0, y0, x1, y1 = bounds_of(kind, data)
    if min(x0, y0) >= 0 and x1 <= width and y1 <= height:
        return data
    if x1 <= 0 or y1 <= 0 or x0 >= width or y0 >= height:
        return None
    if kind == "bbox":
        if data.get("r"):
            return data
        x, y = max(x0, 0), max(y0, 0)
        return data | {"x": x, "y": y, "w": min(x1, width) - x, "h": min(y1, height) - y}
    if kind == "keypoints":
        points = {
            name: (min(max(x, 0), width), min(max(y, 0), height), *rest)
            for name, (x, y, *rest) in data["points"].items()
        }
        return data | {"points": points}
    if kind == "polyline":
        # Where a line leaves and comes back, it goes on along the edge.
        cut = shapely.clip_by_rect(shapely.LineString(data["points"]), 0, 0, width, height)
        points = shapely.get_coordinates(cut).tolist()
        return data | {"points": points} if len(points) > 1 else None
    if kind == "polygon":
        region = area_of_rings(data["rings"]).intersection(shapely.box(0, 0, width, height))
        pieces = [p for p in shapely.get_parts(region) if isinstance(p, Polygon) and not p.is_empty]
        rings = [ring for p in pieces for ring in (p.exterior, *p.interiors)]
        return data | {"rings": [list(r.coords)[:-1] for r in rings]} if rings else None
    return data


# --- Overlap -----------------------------------------------------------------------------


def _overlap_of_bounds(a: Bounds, b: Bounds) -> float:
    width, height = min(a[2], b[2]) - max(a[0], b[0]), min(a[3], b[3]) - max(a[1], b[1])
    return max(width, 0) * max(height, 0)


def iou(kind_a: str, a: Data, kind_b: str, b: Data) -> float:
    """Return the intersection over union of two boxes, polygons or masks, in any mix."""
    if kind_a == kind_b == "bbox" and not a.get("r") and not b.get("r"):
        shared = _overlap_of_bounds(bounds_of("bbox", a), bounds_of("bbox", b))
        union = a["w"] * a["h"] + b["w"] * b["h"] - shared
        return shared / union if union > 0 else 0.0
    if "mask" in (kind_a, kind_b):
        size = tuple((a if kind_a == "mask" else b)["size"])
        left, right = rasterize(kind_a, a, size), rasterize(kind_b, b, size)
        union = np.count_nonzero(left | right)
        return np.count_nonzero(left & right) / union if union else 0.0
    left, right = to_region(kind_a, a), to_region(kind_b, b)
    if not left.intersects(right):
        return 0.0
    shared = left.intersection(right).area
    union = left.area + right.area - shared
    return float(shared / union) if union > 0 else 0.0


# --- Video -------------------------------------------------------------------------------


def shape_at(track: Data, frame: int) -> tuple[Data, dict[str, Any]] | None:
    """Return the shape and attributes of a track at a frame, or None while it is not visible.

    Boxes, cuboids, and paths and skeletons whose points correspond, move evenly between keyframes.
    Other shapes stay as they were at the last keyframe.
    """
    keyframes = track["keyframes"]
    end = track.get("end_frame")
    if frame < keyframes[0]["frame"] or (end is not None and frame > end):
        return None
    following = bisect_right(keyframes, frame, key=itemgetter("frame"))
    before = keyframes[following - 1]
    after = keyframes[following] if following < len(keyframes) else None
    if before.get("hidden"):
        return None
    attributes = before.get("attributes") or {}
    if after is None or after.get("hidden") or before["frame"] == frame:
        return before["shape"], attributes
    share = (frame - before["frame"]) / (after["frame"] - before["frame"])
    return _between(before["shape"], after["shape"], share), attributes


def _between(a: Data, b: Data, share: float) -> Data:
    def mix(p: Sequence[float], q: Sequence[float]) -> list[float]:
        return [u + (v - u) * share for u, v in zip(p, q, strict=True)]

    def turned(p: float, q: float) -> float:
        return p + ((q - p + 180) % 360 - 180) * share  # the short way round

    if "center" in a:
        turns = zip(a.get("rotation") or (0, 0, 0), b.get("rotation") or (0, 0, 0), strict=True)
        rotation = [turned(p, q) for p, q in turns]
        return {**a, "center": mix(a["center"], b["center"]), "rotation": rotation}
    if "w" in a:
        x, y, w, h = mix([a[k] for k in "xywh"], [b[k] for k in "xywh"])
        # The center moves evenly; corners would not when the box also turns.
        return {"x": x, "y": y, "w": w, "h": h, "r": turned(a.get("r") or 0, b.get("r") or 0)}
    if "rings" in a and [len(r) for r in a["rings"]] == [len(r) for r in b["rings"]]:
        pairs = zip(a["rings"], b["rings"], strict=True)
        return {"rings": [[mix(p, q) for p, q in zip(r, s, strict=True)] for r, s in pairs]}
    if isinstance(a.get("points"), list) and len(a["points"]) == len(b["points"]):
        return {"points": [mix(p, q) for p, q in zip(a["points"], b["points"], strict=True)]}
    if isinstance(a.get("points"), dict):
        return {
            "points": {
                name: [*mix(p[:2], b["points"][name][:2]), p[2]] if name in b["points"] else p
                for name, p in a["points"].items()
            }
        }
    return a
