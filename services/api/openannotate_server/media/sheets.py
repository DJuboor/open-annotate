"""Tables of measurements: reads CSV, TSV, Excel, Parquet and JSON Lines as time series.

Every row is one moment, one column says when, and the other columns of numbers are channels.
Files come from many devices, so this module works out what it can from the first rows: what
separates the columns, whether there are names and units above them, and how time is written.

    - Time is the column that is called so, else the first one of which no number is below the one
      before it. Dates may be in a column of their own, beside the time of day.
    - Numbers are nanoseconds, microseconds, milliseconds or seconds: the name of the column says
      which ("time (ms)"), or the size of the numbers does, as with seconds since 1970.
    - A column of something else than time, such as a wavelength, keeps its name and its unit.
    - Columns of text, and those that hold labels, are no channels.
    - A workbook is written out as text first, so that all of this holds for its cells too.
"""

import csv
import io
import itertools
import json
import math
import re
import zipfile
from collections.abc import Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta
from itertools import islice
from pathlib import Path
from typing import Any, Literal, TextIO

import numpy as np
import pyarrow as pa
import pyarrow.compute as pc
import pyarrow.csv as pa_csv
import pyarrow.json as pa_json
import pyarrow.parquet as pq
from numpy.typing import NDArray
from python_calamine import CalamineSheet

from openannotate_server.media.files import Unreadable
from openannotate_server.media.recordings import Channel, Clock, Column, Recording
from openannotate_server.rows import BadFile, sheets_in

_LOOKED_AT = 200  # rows that decide what the columns are
_START = 256 * 1024  # bytes that hold them, or fewer of very wide tables
_EMPTY = ("", "nan", "na", "n/a", "null", "none", "-", "?", "#n/a", "inf", "-inf", "+inf")
_NULLS = [form for word in _EMPTY for form in {word, word.upper(), word.capitalize(), word.title()}]
_NULLS += ["NaN"]
_NUMBER = re.compile(r"^[+-]?(\d+([.,]\d*)?|[.,]\d+)([eE][+-]?\d+)?$")
_WHOLE = re.compile(r"^[+-]?\d+$")
_NOTE = re.compile(r"^\s*(#|%|//|;)\s?")

_UNITS: dict[str, tuple[str, float]] = {
    **dict.fromkeys(
        ("ns", "nanos", "nanosec", "nanosecs", "nanosecond", "nanoseconds"), ("ns", 1e-6)
    ),
    **dict.fromkeys(("us", "µs", "μs", "micros", "microsecond", "microseconds"), ("us", 1e-3)),
    **dict.fromkeys(("ms", "millis", "msec", "msecs", "millisecond", "milliseconds"), ("ms", 1.0)),
    **dict.fromkeys(("s", "sec", "secs", "second", "seconds"), ("s", 1000.0)),
    **dict.fromkeys(("min", "mins", "minute", "minutes"), ("min", 60_000.0)),
    **dict.fromkeys(("h", "hr", "hrs", "hour", "hours"), ("h", 3_600_000.0)),
    **dict.fromkeys(("d", "day", "days"), ("d", 86_400_000.0)),
}
_TIME_WORDS = {
    *("time", "times", "timestamp", "timestamps", "datetime", "date", "t", "ts", "utc", "elapsed"),
    *("epoch", "unix", "unixtime", "when", "zeit", "zeitstempel", "datum", "uhrzeit", "tijd"),
    *("fecha", "hora", "temps", "horodatage", "clock", "instant"),
}
_LABEL_WORDS = {"label", "labels", "class", "activity", "activities", "target", "annotation", "gt"}
_INDEX_WORDS = {"", "index", "idx", "row", "sample", "samples", "n", "no", "nr", "unnamed", "id"}
# Milliseconds from 1990 to 2100, for numbers that count from 1970.
_EPOCHS = (631_152_000_000, 4_102_444_800_000)

_DATE = r"(\d{1,4})[-/.](\d{1,2})[-/.](\d{1,4})"
_CLOCK = r"(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,](\d+))?)?\s*([AaPp][Mm])?"
_IS_DATE = re.compile(rf"^\[?{_DATE}$")
_IS_MOMENT = re.compile(rf"^\[?{_DATE}[T ,]+{_CLOCK}\s*(Z|UTC|[+-]\d{{2}}:?\d{{2}})?\]?$")
_IS_CLOCK = re.compile(r"^\[?-?\d+:\d{1,2}(:\d{1,2})?([.,]\d+)?\s*([AaPp][Mm])?\]?$")

Kind = Literal["number", "whole", "moment", "date", "clock", "text", "empty"]
Cells = Sequence[str]


# --- What the columns are ------------------------------------------------------------------


def _kind_of(cells: Iterable[str]) -> Kind:
    """Return what a column holds, going by some of its cells."""
    found = [c for c in (cell.strip().strip("'\"") for cell in cells) if c.casefold() not in _EMPTY]
    if not found:
        return "empty"
    if all(_WHOLE.match(c) for c in found):
        return "whole"
    if all(_NUMBER.match(c) for c in found):
        return "number"
    for kind, pattern in (("moment", _IS_MOMENT), ("date", _IS_DATE), ("clock", _IS_CLOCK)):
        if all(pattern.match(c) for c in found):
            return kind  # type: ignore[return-value]
    # A word among many numbers, such as "error", is a value that is missing.
    if len(found) >= 10 and sum(bool(_NUMBER.match(c)) for c in found) >= 0.9 * len(found):
        return "number"
    return "text"


def split_name(title: str) -> tuple[str, str | None]:
    """Split "Speed (km/h)", "speed [km/h]" or "Speed, km/h" into a name and a unit."""
    title = title.strip().strip("'\"").strip()
    if found := re.match(r"^(.+?)\s*[(\[{]([^()\[\]{}]{1,24})[)\]}]$", title):
        return found[1].strip(), found[2].strip() or None
    if found := re.match(r"^(.+?),\s+([^\s,]{1,8})$", title):
        return found[1].strip(), found[2]
    return title, None


def _words(name: str) -> list[str]:
    apart = re.sub(r"(?<=[a-z0-9])(?=[A-Z])", " ", name)
    return [w for w in re.split(r"[^0-9a-zA-Zµμ]+", apart.casefold()) if w]


def _is_time(name: str) -> bool:
    words = _words(name)
    return (
        bool(_TIME_WORDS & set(words))
        or (
            bool(words) and any(w.startswith(("time", "date")) or w.endswith("time") for w in words)
        )
        or (len(words) == 1 and words[0] in _UNITS and len(words[0]) > 1)
    )


def _unit_in(name: str, unit: str | None) -> tuple[str, float] | None:
    """Return the unit of time that a column is in, if its title says so."""
    if unit and (found := _UNITS.get(unit.casefold())):
        return found
    for word in reversed(_words(name)):
        if (len(word) > 1 or word == "s") and (found := _UNITS.get(word)):
            return found
    return None


@dataclass
class Table:
    """How to read a file, and what its columns are."""

    names: list[str]
    units: list[str | None]
    kinds: list[Kind]
    rows: list[list[str]]  # the first ones
    time: list[int] = field(default_factory=list)  # one column, or a date and a time of day
    # For text only
    skip: int = 0  # lines above the first row
    delimiter: str = ","
    comma: bool = False  # 1,5 is one and a half
    quote: str = '"'
    encoding: str = "utf8"
    start: float | None = None  # seconds since 1970, and samples a second, as some devices write
    rate: float | None = None

    @property
    def channels(self) -> list[int]:
        """Return the columns that hold measurements."""
        taken = set(self.time)
        if self.time:
            taken |= {i for i, n in enumerate(self.names) if self._counts_rows(i, n)}
        return [
            i
            for i, kind in enumerate(self.kinds)
            if i not in taken
            and kind in ("number", "whole", "empty")
            and not (kind == "whole" and set(_words(self.names[i])) & _LABEL_WORDS)
        ]

    def _counts_rows(self, i: int, name: str) -> bool:
        """Return whether a column only numbers the rows, as an index that was saved along."""
        if self.kinds[i] != "whole" or not set(_words(name) or [""]) <= _INDEX_WORDS:
            return False
        values = [int(row[i]) for row in self.rows if _WHOLE.match(row[i].strip())]
        steps = {b - a for a, b in itertools.pairwise(values)}
        return steps == {1} or (not name and len(steps) == 1 and min(steps) > 0)


def _choose_time(table: Table) -> list[int]:
    """Return the column that says when, or a date with the time of day beside it, or nothing."""
    kinds, names = table.kinds, table.names
    named = [i for i, name in enumerate(names) if _is_time(name)]
    numbers = ("number", "whole")
    for i, kind in enumerate(kinds):
        if kind == "date" and (
            beside := [k for k in (i + 1, i - 1) if 0 <= k < len(kinds) and kinds[k] == "clock"]
        ):
            return [i, beside[0]]
    for wanted in (("moment",), ("clock",), ("date",), numbers):
        for i in named:
            if kinds[i] in wanted and (wanted != numbers or _rises(table, i)):
                return [i]
    for i in named:
        # It is the time, although it goes back. Reading the file says where.
        if kinds[i] in numbers and len(_words(names[i])) == 1:
            return [i]
    for wanted in (("moment",), ("clock",), ("date",)):
        for i, kind in enumerate(kinds):
            if kind in wanted:
                return [i]
    first = 0
    if len(kinds) > 1 and kinds[first] in numbers and _rises(table, first, always=True):
        return [first]
    return []


def _rises(table: Table, i: int, *, always: bool = False) -> bool:
    """Return whether no number in a column is below the one before, or none above it."""
    cells = [row[i].strip().replace(",", ".") for row in table.rows]
    values = [float(c) for c in cells if _NUMBER.match(c)]
    pairs = list(itertools.pairwise(values))
    if len(values) < 2 or values[0] == values[-1]:
        return False
    if always:
        return all(b > a for a, b in pairs) or all(b < a for a, b in pairs)
    return all(b >= a for a, b in pairs) or all(b <= a for a, b in pairs)


# --- Text ----------------------------------------------------------------------------------


def _split(line: str, delimiter: str, quote: str) -> list[str]:
    if delimiter == " ":
        return line.split()
    return [c.strip() for c in next(csv.reader([line], delimiter=delimiter, quotechar=quote), [])]


def _is_value(cell: str) -> bool:
    return _kind_of([cell]) not in ("text", "empty")


def understand(start: bytes, *, whole: bool, signs: str = "\t;,| ") -> Table | None:
    """Work out how a text file is a table, from its beginning.

    Args:
        start: The first bytes.
        whole: They are all there are, so the last line is complete.
        signs: What can stand between two cells.

    Returns:
        None when it is no table with rows of numbers.
    """
    encoding = "utf8"
    if start.startswith(b"\xef\xbb\xbf"):
        start = start[3:]
    try:
        text = start.decode()
    except UnicodeDecodeError as exc:
        if exc.start < len(start) - 4:
            encoding = "cp1252"
            text = start.decode("cp1252", "replace")
        else:  # the end cuts a character in half
            text = start[: exc.start].decode()
    if "\0" in text:
        return None
    lines = text.splitlines()
    if not whole and lines:
        lines = lines[:-1]
    lines = lines[: _LOOKED_AT * 2]
    quote = "'" if text.startswith("'") else '"'
    # In this order, as numbers and dates may have commas and spaces inside.
    for delimiter in signs:
        cells = [_split(line, delimiter, quote) for line in lines]
        width = _usual_width(cells[-50:])
        if width > 1:
            break
    else:
        delimiter, width = ",", 1
        cells = [[line.strip()] for line in lines]
        if sum(bool(_NUMBER.match(row[0])) for row in cells[-50:]) < 0.8 * max(len(lines[-50:]), 1):
            return None
    return _table_of(lines, cells, width, delimiter, quote, encoding)


def _usual_width(rows: list[list[str]]) -> int:
    """Return how many columns rows of numbers have, or 0 when they are no such rows."""
    rows = [row for row in rows if any(row)]
    if not rows:
        return 0
    width = max(widths := [len(row) for row in rows], key=widths.count)
    fitting = [
        row
        for row in rows
        if len(row) == width
        and sum(map(_is_value, row)) * 2 >= width
        and not any(re.match(r"^\d+ +\d+$", cell) for cell in row)
    ]
    # In a short table, a title, names and units are more than a fifth of the lines.
    others = len(rows) - len(fitting)
    return width if others <= 0.2 * len(rows) or others <= 3 <= len(fitting) else 0


def _table_of(
    lines: list[str], cells: list[list[str]], width: int, delimiter: str, quote: str, encoding: str
) -> Table | None:
    """Find where the rows begin, and take names and units from the lines above."""
    is_number = [
        len(row) == width
        and sum(map(_is_value, row)) * 2 >= max(1, sum(map(bool, row)))
        and any(map(_is_value, row))
        and not _NOTE.match(line)
        for row, line in zip(cells, lines, strict=True)
    ]
    # The rows begin after the last line near the top that is none of them.
    first = next((i for i, yes in enumerate(is_number) if yes and all(is_number[i : i + 5])), None)
    if first is None:
        return None
    rows = [row for row in cells[first : first + _LOOKED_AT] if len(row) == width]
    above = [i for i in range(first) if lines[i].strip()]
    head: list[list[str]] = []
    for i in reversed(above):
        titles = _split(_NOTE.sub("", lines[i]), delimiter, quote)
        if len(titles) == width - 1 and delimiter == " ":
            break
        if len(titles) != width or len(head) == 2:
            break
        head.insert(0, titles)
        if not _is_units(titles) or len(head) == 2:
            break
    names, units = [""] * width, [None] * width
    if head:
        titled = [split_name(t) for t in head[0]]
        names, units = [n for n, _ in titled], [u for _, u in titled]
        if len(head) == 2:
            units = [u or t.strip("'\" ") or None for t, u in zip(head[1], units, strict=True)]
    kinds = [_kind_of(column) for column in zip(*rows, strict=True)]
    table = Table(names, units, kinds, rows, skip=first, delimiter=delimiter, encoding=encoding)
    table.quote = quote
    table.comma = delimiter != "," and any(
        re.match(r"^[+-]?\d*,\d+$", c) for row in rows for c in row
    )
    if _is_from_wristband(table, cells):
        table.start, table.rate = _number(cells[0][0]), _number(cells[1][0])
        table.skip, table.rows = 2, rows[2:]
        return table
    table.time = _choose_time(table)
    return table


def _is_units(titles: Cells) -> bool:
    """Return whether a line above the rows holds units and no names, so that names are above it."""
    known = {*_UNITS, "mv", "uv", "v", "a", "g", "m/s2", "m/s^2", "deg/s", "°c", "c", "%", "bpm"}
    known |= {"hz", "kpa", "pa", "bar", "rpm", "nm", "mm", "m", "km/h", "w", "kw", "-", "nu"}
    known |= {"hh:mm:ss.mmm", "hh:mm:ss", "local", "no units", "unitless", "mmhg"}
    cells = [t.strip("'\" ()[]").casefold() for t in titles]
    return sum(c in known or c == "" for c in cells) * 2 > len(cells) and any(cells)


def _is_from_wristband(table: Table, cells: list[list[str]]) -> bool:
    """Return whether the first row is when it began and the second how often, as Empatica does."""
    if table.skip != 0 or len(cells) < 5 or any(k not in ("number", "whole") for k in table.kinds):
        return False
    began, often = ({_number(c) for c in row} for row in cells[:2])
    if len(began) != 1 or len(often) != 1:
        return False
    return _EPOCHS[0] / 1000 < min(began) < _EPOCHS[1] / 1000 and 0.1 <= min(often) <= 10_000


def _number(cell: str) -> float:
    return float(cell.replace(",", ".")) if _NUMBER.match(cell) else math.nan


# --- Whether a file is a time series -------------------------------------------------------

_FEW = 20  # rows below which a table is rather a list of things
_THINGS = re.compile(
    r"^(text|sentence|content|body|prompt|response|messages|question|answer|url|uri|file|path|"
    r"image|audio|video|document|chosen|rejected|"
    r"(image|img|photo|picture|file|audio|video|clip|scan|slide)[ _-]?(id|name|path|url))$"
)
WORKBOOKS = (".xlsx", ".xls", ".xlsb", ".ods")
SUFFIXES = (".csv", ".tsv", ".txt", ".jsonl", ".ndjson", ".parquet", *WORKBOOKS)


def recognized(start: bytes, suffix: str, *, whole: bool) -> Literal["timed", "untimed"] | None:
    """Return whether a table holds measurements over time, and not a thing to label in each row.

    Args:
        start: The first bytes, or for Parquet the last ones with the names of the columns. A
            workbook can only be read as a whole.
        suffix: One of SUFFIXES.
        whole: These are all bytes of the file.

    Returns:
        "untimed" for measurements without a column that says when they were made.
    """
    try:
        table = _peek(start, suffix, whole=whole)
    except (ValueError, OSError, pa.ArrowException, csv.Error, zipfile.BadZipFile, BadFile):
        return None
    if table is None or not table.channels:
        return None
    if any(_THINGS.match(name.casefold().strip()) for name in table.names):
        return None
    # A row with an id is about a thing, like "id, has_cactus", unless it says when that was.
    has_time = any(
        table.kinds[i] not in ("number", "whole") or _is_time(table.names[i]) for i in table.time
    )
    if not has_time and any(_words(name)[-1:] == ["id"] for name in table.names):
        return None
    if suffix != ".parquet" and len(table.rows) < _FEW:
        return None
    if any(
        len(c) > 40
        for row in table.rows[:20]
        for c, k in zip(row, table.kinds, strict=True)
        if k == "text"
    ):
        return None
    if table.time or table.rate:
        return "timed"
    return None if "text" in table.kinds else "untimed"


def _peek(start: bytes, suffix: str, *, whole: bool) -> Table | None:
    if suffix in WORKBOOKS:
        # A short sheet before the measurements says what was measured, and by whom.
        found = sheets_in(io.BytesIO(start)).values() if whole else ()
        sheet = next((sheet for sheet in found if sheet.height >= _FEW), None)
        return sheet and _table_in(sheet)
    if suffix == ".parquet":
        # The end of a Parquet file describes its columns, and is all that is needed for it.
        file = pq.ParquetFile(io.BytesIO(start if start[:4] == b"PAR1" else b"PAR1" + start))
        if file.metadata.num_rows < _FEW:
            return None
        return _from_schema(file.schema_arrow, [])
    if suffix in (".jsonl", ".ndjson"):
        lines = start.splitlines()
        rows = [json.loads(line) for line in (lines if whole else lines[:-1]) if line.strip()]
        if not rows or not all(isinstance(row, dict) for row in rows):
            return None
        if any(isinstance(v, dict | list) for row in rows for v in row.values()):
            return None
        return _from_schema(pa.Table.from_pylist(rows[:_LOOKED_AT]).schema, rows[:_LOOKED_AT])
    return understand(start, whole=whole)


# --- Columns with types --------------------------------------------------------------------


def _from_schema(schema: pa.Schema, rows: list[dict[str, Any]]) -> Table:
    """Describe the columns of a Parquet file or of JSON Lines."""
    names, units, kinds = [], [], list[Kind]()
    for column in schema:
        kind = column.type.value_type if pa.types.is_dictionary(column.type) else column.type
        name, unit = split_name(column.name)
        if re.match(r"^__index_level_\d+__$", name):
            name = ""
        names.append(name)
        units.append(unit)
        if pa.types.is_timestamp(kind) or pa.types.is_date(kind):
            kinds.append("moment")
        elif pa.types.is_time(kind) or pa.types.is_duration(kind):
            kinds.append("clock")
        elif pa.types.is_integer(kind) or pa.types.is_boolean(kind):
            kinds.append("whole")
        elif pa.types.is_floating(kind) or pa.types.is_decimal(kind):
            kinds.append("number")
        elif pa.types.is_string(kind) or pa.types.is_large_string(kind):
            cells = [str(row.get(column.name) or "") for row in rows]
            kinds.append(_kind_of(cells) if rows else "text")
        elif pa.types.is_null(kind):
            kinds.append("empty")
        else:
            kinds.append("text")
    cells = [[_cell(row.get(c.name)) for c in schema] for row in rows]
    table = Table(names, units, kinds, cells)
    table.time = _choose_time(table)
    return table


def _cell(value: Any) -> str:
    if value is None:
        return ""
    if isinstance(value, bool):
        return str(int(value))
    return value.isoformat() if hasattr(value, "isoformat") else str(value)


# --- Reading -------------------------------------------------------------------------------


def read_sheet(path: Path, suffix: str, folder: Path, rate: float | None = None) -> Recording:
    """Read a table as a time series.

    Args:
        path: The file.
        suffix: .csv, .tsv, .txt, .jsonl, .ndjson or .parquet.
        folder: Where numbers are kept while they are read.
        rate: Samples a second, for files that do not say when anything was measured.

    Raises:
        Unreadable: If it is no such table. The message says what to change.
    """
    as_text: list[int] = []
    while True:
        try:
            return _read(path, suffix, folder, rate, as_text)
        except _ReadAgain as again:
            as_text.append(again.column)


def _read(
    path: Path, suffix: str, folder: Path, rate: float | None, as_text: list[int]
) -> Recording:
    if suffix == ".parquet":
        table, batches = _open_parquet(path)
    elif suffix in (".jsonl", ".ndjson"):
        table, batches = _open_json(path)
    else:
        table, batches = _open_text(path, folder, as_text)
    channels = table.channels
    if not channels:
        raise Unreadable("This file has no columns of numbers to show")
    unread = [i for i, n in enumerate(table.names) if _is_time(n) and table.kinds[i] == "text"]
    if unread and not table.time:
        raise _bad_times(table.names[unread[0]])
    columns = {i: Column(folder) for i in channels}
    times: list[pa.ChunkedArray | pa.Array] = []
    dates: list[pa.Array] = []
    count = 0
    for batch in batches:
        count += batch.num_rows
        for i, column in columns.items():
            column.add(_numbers(batch.column(i), table.comma))
        if table.time:
            times.append(batch.column(table.time[-1]))
        if len(table.time) == 2:
            dates.append(batch.column(table.time[0]))
    if count == 0:
        raise Unreadable("This table has no rows")
    found = [(i, columns[i].values()) for i in channels]
    # A column that is empty from top to bottom says nothing.
    alive = [(i, v) for i, v in found if table.kinds[i] != "empty" or np.isfinite(v).any()]
    alive = alive or found
    axis, clock, order = _time_of(table, times, dates, count, rate)
    result = [
        Channel(
            table.names[i] or f"Column {i + 1}",
            values[: clock.count] if order == 1 else values[: clock.count][::-1],
            table.units[i],
        )
        for i, values in alive
    ]
    return Recording(axis, [clock], result, reversed=order == -1)


def read_workbook(path: Path, folder: Path, rate: float | None = None) -> Recording:
    """Read the first sheet of a workbook that holds measurements as a time series.

    Raises:
        Unreadable: As read_sheet does, or if the workbook cannot be opened.
    """
    try:
        with path.open("rb") as file:
            found = list(sheets_in(file).items())
    except (zipfile.BadZipFile, BadFile) as exc:
        raise Unreadable(str(exc)) from exc
    tables = [one for one in found if _table_in(one[1])] or found
    name, sheet = next((one for one in tables if one[1].height >= _FEW), tables[0])
    copy = folder / "sheet.tsv"
    with copy.open("w", encoding="utf-8", newline="") as file:
        _write(sheet, file)
    recording = read_sheet(copy, ".tsv", folder, rate)
    if others := [f"“{n}”" for n, _ in found if n != name]:
        recording.notes.append(f"Only the sheet “{name}” was read, not {', '.join(others)}")
    return recording


def _table_in(sheet: CalamineSheet) -> Table | None:
    start = io.StringIO()
    _write(sheet, start, 2 * _LOOKED_AT)
    return understand(start.getvalue().encode(), whole=True, signs="\t")


def _write(sheet: CalamineSheet, file: TextIO, most: int | None = None) -> None:
    """Write the cells of a sheet as text with tabs, without its empty rows and columns.

    Args:
        sheet: Of a workbook.
        file: Where to.
        most: Only so many rows.
    """
    kinds: dict[int, set[type]] = {}  # what a column holds. A float is one that is not whole
    for row in islice(sheet.iter_rows(), most):
        for i, cell in enumerate(row):
            if cell != "":
                is_whole = isinstance(cell, float) and cell.is_integer()
                kinds.setdefault(i, set()).add(int if is_whole else type(cell))
    writer = csv.writer(file, delimiter="\t", lineterminator="\n")
    for row in islice(sheet.iter_rows(), most):
        if any(cell != "" for cell in row):
            writer.writerow([_written(row[i], kinds[i]) for i in sorted(kinds)])


def _written(cell: Any, kinds: set[type]) -> str:
    """Return a cell as a CSV file would have it. Excel has one kind of numbers, and of dates."""
    if isinstance(cell, bool):
        return str(int(cell))
    if isinstance(cell, float):
        return str(int(cell)) if cell.is_integer() and float not in kinds else repr(cell)
    if isinstance(cell, date) and datetime in kinds:  # midnight comes as a day
        cell = datetime.combine(cell, time()) if type(cell) is date else cell
    if isinstance(cell, datetime):
        return cell.isoformat(" ")
    if isinstance(cell, timedelta):
        minutes, seconds = divmod(cell.total_seconds(), 60)
        return f"{int(minutes) // 60}:{int(minutes) % 60:02}:{seconds:09.6f}"
    return " ".join(str(cell).split())


def _numbers(array: pa.Array, comma: bool) -> NDArray[np.float64]:
    """Return a column as numbers, NaN where there is none."""
    if pa.types.is_dictionary(array.type):
        array = array.dictionary_decode()
    if pa.types.is_string(array.type) or pa.types.is_large_string(array.type):
        array = pc.utf8_trim_whitespace(array)
        if comma:
            array = pc.replace_substring(array, ",", ".")
        fits = pc.match_substring_regex(array, r"^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$")
        array = pc.if_else(fits, array, None)
        array = pc.replace_substring_regex(array, r"^\+", "")
    if pa.types.is_boolean(array.type):
        array = array.cast(pa.int8())
    return array.cast(pa.float64(), safe=False).to_numpy(zero_copy_only=False)


def _open_parquet(path: Path) -> tuple[Table, Iterator[pa.RecordBatch]]:
    try:
        file = pq.ParquetFile(path)
        first = next(file.iter_batches(_LOOKED_AT), None)
    except (pa.ArrowException, OSError) as exc:
        raise Unreadable("This is not a readable Parquet file") from exc
    rows = first.to_pylist() if first is not None else []
    return _from_schema(file.schema_arrow, rows), file.iter_batches(1 << 16)


def _open_json(path: Path) -> tuple[Table, Iterator[pa.RecordBatch]]:
    try:
        # Rows that begin with whole numbers often go on with others, so all are read as they come.
        table = pa_json.read_json(path, pa_json.ReadOptions(block_size=1 << 24))
    except (pa.ArrowException, OSError) as exc:
        raise Unreadable(
            "Every line has to be a JSON object with the same names, such as "
            '{"time": 0.01, "speed": 3.2}'
        ) from exc
    rows = table.slice(0, _LOOKED_AT).to_pylist()
    return _from_schema(table.schema, rows), iter(table.to_batches())


def _open_text(
    path: Path, folder: Path, as_text: list[int]
) -> tuple[Table, Iterator[pa.RecordBatch]]:
    size = path.stat().st_size
    start = b""
    with path.open("rb") as file:
        while len(start) < size and start.count(b"\n") < 30 and len(start) < 32 * _START:
            start += file.read(_START)
    table = understand(start, whole=len(start) >= size)
    if table is None:
        raise Unreadable(
            "This is not a table with rows of numbers. A time series has one row for each "
            "moment, with the time in one column and what was measured in the others"
        )
    if table.delimiter == " ":
        path = _with_tabs(path, folder)
    return table, _rows_of(path, table, as_text)


def _with_tabs(path: Path, folder: Path) -> Path:
    """Copy a file whose columns are separated by any number of spaces, with one tab instead."""
    copy = folder / "with-tabs"
    with path.open("rb") as source, copy.open("wb") as target:
        while lines := source.readlines(1 << 22):
            target.write(b"".join(b"\t".join(line.split()) + b"\n" for line in lines))
    return copy


def _rows_of(path: Path, table: Table, as_text: list[int]) -> Iterator[pa.RecordBatch]:
    """Read the rows of a text file, in pieces.

    A cell in a column of numbers may hold a word that nobody expected. The columns where that
    happens are read as text from the beginning, and what is no number counts as missing.
    """
    names = [str(i) for i in range(len(table.names))]
    exact = {i for i in table.time if table.kinds[i] == "whole"}
    types: dict[str, pa.DataType] = {}
    for i, name in enumerate(names):
        is_number = table.kinds[i] in ("number", "whole") and i not in as_text
        types[name] = (pa.int64() if i in exact else pa.float64()) if is_number else pa.string()
    size = path.stat().st_size
    spoiled: list[str] = []

    def is_odd(row: Any) -> str:
        spoiled.append(row.text)
        return "skip"

    delimiter = "\t" if table.delimiter == " " else table.delimiter
    try:
        reader = pa_csv.open_csv(
            path,
            read_options=pa_csv.ReadOptions(
                skip_rows=table.skip,
                column_names=names,
                block_size=1 << 23,
                encoding=table.encoding,
            ),
            parse_options=pa_csv.ParseOptions(
                delimiter=delimiter, quote_char=table.quote, invalid_row_handler=is_odd
            ),
            convert_options=pa_csv.ConvertOptions(
                column_types=types,
                null_values=_NULLS,
                strings_can_be_null=True,
                decimal_point="," if table.comma else ".",
            ),
        )
        yield from reader
    except pa.ArrowException as exc:
        bad = re.search(r"In CSV column #(\d+)", str(exc))
        column = int(bad[1]) if bad else None
        if column is None or column in as_text or table.kinds[column] == "text":
            raise Unreadable(f"This table cannot be read: {exc}") from exc
        raise _ReadAgain(column) from exc
    if len(spoiled) == 1 and size > 1000 and _is_last(path, spoiled[0]):
        spoiled.clear()  # a device that was switched off stops in the middle of a line
    if spoiled:
        cells = spoiled[0].count(delimiter) + 1
        raise Unreadable(
            f"{len(spoiled):,} rows have another number of columns than the first. "
            f"This one has {cells} and not {len(names)}: {spoiled[0][:80]}"
        )


class _ReadAgain(Exception):
    """A column holds text further down."""

    def __init__(self, column: int) -> None:
        self.column = column


def _is_last(path: Path, text: str) -> bool:
    with path.open("rb") as file:
        file.seek(-min(1000, path.stat().st_size), 2)
        return text.encode() in file.read()[-len(text.encode()) - 8 :]


# --- Time ----------------------------------------------------------------------------------


def _time_of(
    table: Table, times: list[Any], dates: list[Any], count: int, rate: float | None
) -> tuple[dict[str, Any], Clock, int]:
    """Return the axis, the clock, and 1, or -1 when the file begins with the latest row."""
    if not table.time:
        rate = rate or table.rate
        began = None if table.start is None else table.start * 1000
        if rate:
            axis = _axis("time" if began is None else "date", None, "s", table.start or 0, began)
            return axis | {"utc": began is not None}, Clock(count, 1000 / rate), 1
        return _axis("row", "Row", None, 0, None), Clock(count, 1000.0), 1
    i = table.time[-1]
    name, unit = table.names[i], table.units[i]
    column = pa.chunked_array(times)
    if pa.types.is_dictionary(column.type):
        column = column.cast(column.type.value_type)
    kept = count - _empty_at_end(column)
    column = column.slice(0, kept)
    if column.null_count:
        row = pc.index(column.is_null(), True).as_py()
        raise Unreadable(
            f"Row {row + 1:,} does not say when it was measured. Fill it in or remove it"
        )
    if kept == 0:
        raise Unreadable(f"The column {name} is empty, so nothing says when things were measured")
    if table.kinds[i] in ("number", "whole") and not pa.types.is_string(column.type):
        raw = column.to_numpy()
        order = _order_of(raw, name)
        raw = raw[::order]
        axis = _axis_for(raw, name, unit)
        passed = (raw - raw[0]).astype(np.float64) * axis["ms"]
        return axis, Clock.of(passed), order
    if len(table.time) == 2:
        dated = pa.chunked_array(dates).slice(0, kept)
        column = pc.binary_join_element_wise(dated.cast(pa.string()), column.cast(pa.string()), " ")
    if table.kinds[i] == "clock" and len(table.time) == 1:
        nanos = _clocks(column)
        order = _order_of(nanos, name)
        nanos = nanos[::order]
        axis = _axis("time", name, None, float(nanos[0]) / 1e9, None)
        return axis, Clock.of((nanos - nanos[0]) / 1e6), order
    nanos, is_utc = _moments(column, name)
    order = _order_of(nanos, name)
    nanos = nanos[::order]
    axis = _axis("date", name, None, 0, round(int(nanos[0]) / 1e6, 3)) | {"utc": is_utc}
    return axis, Clock.of((nanos - nanos[0]) / 1e6), order


def _axis(
    kind: str, name: str | None, unit: str | None, start: float | str, epoch_ms: float | None
) -> dict[str, Any]:
    ms = next((ms for unit_, ms in _UNITS.values() if unit_ == unit), 1000.0)
    return {"kind": kind, "name": name or None, "unit": unit, "start": start} | (
        {"epoch_ms": epoch_ms, "utc": False, "ms": ms}
    )


def _empty_at_end(column: pa.ChunkedArray) -> int:
    """Return how many rows at the end have no time, as in tables that were filled up."""
    if not column.null_count:
        return 0
    known = np.flatnonzero(column.is_valid().to_numpy())
    return len(column) - (int(known[-1]) + 1 if len(known) else 0)


def _order_of(values: NDArray[Any], name: str) -> int:
    """Return 1 when time goes on from row to row, and -1 when it goes back.

    Raises:
        Unreadable: If it does both.
    """
    if values.dtype.kind == "f" and not np.isfinite(values).all():
        row = int(np.flatnonzero(~np.isfinite(values))[0])
        raise Unreadable(
            f"Row {row + 1:,} does not say when it was measured. Fill it in or remove it"
        )
    apart = np.diff(values)
    back = apart < 0
    if not back.any():
        return 1
    if (apart <= 0).all():
        return -1
    row = int(np.flatnonzero(back)[0]) + 2
    raise Unreadable(
        f"In row {row:,} the {name or 'time'} goes back. A file holds one recording, with its rows "
        "in the order in which they were measured: sort them, or make a file of each recording"
    )


def _axis_for(raw: NDArray[Any], name: str, unit: str | None) -> dict[str, Any]:
    """Work out what the numbers of the time column count."""
    first = float(raw[0])
    start: float | str = first
    if raw.dtype.kind == "i":
        whole = int(raw[0])
        start = whole if abs(whole) < 2**53 else str(whole)
    apart = np.diff(raw).astype(np.float64)
    apart = apart[apart > 0]
    step = float(np.median(apart)) if len(apart) else 1.0
    said = _unit_in(name, unit)
    if said is None and unit is None and _is_time(name):
        said = _unit_by_size(first, step, whole=raw.dtype.kind == "i")
    if said is None and not name and unit is None:
        # A first column without a name: seconds, unless it counts from 1970.
        said = _unit_by_size(first, step, whole=raw.dtype.kind == "i")
    if said is None or step * said[1] < 0.01:
        # Labels are exact to a microsecond, so what changes faster is stretched.
        ms = said[1] if said else 1000.0
        while step * ms < 0.01:
            ms *= 1000
        while float(raw[-1] - raw[0]) * ms > 1e12:
            ms /= 1000
        shown = unit or (said[0] if said else None)
        return _axis("number", name or None, shown or "", start, None) | {"ms": ms}
    unit, ms = said
    epoch = first * ms
    is_date = _EPOCHS[0] < epoch < _EPOCHS[1] and unit in ("s", "ms", "us", "ns")
    axis = _axis("date" if is_date else "time", name, unit, start, None)
    if is_date:
        exact = int(raw[0]) * ms if raw.dtype.kind == "i" else epoch
        axis |= {"epoch_ms": round(exact, 3), "utc": True}
    return axis


def _unit_by_size(first: float, step: float, *, whole: bool) -> tuple[str, float]:
    for unit, ms in (("s", 1000.0), ("ms", 1.0), ("us", 1e-3), ("ns", 1e-6)):
        if _EPOCHS[0] < first * ms < _EPOCHS[1]:
            return unit, ms
    if whole and step >= 1e6:
        return "ns", 1e-6
    if whole and step >= 1e3:
        return "us", 1e-3
    if whole and 2 <= step <= 50:
        return "ms", 1.0
    return "s", 1000.0


def _clocks(column: pa.ChunkedArray) -> NDArray[np.int64]:
    """Return clock times such as 0:01.250 or 13:45:10 in nanoseconds. Midnight adds a day."""
    text = pc.replace_substring(pc.utf8_trim(column.cast(pa.string()), " []'\""), ",", ".")
    parts = pc.split_pattern(text, ":")
    counts = pc.list_value_length(parts).to_numpy()
    most = int(counts.max())
    if most > 3 or int(counts.min()) != most:
        raise Unreadable("Write all times the same way, such as 0:01:30.250")
    values = [pc.list_element(parts, n).cast(pa.float64()).to_numpy() for n in range(most)]
    is_hours = most == 2 and not bool(pc.any(pc.match_substring(text, ".")).as_py())
    # 13:45 is a time of day, and 0:01.250 a second and a quarter.
    scale = [3600, 60, 1] if most == 3 else [3600, 60] if is_hours else [60, 1]
    seconds = sum(v * s for v, s in zip(values, scale, strict=True))
    nanos = np.round(np.asarray(seconds) * 1e9).astype(np.int64)
    days = np.cumsum(np.concatenate([[0], np.diff(nanos) < -43_200_000_000_000]))
    return nanos + days * 86_400_000_000_000


# What turns a date into year-month-day. Without the year first, files from the United States
# begin with the month and others with the day.
_ORDERS = (
    (r"^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})", r"\1-0\2-0\3"),
    (r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", r"\3-0\1-0\2"),
    (r"^(\d{1,2})[-/.](\d{1,2})[-/.](\d{4})", r"\3-0\2-0\1"),
)


def _moments(column: pa.ChunkedArray, name: str) -> tuple[NDArray[np.int64], bool]:
    """Return dates in nanoseconds since 1970, and whether they are in UTC."""
    if pa.types.is_timestamp(column.type) or pa.types.is_date(column.type):
        is_utc = pa.types.is_timestamp(column.type) and column.type.tz is not None
        return column.cast(pa.timestamp("ns")).cast(pa.int64()).to_numpy(), is_utc
    if pa.types.is_duration(column.type) or pa.types.is_time(column.type):
        return column.cast(pa.duration("ns")).cast(pa.int64()).to_numpy(), False
    text = pc.utf8_trim(column, " []'\"")
    text = pc.replace_substring_regex(text, r"(:\d{2}),(\d)", r"\1.\2")
    text = pc.replace_substring_regex(text, r"[T,]\s*|\s+(\d)", r" \1")
    sample = [v for v in text.slice(0, 1000).to_pylist() if v]
    dotted = any(re.match(r"^\d{1,2}[.-]", v) for v in sample)
    orders = [_ORDERS[0], *((_ORDERS[2], _ORDERS[1]) if dotted else (_ORDERS[1], _ORDERS[2]))]
    for pattern, to in orders:
        if not re.match(pattern, sample[0]):
            continue
        try:
            found = _parsed(text, pattern, to)
        except (pa.ArrowException, ValueError):
            continue
        apart = np.diff(found[0])
        if not (apart < 0).any() or (apart <= 0).all():
            return found
    if any(re.match(pattern, sample[0]) for pattern, _ in orders[:1]):
        return _parsed_or_say(text, *orders[0], name)
    return _parsed_or_say(text, *orders[1], name)


def _parsed_or_say(
    text: pa.ChunkedArray, pattern: str, to: str, name: str
) -> tuple[NDArray[np.int64], bool]:
    try:
        return _parsed(text, pattern, to)
    except (pa.ArrowException, ValueError) as exc:
        raise _bad_times(name) from exc


def _bad_times(name: str) -> Unreadable:
    return Unreadable(
        f"The times in {name or 'this file'} cannot be read. Write them like "
        "2026-01-31 12:00:00.250, or as seconds"
    )


def _parsed(text: pa.ChunkedArray, pattern: str, to: str) -> tuple[NDArray[np.int64], bool]:
    text = pc.replace_substring_regex(text, pattern, to)
    # Months and days have two digits.
    text = pc.replace_substring_regex(text, r"-0(\d{2})", r"-\1")
    text = pc.replace_substring_regex(text, r"^(\S+) (\d):", r"\1 0\2:")
    half = pc.match_substring_regex(text, r"[Pp][Mm]\s*$")
    noon = pc.match_substring_regex(text, r" 12:.*[AaPp][Mm]\s*$")
    has_half = pc.match_substring_regex(text, r"[AaPp][Mm]\s*$")
    text = pc.replace_substring_regex(text, r"\s*[AaPp][Mm]\s*$", "")
    is_utc = bool(
        pc.any(pc.match_substring_regex(text, r":\d+.*(Z|UTC|[+-]\d{2}:?\d{2})$")).as_py()
    )
    text = pc.replace_substring_regex(text, r"\s*UTC$", "Z")
    text = pc.replace_substring_regex(text, r"\s+([+-]\d{2}:?\d{2})$", r"\1")
    kind = pa.timestamp("ns", "UTC") if is_utc else pa.timestamp("ns")
    nanos = text.cast(kind).cast(pa.int64()).to_numpy()
    if pc.any(has_half).as_py():
        hours = half.to_numpy().astype(np.int64) * 12 - noon.to_numpy().astype(np.int64) * 12
        nanos = nanos + hours * 3_600_000_000_000
    return nanos, is_utc
