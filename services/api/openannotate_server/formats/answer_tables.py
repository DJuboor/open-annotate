"""Tables with answers in them: what a spreadsheet, a script or a model says about each item.

A row is about a file, a text, a chat or an id. Its answers are in the columns that are called like
a question of the project or like a class, or else in a column for each class with 1 or 0 in it, or
else in those whose few values come again. The workbook that classification.py writes says itself
which columns have answers.
"""

import io
import json
import re
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import chain, islice
from pathlib import PurePosixPath
from typing import IO, Any, Literal

from python_calamine import CalamineError, CalamineWorkbook

from openannotate_server.formats.base import ImportItem, ImportLabel, ImportSet, Source
from openannotate_server.formats.common import most_common_of
from openannotate_server.labels import Kind
from openannotate_server.rows import (
    FIELDS,
    BadFile,
    Columns,
    Record,
    Report,
    are_classes,
    first_lines,
    format_of,
    is_file,
    likely,
    names_a_class,
    names_in,
    plain,
    read_lines,
    read_table,
    sign_between,
    words_in,
)

WORKBOOK, LEGEND = "answers.xlsx", "Columns"  # what we write, and its hidden sheet
ANSWERS, REASONS = "Answers to a question", "Reasons for an answer"  # columns, in that sheet

TABLES = (
    *(".csv", ".tsv", ".txt", ".xlsx", ".xls", ".ods"),
    *(".json", ".jsonl", ".ndjson", ".parquet"),
)
_FIRST = 1000  # rows that say what the columns hold
_MOST_ROWS = 20_000  # of a preview, when rows about the same items have to be put together
_FEW = 30
_LINE = re.compile(r"(\S.*\.\w{2,5})[ \t]+(\S.*)")  # "cats/1.jpg 3", without names for the two
_NAMES = ("classes.txt", "labels.txt", "class_names.txt", "names.txt")  # of the numbers 0, 1, 2

_CALLED = "id|name|index|idx|key|code|uid|uuid|number"
_FILE = "image|img|photo|picture|pic|file|audio|video|clip|scan|slide"
_FILE_ID = re.compile(rf"({_FILE})s?(_?({_CALLED}|path))?")
_ID = re.compile(rf"(\w+_)?({_CALLED})")
_WHO = re.compile(
    r"(.*[_:. ])?(annotator|worker|rater|label+er|coder|judge|expert|inspector)(_(id|name|email))?"
    r"|(annotated|label+ed|rated|checked|inspected)_by"
)
_CROWD = re.compile(r"(?:Answer\.|OUTPUT:)(.+?)(?:\.label)?")  # Mechanical Turk and Toloka
_SURE = {"confidence", "conf", "score", "probability", "prob", "certainty"}
_BY_MODEL = {"prediction", "predictions", "predicted", "pred", "preds"}
_WRITTEN = {"caption", "captions", "transcript", "transcription", "translation"}  # never a class
_ANSWER = {
    *("answer", "answers", "truth", "true", "gold", "gt", "rating", "ratings", "stars", "score"),
    *("grade", "severity", "verdict", "decision", "diagnosis", "dx", "winner", "result"),
    *("description", "output", "response", *_WRITTEN),
}
_REMARKS = {"comment", "comments", "remark", "remarks", "note", "notes", "feedback"}
_REASON = {"reason", "reasons", "reasoning", "explanation", "rationale", "justification"}
# What is known about an item and seldom asked, though few values come again in it.
_KNOWN = {
    *("split", "fold", "subset", "partition", "usage", "state", "source", "width", "height"),
    *("size", "date", "year", "month", "day", "language", "lang", "license", "channel"),
}
# Labels that lie somewhere in an item are for other formats.
_PLACES = (
    *({"xmin"}, {"x_min"}, {"x1", "y1"}, {"x", "y"}, {"bbox"}, {"polygon"}, {"segmentation"}),
    *({"start", "end"}, {"start_ms"}, {"tokens"}, {"encoded_pixels"}, {"rle"}, {"region_count"}),
    {"key", "target", "answer"},  # our own, about parts of an item
)


class _NoAnswers(ValueError):
    """A table says nothing about its rows that could be an answer."""


@dataclass
class _Question:
    """A column with answers, or several that say of each class whether a row is one.

    A cell is the answer as it stands, for the project to understand. Shares come from a model or
    are 1 and 0, in columns of their own or, as scores, in one cell.
    """

    name: str
    kind: Literal["choice", "yes_no", "number", "words", "cell", "shares", "scores"]
    columns: list[str]
    sign: str | None = None  # between several answers in one cell
    has_one: bool = False  # the shares of a row are 1 together
    called: Mapping[str, str] = field(default_factory=dict)  # what the numbers of classes mean

    @property
    def is_typed(self) -> bool | None:
        """Whether people wrote the answers, or chose them, as far as the table shows."""
        return {"words": True, "number": None, "yes_no": None, "cell": None}.get(self.kind, False)

    def answer(self, row: Record) -> tuple[Any, float | None]:
        """Return what a row says, or None, and how sure that is. [] says that nothing applies."""
        if self.kind in ("shares", "scores"):
            return self._most(row)
        cell = _whole(row.get(self.columns[0]))
        if cell in (None, "", []):
            return None, None
        if self.kind == "choice":
            names = [self.called.get(n, n) for n in map(_whole, names_in(cell, self.sign))]
            return (names[0] if len(names) == 1 else names or None), None
        if self.kind == "yes_no":
            return str(cell).strip().casefold() in ("yes", "true"), None
        if self.kind == "number":
            return (_whole(float(cell)) if _is_number(cell) else None), None
        return (cell if self.kind == "cell" else str(cell)), None

    def _most(self, row: Record) -> tuple[Any, float | None]:
        if self.kind == "scores":
            shares = _scores_in(row.get(self.columns[0])) or {}
        else:
            shares = {n: s for n in self.columns if (s := _share(row.get(n))) is not None}
        if not shares:
            return None, None
        if self.has_one:
            best = max(shares, key=lambda n: shares[n])
            chosen, sure = [best] if shares[best] else [], shares[best]
        else:
            chosen = [n for n, share in shares.items() if share >= 0.5]
            sure = min(max(share, 1 - share) for share in shares.values())
        chosen = [self.called.get(n, n) for n in chosen]
        return chosen[0] if len(chosen) == 1 else chosen, sure


def read_answers(source: Source) -> Iterator[ImportItem]:
    """Yield what the tables in a file say, each with what it is about.

    Raises:
        ValueError: If no table has both.
    """
    names = [n for n in source.files(*TABLES) if PurePosixPath(n).name == WORKBOOK][:1]
    called: dict[str, str] = {}
    if not names:
        called, names_from = _names_of_numbers(source)
        # A sample of what to hand in for a contest has the same answer in every row.
        others = (*names_from, "sample_submission")
        names = [n for n in source.files(*TABLES) if not any(o in n.lower() for o in others)]
    without = []
    is_one = False
    for name in names:
        try:
            for item in _items(source, name, called):
                is_one = True
                yield item
        except (BadFile, _NoAnswers):
            without.append(name)
        except ValueError as exc:
            raise ValueError(f"{name}: {exc}") from exc
    if not is_one:
        raise ValueError(
            "no table in it has a file name, an id or a text in each row, and beside it a column "
            "with answers, such as “label”"
        )
    for name in without:
        source.warn(f"Left out {name}, in which no column has answers")


def _names_of_numbers(source: Source) -> tuple[dict[str, str], list[str]]:
    """Return what the numbers of classes mean, and the files that say it.

    Those are lists with a name in each line, and {"0": "cat"} or {"cat": 0} as scripts save it.
    """
    called: dict[str, str] = {}
    files = []
    for name in source.files(*_NAMES):
        called |= {str(n): line.strip() for n, line in enumerate(source.lines(name))}
        files.append(name.lower())
    for name in source.files(".json"):
        with source.open(name) as file:
            if not _is_object(file):
                continue
        found = source.json(name)
        if all(type(v) is int for v in found.values()):
            found = {str(number): word for word, number in found.items()}
        if found and all(k.isdecimal() and isinstance(v, str) for k, v in found.items()):
            called |= found
            files.append(name.lower())
    return called, files


def _is_object(file: IO[bytes]) -> bool:
    return file.read(64).removeprefix(b"\xef\xbb\xbf").lstrip().startswith(b"{")


def _items(source: Source, name: str, called: Mapping[str, str]) -> Iterator[ImportItem]:
    report = Report()
    with source.open(name) as opened:
        file = opened
        if not name.lower().endswith((".csv", ".tsv", ".txt", ".jsonl", ".ndjson")):
            file = io.BytesIO(opened.read())
        rows, legend = _rows(file, name, report)
        head = list(islice(rows, _FIRST))
        table = _Table([row for _, row in head], report, legend, source.questions, called)
        every = chain(head, rows)
        if table.repeats and source.is_preview:
            every = islice(every, _MOST_ROWS)
        yield from _together((table.read(*row, source) for row in every), table)
    for note in report.notes:
        source.warn(note)


def _rows(
    file: IO[bytes], name: str, report: Report
) -> tuple[Iterator[tuple[int, Record]], dict[str, str]]:
    """Return the rows of a table with their numbers, and what a workbook of our own says of it."""
    if name.lower().endswith(".txt") and all(map(_LINE.fullmatch, first_lines(file))):
        found = ((n, _LINE.fullmatch(line)) for n, line in read_lines(file, report))
        return ((n, {"file": m[1], "label": m[2]}) for n, m in found if m), {}
    if name.lower().endswith(".json") and _is_object(file):
        file.seek(0)
        return enumerate(_rows_of(json.load(file)), 1), {}
    file.seek(0)
    kind = format_of(file, name)  # type: ignore[arg-type]
    if kind in ("zip", "lines"):
        raise _NoAnswers
    legend = _legend_in(file) if kind == "excel" else {}
    file.seek(0)
    rows = read_table(kind, file, report, "names" if legend else None)  # type: ignore[arg-type]
    return ((n, row) for n, row in rows if isinstance(row, dict)), legend


def _rows_of(held: dict[str, Any]) -> list[Record]:
    """Return the rows of {"1.jpg": "cat"}, or of the only list of objects in it."""
    values = list(held.values())
    lists = [v for v in values if isinstance(v, list) and v and isinstance(v[0], dict)]
    if len(lists) == 1:
        return lists[0]
    comes_again = 2 * len({str(v) for v in values}) <= len(values)
    if not are_classes(values) or not (comes_again or all(map(is_file, held))):
        raise _NoAnswers
    return [{"id": key, "label": value} for key, value in held.items()]


def _legend_in(file: IO[bytes]) -> dict[str, str]:
    try:
        book = CalamineWorkbook.from_filelike(file)
        if LEGEND not in book.sheet_names:
            return {}
        rows = book.get_sheet_by_name(LEGEND).to_python()
        legend = {str(row[0]): str(row[1]) for row in rows}
        return legend if ANSWERS in legend.values() else {}
    except (CalamineError, IndexError):
        return {}


class _Table:
    """Knows what the columns of a table hold, from its first rows, and reads all of them."""

    def __init__(
        self,
        rows: Sequence[Record],
        report: Report,
        legend: Mapping[str, str],
        asked: Collection[str],
        called: Mapping[str, str],
    ) -> None:
        cells: dict[str, list[Any]] = defaultdict(list)
        for row in rows:
            for name, cell in row.items():
                if cell not in (None, "", [], {}):
                    cells[name].append(cell)
        if not legend and any(place <= {plain(n) for n in cells} for place in _PLACES):
            raise _NoAnswers
        self._rows, self._report = rows, report
        self._has_names = report.first_row != "data"
        self._asked = {plain(name) for name in asked}
        self._called = called
        self._texts: Columns | None = None  # when rows are about texts or chats
        self._key = "Key" if legend else _file_in(cells)
        left = {n: v for n, v in cells.items() if n != self._key}
        if self._key is None or "Text" in legend:
            self._key, self._texts, about = self._others(cells)
            left = {n: v for n, v in cells.items() if n in about}
        self.who = next((n for n in left if _WHO.fullmatch(plain(n))), None)
        left.pop(self.who or "", None)
        self._sure = next((n for n, v in left.items() if self._says_how_sure(n, v)), None)
        left.pop(self._sure or "", None)
        if legend:
            columns = [n for n, what in legend.items() if what == ANSWERS]
            self._questions = [_Question(n, "cell", [n]) for n in columns]
            self._reasons = {n: f"Reason: {n}" for n in columns}
        else:
            self._questions = self._questions_in(left)
            reason = next((n for n in left if plain(n).split("_")[-1] in _REASON), None)
            is_reason = reason and [q.columns for q in self._questions] not in ([], [[reason]])
            self._reasons = {self._questions[0].name: reason} if reason and is_reason else {}
        if not self._questions:
            raise _NoAnswers
        answers = {c for q in self._questions for c in q.columns}
        self._said = {self.who, self._sure, *answers, *self._reasons.values()}
        # A model is seldom certain, and what is 1 or 0 was checked by people.
        shares = [_share(row.get(self._sure)) for row in rows] if self._sure else []
        shares += [question.answer(row)[1] for question in self._questions for row in rows]
        self.is_suggested = any(s not in (None, 0, 1) for s in shares)
        self.is_suggested |= all(map(_is_by_model, answers))
        keys = [item.key for row in rows if (item := self._item_of(0, row))]
        self.repeats = self.who is not None or len(set(keys)) < len(keys)

    def _others(
        self, cells: Mapping[str, list[Any]]
    ) -> tuple[str | None, Columns | None, Collection[str]]:
        """Find what rows are about when it is no file: the id, or what makes texts of them.

        Return the columns that say more about it as well.
        """
        columns, about = _about_texts(self._rows, Columns({}, self._report))
        if columns is None:
            guess = likely(dict(cells))
            has_words = "text" in guess and words_in(cells[guess["text"]]) > 3
            if not has_words and (key := _id_in(cells, has_names=self._has_names)):
                return key, None, cells.keys() - {key}
            columns, about = _about_texts(self._rows, Columns(guess, self._report))
        if columns is None:
            raise _NoAnswers
        return None, columns, about

    def _says_how_sure(self, name: str, cells: list[Any]) -> bool:
        """Return whether a column says how sure a model is, and is not a score by people."""
        last = plain(name).split("_")[-1]
        if last.removesuffix("s") not in _SURE or plain(name) in self._asked:
            return False
        shares = {_share(cell) for cell in cells}
        return None not in shares and (not last.startswith("score") or not shares <= {0, 1})

    def _questions_in(self, cells: dict[str, list[Any]]) -> list[_Question]:
        """Return what is asked in the columns that are not about the item itself."""
        cells = {n: v for n, v in cells.items() if _scores_in(v[0]) or _can_be_answers(v)}
        named = [n for n in cells if _CROWD.fullmatch(n)] or [
            n for n in cells if plain(n) in self._asked or _is_called_like_an_answer(n)
        ]
        by_people = [n for n in named if not _is_by_model(n)]
        if by_people and len(by_people) < len(named):
            others = ", ".join(f"“{n}”" for n in named if n not in by_people)
            self._report.note(
                f"Left out what a model says ({others}), as “{by_people[0]}” is there"
            )
            named, self._sure = by_people, None
        if not named:
            shares = [n for n, v in cells.items() if None not in map(_share, v)]
            if len(shares) > 1:
                return [self._shares_of(shares, cells)]
            left = {n: v for n, v in cells.items() if not _is_known(plain(n))}
            named = list(left) if len(cells) == 1 else self._that_come_again(left)
        named = [n for n in named if not self._numbers_another(n, named, cells)]
        questions = [self._question_of(n, cells[n]) for n in named]
        if not self._has_names and len(questions) == 1:
            questions[0].name = "label"
        return questions

    def _shares_of(self, columns: list[str], cells: Mapping[str, list[Any]]) -> _Question:
        """Return the question whose options have a column each."""
        if any({"-1", "0"} <= {str(_whole(c)) for c in cells[n]} for n in columns):
            self._report.note("-1 stands beside 0 and 1 in some columns, and was read as no")
        sums = [sum(_share(row.get(n)) or 0 for n in columns) for row in self._rows]
        has_one = all(abs(total - 1) < 0.01 for total in sums)
        return _Question("label", "shares", columns, None, has_one, self._called)

    def _numbers_another(
        self, column: str, named: list[str], cells: Mapping[str, list[Any]]
    ) -> bool:
        """Return whether a column only has a number for each name in another, as beside names."""
        is_class = names_a_class(column) or not self._has_names
        mine = [str(_whole(c)) for c in cells[column]]
        if plain(column) in self._asked or not is_class or not all(c.isdecimal() for c in mine):
            return False
        for other in named:
            theirs = [str(_whole(c)) for c in cells[other]]
            if len(theirs) == len(mine) and not all(c.isdecimal() for c in theirs):
                pairs = set(zip(mine, theirs, strict=True))
                if len(pairs) == len(set(mine)) == len(set(theirs)) > 1:
                    return True
        return False

    def _that_come_again(self, cells: Mapping[str, list[Any]]) -> list[str]:
        """Return the columns with a few values that many rows share, and those with remarks."""
        found = []
        for column, held in cells.items():
            name = plain(column)
            each = [names_in(cell, sign_between(held, column)) for cell in held]
            different = len({x for some in each for x in some})
            is_few = are_classes(each) and 1 < different <= min(_FEW, len(held) / 2)
            is_remark = name.split("_")[-1] in _REMARKS
            is_remark |= self._texts is None and name in FIELDS["text"]
            if is_few or is_remark or _are_yes_or_no(held):
                found.append(column)
        return found

    def _question_of(self, column: str, cells: list[Any]) -> _Question:
        """Return what a column asks, by what its cells are like."""
        name = m[1] if (m := _CROWD.fullmatch(column)) else column
        if scores := _scores_in(cells[0]):
            has_one = sum(scores.values()) < 1.01
            return _Question(name, "scores", [column], None, has_one, self._called)
        if _are_yes_or_no(cells):
            return _Question(name, "yes_no", [column])
        is_class = names_a_class(column) or _is_by_model(column) or not self._has_names
        if not is_class and all(map(_is_number, cells)):
            return _Question(name, "number", [column])
        sign = sign_between(cells, column)
        is_written = plain(column).split("_")[-1] in _WRITTEN
        if is_class or (not is_written and are_classes([names_in(c, sign) for c in cells])):
            return _Question(name, "choice", [column], sign, called=self._called)
        return _Question(name, "words", [column])

    def read(self, number: int, row: Record, source: Source) -> tuple[ImportItem, str] | None:
        """Return the item of a row with what is said about it, and who says it."""
        item = self._item_of(number, row)
        if item is None:
            source.warn("Left out {n rows} that do not say what they are about")
            return None
        sure = _share(row.get(self._sure)) if self._sure else None
        for question in self._questions:
            value, confidence = question.answer(row)
            if value == [] or (value is not None and sure == 0):
                item.is_checked = True  # and it is none of these
            elif value is not None:
                reason = row.get(self._reasons.get(question.name, ""))
                data = {"value": value} | ({"note": str(reason)} if reason else {})
                label = ImportLabel(question.name, Kind.ANSWER, data, is_typed=question.is_typed)
                if self.is_suggested:
                    label.confidence = confidence if sure is None else sure
                item.labels.append(label)
        item.is_suggested = self.is_suggested
        item.is_unread = not item.labels and not item.is_checked
        return item, str(row.get(self.who) or "") if self.who else ""

    def _item_of(self, number: int, row: Record) -> ImportItem | None:
        if self._texts is None:
            if (cell := row.get(self._key or "")) in (None, "", []):
                return None
            key, content, about = str(cell), None, {n: v for n, v in row.items() if n != self._key}
        else:
            try:
                item = self._texts.candidate(number, row).item
            except ValueError:
                return None
            key, content, about = item["key"], item.get("content"), item["metadata"]
        known = {n: v for n, v in about.items() if n not in self._said and v not in (None, "")}
        uri = key if "://" in key else None
        return ImportItem(key, [], content=content, uri=uri, metadata=known)


def _file_in(cells: Mapping[str, list[Any]]) -> str | None:
    """Return the column that names a file, if there is one. In our own tables that is the key.

    A question or a prompt about a file makes a chat of it, which is not found by the file.
    """
    if "key" in cells and "file" in cells:
        return "key"
    named = [n for n, v in cells.items() if all(isinstance(c, str) and is_file(c) for c in v)]
    if any(plain(n) in FIELDS["prompt"] for n in cells if n not in named):
        return None
    named.sort(key=lambda n: _FILE_ID.fullmatch(plain(n)) is None)
    called = (n for n in cells if _FILE_ID.fullmatch(plain(n)) and _are_short(cells[n]))
    return next(chain(named, called), None)


def _id_in(cells: Mapping[str, list[Any]], *, has_names: bool) -> str | None:
    """Return the column with the names of the items: the one that says most of them."""
    different = {n: len(set(map(str, v))) for n, v in cells.items() if _are_short(v)}
    found = [
        name
        for name, count in different.items()
        # What is the same in most rows is a place or a device that they come from.
        if (10 * count >= len(cells[name]) if has_names else count == len(cells[name]) > 1)
        and (not has_names or (_ID.fullmatch(plain(name)) and not names_a_class(name)))
    ]
    return max(found, key=lambda n: different[n], default=None)


def _are_short(cells: list[Any]) -> bool:
    return all(isinstance(c, str | int) and len(str(c)) <= 200 and " " not in str(c) for c in cells)


def _about_texts(
    rows: Sequence[Record], columns: Columns
) -> tuple[Columns | None, Collection[str]]:
    """Return what makes texts and chats of rows if it can, and the columns that say more."""
    about: set[str] = {name for row in rows for name in row if plain(name) == "tags"}
    is_one = False
    for number, row in enumerate(rows):
        try:
            about |= columns.candidate(number, row).item["metadata"].keys()
            is_one = True
        except ValueError:
            if not is_one and number > 20:
                break
    return (columns, about) if is_one else (None, ())


def _is_known(name: str) -> bool:
    """Return whether a column says something about an item that nobody asks people for."""
    return name in _KNOWN or _ID.fullmatch(name) is not None


def _are_yes_or_no(cells: list[Any]) -> bool:
    words = {str(c).strip().casefold() for c in cells}
    return words <= {"yes", "no"} or words <= {"true", "false"}


def _is_by_model(column: str) -> bool:
    return not _BY_MODEL.isdisjoint(plain(column).split("_"))


def _is_called_like_an_answer(column: str) -> bool:
    last = plain(column).split("_")[-1]
    return names_a_class(column) or last in _ANSWER or _is_by_model(column)


def _share(cell: Any) -> float | None:
    """Return how far a class is true for a row: 1 or 0, yes or no, or what a model says.

    -1 stands for no, and where there is 0 as well, for what nobody could tell.
    """
    if isinstance(cell, list):
        shares = [_share(c) for c in cell]
        return None if None in shares else min(shares, default=None)  # type: ignore[type-var]
    word = str(cell).strip().casefold()
    if word in ("true", "false"):
        return float(word == "true")
    number = float(word) if _is_number(word) else 2
    return max(number, 0.0) if number == -1 or 0 <= number <= 1 else None


def _scores_in(cell: Any) -> dict[str, float] | None:
    """Return the classes that a model gives with their shares: {"cat": 0.9}, or each by itself."""
    if isinstance(cell, list) and all(isinstance(c, dict) for c in cell):
        pairs = [(c.get("label"), c.get("score")) for c in cell if len(c) == 2]
        cell = dict(pairs) if len(pairs) == len(cell) else None
    if not cell or not isinstance(cell, dict):
        return None
    shares = {str(name): _share(share) for name, share in cell.items()}
    return None if None in shares.values() else shares  # type: ignore[return-value]


def _can_be_answers(cells: list[Any]) -> bool:
    """Return whether cells are no names of files, and no objects, which lie in an item."""
    held = [x for c in cells for x in (c if isinstance(c, list) else [c])]
    return not all(is_file(str(x)) for x in held) and not any(
        isinstance(x, dict | list) for x in held
    )


def _whole(cell: Any) -> Any:
    """Return a number without the .0 that programs give it when other cells are empty."""
    if isinstance(cell, float) and cell.is_integer():
        return int(cell)
    return re.sub(r"^(-?\d+)\.0$", r"\1", cell) if isinstance(cell, str) else cell


def _is_number(cell: Any) -> bool:
    try:
        float(cell)
    except (TypeError, ValueError):
        return False
    return True


def _together(rows: Iterable[tuple[ImportItem, str] | None], table: _Table) -> Iterator[ImportItem]:
    """Yield each item once, with what all of its rows say."""
    if not table.repeats:
        yield from (row[0] for row in rows if row)
        return
    found: dict[str, tuple[ImportItem, dict[str, list[ImportLabel]]]] = {}
    for item, who in filter(None, rows):
        first, said = found.setdefault(item.key, (item, defaultdict(list)))
        first.is_checked |= item.is_checked
        said[who] += item.labels
    for item, said in found.values():
        sets = {who: _merged(labels) for who, labels in said.items()}
        if table.who:
            item.everybody = [ImportSet(w, given, is_unread=not given) for w, given in sets.items()]
        item.labels = _agreed([label for given in sets.values() for label in given])
        item.is_unread = not item.labels and not item.is_checked
        yield item


def _merged(labels: list[ImportLabel]) -> list[ImportLabel]:
    """Make one answer to each question of several rows about the same item.

    A row for each of its classes gives all of them, unless a model doubts it, and one for each
    caption all captions. Where an answer comes again, or can only be one, people have voted. Of
    texts more than half have to be the same, as two of five captions can be by chance.
    """
    found = []
    for given in _by_question(labels).values():
        first = max(given, key=lambda label: label.confidence or 0)
        sure = [x for x in given if x.confidence is None or x.confidence >= 0.5] or [first]
        values = [x.data["value"] for x in sure]
        every = [v for value in values for v in (value if isinstance(value, list) else [value])]
        repeats = max(Counter(map(str, every)).values())
        has_votes = first.is_typed is None or repeats > (len(every) / 2 if first.is_typed else 1)
        if len(sure) > 1:
            value = most_common_of(values) if has_votes else list(dict.fromkeys(every))
            first.data["value"] = value
        found.append(first)
    return found


def _agreed(labels: list[ImportLabel]) -> list[ImportLabel]:
    """Return the answer to each question that most people gave."""
    found = []
    for given in _by_question(labels).values():
        best = most_common_of([label.data["value"] for label in given])
        found.append(next(label for label in given if label.data["value"] == best))
    return found


def _by_question(labels: list[ImportLabel]) -> dict[str, list[ImportLabel]]:
    found: dict[str, list[ImportLabel]] = defaultdict(list)
    for label in labels:
        found[label.class_name].append(label)
    return found
