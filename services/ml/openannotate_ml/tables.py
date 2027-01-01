"""Where the rows and columns of a table lie on its page.

A model that reads a table writes its rows, columns and cells with what they say, and not where they
are. The words of the page have a place: those of the file, or those that text recognition finds. So
every word is given to the row and the column whose cells say something like it, in the order that
words have on the page, and each line goes into the middle of what it separates, or onto a line that
is drawn there.
"""

import re
import unicodedata
from collections import Counter
from collections.abc import Iterator, Sequence
from dataclasses import dataclass, replace
from difflib import SequenceMatcher
from functools import cached_property
from itertools import pairwise

import numpy as np
from numpy.typing import NDArray

Numbers = NDArray[np.float64]

_ROUNDS = 3  # of finding rows with the help of columns, and the other way around
_CUT = 0.3  # what it costs to draw a line through a word, where 1 is a word in its right place
_GAP = 0.05  # what a wider gap is worth, in heights of a line of text, where nothing else tells
_WHOLE = 0.5  # how much more a word counts in a cell that says nothing else
_TELLING = 4  # pairs of letters. What is shorter, such as a bracket, is in many cells
_SPACE = 0.35  # heights of a line of text. Words closer than that belong together
_CLOSEST = 1.0  # points between two lines
_DRAWN = 0.5  # share of a table that a drawn line runs through
_ACROSS = 0.9  # the same, for one from side to side
_CONTRAST = 40  # how much darker or lighter than the paper a drawn line is, of 255


@dataclass(frozen=True)
class Cell:
    """A cell: where it begins, how many rows and columns it covers, and what it says."""

    row: int
    column: int
    row_span: int
    column_span: int
    text: str


@dataclass(frozen=True)
class Grid:
    """A table as a model writes it. Every place belongs to one cell."""

    rows: int
    columns: int
    cells: list[Cell]


@dataclass(frozen=True)
class Placed:
    """A word of a page with its box: left, top, right and bottom."""

    text: str
    x0: float
    y0: float
    x1: float
    y1: float


_MARKS = re.compile(r"<(fcel|[elux]cel|nl)>(.*?)(?=<(?:fcel|[elux]cel|nl)>|$)", re.DOTALL)


def grid_in(said: str) -> Grid | None:
    """Return the cells that a model wrote, or None when it wrote something else.

    <fcel> begins a cell with text and <ecel> an empty one, <nl> ends a row. <lcel> belongs to the
    cell on its left, <ucel> to the one above, and <xcel> to both.
    """
    written: list[list[tuple[str, str]]] = [[]]
    for mark, text in _MARKS.findall(said):
        if mark == "nl":
            written.append([])
        else:
            written[-1].append((mark, text.strip()))
    written = [row for row in written if row]
    if not written:
        return None
    rows, columns = len(written), max(map(len, written))
    marks = np.full((rows, columns), "ecel", object)
    for r, row in enumerate(written):
        marks[r, : len(row)] = [mark for mark, _ in row]
    taken = np.zeros((rows, columns), bool)
    cells = []
    for r, c in np.ndindex(rows, columns):
        if taken[r, c]:
            continue
        wide = high = 1
        while c + wide < columns and marks[r, c + wide] == "lcel" and not taken[r, c + wide]:
            wide += 1
        while r + high < rows and all(
            mark in ("ucel", "xcel") for mark in marks[r + high, c : c + wide]
        ):
            high += 1
        taken[r : r + high, c : c + wide] = True
        cells.append(Cell(r, c, high, wide, written[r][c][1] if c < len(written[r]) else ""))
    return Grid(rows, columns, cells)


def placed(
    grid: Grid,
    words: Sequence[Placed],
    size: tuple[float, float],
    drawn: "Drawn",
    texts: bool,
) -> dict[str, object]:
    """Return the lines and the cells of a table, as the label contract has them.

    Args:
        grid: What the model wrote.
        words: Those in the table, with their places from its top left corner.
        size: Of the table, as width and height.
        drawn: The lines that are drawn in it.
        texts: The cells say what these words say, unless the model read signs that are wrong there.
    """
    found = _Places(grid, words, size, drawn)
    rows, columns = found.lines(0), found.lines(1)
    heads = _head_rows(grid, rows, drawn)
    grid = replace(grid, cells=_without_gaps(grid, heads))
    there = found.texts(grid) if texts else [""] * len(grid.cells)
    cells = [
        {
            "row": cell.row,
            "column": cell.column,
            "row_span": cell.row_span,
            "column_span": cell.column_span,
            "header": _header(grid, cell, heads),
            "text": _right(text, cell.text) or None,
        }
        for cell, text in zip(grid.cells, there, strict=True)
    ]
    return {"row_lines": rows, "column_lines": columns, "cells": cells}


def _without_gaps(grid: Grid, heads: int) -> list[Cell]:
    """Return the cells, where those that are empty only because another one goes on are part of it.

    The model leaves them empty, and people, the data that models are measured with and the proposal
    in the browser do not: a title alone in its row goes through the whole table, the header of one
    column down to what it is about, and a name at the left down to the next one.
    """
    cells = {(c.row, c.column): c for c in grid.cells}

    def alone(row: int, column: int) -> Cell | None:
        """Return the cell that begins here, unless it covers several columns."""
        cell = cells.get((row, column))
        return cell if cell and cell.column_span == 1 else None

    def join(above: Cell, below: Cell) -> None:
        del cells[below.row, below.column]
        cells[above.row, above.column] = replace(
            above, row_span=above.row_span + below.row_span, text=above.text or below.text
        )

    for row in _title_rows(grid):
        if heads <= row < grid.rows - 1:
            for column in range(1, grid.columns):
                del cells[row, column]
            cells[row, 0] = replace(cells[row, 0], column_span=grid.columns)
    for column in range(grid.columns):
        above = alone(0, column)
        while above and above.row + above.row_span < heads:
            below = alone(above.row + above.row_span, column)
            if below and not (above.text and below.text):
                join(above, below)
                above = cells[above.row, above.column]
            else:
                above = below
    above = None
    for row in range(heads, grid.rows) if grid.columns > 2 else ():
        if (row, 0) not in cells:
            continue  # it is part of the one above
        here = alone(row, 0)
        if above and here and not here.text:
            join(above, here)
            above = cells[above.row, 0]
        else:
            above = here if here and here.text else None
    return sorted(cells.values(), key=lambda c: (c.row, c.column))


def _header(grid: Grid, cell: Cell, heads: int) -> str | None:
    if cell.row < heads:
        return "column"
    # As wide as the table, it is the title of the rows below it.
    return "row" if cell.column_span == grid.columns > 1 else None


def _title_rows(grid: Grid) -> list[int]:
    """Return the rows of which only the first cell says something, and no cell reaches further."""
    plain = Counter(c.row for c in grid.cells if c.row_span == c.column_span == 1)
    empty = Counter(c.row for c in grid.cells if not c.text)
    first = {c.row for c in grid.cells if c.column == 0 and c.text}
    return [
        row
        for row in sorted(first)
        if plain[row] == grid.columns and empty[row] == grid.columns - 1 > 0
    ]


def _head_rows(grid: Grid, lines: Sequence[float], drawn: "Drawn") -> int:
    """Return how many rows are headers.

    They end at the first drawn line from side to side, unless most rows have one. Without it, the
    first row is one, with those that its cells reach into, and the next one where a title stands
    over several columns.
    """
    if grid.rows == 1:
        return 0
    # A title of some rows is no header, and nothing below it is.
    most = min([row for row in _title_rows(grid) if row], default=grid.rows)
    wide = [n for n, at in enumerate(lines, 1) if drawn.is_across(at)]
    if wide and wide[0] <= max(grid.rows // 2, 1) and len(wide) <= max(len(lines) / 2, 1):
        return min(wide[0], most)
    heads = 1
    while heads < min(grid.rows - 1, most):
        above = [c for c in grid.cells if c.row < heads and c.column_span < grid.columns]
        reach = max((c.row + c.row_span for c in above), default=heads)
        if any(c.row + c.row_span == heads and c.column_span > 1 for c in above):
            reach = max(reach, heads + 1)
        if reach <= heads:
            break
        heads = reach
    return min(heads, grid.rows - 1, most)


class Drawn:
    """The straight lines in a picture of a table."""

    def __init__(self, picture: NDArray[np.uint8], scale: float) -> None:
        """Take a picture in gray, and how many of its pixels are a point of the page."""
        self._scale = scale
        ink = np.abs(picture.astype(np.int16) - np.median(picture)) > _CONTRAST
        self._share = ink.mean(axis=1), ink.mean(axis=0)  # of each row and each column of pixels

    def between(self, axis: int, start: float, end: float) -> list[float]:
        """Return where lines are drawn: for axis 0 from side to side, for 1 from top to bottom."""
        first, last = (round(at * self._scale) for at in (start, end))
        is_line = self._share[axis][max(first, 0) : last + 1] > _DRAWN
        edges = np.flatnonzero(np.diff(np.concatenate([[False], is_line, [False]])))
        middles = (edges[::2] + edges[1::2]) / 2 + max(first, 0)
        return [float(at) / self._scale for at in middles]

    def is_across(self, at: float) -> bool:
        """Return whether a line from side to side is drawn at this height."""
        middle = round(at * self._scale)
        return bool((self._share[0][max(middle - 2, 0) : middle + 3] > _ACROSS).any())


def _owners(grid: Grid) -> NDArray[np.int64]:
    """Return for each place the number of its cell."""
    found = np.zeros((grid.rows, grid.columns), int)
    for n, c in enumerate(grid.cells):
        found[c.row : c.row + c.row_span, c.column : c.column + c.column_span] = n
    return found


class _Places:
    """Finds the row and the column of each word."""

    def __init__(
        self, grid: Grid, words: Sequence[Placed], size: tuple[float, float], drawn: Drawn
    ) -> None:
        self._grid, self._words, self._drawn = grid, words, drawn
        self._ends = size[1], size[0]
        self._counts = grid.rows, grid.columns
        boxes = np.array([(w.y0, w.y1, w.x0, w.x1) for w in words], float).reshape(-1, 2, 2)
        self._from, self._to = boxes[:, :, 0].T, boxes[:, :, 1].T  # by axis, then by word
        self._middle = (self._from + self._to) / 2
        self._em = float(np.median(self._to[0] - self._from[0])) if words else 1.0
        # A line between two words of a sentence cuts as much as one through a word.
        self._reach = self._to.copy()
        for n, end in enumerate(self._to[1]):
            space = self._from[1] - end
            is_next = (space >= 0) & (space < _SPACE * self._em)
            is_next &= np.abs(self._middle[0] - self._middle[0][n]) < self._em / 2
            self._reach[1][n] += space[is_next].min(initial=self._em) if is_next.any() else 0
        # Where cells begin and end, by axis.
        self._first = np.array([[c.row for c in grid.cells], [c.column for c in grid.cells]])
        spans = [[c.row_span for c in grid.cells], [c.column_span for c in grid.cells]]
        self._last = self._first + np.array(spans) - 1
        self._covers = [
            (self._first[axis][:, None] <= np.arange(count))
            & (self._last[axis][:, None] >= np.arange(count))
            for axis, count in enumerate(self._counts)
        ]
        self._owner = _owners(grid)

    @cached_property
    def _cells(self) -> NDArray[np.int64]:
        """The cell of each word."""
        alike = _alike([w.text for w in self._words], [c.text for c in self._grid.cells])
        allowed = np.ones_like(alike, bool)
        places: list[NDArray[np.int64]] = [np.zeros(len(self._words), int)] * 2
        for _ in range(_ROUNDS):
            for axis in (0, 1):
                gain = np.where(allowed, alike, 0)
                # What a word gains in a row is how much it is like the best of its cells.
                each = np.stack(
                    [gain[:, covered].max(axis=1) for covered in self._covers[axis].T], axis=1
                )
                spans = self._last[axis] > self._first[axis]
                loose = spans[gain.argmax(axis=1)] & (gain.max(axis=1) > 0)
                places[axis] = self._in_order(axis, each, ~loose)
                allowed = self._covers[axis][:, places[axis]].T
        return self._owner[places[0], places[1]]

    def _in_order(self, axis: int, gain: Numbers, whole: NDArray[np.bool_]) -> NDArray[np.int64]:
        """Divide the words, from top to bottom or left to right, so that they gain the most."""
        order = np.argsort(self._middle[axis], kind="stable")
        count = gain.shape[1]
        cost = self._costs(axis, self._middle[axis][order], whole)
        sums = np.concatenate([np.zeros((1, count)), np.cumsum(gain[order], axis=0)])
        best = sums[:, 0]
        before = np.zeros((count, len(order) + 1), int)
        for n in range(1, count):
            start = best - cost - sums[:, n]
            top = np.maximum.accumulate(start)
            # The place where the best one so far stands, and the last of several.
            before[n] = np.maximum.accumulate(np.where(start >= top, np.arange(len(start)), 0))
            best = top + sums[:, n]
        found = np.zeros(len(order), int)
        end = len(order)
        for n in range(count - 1, -1, -1):
            start = before[n, end] if n else 0
            found[order[start:end]] = n
            end = start
        return found

    def _costs(self, axis: int, middles: Numbers, whole: NDArray[np.bool_]) -> Numbers:
        """Return what a line costs before each word and after the last."""
        edges = np.concatenate([[0.0], middles, [self._ends[axis]]])
        starts, ends = self._from[axis][whole], self._reach[axis][whole]
        costs = []
        for a, b in pairwise(edges):
            at = a + (b - a) * np.array([0.5, 0.25, 0.75, 0.1, 0.9])
            cut = ((starts < at[:, None] - 0.5) & (ends > at[:, None] + 0.5)).sum(axis=1)
            costs.append(_CUT * cut.min() - _GAP * min((b - a) / self._em, 3))
        return np.array(costs)

    def lines(self, axis: int) -> list[float]:
        """Return the lines between the rows, for axis 0, or between the columns."""
        count, end = self._counts[axis], self._ends[axis]
        gaps = [self._gap(axis, n) for n in range(count - 1)]
        lines: list[float] = []
        for gap in dict.fromkeys(gaps):
            several = gaps.count(gap)  # rows or columns without any word share a gap
            a, b = gap
            drawn = self._drawn.between(axis, a, b)
            if several == 1 and drawn:
                lines.append(min(drawn, key=lambda at, middle=(a + b) / 2: abs(at - middle)))
            elif len(drawn) == several:
                lines += drawn
            else:
                lines += [a + (b - a) * (n + 1) / (several + 1) for n in range(several)]
        return _rising(lines, end)

    def _gap(self, axis: int, n: int) -> tuple[float, float]:
        """Return from where to where the line after row or column n can be."""
        before = self._last[axis][self._cells] <= n
        after = self._first[axis][self._cells] > n
        a = float(self._to[axis][before].max(initial=0))
        b = float(self._from[axis][after].min(initial=self._ends[axis]))
        if a <= b:
            return a, b
        # Words reach over the line, so it goes where it cuts the least of them.
        a = float(self._middle[axis][before].max(initial=0))
        b = float(self._middle[axis][after].min(initial=self._ends[axis]))
        a, b = min(a, b), max(a, b)
        sides = before | after
        edges = np.unique(
            np.clip(np.concatenate([[a, b], self._from[axis][sides], self._to[axis][sides]]), a, b)
        )
        pieces = list(pairwise(edges.tolist())) or [(a, b)]

        def cuts(piece: tuple[float, float]) -> tuple[float, float]:
            at = sum(piece) / 2
            deep = np.minimum(at - self._from[axis][sides], self._to[axis][sides] - at)
            return float(deep.clip(0).sum()), piece[0] - piece[1]

        return min(pieces, key=cuts)

    def texts(self, grid: Grid) -> list[str]:
        """Return what the words say in each cell of a grid with the same rows and columns."""
        owner = _owners(grid)
        inside: list[list[int]] = [[] for _ in grid.cells]
        for word, cell in enumerate(self._cells):
            inside[owner[self._grid.cells[cell].row, self._grid.cells[cell].column]].append(word)
        return [" ".join(self._read(words)) for words in inside]

    def _read(self, words: list[int]) -> Iterator[str]:
        """Yield words line by line."""
        rest = sorted(words, key=lambda n: self._middle[0][n])
        while rest:
            top = self._middle[0][rest[0]]
            line = [n for n in rest if self._middle[0][n] - top < self._em / 2]
            rest = [n for n in rest if n not in line]
            yield from (self._words[n].text for n in sorted(line, key=lambda n: self._from[1][n]))


def _rising(lines: list[float], end: float) -> list[float]:
    """Return lines in their order, none on another one or on the edge."""
    room = min(_CLOSEST, end / (len(lines) + 1) / 2)
    for n, at in enumerate(lines):
        lines[n] = max(at, (lines[n - 1] if n else 0) + room)
    for n in range(len(lines) - 1, -1, -1):
        lines[n] = min(lines[n], (lines[n + 1] if n + 1 < len(lines) else end) - room)
    return [round(at, 2) for at in lines]


# --- What a cell says ------------------------------------------------------------------------


def _right(there: str, read: str) -> str:
    """Return what a cell says, of what is written in the file and what the model read.

    The letters and digits of a file are right, and a model mistakes some. But many files show a
    sign and hold something else: 20.25 for -0.25, and 3.660.1 for 3.6 ± 0.1. And what is drawn,
    such as a check mark, is not in the file at all.
    """
    ours, theirs = _simple(there), _simple(read)
    if not ours or not theirs:
        return there or read
    alike = SequenceMatcher(None, ours, theirs, autojunk=False)
    if alike.ratio() <= _OTHER:
        return read
    changed = [theirs[a:b] for kind, _, _, a, b in alike.get_opcodes() if kind != "equal"]
    return read if changed and all(map(_SIGNS.fullmatch, changed)) else there


_OTHER = 0.75  # how alike two texts are at most, if their words or the order of them differ
_SIGNS = re.compile(r"[^a-z0-9.,]+")
_NAMES = {"times": "\u00d7", "pm": "±", "leq": "≤", "geq": "≥", "sim": "~", "circ": "°", "%": "%"}
# What looks the same in most typefaces: quotation marks and primes, stars, rings, and letters.
_SAME = str.maketrans("\u2018\u2019\u2032\u2217\u00bail|o", "'''*\u00b01110")


def _simple(text: str) -> str:
    """Return a text in small letters without spaces, and formulas as the signs they show."""

    def sign(found: re.Match[str]) -> str:
        name = found[1]
        letter = f"GREEK SMALL LETTER {name.upper()}"
        try:
            return _NAMES.get(name) or unicodedata.lookup(letter)
        except KeyError:
            return ""

    text = re.sub(r"\\([a-zA-Z]+|%)", sign, text).translate(_SAME)
    return re.sub(r"[\s$\\{}^_]", "", _plain(text)).translate(_SAME)


# --- How alike words and cells are -----------------------------------------------------------


def _alike(words: Sequence[str], cells: Sequence[str]) -> Numbers:
    """Return how much of each word is in each cell, from 0 to 1, and more where it is all of it.

    Counted are pairs of letters, with where words begin and end, so that a letter that one of two
    models read wrong does little harm.
    """
    pairs: dict[str, int] = {}
    left = [_pairs(word) for word in words]
    right = [_pairs(cell) for cell in cells]
    for pair in (p for some in right for p in some):
        pairs.setdefault(pair, len(pairs))
    held = np.zeros((len(cells), len(pairs)), np.float32)
    for n, some in enumerate(right):
        held[n, [pairs[p] for p in some]] = 1
    asked = np.zeros((len(words), len(pairs)), np.float32)
    for n, some in enumerate(left):
        asked[n, [pairs[p] for p in some if p in pairs]] = 1
    shared = asked @ held.T
    of_word, of_cell = (
        np.array([len(some) or 1 for some in side], float) for side in (left, right)
    )
    found = (shared / of_word[:, None]) ** 2 * (1 + _WHOLE * shared / of_cell)
    return found * np.minimum(of_word / _TELLING, 1)[:, None]


def _pairs(text: str) -> set[str]:
    return {a + b for word in _WORD.findall(_plain(text)) for a, b in pairwise(f" {word} ")}


_WORD = re.compile(r"[\w.,]+|[^\w\s]")  # with signs by themselves, because models space them freely


def _plain(text: str) -> str:
    """Return a text without the marks of formulas, which a file writes as letters."""
    text = re.sub(r"\\(?:text|mathrm|mathbf|mathit|operatorname)\b|[$\\{}^_]", "", text)
    return re.sub(r"[\u2010-\u2015\u2212]", "-", unicodedata.normalize("NFKC", text).casefold())


def shifted(words: Sequence[Placed], x: float, y: float) -> list[Placed]:
    """Return words with their places from another corner."""
    return [replace(w, x0=w.x0 - x, x1=w.x1 - x, y0=w.y0 - y, y1=w.y1 - y) for w in words]
