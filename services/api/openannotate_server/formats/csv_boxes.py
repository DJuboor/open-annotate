"""Tables with one row per box, for spreadsheets and pandas."""

import csv
import io
import json
import re
from collections.abc import Callable, Collection, Iterable, Iterator, Sequence
from contextlib import suppress
from itertools import chain, islice
from math import inf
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
    Once,
    as_text,
    box_of,
    csv_row,
    every_frame,
    leave_out,
    short,
    track_of,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.items import media_type_of, modality_of
from openannotate_server.labels import TRACKABLE, Kind, Modality
from openannotate_server.rows import BadFile, Report, read_excel, separator_of

_COLUMNS = [
    "image",
    "split",
    "frame",
    "page",
    "track",
    "class",
    "x",
    "y",
    "width",
    "height",
    "rotation",
    "confidence",
    "attributes",
    "image_width",
    "image_height",
    "label_id",
]
_ATTRIBUTE = "attribute: "  # before its name, in a column of its own


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._attributes = AttributeNames(info.schema)
        self._target = archive.open("labels.csv")
        # The same as in the column with JSON, which keeps numbers and lists what they are.
        columns = dict.fromkeys(
            f"{_ATTRIBUTE}{name}"
            for c in info.schema.classes
            for name in self._attributes.of(c.id, {a.id: None for a in c.attributes})
        )
        self._columns = [*_COLUMNS, *columns, *["canary"] * bool(info.canary)]
        self._target.write(csv_row(self._columns))

    def add(self, record: Record) -> None:
        item = {
            "image": record.item.key,
            "split": record.split,
            "image_width": record.item.width,
            "image_height": record.item.height,
            "canary": record.canary,
        }
        frames = record.item.frame_count
        labels = enumerate(record.labels, 1)
        rows = [row for n, label in labels for row in self._rows(label, n, frames)]
        # An item without boxes gets a row too, or nobody could tell that it was looked at.
        for row in rows or [{}]:
            self._target.write(csv_row([(item | row).get(c) for c in self._columns]))

    def _rows(
        self, label: ExportLabel, n: int, frame_count: int | None
    ) -> Iterator[dict[str, Any]]:
        if label.kind not in TRACKABLE | {Kind.TABLE}:
            leave_out(self._archive, label.kind)
            return
        row = {
            "class": self._names[label.class_id],
            "confidence": label.confidence,
            "label_id": label.id,
        }
        if "keyframes" not in label.data:
            values = self._attributes.of(label.class_id, label.attributes)
            yield from self._row(row, label.kind, label.data, values, self._archive)
            return
        once = Once(self._archive)
        for moment in every_frame(label.data, frame_count):
            if not moment.is_hidden:
                place = row | {"frame": moment.frame, "track": n}
                values = label.attributes | moment.attributes
                values = self._attributes.of(label.class_id, values)
                yield from self._row(place, label.kind, moment.shape, values, once)

    def _row(
        self,
        row: dict[str, Any],
        kind: Kind,
        data: dict[str, Any],
        attributes: dict[str, Any],
        report: Archive | Once,
    ) -> Iterator[dict[str, Any]]:
        if kind == Kind.BBOX:
            box = (data["x"], data["y"], data["w"], data["h"])
        else:
            box = box_of(report, kind, data)
        if box is not None:
            values = dict(zip(("x", "y", "width", "height"), map(short, box), strict=True))
            values |= {"rotation": short(data.get("r") or 0), "page": data.get("page")}
            if attributes:
                values["attributes"] = json.dumps(attributes, ensure_ascii=False)
                values |= {f"{_ATTRIBUTE}{n}": as_text(v) for n, v in attributes.items()}
            yield row | values

    def finish(self) -> None:
        """Everything is written already."""


# --- Reading -----------------------------------------------------------------------------

# What programs call the columns, in small letters and without spaces, dashes and underscores.
_CORNERS = [
    ("xmin", "ymin", "xmax", "ymax"),
    ("x1", "y1", "x2", "y2"),
    ("left", "top", "right", "bottom"),
]
_SIZES = [
    ("x", "y", "w", "h"),
    ("x", "y", "width", "height"),
    ("xmin", "ymin", "width", "height"),
    ("left", "top", "width", "height"),
]
_LISTED = ("bbox", "box", "boundingbox")  # all four numbers in one column
_IMAGE = ("image", "key", "filename", "imagename", "imagepath", "filepath", "path", "file")
_IMAGE += ("img", "imgname", "imageid")
_CLASS = ("class", "classname", "label", "labelname", "category", "categoryname", "name")
_CLASS += ("classid", "categoryid")
_SCORE = ("confidence", "score")
_CROWD = ("isgroupof", "iscrowd")
# Open Images says 1 for yes, 0 for no and -1 when nobody knows.
_FLAGS = {
    "isoccluded": "occluded",
    "istruncated": "truncated",
    "isdepiction": "depiction",
    "isinside": "inside",
}
_WITHOUT_NAMES = ["image", "x1", "y1", "x2", "y2", "class", "width", "height"]  # keras-retinanet
_BOOKS = (".xlsx", ".xls", ".ods")
_AHEAD = 5000  # rows that say what the numbers of a box mean
_CODE = re.compile(r"/[mgt]/\w+")  # of a class in Open Images


# A label, and its shape and attributes by frame.
_Track = tuple[ImportLabel, dict[int, tuple[dict[str, Any], dict[str, Any]]]]


def _plain(title: str) -> str:
    title = title.strip().lower()
    return title if title.startswith(_ATTRIBUTE) else re.sub(r"[\W_]+", "", title)


def _with_comma(text: str) -> float:
    """Read a number as Excel writes it where a comma stands before the decimals."""
    return float(text.replace(",", "."))


class _Table:
    """A table in a file: its columns, and its rows as text."""

    def __init__(self, source: Source, name: str) -> None:
        self.name = name
        self.number: Callable[[str], float] = float
        self.has_names = True
        self._source, self._book = source, None
        if name.lower().endswith(_BOOKS):
            report = Report()
            with source.open(name) as file:
                try:
                    self._book = list(read_excel(file, report))  # type: ignore[arg-type]
                except BadFile as exc:
                    raise ValueError(f"{name}: {exc}") from exc
            self._notes = report.notes
            self.titles = list(dict.fromkeys(title for _, row in self._book for title in row))
        else:
            self._notes = []
            with source.open(name) as file:
                first = io.TextIOWrapper(file, "utf-8-sig", newline="").readline()
            self._apart = separator_of(first)
            if self._apart == ";":
                self.number = _with_comma
            self.titles = next(csv.reader([first], delimiter=self._apart), [])
            self.has_names = not self._is_data(self.titles)
        self.columns = [_plain(t) for t in self.titles]
        if not self.has_names:
            self.columns = _WITHOUT_NAMES[: len(self.titles)]

    def _is_data(self, cells: list[str]) -> bool:
        """Return whether the first line is a box already, or a picture without any."""
        if len(cells) not in (6, 8) or self._is_number(cells[0]):
            return False
        if not any(cells[1:6]):
            return modality_of(media_type_of(cells[0])) is Modality.IMAGE
        return all(map(self._is_number, [*cells[1:5], *cells[6:]]))

    def _is_number(self, text: str) -> bool:
        try:
            self.number(text)
        except ValueError:
            return False
        return True

    def rows(self) -> Iterator[tuple[int, dict[str, str]]]:
        """Yield each row with its number in the file."""
        for note in self._notes:
            self._source.warn(note)
        if self._book is not None:
            nothing = dict.fromkeys(self.columns, "")
            for number, row in self._book:
                yield number, nothing | {_plain(title): str(value) for title, value in row.items()}
            return
        with self._source.open(self.name) as file:
            text = io.TextIOWrapper(file, "utf-8-sig", newline="")
            rows = csv.DictReader(text, self.columns, delimiter=self._apart)
            try:
                if self.has_names:
                    next(rows, None)
                for row in rows:
                    yield rows.line_num, row
            except csv.Error as exc:
                raise ValueError(f"{self.name}, line {rows.line_num}: {exc}") from exc


def _first_of(names: Sequence[str], columns: Collection[str]) -> str | None:
    return next((name for name in names if name in columns), None)


class _Boxes:
    """Knows which columns of a table hold the box, and what its numbers mean."""

    def __init__(self, table: _Table) -> None:
        columns = table.columns
        self._number = table.number
        image = _first_of(_IMAGE, columns)
        if image is None:
            raise ValueError("the first line names no column for the image. Call it image")
        self.image = image
        self.class_ = _first_of(_CLASS, columns)
        four = [(names, True) for names in _CORNERS] + [(names, False) for names in _SIZES]
        self.columns, self.are_corners = next(
            ((names, corners) for names, corners in four if set(names) <= set(columns)), ((), False)
        )
        self.listed = None if self.columns else _first_of(_LISTED, columns)
        if self.listed:
            self.columns = (self.listed,)
        if not self.columns:
            raise ValueError(
                "there are no columns for the box. Use x, y, width and height in pixels"
            )
        self.size = next(
            (
                pair
                for pair in (("imagewidth", "imageheight"), ("width", "height"))
                if set(pair) <= set(columns) and not set(pair) & set(self.columns)
            ),
            None,
        )
        self.are_shares = False

    def look(self, rows: Iterable[dict[str, str]]) -> None:
        """Find out from the first rows what the numbers mean."""
        boxes = []
        for row in rows:
            with suppress(ValueError, OverflowError):  # reading the row says what is wrong with it
                if numbers := self._numbers(row):
                    boxes.append((numbers, self.size_of(row)))
        everything = [n for numbers, _ in boxes for n in numbers]
        self.are_shares = (
            bool(everything)
            and max(everything) < 2  # some go a little beyond the edge
            and not all(n.is_integer() for n in everything)
        )
        if self.listed:
            # Width and height can be less than x and y, and two corners together lie outside.
            self.are_corners = not any(c < a or d < b for (a, b, c, d), _ in boxes) and any(
                a + c > 1.01 * width or b + d > 1.01 * height
                for (a, b, c, d), size in boxes
                for width, height in [(1, 1) if self.are_shares else size or (inf, inf)]
            )

    def _numbers(self, row: dict[str, str]) -> list[float] | None:
        """Return the four numbers of a row, or None when it has no box."""
        cells = [row[name] for name in self.columns]
        if None in cells:
            raise ValueError("this line has too few columns")
        if self.listed is None:
            return [self._number(cell) for cell in cells] if any(cells) else None
        found = [float(n) for n in re.split(r"[\s,;]+", cells[0].strip(" []()")) if n]
        if len(found) not in (0, 4):
            raise ValueError(f"{self.listed} has {len(found)} numbers in place of four")
        return found or None

    def of(self, row: dict[str, str]) -> dict[str, float] | None:
        """Return the box of a row, or None when it has none."""
        numbers = self._numbers(row)
        if numbers is None:
            return None
        a, b, c, d = numbers
        if self.are_corners:
            c, d = c - a, d - b
        return {"x": a, "y": b, "w": c, "h": d}

    def size_of(self, row: dict[str, str]) -> tuple[int, int] | None:
        """Return the width and height of the image of a row, when it says them."""
        width, height = (row.get(name) for name in self.size or ("", ""))
        return (int(self._number(width)), int(self._number(height))) if width and height else None


def _names_in(table: _Table, source: Source) -> dict[str, str] | None:
    """Return the names of codes in a table that has only those, or None when it is another.

    The one of Open Images has a code and a name in each row. That of keras-retinanet has a name and
    its number, so it only lists the classes.
    """
    if len(table.titles) != 2:
        return None
    has_header = table.columns == ["labelname", "displayname"]
    is_list = table.titles[1].strip().isdecimal()
    if not (has_header or is_list or _CODE.match(table.titles[0])):
        return None
    table.has_names = has_header
    table.columns = ["code", "name"]
    found = {row["code"]: row["name"] or "" for _, row in table.rows()}
    if is_list:
        source.classes |= dict.fromkeys(found)
        return {}
    return found


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".csv", ".tsv", *_BOOKS)
    if not files:
        raise ValueError("there is no .csv file in it")
    tables: list[tuple[_Table, _Boxes]] = []
    names: dict[str, str] = {}
    others: list[str] = []
    problem: ValueError | None = None
    for name in files:
        table = _Table(source, name)
        if (found := _names_in(table, source)) is not None:
            names |= found
            continue
        try:
            tables.append((table, _Boxes(table)))
        except ValueError as exc:
            others.append(name)
            problem = problem or ValueError(f"{name}, line 1: {exc}")
    if not tables:
        raise problem or ValueError("there is no table with boxes in it")
    for name in others:
        source.warn(f"Left out {name}, which has no columns for boxes")
    for table, boxes in tables:
        yield from _items(table, boxes, source, names)


def _items(
    table: _Table, boxes: _Boxes, source: Source, names: dict[str, str]
) -> Iterator[ImportItem]:
    """Yield the images. Rows about one image that are apart are yielded apart."""
    apart = [c for c in table.columns if c.startswith(_ATTRIBUTE)]
    score = _first_of(_SCORE, table.columns)
    known = {boxes.image, boxes.class_, score, *boxes.columns, *(boxes.size or ()), "canary"}
    known |= {*map(_plain, _COLUMNS), *_CROWD, *_FLAGS, *apart}
    if table.has_names:
        pairs = zip(table.titles, table.columns, strict=True)
        if ignored := [title.strip() for title, column in pairs if column and column not in known]:
            source.warn(f"Ignored columns that are not known here: {', '.join(ignored[:10])}")
    rows = table.rows()
    ahead = list(islice(rows, _AHEAD))
    boxes.look(row for _, row in ahead)
    if boxes.listed:
        edges = "the left, top, right and bottom edge"
        what = edges if boxes.are_corners else "x, y, width and height"
        source.warn(f"Took the four numbers in the column {boxes.listed} as {what}")
    has_told = False
    current: ImportItem | None = None
    tracks: dict[str, _Track] = {}
    for line, row in chain(ahead, rows):
        try:
            key, data, size = row[boxes.image], boxes.of(row), boxes.size_of(row)
            if not key:
                raise ValueError("this line does not say which image it is about")
            name = (row[boxes.class_] or "") if boxes.class_ else "Object"
            label = None
            if data and name:
                label = _label(row, names.get(name, name), data, apart, score, table.number)
        except (ValueError, OverflowError) as exc:
            raise ValueError(f"{table.name}, line {line}: {exc}") from exc
        if current is None or key != current.key:
            if current:
                yield _finished(current, tracks)
            current, tracks = ImportItem(key, [], size=size, is_checked=True), {}
            if boxes.are_shares:
                current.size, current.relative = None, True
        if label is None:
            if data or (name and boxes.class_):
                has, lacks = ("box", "class") if data else ("class", "box")
                source.warn(f"Left out {{n rows}} with a {has} and no {lacks}")
                current.is_unread = True
            continue
        if not has_told and _CODE.fullmatch(label.class_name):
            has_told = True
            source.warn(
                f"The file has codes such as {label.class_name} in place of names. To get the "
                "names, add the table of class descriptions of Open Images to it"
            )
        source.has_crowds |= "crowd" in label.attributes
        if row.get("track") and row.get("frame"):
            first, seen = tracks.setdefault(row["track"], (label, {}))
            seen[int(table.number(row["frame"]))] = (label.data, label.attributes)
            if first is not label:
                continue
        current.labels.append(label)
    if current:
        yield _finished(current, tracks)


def _label(
    row: dict[str, str],
    class_name: str,
    data: dict[str, Any],
    apart: list[str],
    score: str | None,
    number: Callable[[str], float],
) -> ImportLabel:
    """Return the label of a row with a box."""
    if turn := number(row.get("rotation") or "0"):
        data["r"] = turn
    if row.get("page"):
        data["page"] = int(row["page"])
    attributes = _attributes(row, apart)
    attributes |= {name: True for column, name in _FLAGS.items() if _is_yes(row.get(column))}
    if any(_is_yes(row.get(column)) for column in _CROWD):
        attributes["crowd"] = True
    return ImportLabel(
        class_name,
        Kind.BBOX,
        data,
        attributes=attributes,
        confidence=number(row[score]) if score and row[score] else None,
    )


def _is_yes(cell: str | None) -> bool:
    return (cell or "").strip().lower() in ("1", "1.0", "true")


def _attributes(row: dict[str, str], apart: list[str]) -> dict[str, Any]:
    """Return the attributes in JSON, and what somebody changed in the columns next to it."""
    found = json.loads(row.get("attributes") or "{}")
    names = {name.lower(): name for name in found}
    for column in apart:
        name = column.removeprefix(_ATTRIBUTE)
        name = names.get(name, name)
        if row[column] and row[column] != as_text(found.get(name)):
            found[name] = row[column]
        elif not row[column]:
            found.pop(name, None)
    return found


def _finished(item: ImportItem, tracks: dict[str, _Track]) -> ImportItem:
    for label, seen in tracks.values():
        label.data, label.attributes = track_of(seen), {}
    item.is_unread &= not item.labels
    return item


register(
    Format(
        id="csv",
        name="Table of boxes",
        description="A CSV with one row per box, for spreadsheets and pandas.",
        modalities=frozenset({Modality.IMAGE, Modality.VIDEO, Modality.DOCUMENT, Modality.VOLUME}),
        kinds=frozenset({Kind.BBOX}),
        writer=_Writer,
        reader=_read,
        how_to_load=(
            "labels.csv has one row per box. x and y are the top left corner in pixels, rotation\n"
            "is in degrees clockwise around the center. An image without boxes has one row in\n"
            "which class is empty. For video there is one row for every frame in which an object\n"
            "is visible, and for scans one for every slice; frames and slices count from 0.\n"
            "Each attribute has a column, and attributes has all of them as JSON.\n\n"
            "    import pandas\n"
            '    boxes = pandas.read_csv("labels.csv")'
        ),
    )
)
