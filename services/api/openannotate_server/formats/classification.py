"""Answers as tables: one workbook for people, and a folder for each question for programs.

The workbook has a sheet with a row for each item, and one with a row for each part of an item that
was judged and each text that was marked. The folders have CSV and JSON Lines for each split.

Where several people answered the same question, a second table counts how many gave each answer,
so models can be trained on how sure people were and not only on what won.
"""

import csv
import io
import json
import re
import tempfile
from collections import defaultdict
from collections.abc import Iterable, Iterator
from datetime import date, datetime
from typing import Any

import xlsxwriter

from openannotate_server.checks import SchemaChecker
from openannotate_server.formats.answer_tables import (
    ANSWERS,
    LEGEND,
    REASONS,
    WORKBOOK,
    read_answers,
)
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    Record,
    register,
)
from openannotate_server.formats.common import leave_out
from openannotate_server.formats.language import criteria_text, split_of, texts_in, write_line
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.geometry import bounds_of
from openannotate_server.labels import Attribute, Kind, Modality, ObjectClass, Question
from openannotate_server.response_order import letters_of
from openannotate_server.series import own_time
from openannotate_server.shown import nothing_ticked

_MOST_ROWS = 1_048_576  # of a sheet, with the names of the columns
_MOST_CHARACTERS = 32_767  # of a cell, as UTF-16 counts them
_MOST_DIGITS = 10**15  # Excel changes the last digits of longer numbers
# As people write numbers. Ids often begin with a zero, which no number does.
_NUMBER = re.compile(r"-?(0|[1-9]\d{0,14})(\.\d+)?")
_DATE = re.compile(r"\d{4}-\d\d-\d\d([T ]\d\d:\d\d(:\d\d(\.\d+)?)?)?")
_STATES = {
    "todo": "To label",
    "review": "In review",
    "done": "Finished",
    "skipped": "Skipped",
    "gold": "Known answer",
}


_ITEMS, _PARTS, _TABLES = "Answers", "Parts", "Tables"  # the sheets
_COLUMNS = [
    *("Key", "State", "Where", "What is there", "Class or question", "Value", "Reason"),
    *("Other fields", "Canary"),
]
_BY_THEMSELVES = frozenset({Kind.SPAN, Kind.SEGMENT})  # they have words or a time without a field


class _Workbook:
    """Writes answers.xlsx, for people who work with Excel.

    The first sheet has a row for each item: its answers, the texts of its labels in a column for
    each class, and what was known about it. The second has a row for each answer about a part of
    an item, and for each label with a text. The third has the rows of the tables in documents.

    A CSV file would not do: in many countries Excel puts all of it into one column, and it turns
    ids into numbers. Which columns there are is only known at the end, so rows wait in files.
    """

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._schema = info.schema
        self._questions = [q for q in info.schema.questions if q.scope == "item"]
        self._names = unique_names(info.schema.classes) | info.schema.titles
        self._options = AttributeNames(info.schema)
        self._classes = {c.id: c for c in info.schema.classes}
        # Texts are in the column of their class, or of one of its fields.
        self._columns = [
            (c.id, field)
            for c in self._classes.values()
            for field in (
                *([None] if _holds_text(c) else []),
                *(a.id for a in c.attributes if a.type == "text" and a is not _main_field(c)),
            )
        ]
        # Nothing says which segments get a transcript, so those without one have no column.
        self._used = {c for c in self._columns if Kind.SEGMENT not in self._classes[c[0]].kinds}
        has_words = info.schema.questions or any(
            _holds_text(c) or Kind.TABLE in c.kinds for c in self._classes.values()
        )
        self._target = archive.open(WORKBOOK) if has_words else None
        self._rows = tempfile.TemporaryFile()  # noqa: SIM115  # closed in finish()
        self._parts = tempfile.TemporaryFile()  # noqa: SIM115
        self._used_in_parts: set[int] = set()
        self._tables = tempfile.TemporaryFile()  # noqa: SIM115
        self._table_columns = 0
        # Of the metadata, in the order they came, and whether each has only numbers. CSV files
        # do not tell numbers from text.
        self._fields: dict[str, bool] = {}
        self._has_text = self._has_state = False
        self._has_canary = info.canary is not None
        self._has_tags = False

    def has_place_for(self, label: ExportLabel) -> bool:
        """Return whether a label says something that a cell can hold."""
        if label.kind in _BY_THEMSELVES or label.kind in (Kind.ANSWER, Kind.TABLE):
            return True
        owner = self._classes.get(label.class_id)  # there is none for a relation
        return owner is not None and _main_field(owner) is not None

    def add(self, record: Record) -> None:
        """Keep the row of an item, and those of its parts."""
        if self._target is None:
            return
        given: dict[str, list[ExportLabel]] = defaultdict(list)
        for label in record.labels:
            if label.kind is Kind.ANSWER:
                given[label.class_id].append(label)
        cells: list[Any] = []
        for question in self._questions:
            answers = given[question.id]
            cells.append(_together([_for_people(question, a.data["value"]) for a in answers]))
            if question.explain:
                cells.append(_together([a.data["note"] for a in answers if a.data.get("note")]))
        texts = texts_in(record.content)
        marks = _in_reading_order(
            x
            for x in record.labels
            if x.kind not in (Kind.ANSWER, Kind.TABLE) and self.has_place_for(x)
        )
        self._add_tables(record)
        written: dict[tuple[str, str | None], list[str]] = defaultdict(list)
        for label in marks:
            for field, said in self._texts_of(label, texts):
                written[label.class_id, field].append(said)
        self._used |= written.keys()
        words = ["\n".join(written[c]) if c in written else None for c in self._columns]
        self._add_parts(record, texts, marks)
        text = (record.item.content or {}).get("text")
        self._has_text |= text is not None
        self._has_state |= record.state is not None
        self._has_tags |= bool(record.item.tags)
        for name, value in record.item.metadata.items():
            is_number = not isinstance(value, str) or bool(_NUMBER.fullmatch(value))
            self._fields[name] = self._fields.get(name, True) and is_number
        state = _STATES.get(record.state or "")
        about = [record.canary, record.item.tags, record.item.metadata]
        row = [record.item.key, text, state, cells, words, *about]
        self._rows.write(json.dumps(row).encode() + b"\n")

    def _texts_of(
        self, label: ExportLabel, texts: dict[str | None, str]
    ) -> Iterator[tuple[str | None, str]]:
        """Yield the words of a label with None, and its other texts with their fields."""
        owner, words = self._classes[label.class_id], _words_of(label, texts)
        fields = [a for a in owner.attributes if a.type == "text"]
        main = None if label.kind in _BY_THEMSELVES else _main_field(owner)
        if main:
            words = "\n".join(_values_of(label, main.id))
            fields.remove(main)
        if words:
            yield None, words
        for field in fields:
            if said := "\n".join(_values_of(label, field.id)):
                yield field.id, said

    def _add_parts(
        self, record: Record, texts: dict[str | None, str], marks: list[ExportLabel]
    ) -> None:
        """Keep a row for each answer about a part, and each label with a text."""
        order = {q.id: n for n, q in enumerate(self._schema.questions)}
        about = [x for x in record.labels if x.kind is Kind.ANSWER and x.data.get("target")]
        about.sort(key=lambda x: order[x.class_id])
        # Both sorts keep what is about the same part in the order it has.
        for label in sorted([*about, *marks], key=lambda x: _part_key(x.data.get("target"))):
            details = reason = None
            if label.kind is Kind.ANSWER:
                there = texts.get(label.data["target"])
                question = self._schema.questions[order[label.class_id]]
                value = _for_people(question, label.data["value"])
                reason = label.data.get("note")
            else:
                words = dict(self._texts_of(label, texts)).get(None)
                there, value = (words, None) if label.kind is Kind.SPAN else (None, words)
                details = "\n".join(self._other_fields(label)) or None
            row = [
                *(record.item.key, _STATES.get(record.state or ""), _where(record, label), there),
                *(self._names[label.class_id], value, reason, details, record.canary),
            ]
            self._used_in_parts.update(n for n, cell in enumerate(row) if cell is not None)
            self._parts.write(json.dumps(row).encode() + b"\n")

    def _add_tables(self, record: Record) -> None:
        """Keep the rows of the tables of an item, each with the item and the table it is from."""
        for table in _in_reading_order(x for x in record.labels if x.kind is Kind.TABLE):
            data = table.data
            columns = len(data.get("column_lines") or ()) + 1
            self._table_columns = max(self._table_columns, columns)
            about = [record.item.key, _where(record, table), self._names[table.class_id]]
            rows: list[list[Any]] = [
                [None] * columns for _ in range(len(data.get("row_lines") or ()) + 1)
            ]
            headers = set(range(len(rows)))
            for cell in data["cells"]:
                rows[cell["row"]][cell["column"]] = cell.get("text")
                if cell.get("header") != "column":
                    headers -= set(range(cell["row"], cell["row"] + cell.get("row_span", 1)))
            details = "\n".join(self._other_fields(table)) or None
            for n, row in enumerate(rows):
                line = [*about, details, n + 1, "Yes" if n in headers else None, *row]
                self._tables.write(json.dumps(line).encode() + b"\n")

    def _other_fields(self, label: ExportLabel) -> Iterator[str]:
        """Yield the attributes of a label in words, without the one that holds its text."""
        owner = self._classes[label.class_id]
        for field in owner.attributes:
            if label.kind not in _BY_THEMSELVES and field is _main_field(owner):
                continue
            said = []
            for value in _values_of(label, field.id):
                named = self._options.value(owner.id, field.id, value)
                if field.type == "boolean":
                    named = "Yes" if value else "No"
                said.append(", ".join(named) if isinstance(named, list) else str(named))
            if said:
                yield f"{field.name}: {', then '.join(said)}"

    def finish(self) -> None:
        """Write the workbook."""
        if self._target is None:
            return
        with xlsxwriter.Workbook(self._target, {"constant_memory": True}) as book:
            self._book = book
            # Next to a cell with several lines, the others begin at the top as well.
            self._top = book.add_format({"valign": "top"})
            self._lines = book.add_format({"valign": "top", "text_wrap": True})
            # These two look the way dates do on the computer that opens the file.
            self._formats = {
                date: book.add_format({"num_format": 14, "valign": "top"}),
                datetime: book.add_format({"num_format": 22, "valign": "top"}),
            }
            if self._questions or self._used or not (self._used_in_parts or self._table_columns):
                self._write_items()
            if self._used_in_parts:
                self._write_parts()
            if self._table_columns:
                self._write_tables()
        self._rows.close()
        self._parts.close()
        self._tables.close()

    def _write_items(self) -> None:
        columns = ["Key", *["Text"] * self._has_text, *["State"] * self._has_state]
        for question in self._questions:
            columns += [question.title, *([f"Reason: {question.title}"] * question.explain)]
        used = [n for n, column in enumerate(self._columns) if column in self._used]
        for class_id, field_id in (self._columns[n] for n in used):
            name = self._names[class_id]
            if field_id:
                fields = {a.id: a.name for a in self._classes[class_id].attributes}
                name = f"{name}: {fields[field_id]}"
            columns.append(f"{name} (marked)" if name in columns else name)
        columns += ["Canary"] * self._has_canary + ["Tags"] * self._has_tags
        # An answer and a column of the same name would look like one thing that differs.
        columns += [f"{f} (came with the item)" if f in columns else f for f in self._fields]
        wide = [1] if self._has_text else []
        for sheet, at, line in self._sheets(_ITEMS, columns, wide, self._rows):
            key, text, state, cells, words, canary, tags, known = line
            row = [key, *[text] * self._has_text, *[state] * self._has_state, *cells]
            row += [words[n] for n in used]
            row += [canary] * self._has_canary + [tags or None] * self._has_tags
            for column, value in enumerate(row):
                self._write(sheet, at, column, value)
            for column, (name, is_number) in enumerate(self._fields.items(), len(row)):
                value = known.get(name)
                is_written = is_number and isinstance(value, str)
                self._write(sheet, at, column, float(value) if is_written else _as_date(value))
        self._write_legend()

    def _write_legend(self) -> None:
        """Say in a hidden sheet which columns have answers, for when the workbook comes back."""
        sheet = self._book.add_worksheet(LEGEND)
        sheet.hide()
        rows = [("Key", "Names of the items"), *[("Text", "Their texts")] * self._has_text]
        for question in self._questions:
            rows.append((question.title, ANSWERS))
            rows += [(f"Reason: {question.title}", REASONS)] * question.explain
        for at, row in enumerate(rows):
            for column, value in enumerate(row):
                sheet.write_string(at, column, self._cut(value))

    def _write_parts(self) -> None:
        used = sorted(self._used_in_parts)
        columns = [_COLUMNS[n] for n in used]
        wide = [n for n, name in enumerate(columns) if name in ("What is there", "Value")]
        for sheet, at, row in self._sheets(_PARTS, columns, wide, self._parts):
            for column, n in enumerate(used):
                self._write(sheet, at, column, row[n])

    def _write_tables(self) -> None:
        columns = ["Key", "Where", "Table", "Other fields", "Row", "Header"]
        columns += [f"Column {n + 1}" for n in range(self._table_columns)]
        for sheet, at, row in self._sheets(_TABLES, columns, [], self._tables):
            for column, value in enumerate(row):
                # Amounts are numbers, so that they can be summed up.
                is_number = column > 5 and isinstance(value, str) and _NUMBER.fullmatch(value)
                self._write(sheet, at, column, float(value) if is_number else value)

    def _sheets(
        self, title: str, columns: list[str], wide: list[int], rows: Any
    ) -> Iterator[tuple[Any, int, Any]]:
        """Yield each row that waits with the sheet and the line it goes to."""
        bold = self._book.add_format({"bold": True})
        rows.seek(0)
        sheet, at, number = None, _MOST_ROWS, 0
        for line in rows:
            if sheet is None or at == _MOST_ROWS:
                number += 1
                sheet = self._book.add_worksheet(f"{title} {number}" if sheet else title)
                sheet.set_column(0, len(columns) - 1, 22, self._top)
                for column in wide:
                    sheet.set_column(column, column, 60, self._top)
                sheet.freeze_panes(1, 0)
                for column, name in enumerate(columns):
                    sheet.write_string(0, column, self._cut(name), bold)
                at = 1
            yield sheet, at, json.loads(line)
            at += 1

    def _write(self, sheet: Any, row: int, column: int, value: Any) -> None:
        """Write a cell. Text is written as text, never as a formula, a link or a number."""
        if value is None:
            return
        if isinstance(value, bool):
            sheet.write_boolean(row, column, value)
        elif isinstance(value, int | float) and abs(value) < _MOST_DIGITS:
            sheet.write_number(row, column, value)
        elif isinstance(value, date):
            sheet.write_datetime(row, column, value, self._formats[type(value)])
        else:
            if isinstance(value, list) and not any(isinstance(v, list | dict) for v in value):
                value = ", ".join(map(str, value))
            elif isinstance(value, list | dict):
                value = json.dumps(value, ensure_ascii=False)
            text = self._cut(str(value))
            sheet.write_string(row, column, text, self._lines if "\n" in text else self._top)

    def _cut(self, text: str) -> str:
        raw = text.encode("utf-16-le")
        if len(raw) <= 2 * _MOST_CHARACTERS:
            return text
        self._archive.warn(
            f"Cut {{n texts}} in answers.xlsx after {_MOST_CHARACTERS:,} characters, the most that "
            "a cell holds. The other files have all of it"
        )
        return raw[: 2 * _MOST_CHARACTERS].decode("utf-16-le", "ignore")


def _main_field(owner: ObjectClass) -> Attribute | None:
    """Return the field that has the words inside a box, in classes that are marked with one."""
    if _BY_THEMSELVES.issuperset(owner.kinds):
        return None
    texts = [a for a in owner.attributes if a.type == "text"]
    return next((a for a in texts if a.id == "text"), texts[0] if texts else None)


def _holds_text(owner: ObjectClass) -> bool:
    """Return whether labels of a class can say something in words."""
    return not _BY_THEMSELVES.isdisjoint(owner.kinds) or _main_field(owner) is not None


def _words_of(label: ExportLabel, texts: dict[str | None, str]) -> str | None:
    """Return the words that were marked or written down in a label without a field for them."""
    if label.kind is Kind.SPAN:
        return texts.get(label.data.get("target"), "")[label.data["start"] : label.data["end"]]
    return label.data.get("text")


def _values_of(label: ExportLabel, field_id: str) -> list[Any]:
    """Return what an attribute of a label is, or each thing it was along a track."""
    along = [(k.get("attributes") or {}).get(field_id) for k in label.data.get("keyframes", ())]
    values = [v for v in (label.attributes.get(field_id), *along) if v not in (None, "", [])]
    return [v for n, v in enumerate(values) if v not in values[:n]]


def _in_reading_order(labels: Iterable[ExportLabel]) -> list[ExportLabel]:
    """Sort labels the way they are read: by message, page or time, and from line to line."""

    def place(label: ExportLabel) -> tuple[float, float, float, float]:
        data = label.data
        if label.kind in _BY_THEMSELVES:
            start = data["start_ms"] if label.kind is Kind.SEGMENT else data["start"]
            return start, 0, 0, 0
        at, shape = data.get("page") or 0, data
        if first := next(iter(data.get("keyframes", ())), None):
            at, shape = first["frame"], first["shape"]
        if label.kind is Kind.CUBOID:
            return at, 0, 0, 0
        left, top, _, bottom = bounds_of(label.kind, shape)
        return at, top, bottom, left

    found: list[tuple[ExportLabel, tuple[float, ...]]] = []
    line = (-1.0, 0.0)  # the page of the line, and its middle
    for (at, top, bottom, left), label in sorted(
        ((place(x), x) for x in labels), key=lambda pair: pair[0]
    ):
        if at != line[0] or top > line[1]:
            line = at, (top + bottom) / 2
        found.append((label, (*line, left)))
    found.sort(key=lambda pair: (_part_key(pair[0].data.get("target")), pair[1]))
    return [label for label, _ in found]


def _part_key(target: str | None) -> list[str]:
    """Sort the parts of an item, the tenth message after the second."""
    return [part.zfill(9) for part in (target or "").split("/")]


def _where(record: Record, label: ExportLabel) -> str | None:
    """Return the part of an item that a label is on, as people call it: "Page 2"."""
    data, item = label.data, record.item
    if target := data.get("target"):
        # In a conversation with models they stand in the order of their ids.
        is_shuffled = record.task_id and record.turns is None
        letters = letters_of(record.task_id, item.content) if is_shuffled else {}
        names = {"messages": "message", "turns": "turn"}
        criteria = {c["id"]: c["criterion"] for c in (item.content or {}).get("rubric") or []}

        def name_of(kind: str, which: str) -> str:
            if kind == "responses":
                return f"response {letters.get(which, which.upper())}"
            if kind == "criteria":
                return f"criterion “{criteria.get(which, which)}”"
            return f"{names.get(kind, 'document')} {int(which) + 1}"

        parts = target.split("/")
        said = ", ".join(map(name_of, parts[::2], parts[1::2]))
        return said[0].upper() + said[1:]
    if label.kind is Kind.SEGMENT:
        start, end = data["start_ms"], data["end_ms"]
        if item.series:
            start, end = (str(own_time(item.series["axis"], ms)) for ms in (start, end))
        else:
            start, end = _clock(start), _clock(end)
        return start if start == end else f"{start} to {end}"
    if keyframes := data.get("keyframes"):
        first, last = keyframes[0]["frame"], data.get("end_frame") or keyframes[-1]["frame"]
        if item.modality is Modality.VIDEO and item.fps:
            return f"{_clock(first / item.fps * 1000)} to {_clock((last + 1) / item.fps * 1000)}"
        name = "Slice" if item.modality is Modality.VOLUME else "Frame"
        return f"{name} {first + 1}" if first == last else f"{name}s {first + 1} to {last + 1}"
    if item.modality is Modality.DOCUMENT and label.kind is not Kind.SPAN:
        return f"Page {(data.get('page') or 0) + 1}"
    return None


def _clock(ms: float) -> str:
    """Return a place in a recording: 0:12.4, and 1:02:03.4 after an hour."""
    minutes, seconds = divmod(round(ms / 100), 600)
    hours, minutes = divmod(minutes, 60)
    before = f"{hours}:{minutes:02}" if hours else f"{minutes}"
    return f"{before}:{seconds / 10:04.1f}"


def _for_people(question: Question, value: Any) -> Any:
    """Return an answer in the words that people chose it by."""
    if question.type == "boolean":
        return "Yes" if value else "No"
    if question.type == "preference":
        return question.comparisons()[round(value)]
    if question.type == "rubric":
        return criteria_text(value)
    if question.type in ("select", "multiselect"):
        names = {o.id: o.name for o in question.options}
        if isinstance(value, str) and all(_NUMBER.fullmatch(name) for name in names.values()):
            return float(names.get(value, value))
        chosen = value if isinstance(value, list) else [value]
        return ", ".join(names.get(v, str(v)) for v in chosen)
    return _cell(value)


def _together(values: list[Any]) -> Any:
    """Return one value as it is. A conversation with models has one for each turn."""
    return values[0] if len(values) == 1 else "\n".join(map(str, values)) or None


def _as_date(value: Any) -> Any:
    """Return the date that a text is, as it was in the file that the items came from.

    Those with a time zone stay text, as Excel has none, and so do those before its first year
    and those like 01/11/2026, which are two different days in two countries.
    """
    if not isinstance(value, str):
        return value
    text = re.sub(r"^(\d\d)\.(\d\d)\.(\d{4})$", r"\3-\2-\1", value)
    if not _DATE.fullmatch(text) or text < "1900-03":
        return value
    try:
        return date.fromisoformat(text) if len(text) == 10 else datetime.fromisoformat(text)
    except ValueError:
        return value


class _Tables:
    """Writes a row for every answer and one for its votes, next to the text or file."""

    # Labels that are neither words nor a time have a place when their class has a field for text.
    kinds = frozenset(Kind) - {Kind.RELATION}

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._options = {q.id: unique_names(q.options) for q in info.schema.questions}
        self._checker, self._since = SchemaChecker(info.schema), info.asked_since
        self._votes = {q.id: named for q in info.schema.questions if (named := self._possible(q))}
        self._vote_files: dict[str, set[str]] = defaultdict(set)  # by question
        self._shared: set[str] = set()  # questions that several people answered about one thing
        self._started: set[str] = set()
        self._workbook = _Workbook(archive, info)
        self._has_tags = info.has_tags

    def add(self, record: Record) -> None:
        for label in record.labels:
            if not self._workbook.has_place_for(label):
                leave_out(self._archive, label.kind)
        texts = texts_in(record.content)
        for label in record.labels:
            if label.kind is not Kind.ANSWER:
                continue
            target = label.data.get("target")
            row = {
                "key": record.item.key,
                "target": target,
                "text": texts.get(target),
                "file": record.media_path or record.item.uri,
                "answer": self._in_words(label.class_id, label.data["value"]),
                "reason": label.data.get("note"),
            }
            if self._has_tags:
                row["tags"] = record.item.tags
            if record.state:
                row["state"] = record.state
            if record.canary:
                row["canary"] = record.canary
            path = f"{label.class_id}/{split_of(record)}"
            write_line(self._archive, f"{path}.jsonl", row)
            self._write_csv(f"{path}.csv", row)
        self._add_votes(record, texts)
        self._workbook.add(record)

    def _possible(self, question: Question) -> dict[Any, str]:
        """Return the fixed answers to a question with their names, or nothing without any."""
        if question.type == "boolean":
            return {True: "yes", False: "no"}
        if question.type == "rating":
            assert question.min is not None and question.max is not None
            return {n: str(n) for n in range(int(question.min), int(question.max) + 1)}
        if question.type == "preference":
            return {n: str(n) for n in question.comparisons()}
        return dict(self._options[question.id])

    def _add_votes(self, record: Record, texts: dict[str | None, str]) -> None:
        """Count what the people who labeled an item answered. Reviewers do not vote.

        Whoever saw all options and ticked none has answered too, with none of them.
        """
        given: dict[tuple[str, str | None], list[Any]] = defaultdict(list)
        for one in record.everybody:
            if one.stage != "annotate" or one.is_skipped:
                continue
            content = (record.item.content or {}) | ({"turns": one.turns} if one.turns else {})
            at = datetime.fromisoformat(one.submitted_at) if one.submitted_at else None
            for asked in nothing_ticked(
                self._checker,
                one.labels,
                content,
                self._since,
                at,
                is_from_file=one.origin is not None,
            ):
                given[asked].append([])
            for label in one.labels:
                value = label.data.get("value") if label.kind is Kind.ANSWER else None
                if value not in (None, [], "") and label.class_id in self._votes:
                    given[label.class_id, label.data.get("target")].append(value)
        for (question_id, target), answers in given.items():
            names = self._votes[question_id]
            chosen = [v for a in answers for v in (a if isinstance(a, list) else [a])]
            votes = {name: chosen.count(value) for value, name in names.items()}
            about = {
                "key": record.item.key,
                "target": target,
                "text": texts.get(target),
                "file": record.media_path or record.item.uri,
                "people": len(answers),
            }
            canary = {"canary": record.canary} if record.canary else {}
            shares = {name: n / len(answers) for name, n in votes.items()}
            path = f"{question_id}/{split_of(record)}_votes"
            self._vote_files[question_id] |= {f"{path}.jsonl", f"{path}.csv"}
            write_line(
                self._archive, f"{path}.jsonl", {**about, "votes": votes, "shares": shares} | canary
            )
            columns = {f"votes: {name}": n for name, n in votes.items()}
            columns |= {f"share: {name}": share for name, share in shares.items()}
            self._write_csv(f"{path}.csv", about | columns | canary)
            if len(answers) > 1:
                self._shared.add(question_id)

    def _in_words(self, question_id: str, value: Any) -> Any:
        """Return the names of the options that were chosen, and other values as they are."""
        names = self._options.get(question_id, {})
        if isinstance(value, list):
            return [names.get(v, v) if isinstance(v, str) else v for v in value]
        return names.get(value, value) if isinstance(value, str) else value

    def _write_csv(self, name: str, row: dict[str, Any]) -> None:
        text = io.StringIO()
        writer = csv.writer(text)
        if name not in self._started:
            self._started.add(name)
            writer.writerow(row)
        writer.writerow([_cell(v) for v in row.values()])
        self._archive.open(name).write(text.getvalue().encode())

    def finish(self) -> None:
        """Write the workbook, and leave out votes where one person answered each time."""
        self._workbook.finish()
        for question_id in self._vote_files.keys() - self._shared:
            for name in self._vote_files[question_id]:
                self._archive.discard(name)


def _cell(value: Any) -> Any:
    """Return a value as it stands in a cell: options as "a|b", a ranking as "a > b = c"."""
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, list):
        if any(isinstance(one, dict) for one in value):
            return criteria_text(value)
        if any(isinstance(group, list) for group in value):
            return " > ".join(" = ".join(group) for group in value)
        return "|".join(map(str, value))
    return value


register(
    Format(
        id="classification",
        name="Table of answers (Excel, CSV and JSON Lines)",
        description="An Excel file with a row for each item: its answers, and the texts of its "
        "labels in a column for each class. A second sheet has a row for each answer about a part "
        "of an item, each marked text and each transcript. For programs, a folder for each "
        "question as CSV and JSON Lines, with the reason and, where several people answered, how "
        "many gave each answer. Tables in documents have a sheet with their rows. Boxes and other "
        "shapes need a class with a field for text.",
        modalities=frozenset(Modality),
        kinds=_Tables.kinds,
        writer=_Tables,
        reader=read_answers,
        counts_votes=True,
        holds_turns=True,
        uses_ids=True,
        how_to_load=(
            "Open answers.xlsx in Excel, Numbers or LibreOffice. The sheet Answers has a row for\n"
            "every item: its answers to the questions about the whole item, the texts of its\n"
            "labels in a column for each class, its tags, and the columns that it came with.\n"
            "The sheet Parts has a row for every answer about a part of an item, such as a\n"
            "message, and for every value, marked text and transcript, with its place.\n"
            "The sheet Tables has the rows of all tables in documents, below each other. The text\n"
            "of a merged cell is where the cell begins, and its other places are empty.\n\n"
            "For programs there is a folder for every question, with a table per split as CSV and\n"
            "as JSON Lines. Several choices are joined as a|b there, and a ranking is written as\n"
            "a > b = c.\n\n"
            "    import pandas\n"
            '    answers = pandas.read_csv("sentiment/train.csv")\n\n'
            "In conversations with models, target says what an answer is about: turns/0 is the\n"
            "first turn, whose text is what the person wrote, and turns/0/responses/a what the\n"
            "model called a in that turn answered.\n\n"
            "Where several people answered the same question, train_votes.csv has a row for every\n"
            "text or file with how many people answered, how many gave each answer, and their\n"
            "share, to train on as soft labels. People who saw several options and ticked none\n"
            "count too. Reviewers do not:\n\n"
            '    votes = pandas.read_csv("sentiment/train_votes.csv")\n'
            '    soft = votes.filter(regex="^share: ")'
        ),
    )
)
