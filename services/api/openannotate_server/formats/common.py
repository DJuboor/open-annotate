"""What the formats for images, video and 3D share."""

import csv
import io
import itertools
import json
import math
import re
from collections import Counter
from collections.abc import Collection, Iterator, Sequence
from itertools import groupby
from typing import Any, NamedTuple
from xml.etree import ElementTree

import numpy as np
import shapely
from numpy.typing import NDArray

from openannotate_server import geometry
from openannotate_server.formats.base import Archive, ExportInfo, ExportLabel, Record, Source
from openannotate_server.labels import Kind

NOUNS = {
    Kind.BBOX: "boxes",
    Kind.POLYGON: "polygons",
    Kind.POLYLINE: "paths",
    Kind.KEYPOINTS: "skeletons",
    Kind.MASK: "masks",
    Kind.CUBOID: "cuboids",
    Kind.TABLE: "tables",
    Kind.SPAN: "spans",
    Kind.SEGMENT: "segments",
    Kind.RELATION: "relations",
    Kind.ANSWER: "answers",
}
Point = tuple[float, float]
Bitmap = NDArray[np.bool_]
MOST_PIXELS = 500_000_000  # of a picture that formats draw the labels of
AREAS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.MASK})


# Of classes that come without a color.
COLORS = [
    "#2563EB",
    "#F97316",
    "#16A34A",
    "#DB2777",
    "#9333EA",
    "#CA8A04",
    "#0891B2",
    "#DC2626",
    "#65A30D",
    "#4F46E5",
]


class Box(NamedTuple):
    """An upright box in pixels."""

    x: float
    y: float
    w: float
    h: float


# --- Names -------------------------------------------------------------------------------


def stem(name: str) -> str:
    """Return a file name with its folders but without its extension."""
    head, _, tail = name.rpartition(".")
    # Names made of the first words of a text can have a dot in them.
    return head if head and not re.search(r"[/\s]", tail) else name


def groups_of(size: int, values: Sequence[Any]) -> Iterator[tuple[Any, ...]]:
    """Yield values in groups, such as points of x and y.

    Raises:
        ValueError: If some are left over.
    """
    if len(values) % size:
        raise ValueError(f"expected groups of {size} numbers but found {len(values)}")
    return zip(*[iter(values)] * size, strict=True)


def short(value: float) -> float:
    """Round a coordinate to a thousandth of a pixel, to keep files small."""
    return round(float(value), 3)


def csv_row(values: Sequence[Any]) -> bytes:
    """Return a line of a CSV file."""
    line = io.StringIO()
    csv.writer(line, lineterminator="\n").writerow(values)
    return line.getvalue().encode()


_NOT_XML = re.compile("[\x00-\x08\x0b\x0c\x0e-\x1f\ud800-\udfff\ufffe\uffff]")


def to_xml(element: ElementTree.Element) -> str:
    """Return an element as indented text, without the characters XML does not allow."""
    ElementTree.indent(element)
    return _NOT_XML.sub("", ElementTree.tostring(element, "unicode")) + "\n"


def add_text(parent: ElementTree.Element, name: str, text: Any) -> None:
    """Add <name>text</name> to an element."""
    ElementTree.SubElement(parent, name).text = as_text(text)


def as_text(value: Any) -> str:
    """Return the value of an attribute as text, the way CVAT writes it."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list):
        return ",".join(map(str, value))
    return "" if value is None else str(value)


# --- What a format cannot hold -----------------------------------------------------------


class Once:
    """Passes each warning on once, for a track that is looked at frame by frame."""

    def __init__(self, archive: Archive | Source) -> None:
        self._archive, self._said = archive, set[str]()

    def warn(self, message: str) -> None:
        """See Archive.warn."""
        if message not in self._said:
            self._said.add(message)
            self._archive.warn(message)

    def leave_out(self, message: str) -> None:
        """Report a frame of a track that is not in the file. The others are."""
        self.warn(message)


def leave_out(archive: Archive, kind: Kind) -> None:
    """Report a label that a format has no place for."""
    message = f"Left out {{n {NOUNS[kind]}}}, which this format has no place for"
    archive.leave_out(message, is_answer=kind is Kind.ANSWER)


def leave_out_others(archive: Archive, record: Record, held: Collection[Kind]) -> None:
    """Report the labels of an item that are of none of these kinds."""
    for label in record.labels:
        if label.kind not in held:
            leave_out(archive, label.kind)


def drop_attributes(archive: Archive, label: ExportLabel, held: Collection[str] = ()) -> None:
    """Report the attributes that a format has no place for, those of keyframes too.

    A yes-or-no attribute that is no says nothing, and most labels have one: nobody ticked it.
    """
    keyframes = (k.get("attributes") or {} for k in label.data.get("keyframes", ()))
    said = {
        id_: None  # in the order of the label
        for attributes in (label.attributes, *keyframes)
        for id_, value in attributes.items()
        if id_ not in held and value not in (None, False, "", [])
    }
    for id_ in said:
        name = archive.attribute_names.get((label.class_id, id_), id_)
        archive.warn(f'"{name}" was dropped from {{n labels}}')


def warn_about_canary(archive: Archive, info: ExportInfo) -> None:
    """Report that a format cannot mark every record."""
    if info.canary:
        archive.warn("The canary string is only in README.txt, as this format has no place for it")


def fits_in_one_picture(archive: Archive, record: Record) -> bool:
    """Return whether a picture of all labels is small enough for memory, or report that not."""
    if (record.item.width or 0) * (record.item.height or 0) <= MOST_PIXELS:
        return True
    archive.leave_out(
        "Left out the labels of {n images} that are too large to be drawn as one picture. GeoJSON "
        "and COCO have room for them",
        len(record.labels),
    )
    return False


def box_of(archive: Archive | Once, kind: Kind, data: dict[str, Any]) -> Box | None:
    """Return a shape as an upright box, and report what was lost. An empty mask has none."""
    x0, y0, x1, y1 = geometry.bounds_of(kind, data)
    if kind == Kind.MASK and x1 == 0:
        archive.leave_out("Left out {n masks} without a single pixel")
        return None
    if kind in (Kind.BBOX, Kind.TABLE) and data.get("r"):
        archive.warn("Rotation was dropped from {n boxes}")
    if kind != Kind.BBOX:
        archive.warn(f"Kept only the box around {{n {NOUNS[kind]}}}")
    return Box(x0, y0, x1 - x0, y1 - y0)


def warn_about_edges(archive: Archive, box: Box, size: tuple[float, float]) -> None:
    """Report a shape that goes beyond the image, in a format that ends there."""
    if min(box.x, box.y) < -1 or box.x + box.w > size[0] + 1 or box.y + box.h > size[1] + 1:
        archive.warn("Cut {n labels} at the edge of the image, because this format ends there")


def size_of(archive: Archive, record: Record) -> tuple[int, int] | None:
    """Return width and height, or None after reporting that they are needed and not known."""
    if record.item.width and record.item.height:
        return record.item.width, record.item.height
    if record.labels:
        archive.leave_out(
            "Left out the labels of {n images} whose size is not known yet", len(record.labels)
        )
    return None


# --- Tables ------------------------------------------------------------------------------


def with_empty_cells(cells: list[dict[str, Any]], rows: int, columns: int) -> list[dict[str, Any]]:
    """Return the cells of a table with an empty one at each place that none of them covers."""
    taken = {
        (cell["row"] + i, cell["column"] + j)
        for cell in cells
        for i in range(cell["row_span"])
        for j in range(cell["column_span"])
    }
    places = itertools.product(range(rows), range(columns))
    return cells + [{"row": i, "column": j} for i, j in places if (i, j) not in taken]


def cell_edges(data: dict[str, Any], cell: dict[str, Any]) -> tuple[float, float, float, float]:
    """Return where a cell begins and ends inside the box of its table: x0, y0, x1, y1."""
    across = [0, *data.get("column_lines", ()), data["w"]]
    down = [0, *data.get("row_lines", ()), data["h"]]
    row, column = cell["row"], cell["column"]
    return (
        across[column],
        down[row],
        across[column + cell.get("column_span", 1)],
        down[row + cell.get("row_span", 1)],
    )


# --- Shapes ------------------------------------------------------------------------------


def outlines_of(data: dict[str, Any]) -> tuple[list[list[Point]], bool, float]:
    """Return the separate outlines of a polygon, whether it has holes, and its area."""
    rings = data["rings"]
    if len(rings) == 1:
        region = shapely.Polygon(rings[0])
        if region.is_valid:
            return rings, False, region.area
    parts = geometry.parts_of(data)
    has_holes = any(len(p) > 1 for p in parts)
    area = sum(shapely.Polygon(p[0], p[1:]).area for p in parts)
    # Rings that neither touch nor nest are the parts already, in the order they were drawn.
    outlines = rings if len(parts) == len(rings) and not has_holes else [p[0] for p in parts]
    return outlines, has_holes, area


def united(rings: list[list[Any]]) -> list[list[Any]]:
    """Return outlines that count together where they overlap, as rings where that would be a hole.

    Other programs fill the outlines of an object one by one. Ours are filled with the even-odd
    rule, see labels.Polygon.
    """
    if len(rings) == 1:
        return rings
    parts = [shapely.make_valid(shapely.Polygon(r)) for r in rings]
    region = shapely.union_all(parts)
    if region.area > sum(p.area for p in parts) - 1e-6:
        return rings
    pieces = getattr(region, "geoms", [region])
    return [
        [list(point) for point in ring.coords[:-1]]
        for piece in pieces
        if isinstance(piece, shapely.Polygon)
        for ring in (piece.exterior, *piece.interiors)
    ]


def box_from_corners(corners: Sequence[Sequence[float]]) -> dict[str, float]:
    """Return the box with these four corners, given in order from the unrotated top left.

    They go clockwise, as seen in the picture. If not, they are taken the other way round.
    """
    (ax, ay), (bx, by), (cx, cy), (dx, dy) = corners
    if (cx - ax) * (dy - by) < (cy - ay) * (dx - bx):
        (bx, by), (dx, dy) = (dx, dy), (bx, by)
    width = (math.dist((ax, ay), (bx, by)) + math.dist((dx, dy), (cx, cy))) / 2
    height = (math.dist((bx, by), (cx, cy)) + math.dist((ax, ay), (dx, dy))) / 2
    middle_x, middle_y = (ax + bx + cx + dx) / 4, (ay + by + cy + dy) / 4
    angle = math.degrees(math.atan2(by - ay + cy - dy, bx - ax + cx - dx))
    box = {"x": middle_x - width / 2, "y": middle_y - height / 2, "w": width, "h": height}
    # Corners that were rounded are a little off, which does not make it a turned box.
    is_upright = math.radians(abs(angle)) * max(width, height) < 0.01
    return box if is_upright else box | {"r": angle}


def ellipse(cx: float, cy: float, rx: float, ry: float, degrees: float = 0) -> dict[str, Any]:
    """Return an ellipse as a polygon of 64 points."""
    cos, sin = math.cos(math.radians(degrees)), math.sin(math.radians(degrees))
    ring = []
    for i in range(64):
        x, y = rx * math.cos(i * math.pi / 32), ry * math.sin(i * math.pi / 32)
        ring.append([cx + x * cos - y * sin, cy + x * sin + y * cos])
    return {"rings": [ring]}


def most_common_of(answers: Sequence[Any]) -> Any:
    """Return the answer that most people gave, the first of them when there is a tie."""
    count = Counter(json.dumps(answer, sort_keys=True) for answer in answers)
    return json.loads(count.most_common(1)[0][0])


def is_set(label: ExportLabel, name: str) -> bool:
    """Return whether a yes-or-no attribute such as "occluded" is on."""
    return label.attributes.get(name) is True


# --- Video -------------------------------------------------------------------------------


class Moment(NamedTuple):
    """A track at one frame."""

    frame: int
    shape: dict[str, Any]
    attributes: dict[str, Any]
    is_hidden: bool
    is_keyframe: bool


def every_frame(track: dict[str, Any], frame_count: int | None) -> Iterator[Moment]:
    """Follow a track from its first keyframe to its end, or that of the video."""
    keyframes = track["keyframes"]
    end = track.get("end_frame")
    if end is None:
        end = max(keyframes[-1]["frame"], (frame_count or 0) - 1)
    for n, keyframe in enumerate(keyframes):
        # Two keyframes are all that matters in between, so long tracks stay quick.
        pair = {"keyframes": keyframes[n : n + 2]}
        following = keyframes[n + 1]["frame"] if n + 1 < len(keyframes) else end + 1
        for frame in range(keyframe["frame"], following):
            found = geometry.shape_at(pair, frame)
            shape, attributes = found or (keyframe["shape"], keyframe.get("attributes") or {})
            is_keyframe = frame == keyframe["frame"]
            yield Moment(frame, shape, attributes, found is None, is_keyframe)


def drawn(label: ExportLabel, size: tuple[int, int], slices: int) -> Iterator[tuple[int, Bitmap]]:
    """Yield the pixels [row, column] of an area on each slice of a medical image that has some.

    Args:
        label: A box, polygon or mask, as a track or as the plain shape of a single picture.
        size: Height and width of a slice.
        slices: How many there are.
    """
    if "keyframes" not in label.data:
        yield 0, geometry.rasterize(label.kind, label.data, size)
        return
    before, area = None, np.zeros(size, np.bool_)
    for moment in every_frame(label.data, slices):
        if moment.is_hidden or moment.frame >= slices:
            continue
        if moment.shape is not before:  # a mask stays the same until the next keyframe
            before, area = moment.shape, geometry.rasterize(label.kind, moment.shape, size)
        yield moment.frame, area


def track_of(seen: dict[int, tuple[dict[str, Any], dict[str, Any]]]) -> dict[str, Any]:
    """Return a track from the shape and attributes in every frame that shows the object.

    Frames without one are gaps. What follows from the keyframes around it is no keyframe itself,
    so that people can go on editing the track.
    """
    frames = sorted(seen)
    keyframes: list[dict[str, Any]] = []
    starts = [n for n, f in enumerate(frames) if n == 0 or f > frames[n - 1] + 1]
    for start, end in zip(starts, [*starts[1:], len(frames)], strict=True):
        if keyframes:
            gap = {"frame": frames[start - 1] + 1, "hidden": True}
            keyframes.append(keyframes[-1] | gap)
        for frame in _needed(frames[start:end], seen):
            shape, attributes = seen[frame]
            keyframes.append({"frame": frame, "shape": shape, "attributes": attributes})
    return {"keyframes": keyframes, "end_frame": frames[-1]}


def thinned(track: dict[str, Any], off: float) -> dict[str, Any]:
    """Return a track without the keyframes that its boxes can do without.

    Args:
        track: What a track label holds.
        off: How many pixels an edge or the size of a box may be from where it was.
    """
    keyframes = track["keyframes"]
    kept: list[dict[str, Any]] = []
    for is_hidden, run in groupby(keyframes, key=lambda k: bool(k.get("hidden"))):
        some = list(run)
        if not is_hidden:
            seen = {k["frame"]: (k["shape"], k.get("attributes") or {}) for k in some}
            needed = set(_needed(list(seen), seen, off))
            some = [k for k in some if k["frame"] in needed]
        kept += some
    return track | {"keyframes": kept}


_CLOSE = 0.01  # pixels


def _needed(
    frames: list[int],
    seen: dict[int, tuple[dict[str, Any], dict[str, Any]]],
    close: float = _CLOSE,
) -> Iterator[int]:
    """Yield the frames that the others follow from, in one pass over frames without a gap.

    From the last keyframe on, each box leaves a range of slopes that pass it by closely enough.
    The next keyframe can be at any frame that lies within all of them.
    """

    def slopes(start: int, frame: int, off: float) -> list[float]:
        a, b = seen[start][0], seen[frame][0]
        return [(b[k] - a[k] + off) / (frame - start) for k in "xywh"]

    start = previous = frames[0]
    yield start
    low, high = [-math.inf] * 4, [math.inf] * 4
    for frame in frames[1:]:
        shape, attributes = seen[frame]
        if "w" in shape and not shape.get("r") and not seen[start][0].get("r"):
            middle = slopes(start, frame, 0)
            if not all(a <= m <= b for a, m, b in zip(low, middle, high, strict=True)):
                start = previous
                yield start
                low, high = [-math.inf] * 4, [math.inf] * 4
            low = list(map(max, low, slopes(start, frame, -close)))
            high = list(map(min, high, slopes(start, frame, close)))
            is_needed = attributes != seen[start][1]
        else:
            is_needed = seen[frame] != seen[start]
        if is_needed:
            start = frame
            yield start
            low, high = [-math.inf] * 4, [math.inf] * 4
        previous = frame
    if start != previous and "w" in seen[previous][0]:
        yield previous
