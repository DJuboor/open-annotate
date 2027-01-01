"""The parts of tables as boxes, as PubTables-1M has them, for models that find rows and columns.

There are six classes. A table has a box for each row and each column, over its whole width and
height, one around the rows that are headers of columns, one for each line that is a heading of the
rows below it, and one for each other cell that covers several rows or columns. A cell of one row
and one column has no box: it is where the two cross.

Three files hold this. COCO is written and read here. PubTables-1M itself comes as Pascal VOC, with
a picture for each table, and as JSON about the PDFs of the articles, which has texts as well.
"""

from collections import defaultdict
from collections.abc import Iterator, Mapping, Sequence
from itertools import pairwise
from pathlib import PurePosixPath
from typing import Any
from xml.etree import ElementTree

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Source,
    register,
)
from openannotate_server.formats.coco import CocoFile, CocoWriter
from openannotate_server.formats.common import (
    cell_edges,
    drop_attributes,
    leave_out,
    short,
    with_empty_cells,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality

TABLE, COLUMN, ROW, HEADER, HEADING, SPANNING = _CLASSES = (
    "table",
    "table column",
    "table row",
    "table column header",
    "table projected row header",
    "table spanning cell",
)
_ENOUGH = 0.5  # of a row or column has to lie in a box that covers it, as in PubTables-1M
Edges = tuple[float, float, float, float]  # x0, y0, x1, y1

# --- Writing -----------------------------------------------------------------------------


class _Writer(CocoWriter):
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        super().__init__(archive, info)
        self._names = unique_names(info.schema.classes)

    def categories(self) -> list[dict[str, Any]]:
        """Return the classes of PubTables-1M, whatever the tables are called here."""
        return [
            {"id": n, "name": name, "supercategory": "" if name == TABLE else TABLE}
            for n, name in enumerate(_CLASSES, 1)
        ]

    def add_labels(
        self,
        file: CocoFile,
        item: ExportItem,
        labels: Sequence[ExportLabel],
        order: Mapping[str, int] | None = None,
    ) -> None:
        """Write the parts of the tables of the picture that was added last, without an order."""
        for label in labels:
            if label.kind is not Kind.TABLE:
                leave_out(self._archive, label.kind)
                continue
            if label.data.get("r"):
                self._archive.leave_out("Left out {n tables} that are turned, as boxes are not")
                continue
            drop_attributes(self._archive, label)
            x, y = label.data["x"], label.data["y"]
            for name, (x0, y0, x1, y1) in self._parts(label.data):
                box = [short(v) for v in (x + x0, y + y0, x1 - x0, y1 - y0)]
                part = {
                    "category_id": _CLASSES.index(name) + 1,
                    "bbox": box,
                    "area": short(box[2] * box[3]),
                    "segmentation": [],
                    "iscrowd": 0,
                }
                if name == TABLE:
                    part["attributes"] = {"class": self._names[label.class_id]}
                file.add_annotation(part)

    def _parts(self, data: dict[str, Any]) -> Iterator[tuple[str, Edges]]:
        w, h, cells = data["w"], data["h"], data["cells"]
        down = [0, *data.get("row_lines", ()), h]
        across = [0, *data.get("column_lines", ()), w]
        yield TABLE, (0, 0, w, h)
        yield from ((COLUMN, (a, 0, b, h)) for a, b in pairwise(across))
        yield from ((ROW, (0, a, w, b)) for a, b in pairwise(down))
        others = {
            cell["row"] + n
            for cell in cells
            if cell.get("header") != "column"
            for n in range(cell["row_span"])
        }
        heads = next((n for n in range(len(down) - 1) if n in others), len(down) - 1)
        if heads:
            yield HEADER, (0, 0, w, down[heads])
        columns = len(across) - 1
        for cell in cells:
            is_heading = (
                cell.get("header") == "row" and cell["column_span"] == columns and columns > 1
            )
            is_known = is_heading if cell.get("header") == "row" else cell["row"] < heads
            if cell.get("header") and not is_known:
                self._archive.warn(
                    "{n cells} lost the mark of a header, of a single row or of a column below "
                    "other rows. This format has no place for that"
                )
            if is_heading:
                yield HEADING, cell_edges(data, cell)
            elif cell["row_span"] > 1 or cell["column_span"] > 1:
                yield SPANNING, cell_edges(data, cell)
        if any(cell.get("text") for cell in cells):
            self._archive.warn("The texts of {n tables} are not in this format")


# --- Reading -----------------------------------------------------------------------------


def _between(parts: Sequence[tuple[float, float]]) -> list[float]:
    """Return the lines between rows or columns, halfway where there is room between two."""
    return [(a[1] + b[0]) / 2 for a, b in pairwise(parts)]


def _places(box: Edges, rows: Sequence[Edges], columns: Sequence[Edges]) -> dict[str, int] | None:
    """Return which rows and columns a box covers, or None when it is not one that a cell can."""
    down = [
        n
        for n, r in enumerate(rows)
        if min(box[3], r[3]) - max(box[1], r[1]) >= _ENOUGH * (r[3] - r[1])
    ]
    across = [
        n
        for n, c in enumerate(columns)
        if min(box[2], c[2]) - max(box[0], c[0]) >= _ENOUGH * (c[2] - c[0])
    ]
    if not down or not across:
        return None
    return {
        "row": down[0],
        "column": across[0],
        "row_span": down[-1] - down[0] + 1,
        "column_span": across[-1] - across[0] + 1,
    }


def _table(
    source: Source, parts: dict[str, list[Edges]], around: Edges | None, name: str
) -> ImportLabel | None:
    """Return a table that was made of these boxes."""
    rows = sorted(parts[ROW], key=lambda b: b[1] + b[3])
    columns = sorted(parts[COLUMN], key=lambda b: b[0] + b[2])
    if not rows or not columns:
        source.warn("Left out {n tables} without a row or a column")
        return None
    cells: list[dict[str, Any]] = []
    taken: set[tuple[int, int]] = set()
    for header, boxes in (("row", parts[HEADING]), (None, parts[SPANNING])):
        for box in boxes:
            place = _places(box, rows, columns)
            covered = place and {
                (place["row"] + i, place["column"] + j)
                for i in range(place["row_span"])
                for j in range(place["column_span"])
            }
            if not place or not covered or covered & taken:
                source.warn("Left out {n merged cells} that lie over others or outside of the rows")
                continue
            taken |= covered
            cells.append(place | ({"header": header} if header else {}))
    return ImportLabel(
        *_shape(
            rows, columns, around, cells, [_places(b, rows, columns) for b in parts[HEADER]], name
        )
    )


def _shape(
    rows: Sequence[Edges],
    columns: Sequence[Edges],
    around: Edges | None,
    cells: list[dict[str, Any]],
    headers: Sequence[dict[str, int] | None],
    name: str,
) -> tuple[str, Kind, dict[str, Any]]:
    """Return the name, kind and data of a table."""
    down = _between([(r[1], r[3]) for r in rows])
    across = _between([(c[0], c[2]) for c in columns])
    x0, y0 = min(c[0] for c in columns), min(r[1] for r in rows)
    x1, y1 = max(c[2] for c in columns), max(r[3] for r in rows)
    if around:
        x0, y0, x1, y1 = (
            *(min(around[0], x0), min(around[1], y0)),
            *(max(around[2], x1), max(around[3], y1)),
        )
    heads = {n for h in headers if h for n in range(h["row"], h["row"] + h["row_span"])}
    whole = with_empty_cells(cells, len(rows), len(columns))
    data = {
        "x": x0,
        "y": y0,
        "w": x1 - x0,
        "h": y1 - y0,
        "row_lines": [at - y0 for at in down],
        "column_lines": [at - x0 for at in across],
        "cells": [
            cell | ({"header": "column"} if cell["row"] in heads and not cell.get("header") else {})
            for cell in whole
        ],
    }
    return name, Kind.TABLE, data


def _tables(source: Source, parts: list[tuple[str, Edges, str]]) -> list[ImportLabel]:
    """Return the tables of a picture from its boxes, each given to the table that it lies in."""
    tables = [(box, name) for kind, box, name in parts if kind == TABLE]
    if not tables:  # pictures of single tables need no box around them
        tables = [((0, 0, float("inf"), float("inf")), "table")]
    of: list[dict[str, list[Edges]]] = [defaultdict(list) for _ in tables]
    for kind, box, _ in parts:
        if kind == TABLE:
            continue
        x, y = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
        for ((x0, y0, x1, y1), _), mine in zip(tables, of, strict=True):
            if x0 <= x <= x1 and y0 <= y <= y1:
                mine[kind].append(box)
                break
    found = [
        _table(source, mine, box if box[2] != float("inf") else None, name)
        for (box, name), mine in zip(tables, of, strict=True)
    ]
    return [table for table in found if table]


def _coco(source: Source, name: str, content: dict[str, Any]) -> Iterator[ImportItem]:
    names = {c["id"]: c["name"] for c in content["categories"]}
    if not {ROW, COLUMN} <= set(names.values()):
        raise ValueError(f"{name} has no classes called {ROW!r} and {COLUMN!r}")
    parts: dict[Any, list[tuple[str, Edges, str]]] = defaultdict(list)
    for a in content["annotations"]:
        x, y, w, h = a["bbox"]
        called = (a.get("attributes") or {}).get("class") or "table"
        parts[a["image_id"]].append((names[a["category_id"]], (x, y, x + w, y + h), called))
    pages: dict[str, list[dict[str, Any]]] = defaultdict(list)
    for image in content["images"]:
        pages[image.get("document") or image["file_name"]].append(image)
    for key, images in pages.items():
        labels = []
        for image in images:
            page = {"page": image["page"]} if image.get("page") is not None else {}
            for label in _tables(source, parts[image["id"]]):
                label.data |= page
                labels.append(label)
        size = images[0].get("width"), images[0].get("height")
        yield ImportItem(key, labels, size=size if all(size) else None, is_checked=True)  # type: ignore[arg-type]


def _article(source: Source, tables: list[dict[str, Any]]) -> Iterator[ImportItem]:
    """Yield the PDF that one file of the annotations of PubTables-1M is about."""
    of: dict[str, list[ImportLabel]] = defaultdict(list)
    for table in tables:
        if table.get("exclude_for_structure"):
            source.warn("Left out {n tables} that PubTables-1M says are not right")
            continue
        rows = [tuple(r["pdf_row_bbox"]) for r in table["rows"]]
        columns = [tuple(c["pdf_column_bbox"]) for c in table["columns"]]
        cells, headers = [], []
        for cell in table["cells"]:
            down, across = cell["row_nums"], cell["column_nums"]
            place = {
                "row": min(down),
                "column": min(across),
                "row_span": max(down) - min(down) + 1,
                "column_span": max(across) - min(across) + 1,
            }
            if cell.get("is_projected_row_header"):
                place |= {"header": "row"}
            elif cell.get("is_column_header"):
                place |= {"header": "column"}
            text = cell.get("pdf_text_content") or cell.get("xml_text_content")
            cells.append(place | ({"text": text.strip()} if text else {}))
        name, kind, data = _shape(rows, columns, None, cells, headers, "table")
        data["page"] = table["pdf_page_index"]
        of[table["pdf_file_name"]].append(ImportLabel(name, kind, data))
    for key, labels in of.items():
        yield ImportItem(key, labels)


def _voc(source: Source, name: str) -> ImportItem | None:
    try:
        root = ElementTree.fromstring(source.text(name))  # noqa: S314  # expat limits entities
    except ElementTree.ParseError as exc:
        raise ValueError(f"{name}: {exc}") from exc
    parts = []
    for node in root.iterfind("object"):
        kind = node.findtext("name", "").strip()
        sides = [float(node.findtext(f"bndbox/{k}") or 0) for k in ("xmin", "ymin", "xmax", "ymax")]
        parts.append((kind, tuple(sides), "table"))
    if root.tag != "annotation" or not {ROW, COLUMN} <= {kind for kind, _, _ in parts}:
        return None
    width, height = (int(float(root.findtext(f"size/{k}") or 0)) for k in ("width", "height"))
    key = root.findtext("filename", "").strip() or PurePosixPath(name).stem
    labels = _tables(source, parts)  # type: ignore[arg-type]
    return ImportItem(
        key, labels, size=(width, height) if width and height else None, is_checked=True
    )


def _read(source: Source) -> Iterator[ImportItem]:
    is_any = False
    for name in source.files(".json"):
        content = source.json(name)
        if isinstance(content, dict) and "categories" in content and "annotations" in content:
            yield from _coco(source, name, content)
            is_any = True
        elif isinstance(content, list) and content and "pdf_table_bbox" in content[0]:
            yield from _article(source, content)
            is_any = True
    for name in source.files(".xml"):
        if item := _voc(source, name):
            yield item
            is_any = True
    if not is_any:
        raise ValueError("there are no boxes of the rows and columns of tables in it")


register(
    Format(
        id="pubtables",
        name="Parts of tables (COCO, as in PubTables-1M)",
        description="A box for each table, row, column, header and merged cell, to train models "
        "that find them. Without texts. Reads PubTables-1M as well.",
        modalities=frozenset({Modality.IMAGE, Modality.DOCUMENT}),
        kinds=frozenset({Kind.TABLE}),
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "There is one file per split in annotations. Each page of a document is an image of\n"
            "its own, in points, which are 1/72 of an inch. Draw the pages at any size and scale\n"
            "the boxes with them. To learn the parts of a table, PubTables-1M cuts out its box.\n\n"
            "    from pycocotools.coco import COCO\n"
            '    coco = COCO("annotations/instances.json")\n'
            '    rows = coco.getAnnIds(catIds=coco.getCatIds(["table row"]))'
        ),
    )
)
