"""Tables in documents and pictures: as HTML, as CSV, and as JSON with the place of every cell.

The HTML of an item shows its tables in a browser, and reads back as the same tables: what HTML has
no word for, which is where the table is and where its lines are, is in an attribute of its own.
HTML from elsewhere has no places. Its tables get the whole picture, or the whole first page, with
rows and columns of the same size, to be pulled to where they belong.
"""

import html
import json
from collections.abc import Iterator
from html.parser import HTMLParser
from pathlib import PurePosixPath
from typing import Any

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    cell_edges,
    csv_row,
    drop_attributes,
    leave_out,
    short,
    warn_about_canary,
    with_empty_cells,
)
from openannotate_server.formats.language import write_line
from openannotate_server.formats.names import unique_names
from openannotate_server.geometry import corners
from openannotate_server.labels import MOST_PLACES, Kind, Modality

_PLACE = ("page", "x", "y", "w", "h", "r", "row_lines", "column_lines")
_STYLE = (
    "body{font:15px/1.5 system-ui,sans-serif;margin:2rem;color-scheme:light dark}"
    "table{border-collapse:collapse;margin:0 0 2rem}"
    "th,td{border:1px solid #8888;padding:.3rem .6rem;text-align:left;vertical-align:top;"
    "white-space:pre-line}th{font-weight:600;background:#8882}"
)

# --- Writing -----------------------------------------------------------------------------


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        warn_about_canary(archive, info)

    def add(self, record: Record) -> None:
        tables = [label for label in record.labels if label.kind is Kind.TABLE]
        ids = {str(label.id) for label in tables}
        joined: dict[str, list[dict[str, str]]] = {}
        for label in record.labels:
            if label.kind is Kind.RELATION and {label.data["source"], label.data["target"]} <= ids:
                relation = {"relation": label.class_id, "table": label.data["target"]}
                joined.setdefault(label.data["source"], []).append(relation)
            elif label.kind is not Kind.TABLE:
                leave_out(self._archive, label.kind)
        tables.sort(key=lambda t: (t.data.get("page") or 0, t.data["y"], t.data["x"]))
        folder = f"{record.split}/" if record.split else ""
        parts = []
        for n, table in enumerate(tables, 1):
            drop_attributes(self._archive, table)
            page = table.data.get("page")
            if page is not None:
                parts.append(f"<h2>Page {page + 1}</h2>")
            parts.append(self._as_html(table))
            self._archive.write(f"{folder}csv/{record.name}-{n}.csv", _as_csv(table.data))
            row = {"item": record.item.key, "table": str(table.id)}
            row |= {"class": self._names[table.class_id], **with_places(table.data)}
            if record.canary:
                row["canary"] = record.canary
            write_line(
                self._archive,
                f"{folder}tables.jsonl",
                row | {"joins": joined.get(row["table"], [])},
            )
        # Also of an item without any, or nobody could tell that it was looked at.
        key = html.escape(record.item.key)
        page_of_item = (
            f'<!doctype html>\n<html><head><meta charset="utf-8"><title>{key}</title>'
            f'<style>{_STYLE}</style></head>\n<body data-item="{key}">\n'
            + "".join(f"{part}\n" for part in parts)
            + "</body></html>\n"
        )
        self._archive.write(f"{folder}html/{record.name}.html", page_of_item)

    def _as_html(self, label: ExportLabel) -> str:
        data = label.data
        place = json.dumps({k: data[k] for k in _PLACE if data.get(k) is not None})
        name = html.escape(self._names[label.class_id])
        rows: list[list[str]] = [[] for _ in range(_size(data)[0])]
        for cell in data["cells"]:
            header = cell.get("header")
            tag = "th" if header else "td"
            spans = {"rowspan": cell.get("row_span", 1), "colspan": cell.get("column_span", 1)}
            about = "".join(f' {name}="{n}"' for name, n in spans.items() if n > 1)
            if header:
                about += f' scope="{"col" if header == "column" else "row"}"'
            text = html.escape(cell.get("text") or "", quote=False)
            rows[cell["row"]].append(f"<{tag}{about}>{text}</{tag}>")
        body = "\n".join(f"<tr>{''.join(row)}</tr>" for row in rows)
        about = f'data-class="{name}" data-place="{html.escape(place)}"'
        return f"<table {about}>\n{body}\n</table>"

    def finish(self) -> None:
        """Everything is written already."""


def _size(data: dict[str, Any]) -> tuple[int, int]:
    return len(data.get("row_lines") or ()) + 1, len(data.get("column_lines") or ()) + 1


def _as_csv(data: dict[str, Any]) -> bytes:
    rows, columns = _size(data)
    grid = [[""] * columns for _ in range(rows)]
    for cell in data["cells"]:
        # Only where it begins: an amount that is written twice would be counted twice.
        grid[cell["row"]][cell["column"]] = cell.get("text") or ""
    return b"".join(map(csv_row, grid))


def with_places(data: dict[str, Any]) -> dict[str, Any]:
    """Return a table with the place of each cell on the page or picture."""
    x, y = data["x"], data["y"]
    cells = []
    for cell in data["cells"]:
        x0, y0, x1, y1 = cell_edges(data, cell)
        inside = {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}
        if data.get("r"):
            place = {"corners": [[short(v) for v in p] for p in _turned(data, inside)]}
        else:
            place = {"box": [short(v) for v in (x + x0, y + y0, x1 - x0, y1 - y0)]}
        cells.append(cell | place)
    rows, columns = _size(data)
    return {k: data[k] for k in _PLACE if data.get(k) is not None} | {
        "rows": rows,
        "columns": columns,
        "cells": cells,
    }


def _turned(table: dict[str, Any], inside: dict[str, float]) -> list[tuple[float, float]]:
    """Return the corners of a part of a table, which turns with it around its middle."""
    w, h = table["w"], table["h"]
    top_left, top_right, _, bottom_left = corners(table)
    across = [(top_right[i] - top_left[i]) / w for i in (0, 1)]
    down = [(bottom_left[i] - top_left[i]) / h for i in (0, 1)]
    x0, y0 = inside["x"], inside["y"]
    x1, y1 = x0 + inside["w"], y0 + inside["h"]
    return [
        (
            top_left[0] + across[0] * x + down[0] * y,
            top_left[1] + across[1] * x + down[1] * y,
        )
        for x, y in ((x0, y0), (x1, y0), (x1, y1), (x0, y1))
    ]


# --- Reading -----------------------------------------------------------------------------


class _Reader(HTMLParser):
    """Collects the tables of a page, each as its attributes and its rows of cells."""

    def __init__(self) -> None:
        super().__init__()
        self.item: str | None = None
        self.tables: list[tuple[dict[str, str], list[list[dict[str, Any]]]]] = []
        self._depth = 0  # of tables in tables, whose words belong to the cell around them
        self._in_head = False
        self._words: list[str] | None = None

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        about = {k: v or "" for k, v in attrs}
        if tag == "body":
            self.item = about.get("data-item")
        elif tag == "table":
            self._depth += 1
            if self._depth == 1:
                self.tables.append((about, []))
        elif self._depth != 1:
            return
        elif tag in ("thead", "tbody", "tfoot"):
            self._in_head = tag == "thead"
        elif tag == "tr":
            self._end_cell()
            self.tables[-1][1].append([])
        elif tag in ("td", "th"):
            self._end_cell()
            if not self.tables[-1][1]:
                self.tables[-1][1].append([])
            self._words = []
            self.tables[-1][1][-1].append(about | {"tag": tag, "in_head": self._in_head})
        elif tag == "br" and self._words is not None:
            self._words.append("\n")

    def handle_endtag(self, tag: str) -> None:
        if tag == "table" and self._depth:
            if self._depth == 1:
                self._end_cell()
                self._in_head = False
            self._depth -= 1
        elif self._depth == 1 and tag in ("td", "th", "tr"):
            self._end_cell()
        elif self._depth == 1 and tag == "thead":
            self._in_head = False

    def handle_data(self, data: str) -> None:
        if self._words is not None:
            self._words.append(data)

    def _end_cell(self) -> None:
        if self._words is not None:
            self.tables[-1][1][-1][-1]["text"] = "".join(self._words)
            self._words = None


def _span(value: str | None, most: int) -> int:
    """Return how far a cell reaches. 0 is to the end, and what is no number is 1."""
    n = int(value) if value and value.strip().isdecimal() else 1
    return min(n or most, most)


def _cells(rows: list[list[dict[str, Any]]], *, is_exact: bool) -> tuple[list[dict], int, int]:
    """Return the cells of a table with their places, as a browser finds them, and its size."""
    cells: list[dict[str, Any]] = []
    taken: set[tuple[int, int]] = set()
    for row, line in enumerate(rows):
        column = 0
        for given in line:
            while (row, column) in taken:
                column += 1
            down = _span(given.get("rowspan"), len(rows) - row)
            across = _span(given.get("colspan"), 1000)
            while any((row, column + n) in taken for n in range(across)):
                across -= 1
            header = None
            if given["in_head"] or given["tag"] == "th":
                is_beside = given.get("scope", "").startswith("row") or (
                    not given.get("scope") and not given["in_head"] and row > 0 and column == 0
                )
                header = "row" if is_beside else "column"
            text = given.get("text", "")
            text = text if is_exact else "\n".join(" ".join(x.split()) for x in text.split("\n"))
            cells.append(
                {"row": row, "column": column, "row_span": down, "column_span": across}
                | ({"header": header} if header else {})
                | ({"text": text if is_exact else text.strip()} if text.strip() else {})
            )
            taken |= {(row + i, column + j) for i in range(down) for j in range(across)}
            if len(taken) > MOST_PLACES:
                raise ValueError(f"a table has more than {MOST_PLACES:,} cells")
            column += across
    columns = max((c for _, c in taken), default=-1) + 1
    return with_empty_cells(cells, len(rows), columns), len(rows), columns


def _read(source: Source) -> Iterator[ImportItem]:
    is_any = False
    for name in source.files(".html", ".htm"):
        reader = _Reader()
        reader.feed(source.text(name))
        reader.close()
        tables = [(about, rows) for about, rows in reader.tables if any(rows)]
        if not tables and reader.item is None:
            continue
        is_any = True
        is_placed = any("data-place" in about for about, _ in tables)
        labels = []
        for n, (about, rows) in enumerate(tables):
            try:
                place = json.loads(about["data-place"]) if "data-place" in about else None
                cells, count, across = _cells(rows, is_exact=place is not None)
            except ValueError as exc:
                raise ValueError(f"{name}, table {n + 1}: {exc}") from exc
            if place is None and is_placed:
                source.warn("Left out {n tables} that do not say where they are on the page")
                continue
            if place is None:
                source.warn(
                    "{n tables} do not say where they are. They cover the whole picture or the "
                    "first page, to be pulled to their place"
                )
                height = 1 / len(tables)
                place = {"x": 0, "y": n * height, "w": 1, "h": height} | {
                    "row_lines": [height * i / count for i in range(1, count)],
                    "column_lines": [i / across for i in range(1, across)],
                }
            data = place | {"cells": cells}
            labels.append(ImportLabel(about.get("data-class") or "table", Kind.TABLE, data))
        key = reader.item or str(PurePosixPath(name).with_suffix(""))
        yield ImportItem(key, labels, relative=bool(labels) and not is_placed, is_checked=True)
    if not is_any:
        raise ValueError("there is no HTML file with a table in it")


register(
    Format(
        id="html_tables",
        name="Tables (HTML, CSV and JSON)",
        description="Tables with their rows, columns, merged cells and headers: a page of HTML "
        "for each item, a CSV file for each table, and JSON Lines with the place of every cell.",
        modalities=frozenset({Modality.IMAGE, Modality.DOCUMENT}),
        kinds=frozenset({Kind.TABLE}),
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "html has a page for each item, which shows its tables in a browser. Merged cells\n"
            "have rowspan and colspan, and headers are th. Importing these files gives back the\n"
            "same tables.\n\n"
            "csv has a file for each table, numbered from the top of the first page to the end of\n"
            "the last. CSV has no merged cells: the text is where such a cell begins, and its\n"
            "other places are empty, so that no amount is there twice.\n\n"
            "tables.jsonl has a line for each table with the place of each of its cells: box is\n"
            "x, y, width and height in points from the top left of the page, or in pixels of the\n"
            "picture. Cells of turned tables have their four corners instead. joins says which\n"
            "table goes on in which other one.\n\n"
            "    import pandas\n"
            '    [table] = pandas.read_html("html/invoice.pdf.html")'
        ),
    )
)
