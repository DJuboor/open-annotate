"""Labels: what people, models and imports say about an item.

Make them with box, span, answer and so on. They name a class or question by its id or its name.
Coordinates are pixels of the original image from the top left, times are milliseconds, and text
offsets count characters and exclude the end, like Python slices.
"""

import uuid
from collections.abc import Iterable, Mapping, Sequence
from typing import TYPE_CHECKING, Any

from pydantic import BaseModel, ConfigDict, Field

if TYPE_CHECKING:
    import numpy as np

Point = Sequence[float]


class Label(BaseModel):
    """A label.

    Attributes:
        class_id: The class, question or relation it is of.
        kind: bbox, polygon, polyline, keypoints, mask, cuboid, table, span, segment, relation or
            answer.
        data: Where or what: {"x", "y", "w", "h"} for a box, {"value"} for an answer.
        attributes: Values by attribute id.
        confidence: How sure a model was, from 0 to 1.
        source: human, model or import.
        edited: A person changed or confirmed it after a model or an import made it.
    """

    model_config = ConfigDict(extra="allow")

    class_id: str
    kind: str
    data: dict[str, Any]
    attributes: dict[str, Any] = {}
    confidence: float | None = None
    source: str | None = None
    edited: bool = False
    id: str = Field(default_factory=lambda: str(uuid.uuid4()))

    @property
    def value(self) -> Any:
        """The answer to a question. None for everything else."""
        return self.data.get("value")

    def to_mask(self) -> "np.ndarray":
        """Return a mask as an array of bool, height by width. Needs numpy.

        >>> oa.mask("Car", np.eye(4)).to_mask().sum()
        np.int64(4)
        """
        import numpy as np

        if self.kind != "mask":
            raise ValueError(f"this label is a {self.kind}, not a mask")
        height, width = self.data["size"]
        runs = _runs_in(self.data["counts"])
        values = np.arange(len(runs)) % 2 == 1
        return np.repeat(values, runs).reshape((width, height)).T


def _label(kind: str, name: str, data: dict[str, Any], more: dict[str, Any]) -> Label:
    known = {k: more.pop(k) for k in ("confidence", "id") if k in more}
    return Label(class_id=name, kind=kind, data=data, attributes=more, **known)


def box(name: str, x: float, y: float, w: float, h: float, *, r: float = 0, **more: Any) -> Label:
    """Return a box from its top left corner and size, turned by r degrees around its center.

    What else is given are attributes, except confidence and id.

    >>> oa.box("Car", 10, 20, 100, 50, confidence=0.9, occluded=True).attributes
    {'occluded': True}
    """
    return _label("bbox", name, {"x": x, "y": y, "w": w, "h": h, "r": r}, more)


def polygon(name: str, *rings: Sequence[Point], **more: Any) -> Label:
    """Return a polygon. More rings are holes in it, or further parts of it.

    >>> oa.polygon("Roof", [(0, 0), (80, 0), (40, 30)]).kind
    'polygon'
    """
    return _label("polygon", name, {"rings": [_points(ring) for ring in rings]}, more)


def line(name: str, points: Sequence[Point], **more: Any) -> Label:
    """Return an open line through these points.

    >>> oa.line("Lane", [(0, 400), (200, 250), (320, 200)]).kind
    'polyline'
    """
    return _label("polyline", name, {"points": _points(points)}, more)


def keypoints(name: str, points: Mapping[str, Sequence[float]], **more: Any) -> Label:
    """Return the points of a skeleton by id, as (x, y) or (x, y, visibility).

    Visibility 2 is visible, and 1 is hidden behind something.

    >>> oa.keypoints("Person", {"nose": (50, 20), "left_eye": (54, 16, 1)}).data["points"]
    {'nose': [50.0, 20.0, 2], 'left_eye': [54.0, 16.0, 1]}
    """
    data = {
        k: [float(p[0]), float(p[1]), int(p[2]) if len(p) > 2 else 2] for k, p in points.items()
    }
    return _label("keypoints", name, {"points": data}, more)


def mask(name: str, pixels: "np.ndarray | Sequence[Sequence[Any]]", **more: Any) -> Label:
    """Return a mask from an array of the size of the image, true where the object is. Needs numpy.

    >>> oa.mask("Car", np.ones((2, 3))).data
    {'size': [2, 3], 'counts': '06'}
    """
    import numpy as np

    array = np.asarray(pixels).astype(bool)
    if array.ndim != 2:
        raise ValueError(f"a mask has a height and a width, but this array has {array.ndim} axes")
    flat = array.T.reshape(-1)
    changes = np.flatnonzero(np.diff(flat)) + 1
    runs = np.diff([0, *changes, flat.size]).tolist()
    runs = [0, *runs] if flat.size and flat[0] else runs  # they start with what is not there
    return _label("mask", name, {"size": list(array.shape), "counts": _written(runs)}, more)


def cuboid(
    name: str,
    center: Sequence[float],
    size: Sequence[float],
    rotation: Sequence[float] = (0, 0, 0),
    **more: Any,
) -> Label:
    """Return a box in a point cloud, in meters, with roll, pitch and yaw in degrees.

    >>> oa.cuboid("Truck", center=(12, -3, 1.5), size=(8, 2.5, 3), rotation=(0, 0, 90)).kind
    'cuboid'
    """
    data = {"center": list(center), "size": list(size), "rotation": list(rotation)}
    return _label("cuboid", name, data, more)


def table(
    name: str,
    x: float,
    y: float,
    w: float,
    h: float,
    rows: Sequence[Sequence[str | None]] = (),
    *,
    row_lines: Sequence[float] | None = None,
    column_lines: Sequence[float] | None = None,
    header_rows: int = 0,
    cells: Sequence[Mapping[str, Any]] | None = None,
    page: int | None = None,
    r: float = 0,
    **more: Any,
) -> Label:
    """Return a table: its box as in box, and the texts of its cells, row by row.

    row_lines and column_lines are where its rows and columns meet, in pixels from the top and the
    left of the box. Without them all rows are as high, and all columns as wide. Cells that go over
    several rows or columns need cells in place of rows: each a dict with row, column, row_span,
    column_span, header ("column" or "row") and text, and together they fill the table. page counts
    from 0, in documents.

    >>> rows = [["Item", "Amount"], ["Paper", "12.00"]]
    >>> prices = oa.table("Table", 40, 100, 300, 50, rows, column_lines=[220], header_rows=1)
    >>> prices.data["row_lines"], prices.data["cells"][0]
    ([25.0], {'row': 0, 'column': 0, 'header': 'column', 'text': 'Item'})
    """
    if cells is None:
        if len({len(row) for row in rows}) != 1:
            raise ValueError(
                "every row of a table needs the same number of cells, and one at least"
            )
        cells = [
            {"row": i, "column": j, "header": "column" if i < header_rows else None, "text": text}
            for i, row in enumerate(rows)
            for j, text in enumerate(row)
        ]
    many_rows = max(c["row"] + c.get("row_span", 1) for c in cells)
    many_columns = max(c["column"] + c.get("column_span", 1) for c in cells)
    data = {"x": x, "y": y, "w": w, "h": h, "r": r, "cells": [dict(c) for c in cells]}
    data["row_lines"] = _between(row_lines, h, many_rows)
    data["column_lines"] = _between(column_lines, w, many_columns)
    return _label("table", name, data | ({} if page is None else {"page": page}), more)


def _between(lines: Sequence[float] | None, size: float, parts: int) -> list[float]:
    return list(lines) if lines is not None else [size * i / parts for i in range(1, parts)]


def span(name: str, start: int, end: int, *, target: str | None = None, **more: Any) -> Label:
    """Return a part of a text. In chats, target says of which part, such as "messages/2".

    >>> text = "Ada Lovelace was born in London"
    >>> oa.span("Person", 0, len("Ada Lovelace")).data
    {'start': 0, 'end': 12}
    """
    data = {"start": start, "end": end} | ({"target": target} if target else {})
    return _label("span", name, data, more)


def segment(
    name: str,
    start_ms: float,
    end_ms: float,
    text: str | None = None,
    *,
    channels: Sequence[str] | None = None,
    hz: tuple[float, float] | None = None,
    **more: Any,
) -> Label:
    """Return a stretch of audio, video or a time series, with what is said in it.

    In time series the times may have decimals, a moment ends where it starts, and channels says
    which ones it is about. Without them it is about all. In a recording of sound, hz makes it a box
    in time and frequency: the lowest and the highest frequency. Its times may have decimals too.

    >>> oa.segment("Speech", 1200, 4800, "Hello, how can I help?").data["end_ms"]
    4800
    >>> oa.segment("Beat", 812.5, 812.5, channels=["MLII"]).data["channels"]
    ['MLII']
    >>> oa.segment("Robin", 1200, 4800.5, hz=(2000, 7500)).data["high_hz"]
    7500
    """
    data: dict[str, Any] = {"start_ms": start_ms, "end_ms": end_ms}
    data |= {"text": text} if text is not None else {}
    data |= {"channels": list(channels)} if channels is not None else {}
    data |= {"low_hz": hz[0], "high_hz": hz[1]} if hz is not None else {}
    return _label("segment", name, data, more)


def relation(name: str, source: Label, target: Label, **more: Any) -> Label:
    """Return a link from one label to another one of the same item.

    >>> ada, london = oa.span("Person", 0, 12), oa.span("Place", 25, 31)
    >>> oa.relation("Born in", ada, london).kind
    'relation'
    """
    return _label("relation", name, {"source": source.id, "target": target.id}, more)


def answer(
    question: str,
    value: Any,
    *,
    target: str | None = None,
    note: str | None = None,
    confidence: float | None = None,
) -> Label:
    """Return the answer to a question: an option, a list of them, a boolean, number or text.

    In chats, target says which part it is about, such as "responses/a".

    >>> oa.answer("Topic", "Delivery", confidence=0.8).value
    'Delivery'
    """
    data = {"value": value, "target": target, "note": note}
    data = {k: v for k, v in data.items() if v is not None or k == "value"}
    return Label(class_id=question, kind="answer", data=data, confidence=confidence)


def as_labels(given: Any) -> list[Label]:
    """Return labels from what people write: labels, dicts, or answers by question.

    >>> [label.value for label in as_labels({"topic": "delivery", "urgent": True})]
    ['delivery', True]
    """
    if given is None:
        return []
    if isinstance(given, Label):
        return [given]
    if isinstance(given, Mapping):
        if {"class_id", "kind", "data"} <= given.keys():
            return [Label.model_validate(given)]
        return [answer(str(question), value) for question, value in given.items()]
    if isinstance(given, Iterable) and not isinstance(given, str | bytes):
        return [label for one in given for label in as_labels(one)]
    raise TypeError(f"{given!r} is not a label. Use oa.answer, oa.box, oa.span and so on")


def _points(points: Iterable[Point]) -> list[list[float]]:
    return [[float(x), float(y)] for x, y in points]


# --- The run lengths of COCO: differences to the run before the last, five bits a character ---


def _written(runs: Sequence[int]) -> str:
    out = []
    for i, run in enumerate(runs):
        x = run - runs[i - 2] if i > 2 else run
        more = True
        while more:
            bits = x & 0x1F
            x >>= 5
            more = x != -1 if bits & 0x10 else x != 0
            out.append(chr((bits | 0x20 if more else bits) + 48))
    return "".join(out)


def _runs_in(counts: str) -> list[int]:
    runs: list[int] = []
    at = 0
    while at < len(counts):
        x = shift = 0
        more = True
        while more:
            bits = ord(counts[at]) - 48
            x |= (bits & 0x1F) << shift
            more, at, shift = bool(bits & 0x20), at + 1, shift + 5
            if not more and bits & 0x10:
                x |= -1 << shift
        runs.append(x + runs[-2] if len(runs) > 2 else x)
    return runs
