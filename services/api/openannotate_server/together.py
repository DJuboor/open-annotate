"""Tables that come together: files of an archive or a folder, or sheets of a workbook.

People have a dataset as train.csv and test.csv, as a hundred Parquet files, or in a workbook that
begins with a cover. The largest table with something to label says which column that is. All others
that have it are read as well, one after the other, as if they were one table. What a table is
called becomes the folder of its items, because ids begin again in each.
"""

import contextlib
import os
import re
from bisect import bisect_left
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass
from functools import partial
from itertools import chain, islice
from pathlib import PurePosixPath
from typing import Any, BinaryIO

from openannotate_server.rows import (
    BadFile,
    Candidate,
    Columns,
    FirstRow,
    Report,
    candidates,
    read_sheet,
    sheets_in,
)

_FIRST = 100  # rows that say what a table is about
_MOST = 20  # tables that are looked into before anything is read
# Parts of one table: train-00000-of-00004, part-00000-1f3c, 0001, 2026-01-31.
_PART = re.compile(r"-\d+-of-\d+$|(^|/)part[-_]?\d.*$|(^|/)[\d\-_.]+$")


@dataclass
class Table:
    """One of them."""

    name: str
    folder: str  # of its items, when others are read as well
    size: int
    rows: Callable[[Report, FirstRow | None], Iterator[tuple[int, Any]]]


def tables_in(workbook: BinaryIO) -> list[Table]:
    """Return the sheets of a workbook."""
    sheets = sheets_in(workbook).items()
    return [Table(f"“{n}”", n, s.height * s.width, partial(read_sheet, s)) for n, s in sheets]


def folders_of(paths: Sequence[str]) -> list[str]:
    """Return paths without their ending, and without the folder that all of them are in."""
    above = os.path.commonpath([PurePosixPath(p).parent for p in paths]) or "."
    return [str(PurePosixPath(p).relative_to(above).with_suffix("")) for p in paths]


def first_item_in(rows: Iterable[Any], columns: Columns) -> dict[str, Any] | None:
    """Return the first row that can be an item of its own, for columns that know the table."""
    for row in rows:
        with contextlib.suppress(ValueError):
            return columns.candidate(0, row).item
    return None


class _Part(Report):
    """Tells the report of all tables about one of them, whose rows have numbers of their own."""

    def __init__(self, whole: Report, before: int) -> None:
        super().__init__()
        self._whole, self._before = whole, before

    def error(self, row: int, key: str | None, message: str) -> None:
        """Count a row that was not added."""
        self._whole.error(self._before + row, key, message)

    def note(self, message: str) -> None:
        """Tell something about the table."""
        self._whole.note(message)


def _is_part(table: Table, other: Table) -> bool:
    """Return whether two are parts of one table, by what they are called."""
    if not (_PART.search(table.folder) and _PART.search(other.folder)):
        return False
    return _PART.sub("", table.folder) == _PART.sub("", other.folder)


class Together:
    """The rows of one table or several, numbered through."""

    def __init__(
        self,
        tables: list[Table],
        columns_of: Callable[[Report], Columns],
        report: Report,
        first_row: FirstRow | None = None,
    ) -> None:
        """Choose the tables that are read.

        Args:
            tables: All that there are, at least one.
            columns_of: Makes what looks at the columns of a table.
            report: Learns which tables are left out.
            first_row: Whether the first row of each names the columns. When it is omitted, that of
                the first table that is read says so for all.

        Raises:
            BadFile: If none of them can be read.
        """
        self._report, self._first_row = report, first_row
        self._begin: list[tuple[int, str]] = []  # how many rows came before each table
        self._folders: dict[str, str] = {}
        self._tables: Iterable[Table] = tables
        if len(tables) == 1:
            return
        main, self._main = self._main_of(tables, columns_of)
        main = next(t for t in tables if t is main or _is_part(t, main))
        others = [t for t in tables if t is not main]
        near = [t for t in others[:_MOST] if self._belongs(t, main)]
        far = others[_MOST:]
        self._tables = chain([main], near, (t for t in far if self._belongs(t, main)))
        if taken := [*near, *far]:
            folders = {t.name: _PART.sub("", t.folder) for t in [main, *taken]}
            self._folders = folders if len(set(folders.values())) > 1 else {}
            more = f" and {len(taken) - 2:,} more" if len(taken) > 2 else ""
            some = ", ".join(t.name for t in [main, *taken[:2]])
            report.note(f"These tables are read as one: {some}{more}")

    def _main_of(
        self, tables: list[Table], columns_of: Callable[[Report], Columns]
    ) -> tuple[Table, Columns]:
        """Return the largest table with something to label, best where the names of columns say so.

        Without any it is the largest, of which somebody says what each column is.
        """
        found: list[tuple[tuple[bool, bool, int], Table, Columns, FirstRow | None]] = []
        problem = BadFile("There are no rows in it")
        for table in sorted(tables, key=lambda t: t.size, reverse=True)[:_MOST]:
            columns = columns_of(report := Report())
            try:
                head = self._head_of(table, report)
            except BadFile as exc:
                problem = exc
                continue
            columns.learn(head)
            has_items = first_item_in(head, columns) is not None
            rank = (has_items, not columns.is_guess, table.size)
            found.append((rank, table, columns, report.first_row))
            if has_items and not columns.is_guess:
                break
        if not found:
            raise problem
        _, main, columns, first_row = max(found, key=lambda f: f[0])
        self._first_row = first_row
        return main, columns

    def _head_of(self, table: Table, report: Report) -> list[Any]:
        return [row for _, row in islice(table.rows(report, self._first_row), _FIRST)]

    def _belongs(self, table: Table, main: Table) -> bool:
        """Return whether the rows of a table have what is labeled in the main one."""
        if _is_part(table, main):
            return True
        try:
            if first_item_in(self._head_of(table, Report()), self._main) is not None:
                return True
            self._report.note(f"{table.name} has other columns, and was left out")
        except BadFile as exc:
            self._report.note(f"{table.name} was left out: {exc}")
        return False

    def __iter__(self) -> Iterator[tuple[int, Any]]:
        before = number = 0
        for table in self._tables:
            self._begin.append((before, table.name))
            part = _Part(self._report, before)
            for number, row in table.rows(part, self._first_row):
                self._report.first_row = part.first_row
                yield before + number, row
            before, number = before + number, 0

    def _place_of(self, number: int) -> tuple[str, int]:
        """Return the table of a row, and its number there."""
        before, name = self._begin[bisect_left(self._begin, (number, "")) - 1]
        return name, number - before

    def candidates(self, rows: Iterable[tuple[int, Any]], columns: Columns) -> Iterator[Candidate]:
        """Turn these rows into items."""
        for one in candidates(rows, columns, self._report):
            if folder := self._folders.get(self._place_of(one.row)[0]):
                one.item["key"] = f"{folder}/{one.item['key']}"
            yield one

    def say_where(self) -> None:
        """Tell in the report in which table each row with an error is."""
        if len(self._begin) < 2:
            return
        for error in self._report.errors:
            name, error["row"] = self._place_of(error["row"])
            error["message"] = f"{name}: {error['message']}"
