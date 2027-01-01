"""Tables as items: reads JSONL, CSV, Excel, Parquet and lines, and works out what columns hold.

Columns are recognized by the names that public datasets use. What a row becomes depends on what
it has, in this order:
    1. A conversation: messages, a prompt, or answers to compare. A picture in the same row is
       shown in its first question.
    2. A file: a picture, recording, video or document, as an address or as bytes.
    3. A text, or the words of one as a list.
Everything else in the row becomes metadata. In a table with a row for each message, those of one
conversation are one chat.
"""

import base64
import binascii
import bz2
import contextlib
import csv
import gzip
import hashlib
import io
import json
import lzma
import math
import re
import tempfile
import zipfile
import zlib
from collections import defaultdict
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field
from itertools import chain, dropwhile, groupby, islice, zip_longest
from statistics import median
from typing import Any, BinaryIO, Literal, NamedTuple

import pyarrow.parquet as pq
from python_calamine import (
    CalamineError,
    CalamineSheet,
    CalamineWorkbook,
    PasswordError,
    SheetVisibleEnum,
)

from openannotate_server.items import media_type_of, modality_of, storable
from openannotate_server.labels import Modality
from openannotate_server.letters import encoding_of
from openannotate_server.messages import (
    MAX_INLINE_IMAGE,
    as_text,
    first,
    image_part,
    is_message,
    messages_of,
    parsed,
    present,
    response_of,
    role_of,
)

Record = dict[str, Any]

# What a column can hold, with the names it is recognized by. `columns` in a request uses the
# names on the left.
FIELDS: dict[str, tuple[str, ...]] = {
    "id": ("id", "key", "item_id", "_id", "uid", "uuid"),
    "topic": ("topic", "scenario"),
    "messages": ("messages", "conversations", "conversation", "chat", "dialogue", "dialog"),
    "prompt": ("prompt", "question", "instruction", "query", "input"),
    "system": ("system", "system_prompt"),
    "response": ("response", "completion", "answer", "output", "generation"),
    "responses": ("responses", "completions", "candidates", "generations", "outputs"),
    "response_a": (
        *("response_a", "answer_a", "completion_a", "output_a", "conversation_a"),
        *("response_1", "response1", "video_a", "video_1", "video1", "video_left", "left_video"),
        *("image_a", "image_1", "image1", "image_left", "left_image", "path_a"),
    ),
    "response_b": (
        *("response_b", "answer_b", "completion_b", "output_b", "conversation_b"),
        *("response_2", "response2", "video_b", "video_2", "video2", "video_right", "right_video"),
        *("image_b", "image_2", "image2", "image_right", "right_image", "path_b"),
    ),
    "chosen": ("chosen", "chosen_video", "video_chosen", "chosen_image", "image_chosen"),
    "rejected": (
        "rejected",
        "rejected_video",
        "video_rejected",
        "rejected_image",
        "image_rejected",
    ),
    "tools": ("tools",),
    "context": ("context", "contexts", "documents", "passages", "retrieved_contexts"),
    "reference": ("reference", "reference_answer", "ground_truth", "expected_output"),
    "rubric": ("rubric", "rubrics", "rubric_items", "criteria"),
    "image": ("image", "image_url", "image_path", "img", "picture", "photo"),
    "audio": ("audio", "audio_url", "audio_path", "speech", "recording"),
    "video": ("video", "video_url", "video_path", "videos"),
    "document": ("pdf", "pdf_url"),
    "url": ("url", "uri", "file", "file_name", "filename", "path", "file_path", "link"),
    "text": (
        *("text", "sentence", "content", "body", "document", "passage", "article", "review"),
        *("message", "utterance"),
    ),
    # Of tables with a row for each message.
    "conversation": (
        *("conversation_id", "conv_id", "dialogue_id", "dialog_id", "chat_id", "thread_id"),
        *("session_id", "call_id", "meeting_id"),
    ),
    "speaker": ("speaker", "role", "sender", "author", "from", "participant"),
    "tags": ("tags",),
    "metadata": ("metadata", "meta"),
}
# These say what a row is. Naming one of them in `columns` switches off guessing for the others.
_MAIN = ("messages", "prompt", "image", "audio", "video", "document", "url", "text")
# In the names of columns that hold the class of each row.
_CLASS = {
    *("label", "labels", "class", "classes", "classname", "category", "categories"),
    *("sentiment", "emotion", "emotions", "intent", "target", "genre"),
    *("species", "breed", "variety", "diagnosis", "disease", "dx"),
}
_FILES = ("image", "audio", "video", "document")
# Those who answer in a conversation, where its messages do not say it as programs do.
_HELPERS = {"agent", "support", "operator", "representative", "advisor", "employee", "staff"}
_COMPARED = ("response_a", "response_b", "chosen", "rejected")
_LABELED = {*_MAIN, *_COMPARED, "response", "responses", "topic"}
_OPPOSITE = ("response_b", "response_a", "rejected", "chosen")
# Texts for finding names come as lists of words, with other lists that have a tag for each.
WORDS = ("tokens", "words", "tokenized_text")
_TAGS = re.compile(r"(.*_)?(tags?|labels?|ner|pos|upos|xpos)")
_CHATS = {"messages", "prompt", "response", "responses", *_COMPARED}
_WHOLE_FILE = 256 * 1024 * 1024
_COMPRESSED = {b"\x1f\x8b": gzip.open, b"BZh": bz2.open, b"\xfd7zXZ\0": lzma.open}
_TAR = "This is a TAR archive. Unpack it, and add the folder with what was in it"
_MAGIC = (
    (b"\xff\xd8\xff", "image/jpeg"),
    (b"\x89PNG\r\n\x1a\n", "image/png"),
    (b"GIF8", "image/gif"),
    (b"II*\x00", "image/tiff"),
    (b"MM\x00*", "image/tiff"),
    (b"fLaC", "audio/flac"),
    (b"ID3", "audio/mpeg"),
    (b"\xff\xfb", "audio/mpeg"),
    (b"OggS", "audio/ogg"),
    (b"%PDF", "application/pdf"),
    (b"\x1aE\xdf\xa3", "video/x-matroska"),
)

csv.field_size_limit(2**31 - 1)


_WORDS = 40  # characters of a text that become its name
_FIRST = 100  # rows that say what a table is like
_BEGINNING = 256 * 1024  # bytes of a file of text that say how it is written
_SURE = ("utf-8-sig", "utf-16")  # what a file says or shows. Other ways to write are guesses
_SIGNS = ",;|\t"  # what can stand between cells, the rarer ones later
_NUMBER = re.compile(r"[-+]?(\d+([.,]\d*)?|[.,]\d+)(e[-+]?\d+)?%?", re.IGNORECASE)
_FRACTION = re.compile(r"-?\d*[.,]\d*[1-9]\d*(e-?\d+)?", re.IGNORECASE)
_WORD = re.compile(r"[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3]|[^\W\d_]+")  # or a sign of Asia

FirstRow = Literal["names", "data"]
RowsAre = Literal["items", "descriptions"]


class Unrecognized(ValueError):
    """Nothing in a row can be labeled. `table` says it about all of its rows."""

    def __init__(self, message: str, table: str) -> None:
        super().__init__(message)
        self.table = table


class BadFile(Exception):
    """A whole file cannot be read. The message says why."""


@dataclass
class NewFile:
    """A file that has to be stored before its item can be added."""

    name: str
    digest: str  # the same for the same content, so importing again finds what is stored
    size: int
    read: Callable[[], bytes | BinaryIO]


@dataclass
class Candidate:
    """A row on its way to becoming an item."""

    row: int
    item: Record  # fields of items.ItemIn
    file: NewFile | None = None
    pieces: list[tuple[Record, NewFile]] = field(default_factory=list)  # of a chat, with files
    by_content: bool = False  # its key follows from its content, so the same text is one item


@dataclass
class Turns:
    """The rows of a table that are the messages of one conversation."""

    name: str
    rows: list[Record]


@dataclass
class Report:
    """What an import did, in the shape its job returns."""

    created: int = 0
    updated: int = 0
    repeated: int = 0  # rows with the text of an earlier one, which are one item with it
    failed: int = 0
    skipped: dict[str, int] = field(default_factory=dict)
    errors: list[Record] = field(default_factory=list)
    notes: list[str] = field(default_factory=list)
    first_row: FirstRow | None = None  # what it was in a table that can have either
    rows_are: RowsAre = "items"

    def error(self, row: int, key: str | None, message: str) -> None:
        """Count a row that was not added. The first 50 are kept with their reason."""
        self.failed += 1
        if len(self.errors) < 50:
            self.errors.append({"row": row, "key": key, "message": message})
            self.errors.sort(key=lambda e: e["row"])  # the first rows are read ahead

    def twice(self, candidate: Candidate) -> None:
        """Count a row with the key of an earlier one. A text without a name is one item with it."""
        if candidate.by_content:
            self.repeated += 1
        else:
            key = candidate.item["key"]
            self.error(candidate.row, key[:200], "an earlier row has the same name")

    def skip(self, name: str) -> None:
        """Count a file nobody can label, by its type."""
        folder, dot, suffix = name.rpartition("/")[2].rpartition(".")
        kind = suffix.lower() if dot and folder else "no extension"
        self.skipped[kind] = self.skipped.get(kind, 0) + 1

    def note(self, message: str) -> None:
        """Tell something about the import as a whole, once."""
        if message not in self.notes:
            self.notes.append(message)


def check_archive(members: list[zipfile.ZipInfo], size: int) -> None:
    """Refuse archives that attack the server that opens them."""
    for member in members:
        parts = re.split(r"[/\\]", member.filename)
        if ".." in parts or member.filename.startswith(("/", "\\")) or re.match(r"\w:", parts[0]):
            raise BadFile(
                f"This archive has a file named {member.filename!r}, which leads outside of it."
                " Create the archive again from inside the folder with your files"
            )
        if member.flag_bits & 1:
            raise BadFile("This archive has a password. Create it without one")
    unpacked = sum(m.file_size for m in members)
    overlapping = sum(m.compress_size for m in members) > size
    if overlapping or unpacked > max(1024**3, 50 * size):
        raise BadFile(
            f"This archive of {size / 1024**2:,.0f} MB would unpack to {unpacked / 1024**3:,.0f}"
            " GB, so it was refused"
        )


class RangeReader(io.RawIOBase):
    """A file that is somewhere else and is read piece by piece, so it is never held in memory."""

    def __init__(self, size: int, read_range: Callable[[int, int], bytes]) -> None:
        super().__init__()
        self.size, self._read_range, self._at = size, read_range, 0

    def readable(self) -> bool:
        """Return whether this can be read: always."""
        return True

    def seekable(self) -> bool:
        """Return whether this can jump: always."""
        return True

    def tell(self) -> int:
        """Return the position in the file."""
        return self._at

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        """Go to a position, from the start, from here or from the end."""
        start = {io.SEEK_SET: 0, io.SEEK_CUR: self._at, io.SEEK_END: self.size}[whence]
        self._at = max(start + offset, 0)
        return self._at

    def readinto(self, buffer: Any) -> int:
        """Fill the buffer from the current position."""
        end = min(self._at + len(buffer), self.size)
        if self._at >= end:
            return 0
        data = self._read_range(self._at, end)
        buffer[: len(data)] = data
        self._at += len(data)
        return len(data)


# --- Reading files -----------------------------------------------------------------------


def format_of(file: BinaryIO, name: str) -> str:
    """Return what a file is, from how it begins: zip, excel, parquet, jsonl, csv, or lines.

    A .txt file with nothing that stands between cells has a text in each line.
    """
    start = file.read(1024)
    file.seek(0)
    if start.startswith(b"PK\x03\x04") or start.startswith(b"PK\x05\x06"):
        with contextlib.suppress(zipfile.BadZipFile):
            inside = set(zipfile.ZipFile(file).namelist())
            file.seek(0)
            if inside & {"xl/workbook.xml", "xl/workbook.bin", "content.xml"}:  # or LibreOffice
                return "excel"
        return "zip"
    if start.startswith(b"\xd0\xcf\x11\xe0"):  # .xls, before 2007
        return "excel"
    if start.startswith(b"PAR1"):
        return "parquet"
    if start.removeprefix(b"\xef\xbb\xbf").lstrip()[:1] in (b"{", b"["):
        return "jsonl"
    if name.lower().endswith(".txt"):
        lines = first_lines(file)
        if max(_cuts_alike(lines, sign) for sign in _SIGNS) < 0.9:
            return "lines"
    return "csv"


def plain_file(file: BinaryIO, name: str) -> tuple[BinaryIO, str]:
    """Return a file and its name, unpacked if it is one that was compressed, as reviews.csv.gz is.

    Raises:
        BadFile: If it is damaged, or an archive of files, or would fill the disk.
    """
    start = file.read(262)
    size = file.seek(0, io.SEEK_END)
    file.seek(0)
    if start.endswith(b"ustar"):
        raise BadFile(_TAR)
    unpack = next((o for magic, o in _COMPRESSED.items() if start.startswith(magic)), None)
    if unpack is None:
        return file, name
    whole = tempfile.TemporaryFile()  # noqa: SIM115  Whoever reads it closes it
    try:
        with unpack(file) as packed:
            while chunk := packed.read(1024 * 1024):
                if whole.tell() > max(1024**3, 50 * size):
                    raise BadFile(
                        f"This file of {size / 1024**2:,.0f} MB would unpack to more than 50 times"
                        " as much, so it was refused"
                    )
                whole.write(chunk)
    except (OSError, EOFError, zlib.error, lzma.LZMAError) as exc:
        raise BadFile(f"This file is damaged and cannot be unpacked: {exc}") from exc
    whole.seek(0)
    return plain_file(whole, re.sub(r"\.(gz|bz2|xz)$", "", name, flags=re.IGNORECASE))


def first_lines(file: BinaryIO) -> list[str]:
    """Return the first lines of a file of text that have something in them."""
    return _lines_of(_beginning_of(file)[0])[:_FIRST]


def read_json(file: BinaryIO, report: Report) -> Iterator[tuple[int, Any]]:
    """Read JSON lines, or one JSON document whose list becomes the rows.

    Rows are numbered as an editor numbers lines, or by their place in the list, from 1.
    """
    size = file.seek(0, io.SEEK_END)
    file.seek(0)
    beginning = file.readline(_WHOLE_FILE)
    is_list = beginning.removeprefix(b"\xef\xbb\xbf").lstrip().startswith(b"[")
    whole = _json_or_none(beginning)
    if whole is not None and file.read(1024).strip():
        whole = None  # more follows, so these are JSON lines
    elif whole is None and size <= _WHOLE_FILE:
        file.seek(0)
        whole = _json_or_none(file.read())
        if whole is None and is_list:
            raise BadFile("This file begins like a JSON list, but it is not valid JSON")
    elif whole is None and is_list:
        raise BadFile(
            "This file is one JSON list of more than 256 MB. Save it as JSON lines, with one"
            " object per line"
        )
    if whole is not None:
        a_conversation = isinstance(whole, list) and whole and _is_turn(whole[0])
        rows = whole if isinstance(whole, list) and not a_conversation else [whole]
        yield from enumerate(rows, 1)
        return
    file.seek(0)
    for number, line in enumerate(file, 1):
        text = line.removeprefix(b"\xef\xbb\xbf") if number == 1 else line
        if text.strip():
            try:
                yield number, json.loads(text)
            except ValueError as exc:
                report.error(number, None, f"this line is not JSON: {exc}")


def _json_or_none(text: bytes) -> Any:
    try:
        return json.loads(text.removeprefix(b"\xef\xbb\xbf"))
    except ValueError:
        return None


def _is_turn(value: Any) -> bool:
    return isinstance(value, dict) and is_message(value)


def _lines_of(beginning: str) -> list[str]:
    return [line for line in re.split(r"\r?\n", beginning) if line.strip()]


def _cuts_alike(lines: list[str], sign: str) -> float:
    """Return which share of lines a sign cuts into as many cells as the first, if it does that."""
    widths = [len(cells) for cells in csv.reader(lines, delimiter=sign)] or [0]
    return (widths[0] > 1) * widths.count(widths[0]) / len(widths)


def separator_of(beginning: str) -> str:
    """Return what stands between the cells of a table: the sign that cuts its first lines alike."""
    lines = _lines_of(beginning)[:_FIRST]
    # Commas are also in numbers and texts, so of two that do it, the rarer sign counts.
    return max(_SIGNS, key=lambda sign: (_cuts_alike(lines, sign), _SIGNS.index(sign)))


def _quotes_are_text(beginning: str, separator: str, *, is_whole: bool) -> bool:
    """Return whether quotes belong to the texts of a table, as in many public datasets.

    Those that hold a cell together stand at both of its ends. If others do not, and each line has
    all of the cells, reading them as such would swallow rows.
    """
    lines = _lines_of(beginning)
    reader = csv.reader(lines, delimiter=separator, strict=True)
    try:
        for _ in reader:
            pass
    except csv.Error:
        is_cut = not is_whole and reader.line_num == len(lines)  # and goes on in the file
        return not is_cut and len({line.count(separator) for line in lines}) == 1
    return False


def is_file(cell: str) -> bool:
    """Return whether a cell is the name of a file that can be labeled."""
    return modality_of(media_type_of(cell)) is not None and "\n" not in cell


def _is_like_the_others(first: Sequence[str], below: Sequence[Sequence[str]]) -> bool:
    """Return whether the first row of a table is one of its rows, and does not name its columns.

    Rows have numbers above numbers, words that come again, file names, addresses, and ids that are
    built alike. A known name, or a word above numbers, says that it is none of them.
    """
    if len(first) == 1 and below and first[0].count(" ") > 2 and first[0][-1] not in "?:":
        # A name is shorter than the texts below it, and a question asked for them.
        return 2 * len(first[0]) >= median(len(row[0]) for row in below)
    known = {name for names in FIELDS.values() for name in names}
    numbers = [int(cell) for cell in first if cell.isdecimal()]
    if len(numbers) > 1 and numbers == list(range(numbers[0], numbers[0] + len(numbers))):
        return False  # programs call columns without a name 0, 1, 2
    is_like = False
    for cell, *others in zip_longest(first, *below, fillvalue=""):
        rest = [c for c in others if c]
        if not cell or not rest:
            continue
        share = sum(bool(_NUMBER.fullmatch(c)) for c in rest) / len(rest)
        is_number = bool(_NUMBER.fullmatch(cell))
        is_known = plain(cell) in known or names_a_class(cell)
        if (share == 1 and not is_number) or (is_known and cell not in rest):
            return False
        is_like |= (is_number and share > 0.5) or cell in rest or is_file(cell) or "://" in cell
        built = {re.sub(r"[^\W\d_]", "a", re.sub(r"\d", "0", c)) for c in (cell, *rest)}
        is_like |= len(built) == 1 and "0" in min(built)
    return is_like


def _columns_named(
    rows: Iterator[tuple[int, list[Any]]], report: Report, first_row: FirstRow | None
) -> tuple[list[str], Iterator[tuple[int, list[Any]]]]:
    """Return the names of the columns, and the rows without them.

    Columns of a table that begins with data are called by their number.
    """
    head = list(islice(rows, _FIRST))
    cells = [["" if c is None else str(c).strip() for c in row] for _, row in head]
    report.first_row = first_row
    if first_row is None and _is_like_the_others(cells[0], cells[1:]):
        report.first_row = "data"
    if report.first_row == "data":
        width = max(map(len, cells))
        return [f"Column {n}" for n in range(1, width + 1)], chain(head, rows)
    report.first_row = "names"
    names: list[str] = []
    for name in cells[0]:
        others = sum(n == name or n.startswith(f"{name} (") for n in names)
        names.append(f"{name} ({others + 1})" if name and others else name)
    return names, chain(head[1:], rows)


def _beginning_of(file: BinaryIO) -> tuple[str, str, bool]:
    """Return the first lines of a file of text, its encoding, and whether that is all of it."""
    sample = file.read(_BEGINNING)
    file.seek(0)
    whole_lines = sample[: sample.rfind(b"\n") + 1 or None]
    encoding = "utf-8-sig"
    if sample.startswith((b"\xff\xfe", b"\xfe\xff")):
        encoding = "utf-16"
    else:
        try:
            whole_lines.decode()
        except UnicodeDecodeError:
            encoding = "cp1252"
            with contextlib.suppress(UnicodeError):  # what is no text looks wrong anyway
                encoding = encoding_of(whole_lines)
    return whole_lines.decode(encoding, "replace"), encoding, len(sample) < _BEGINNING


def _open_text(file: BinaryIO, encoding: str, beginning: str, report: Report) -> io.TextIOWrapper:
    letters = [c for c in beginning if c.isalpha()]
    if encoding not in _SURE and sum(c > "\x7f" for c in letters) > len(letters) / 3:
        report.note(
            "The file does not say how its letters are written. If they look wrong, save it as"
            " “CSV UTF-8” and import that"
        )
    return io.TextIOWrapper(file, encoding, errors="replace", newline="")


def read_lines(file: BinaryIO, report: Report) -> Iterator[tuple[int, str]]:
    """Read a file with a text in each line. Texts have the number of their line."""
    beginning, encoding, _ = _beginning_of(file)
    for number, line in enumerate(_open_text(file, encoding, beginning, report), 1):
        if line.strip():
            yield number, line.strip()


def read_csv(
    file: BinaryIO, report: Report, first_row: FirstRow | None = None
) -> Iterator[tuple[int, Record]]:
    """Read a CSV file. Rows are numbered from 1, without the names of the columns.

    Args:
        file: The file, with commas, semicolons, tabs or | between its cells.
        report: Learns what was left out, and whether the first row names the columns.
        first_row: What it is. Without it, the rows below it say so.
    """
    beginning, encoding, is_whole = _beginning_of(file)
    text = _open_text(file, encoding, beginning, report)
    separator = separator_of(beginning)
    is_text = _quotes_are_text(beginning, separator, is_whole=is_whole)
    quoting = csv.QUOTE_NONE if is_text else csv.QUOTE_MINIMAL
    lines = csv.reader(text, delimiter=separator, quoting=quoting)
    numbered = enumerate(cells for cells in lines if any(cells))
    if (first := next(numbered, None)) is None:
        raise BadFile("This file is empty. The first line must name the columns")
    names, rows = _columns_named(chain([first], numbered), report, first_row)
    is_told = False
    for number, cells in rows:
        number += report.first_row == "data"
        if encoding not in _SURE and not is_told and any("\ufffd" in cell for cell in cells):
            is_told = True
            report.note("Some characters of this file cannot be read. Save it as UTF-8")
        if len(cells) > len(names):
            message = f"this row has {len(cells)} cells, but there are {len(names)} columns"
            report.error(number, None, message)
            continue
        yield number, {n: c for n, c in zip(names, cells, strict=False) if n and c != ""}


def sheets_of(book: CalamineWorkbook) -> list[str]:
    """Return the names of the sheets that people see in a workbook."""
    return [s.name for s in book.sheets_metadata if s.visible is SheetVisibleEnum.Visible]


def sheets_in(file: BinaryIO) -> dict[str, CalamineSheet]:
    """Return the sheets of a workbook of Excel or LibreOffice that have something in them, by name.

    Raises:
        BadFile: If it cannot be read, or has no rows below the names of the columns.
    """
    size = file.seek(0, io.SEEK_END)
    if zipfile.is_zipfile(file):  # as all but the oldest are
        check_archive(zipfile.ZipFile(file).infolist(), size)
    file.seek(0)
    try:
        book = CalamineWorkbook.from_filelike(file)
        sheets = {n: book.get_sheet_by_name(n, load_merged_cells=False) for n in sheets_of(book)}
    except PasswordError as exc:
        raise BadFile("This workbook has a password. Save it without one") from exc
    except CalamineError as exc:
        raise BadFile(f"This workbook cannot be read: {exc}") from exc
    if all(sheet.height < 2 for sheet in sheets.values()):
        raise BadFile("This workbook is empty. The first row must name the columns")
    return {n: s for n, s in sheets.items() if s.height}


def read_excel(
    file: BinaryIO, report: Report, first_row: FirstRow | None = None
) -> Iterator[tuple[int, Record]]:
    """Read the first sheet with rows of a workbook, and say which were not read."""
    sheets = sheets_in(file)
    name = next(n for n, sheet in sheets.items() if sheet.height > 1)
    if others := [f"“{n}”" for n in sheets if n != name]:
        report.note(f"Only the sheet “{name}” was read, not {', '.join(others)}")
    yield from read_sheet(sheets[name], report, first_row)


def read_sheet(
    sheet: CalamineSheet, report: Report, first_row: FirstRow | None = None
) -> Iterator[tuple[int, Record]]:
    """Read a sheet of a workbook. Rows have the numbers that people see beside them.

    The table begins with the first row that has more than a title in it. Without first_row, the
    rows below it say whether it names the columns.
    """
    least = min(2, sheet.width)
    # Numbers of a sheet have no kind, so 50210 comes as 50210.0.
    cells = (
        (n, [int(c) if isinstance(c, float) and c.is_integer() else c for c in row])
        for n, row in enumerate(sheet.iter_rows(empty_as_none=True), 1)
    )
    table = dropwhile(lambda row: sum(c is not None for c in row[1]) < least, cells)
    if (first := next(table, None)) is None:
        return
    columns, rows = _columns_named(chain([first], table), report, first_row)
    for number, values in rows:
        row = {n: v for n, v in zip(columns, values, strict=True) if n and v is not None}
        if row:
            yield number, row


def read_table(
    kind: str, file: BinaryIO, report: Report, first_row: FirstRow | None = None
) -> Iterator[tuple[int, Any]]:
    """Read the rows of a file of which format_of has said what it is."""
    match kind:
        case "jsonl":
            return read_json(file, report)
        case "csv":
            return read_csv(file, report, first_row)
        case "excel":
            return read_excel(file, report, first_row)
        case "parquet":
            return read_parquet(file)
        case "lines":
            return read_lines(file, report)
    raise ValueError(f"{kind} is no table")


def _labeled_columns(metadata: dict[bytes, bytes] | None) -> Record:
    """Return what Hugging Face datasets say about the columns that have class labels in them."""
    try:
        info = json.loads((metadata or {}).get(b"huggingface", b"{}"))
        features = info.get("info", {}).get("features", {})
        return {k: f for k, f in features.items() if '"ClassLabel"' in json.dumps(f)}
    except (ValueError, AttributeError):
        return {}


def _with_names(value: Any, feature: Any) -> Any:
    """Put names in place of the numbers of class labels, also those inside lists and objects.

    A list of objects is described as such, and may be stored as an object of lists.
    """
    if isinstance(feature, list):
        feature = feature[0]
    elif feature.get("_type") in ("Sequence", "List", "LargeList"):
        return _with_names(value, feature["feature"])
    if isinstance(value, list):
        return [_with_names(v, feature) for v in value]
    if feature.get("_type") == "ClassLabel":
        names = feature.get("names") or []
        return names[value] if isinstance(value, int) and 0 <= value < len(names) else value
    if isinstance(value, dict):
        return {k: _with_names(v, feature[k]) if k in feature else v for k, v in value.items()}
    return value


def read_parquet(file: BinaryIO) -> Iterator[tuple[int, Record]]:
    """Read a Parquet file a few rows at a time. Rows are numbered from 1."""
    try:
        table = pq.ParquetFile(file)
        labeled = _labeled_columns(table.schema_arrow.metadata)
        number = 0
        for batch in table.iter_batches(batch_size=100):
            for record in batch.to_pylist():
                number += 1
                for column, feature in labeled.items():
                    record[column] = _with_names(record.get(column), feature)
                yield number, record
    except (ConnectionError, TimeoutError):
        raise  # the file is fine, the network is not
    except (OSError, ValueError) as exc:  # pyarrow's errors are kinds of these
        raise BadFile(f"This Parquet file cannot be read: {exc}") from exc


# --- Recognizing columns -----------------------------------------------------------------


def sniff(data: bytes) -> str | None:
    """Return the media type of a file from its first bytes."""
    for magic, media_type in _MAGIC:
        if data.startswith(magic):
            return media_type
    if data[:4] == b"RIFF":
        return {b"WEBP": "image/webp", b"WAVE": "audio/wav"}.get(data[8:12])
    if data[4:8] == b"ftyp":
        if data[8:12] in (b"avif", b"heic"):
            return f"image/{data[8:12].decode()}"
        return "audio/mp4" if data[8:11] == b"M4A" else "video/mp4"
    return None


def _file_in(value: Any) -> tuple[str, bytes] | None:
    """Return the name and bytes of a file that a cell holds.

    Hugging Face datasets store {"bytes": ..., "path": ...}; JSON files hold data: addresses.
    """
    if isinstance(value, dict) and isinstance(value.get("bytes"), bytes):
        return str(value.get("path") or ""), value["bytes"]
    if isinstance(value, bytes) and sniff(value):
        return "", value
    if isinstance(value, str) and value.startswith("data:") and ";base64," in value[:200]:
        try:
            return "", base64.b64decode(value.partition(";base64,")[2], validate=True)
        except binascii.Error as exc:
            raise ValueError("the data: address in this row is not valid base64") from exc
    return None


def _is_binary(value: Any) -> bool:
    if isinstance(value, list):
        return any(map(_is_binary, value[:3]))
    return isinstance(value, bytes) or (
        isinstance(value, dict) and isinstance(value.get("bytes"), bytes)
    )


def plain(name: str) -> str:
    """Return a name as others write it: "Image URL" and "imageUrl" are image_url."""
    apart = re.sub(r"(?<=[a-z])(?=[A-Z])", "_", name.strip())
    return re.sub(r"[\s\-_]+", "_", apart).lower()


def _speaker(name: Any) -> Record:
    """Return who said a message: the role that programs use, or a name."""
    try:
        return {"role": role_of(name)}
    except ValueError:
        helps = not _HELPERS.isdisjoint(plain(str(name or "")).split("_"))
        return {"role": "assistant" if helps else "user", "name": str(name or "")}


def names_a_class(column: str) -> bool:
    """Return whether a column is called like the class of a row: label, class_name, sentiment."""
    parts = plain(column).split("_")
    return not _CLASS.isdisjoint(parts) and parts[-1] in _CLASS | {"text", "name"}


def sign_between(cells: Iterable[Any], column: str) -> str | None:
    """Return what stands between several names in one cell of a column, if anything does.

    Commas and spaces are also in single names. They stand between several when these come again in
    other cells, and commas also when the column is called tags or labels.
    """
    texts = {c for c in cells if isinstance(c, str) and not c.startswith("[")}
    for sign in "|;, ":
        parts = [[p for p in text.split(sign) if p.strip()] for text in texts]
        if all(len(some) < 2 for some in parts):
            continue
        more = len({p.strip() for some in parts for p in some}) - len(texts)
        if sign in "|;" or (sign == "," and plain(column).endswith("s")) or more < (sign == ","):
            return sign
    return None


def names_in(cell: Any, sign: str | None) -> list[str]:
    """Return what a cell says about the kind of its row: one name, or several in a list."""
    cell = parsed(cell)
    if isinstance(cell, str) and sign:
        cell = cell.split(sign)
    names = [str(n).strip() for n in (cell if isinstance(cell, list) else [cell]) if _is_word(n)]
    return [n for n in names if n]


def _is_word(value: Any) -> bool:
    return isinstance(value, str | int) and len(str(value)) <= 200


def are_classes(cells: list[Any]) -> bool:
    """Return whether cells hold one or a few of the same short names each, and no measurements."""
    held = [cell if isinstance(cell, list) else [cell] for cell in cells]
    if not all(_is_word(x) for one in held for x in one):
        return False
    names = [[str(x) for x in one] for one in held]
    every = [name for one in names for name in one]
    return (
        all(len(set(one)) == len(one) for one in names)
        and all(len(n) <= 60 and n.count(" ") < 6 and not _FRACTION.fullmatch(n) for n in every)
        and (len(cells) <= 20 or len(set(every)) < len(every))
    )


def _class_among(cells: dict[str, list[Any]], *, has_names: bool) -> str | None:
    """Return the column with the class of each row, with its name rather than its number.

    Where nothing names the columns, it is the only one whose few values come again.
    """
    classes = {
        name: values
        for name, values in cells.items()
        if are_classes(values)
        and (
            names_a_class(name) if has_names else 1 < len(set(map(str, values))) <= len(values) / 2
        )
    }
    if len(classes) > 1 and not has_names:
        return None
    return min(classes, key=lambda n: all(str(v).isdecimal() for v in classes[n]), default=None)


def words_in(texts: list[str]) -> float:
    """Return how many words texts have on average."""
    return sum(len(_WORD.findall(text)) for text in texts) / len(texts)


def likely(cells: dict[str, list[Any]]) -> dict[str, str]:
    """Return which column people label when none has a name that says it, by its field."""
    texts = {n: v for n, v in cells.items() if all(isinstance(x, str) for x in v)}
    if files := [n for n, v in texts.items() if all(map(is_file, v))]:
        return {"url": files[0]}
    # Ids and times have letters too.
    texts = {
        n: v for n, v in texts.items() if len(re.findall(r"\d", "".join(v))) < sum(map(len, v)) / 3
    }
    words = {n: words_in(v) for n, v in texts.items()}
    said = {n: w for n, w in words.items() if w >= 1 and (len(cells) == 1 or not names_a_class(n))}
    most = max(said, key=lambda n: said[n], default="")
    # The others are numbers. A document with lists in it is no table.
    is_only = len(said) == 1 and not any(
        isinstance(x, list | dict) for v in cells.values() for x in v
    )
    return {"text": most} if said and (said[most] > 3 or is_only) else {}


def is_words(value: Any) -> bool:
    """Return whether a cell holds the words of a text."""
    return isinstance(value, list) and value != [] and all(isinstance(w, str) for w in value)


def _are_tags(name: str, value: Any, words: list[str]) -> bool:
    """Return whether a column has a tag for each word. Labels come in by another way."""
    is_as_long = isinstance(value, list) and len(value) == len(words)
    return is_as_long and _TAGS.fullmatch(plain(name)) is not None


def _joined(words: list[str]) -> Record:
    """Return words as a text with one space between them, and where each of them is."""
    places, at = [], 0
    for word in words:
        if word:
            places.append([at, at + len(word)])
        at += len(word) + 1
    return {"text": " ".join(words), "words": places}


class Columns:
    """Decides which column holds what, and turns rows into items."""

    def __init__(
        self, chosen: dict[str, str], report: Report, base: str | None = None, name: str = ""
    ) -> None:
        """Remember what somebody said about the columns.

        Args:
            chosen: Column names by field, for columns with uncommon names.
            report: Learns which columns were left out.
            base: Where relative paths of files lead, such as s3://bucket/folder/.
            name: What the table is called, for rows that say nothing to name them by.
        """
        self._report, self._base, self._name = report, base, name
        self._pieces: list[tuple[Record, NewFile]] = []
        self._class: str | None = None  # the column with the class of each row
        self._between: str | None = None  # several of them in one cell
        self.has_turns = False  # each row is a message of a conversation
        self.is_guess = False  # no column has a name that says what people label
        self._choose(chosen)

    def _choose(self, chosen: dict[str, str]) -> None:
        self._chosen = chosen
        fixed = any(f in chosen for f in _MAIN)
        self._names = {
            f: names
            for f, names in FIELDS.items()
            if f not in chosen and f != "tags" and not (fixed and f in _MAIN)
        }

    def learn(self, rows: Sequence[Any]) -> None:
        """Look at the first rows for what the names of their columns do not say.

        Without a known name, the column with addresses of files or with the most words is what
        people label. The class of a row becomes its tag, and stays in its metadata.
        """
        cells, found = self._look_at(rows)
        if not (found | self._chosen.keys()) & _LABELED:
            others = {name: values for name, values in cells.items() if name != self._class}
            self._choose(self._chosen | likely(others or cells))
            self.is_guess = True
        ids = [i for row in rows if (i := self._conversation_of(row)) is not None]
        has_speaker = "conversation" in self._chosen or {"speaker", "text"} <= found
        self.has_turns = has_speaker and len(set(ids)) < len(ids)
        self._is_in_order = len(list(groupby(ids))) == len(set(ids))

    def learn_about(self, rows: Sequence[Any]) -> None:
        """Look at the first rows of a table about items, in which nothing is to be labeled."""
        self._names = {"metadata": FIELDS["metadata"]}
        self._look_at(rows)

    def _look_at(self, rows: Sequence[Any]) -> tuple[dict[str, list[Any]], set[str]]:
        """Learn which column has the class. Return what each one holds, and the fields found."""
        cells: dict[str, list[Any]] = defaultdict(list)
        found: set[str] = set()
        for row in rows:
            record = dict(row) if isinstance(row, dict) else {}
            for name, cell in record.items():
                if cell not in (None, "", [], {}):
                    cells[name].append(cell)
            found |= self._pick(record)[0].keys()
        if "tags" not in found | self._chosen.keys():
            self._class = _class_among(cells, has_names=self._report.first_row != "data")
        if tagged := self.column_of_tags(cells):
            self._between = sign_between(cells.get(tagged, []), tagged)
        return cells, found

    def _conversation_of(self, value: Any) -> Any:
        """Return the id of the conversation that a row with a message is part of."""
        return self._pick(dict(value))[0].get("conversation") if isinstance(value, dict) else None

    def together(self, rows: Iterable[tuple[int, Any]]) -> Iterator[tuple[int, Any]]:
        """Put the messages of each conversation into one row, with the number of the first."""
        if self._is_in_order:
            some = (
                (name, list(them))
                for name, them in groupby(rows, lambda r: self._conversation_of(r[1]))
            )
        else:  # as when all conversations of a day are sorted by time
            found: dict[Any, list[tuple[int, Any]]] = defaultdict(list)
            for row in rows:
                found[self._conversation_of(row[1])].append(row)
            some = found.items()
        for name, them in some:
            if name is None:
                yield from them
            else:
                yield them[0][0], Turns(str(name), [row for _, row in them])

    def _chat_of(self, row: int, turns: Turns, key: str | None) -> Candidate:
        """Return a chat. What all of its rows say is about the chat, the rest about a message."""
        messages, about = [], []
        for one in turns.rows:
            record = dict(one)
            found, used = self._pick(record)
            said = {"content": as_text(found.pop("text", None))}
            messages.append(_speaker(found.pop("speaker", None)) | said)
            del found["conversation"]
            about.append(record | {used[f]: v for f, v in found.items() if f != "tags"})
        same = {n: v for n, v in about[0].items() if all(one.get(n) == v for one in about)}
        for message, one in zip(messages, about, strict=True):
            message["metadata"] = {n: v for n, v in one.items() if n not in same}
        item = {
            "key": turns.name if key is None else key,
            "content": {"messages": messages_of(messages)},
            "tags": self._pick(dict(same))[0].get("tags", []),
            "metadata": self._metadata(same),
        }
        return Candidate(row, item)

    def _tagged(self, by_name: dict[str, str]) -> str | None:
        """Return the column that says what kind a row is, if one does."""
        return self._chosen.get("tags", by_name.get("tags", self._class))

    def column_of_tags(self, names: Iterable[str]) -> str | None:
        """Return which of these columns becomes tags."""
        return self._tagged({plain(name): name for name in names})

    def _pick(self, record: Record) -> tuple[Record, dict[str, str]]:
        """Take the columns that are recognized out of a row. Return them, and their names."""
        used = {f: c for f, c in self._chosen.items() if f != "tags" and record.get(c) is not None}
        found = {f: record.pop(c) for f, c in used.items()}
        by_name = {plain(c): c for c in reversed(record)}
        for name, names in self._names.items():
            for alias in names:
                column = by_name.get(alias)
                if column in record and record[column] not in (None, "", [], {}):
                    found[name], used[name] = record.pop(column), column
                    break
        tagged = self._tagged(by_name)
        if tagged and record.get(tagged) not in (None, "", [], {}):
            found["tags"], used["tags"] = names_in(record[tagged], self._between), tagged
            if plain(tagged) == "tags":
                del record[tagged]
        # A model that said nothing gave an answer too, and people compare it with the other.
        for name, other in zip(_COMPARED, _OPPOSITE, strict=True):
            if name not in found and other in found:
                aliases = (self._chosen.get(name), *(by_name.get(a) for a in FIELDS[name]))
                if column := next((c for c in aliases if c and record.get(c) == ""), None):
                    found[name], used[name] = record.pop(column), column
        if "text" in self._names and "text" not in found and not _CHATS & found.keys():
            columns = (by_name[a] for a in WORDS if a in by_name)
            if column := next((c for c in columns if is_words(record.get(c))), None):
                found["text"], used["text"] = record.pop(column), column
        if is_words(words := found.get("text")):
            for of in (found, record):
                for name in [n for n, v in of.items() if n != "text" and _are_tags(n, v, words)]:
                    del of[name]
                    column = used.pop(name, name)
                    self._report.note(
                        f"The tags of the words in {column!r} are left out here. To have them as"
                        " labels, drop this file on Import labels in a project"
                    )
        return found, used

    def candidate(self, row: int, value: Any, key: str | None = None) -> Candidate:
        """Turn a row into an item.

        Args:
            row: Its number, for messages.
            value: The row: an object, a text on its own, or the messages of a conversation.
            key: Used as its key, below which an id that was asked for is put.

        Raises:
            Unrecognized: If no column can be labeled.
            ValueError: If the row makes no sense, with a message for whoever sent it.
        """
        if isinstance(value, Turns):
            return self._chat_of(row, value, key)
        record = {"text": value} if isinstance(value, str) else value
        record = {"messages": value} if isinstance(value, list) else record
        if not isinstance(record, dict):
            raise ValueError("this row is not a JSON object")
        columns = list(record)
        record = dict(record)
        beside = self._beside(record)
        found, used = self._pick(record)
        item: Record = {}
        file = None
        self._pieces = []
        if chat := self._chat(found, record):
            item["content"] = chat
        elif placed := self._file(found):
            item, file = placed
        elif isinstance(found.get("text"), str | int | float):
            item["content"] = {"text": str(found.pop("text"))}
        elif is_words(found.get("text")):
            item["content"] = _joined(found.pop("text"))
        elif isinstance(found.get("topic"), str):
            item["content"] = {"topic": found.pop("topic")}
        else:
            names = ", ".join(columns[:30])
            raise Unrecognized(
                f"nothing here can be labeled. Columns: {names}",
                f"None of the columns could be recognized: {names}. Say which one holds the text,"
                ' prompt, messages, image or url, for example {"text": "name of the column"}',
            )

        item_id = found.pop("id", None)
        if key is None:
            item["key"] = str(item_id) if item_id is not None else _key_of(item, file, self._name)
        elif item_id is not None and "id" in self._chosen:
            item["key"] = f"{key.rpartition('/')[0]}/{item_id}"
        else:
            item["key"] = key
            record |= {} if item_id is None else {"id": item_id}
        item["tags"], item["metadata"] = self._rest(record, found, used)
        if beside:  # only recordings over time have videos beside them
            item |= {"beside": beside, "modality": Modality.SERIES}
        return Candidate(row, item, file, self._pieces, key is None and item_id is None)

    def _beside(self, record: Record) -> list[Record]:
        """Take the cameras of a recording out of a row: [{"name": "Front", "uri": "front.mp4"}]."""
        given = parsed(record.get("beside"))
        if not isinstance(given, list) or not all(
            isinstance(g, dict) and "uri" in g for g in given
        ):
            return []
        del record["beside"]
        return [one | {"uri": self._address_of_file(str(one["uri"]))} for one in given]

    def about(self, record: Record) -> tuple[list[str], Record]:
        """Return the tags and the metadata in a row that says something about an item."""
        record = dict(record)
        return self._rest(record, *self._pick(record))

    def _rest(
        self, record: Record, found: Record, used: dict[str, str]
    ) -> tuple[list[str], Record]:
        """Return the tags and the metadata of a row, from what was not taken out of it."""
        tags = found.pop("tags", [])
        nested = parsed(found.pop("metadata", None))
        left = record | {used[f]: v for f, v in found.items()}
        return tags, (nested if isinstance(nested, dict) else {}) | self._metadata(left)

    def _metadata(self, left: Record) -> Record:
        """Return what is left of a row. Bytes stay out, which the report says."""
        about: Record = {}
        for name, value in left.items():
            if _is_binary(value):
                self._report.note(f"The column {name!r} holds files that were not imported")
            elif value not in (None, ""):
                about[name] = value
        return about

    def _file(self, found: Record) -> tuple[Record, NewFile | None] | None:
        """Return an item for a file, taking it out of the fields."""
        for name in _FILES:
            if (value := found.get(name)) is None:
                continue
            value = value[0] if isinstance(value, list) and value else value
            if loaded := _file_in(value):
                del found[name]
                return self._bytes(*loaded)
            if isinstance(value, dict):
                value = first(value, "url", "path", "src")
            if isinstance(value, str):
                del found[name]
                media_type = media_type_of(value)
                known = modality_of(media_type) is not None
                kind = {} if known else {"modality": name}
                return {"uri": self._address_of_file(value)} | kind, None
        address = found.get("url")
        if isinstance(address, str):
            # Texts often come with the page they are from. That is not a file to label.
            kind = modality_of(media_type_of(address))
            if "text" not in found or kind not in (None, Modality.TEXT):
                del found["url"]
                return {"uri": self._address_of_file(address)}, None
        return None

    def _address_of_file(self, value: str) -> str:
        address = self._address(value)
        if "://" not in address:
            raise Unrecognized(
                f"{value} did not come along",
                f"This table names files that did not come along, such as {value}. Add the folder"
                " with them together with the table, or give their full addresses",
            )
        return address

    def _bytes(self, path: str, data: bytes) -> tuple[Record, NewFile]:
        media_type = sniff(data[:16]) or media_type_of(path)
        if modality_of(media_type) is None:
            raise ValueError("the file in this row is of a type that cannot be labeled")
        suffix = "." + str(media_type).partition("/")[2].removeprefix("x-").replace("jpeg", "jpg")
        name = path.rpartition("/")[2] or "file"
        name += "" if media_type_of(name) else suffix
        digest = hashlib.sha256(data).hexdigest()
        return {"media_type": media_type}, NewFile(name, digest, len(data), lambda: data)

    def _address(self, value: str) -> str:
        if "://" in value or self._base is None:
            return value
        return self._base + value.removeprefix("./").lstrip("/")

    # --- Chats ---

    def _chat(self, found: Record, record: Record) -> Record | None:
        """Return a conversation with its responses, taking them out of the fields."""
        listed = parsed(found.get("responses"))
        compared = [f for f in _COMPARED if f in found]
        has_file = any(f in found for f in _FILES)
        alone = "response" in found and "text" not in found and not has_file
        messages = parsed(found.get("messages"))
        answered = bool(compared) or "response" in found or isinstance(listed, list)
        if "video" in found and messages is None and not answered:
            shown = parsed(found["video"])
            if not (isinstance(shown, list) and len(shown) > 1):
                return None  # a prompt or caption says what the video should show
            del found["video"]
            found["responses"] = listed = [{"video": v} if isinstance(v, str) else v for v in shown]
        if (compared or alone) and "messages" not in found and "prompt" not in found:
            # HelpSteer3 calls what was said before the answers their context, and MultiPref text.
            context = parsed(found.get("context"))
            if isinstance(context, list) and all(map(_is_turn, context)):
                messages = found["messages"] = found.pop("context")
            elif compared and "text" in found:
                found["prompt"] = found.pop("text")
            elif compared and isinstance(record.get("caption"), str):
                found["prompt"] = record.pop("caption")
        if not (
            isinstance(messages, list)
            or "prompt" in found
            or compared
            or (isinstance(listed, list) and "text" not in found)
            or alone
        ):
            return None

        if isinstance(messages, list):
            del found["messages"]
            asked = messages_of(messages)
        else:
            asked = messages_of(found.pop("prompt", None))
            if isinstance(record.get("input"), str):  # Alpaca: an instruction and what it is about
                asked[-1:] = [
                    m | {"content": f"{m['content']}\n\n{record['input']}"} for m in asked[-1:]
                ]
                del record["input"]
        if system := found.pop("system", None):
            asked = [{"role": "system", "content": as_text(system)}, *asked]
        asked, responses = self._responses(found, record, asked, listed)
        self._add_picture(found, asked)
        chat: Record = {
            "messages": asked,
            "responses": responses,
            "context": _documents(found.pop("context", None)),
        }
        if isinstance(tools := parsed(found.get("tools")), list):
            del found["tools"]
            chat["tools"] = tools
        if (reference := found.pop("reference", None)) is not None:
            chat["reference"] = as_text(reference)
        if criteria := _criteria(found.get("rubric")):
            del found["rubric"]
            chat["rubric"] = criteria
        if "topic" in self._chosen:  # without being asked, it is only something known about it
            chat["topic"] = as_text(found.pop("topic", ""))
        return present(chat)

    def _responses(
        self, found: Record, record: Record, asked: list[Record], listed: Any
    ) -> tuple[list[Record], list[Record]]:
        """Return the conversation and the answers to it, each with an id that never changes."""
        answers: dict[str, tuple[Any, Any]] = {}
        for name in _COMPARED:
            if name in found:
                short = name.removeprefix("response_")
                number = {"a": "1", "b": "2"}.get(short, short)
                names = (f"model_{short}", f"{short}_model", f"model_{number}", f"model{number}")
                by_name = {plain(c): c for c in record}
                model = next((record.pop(by_name[n]) for n in names if n in by_name), None)
                answers[short] = found.pop(name), model
        if isinstance(listed, list):
            del found["responses"]
            for n, one in enumerate(listed, 1):
                about = one if isinstance(one, dict) else {}
                own = str(about.get("id") or n)
                usable = re.fullmatch(r"[a-zA-Z0-9][\w.\-]{0,63}", own) and own not in answers
                answers[own if usable else str(n)] = _said(one), about.get("model")
        if "response" in found:
            answers["1" if "1" not in answers else "response"] = (
                found.pop("response"),
                record.pop("model", None),
            )
        steps = {
            i: [{"role": "assistant", "content": piece}]
            if (piece := self._piece(answer))
            else _transcript(answer) or messages_of(answer, "assistant")
            for i, (answer, _) in answers.items()
        }
        shared = _shared_start(list(steps.values())) if len(steps) > 1 else 0
        if shared:  # preference datasets repeat the conversation in every answer
            some = next(iter(steps.values()))
            if asked in steps.values():  # UltraFeedback has the better one as the conversation too
                asked = some[:shared]
            elif shared >= len([m for m in asked if m["role"] != "system"]):
                asked = [m for m in asked if m["role"] == "system"] + some[:shared]
            steps = {i: s[shared:] for i, s in steps.items()}
        return asked, [
            response_of(i, s, str(answers[i][1]) if answers[i][1] else None)
            for i, s in steps.items()
        ]

    def _add_picture(self, found: Record, asked: list[Record]) -> None:
        """Show the picture or video of a row in the first question about it."""
        question = next((m for m in asked if m["role"] == "user"), None)
        if question and isinstance(question["content"], str) and (value := found.get("video")):
            value = value[0] if isinstance(value, list) else value
            if piece := self._piece(value, "video"):
                del found["video"]
                question["content"] = [*piece, {"type": "text", "text": question["content"]}]
        value = found.get("image")
        value = value[0] if isinstance(value, list) and value else value
        if value is None or question is None or not isinstance(question["content"], str):
            return
        if loaded := _file_in(value):
            data = loaded[1]
            if len(data) > MAX_INLINE_IMAGE:
                self._report.note("Pictures of more than 1 MB were left out of chats")
                return
            media_type = sniff(data) or "image/png"
            value = f"data:{media_type};base64,{base64.b64encode(data).decode()}"
        if isinstance(value, str) and value.startswith(("http://", "https://", "data:")):
            del found["image"]
            text = {"type": "text", "text": question["content"]}
            question["content"] = [image_part(value), text]

    def _piece(self, value: Any, kind: str | None = None) -> list[Record] | None:
        """Return an answer that is a video or picture as the content of a message.

        Args:
            value: What the column holds: an address, or a file.
            kind: What it is, when its name does not tell.
        """
        address = ""
        if file := self._opened(value):
            media_type = media_type_of(file.name)
        else:
            if isinstance(value, dict):
                kind = kind or ("video" if first(value, "video", "video_url") else None)
                value = first(value, "url", "path", "src", "video", "video_url")
            if not isinstance(value, str) or not re.fullmatch(r"\S[^\n]{0,4000}", value):
                return None
            # A sentence can end in a file name. An address has no spaces, or a folder before it.
            if " " in value and "/" not in value:
                return None
            address, media_type = self._address(value.strip()), media_type_of(value) or ""
        kind = kind or str(media_type).partition("/")[0]
        if kind not in ("video", "image"):
            return None
        piece: Record = {"type": f"{kind}_url", f"{kind}_url": {"url": address}}
        if file:
            piece[f"{kind}_url"]["url"] = file.digest  # until it is stored, and for its key
            self._pieces.append((piece[f"{kind}_url"], file))
        return [piece]

    def _opened(self, value: Any) -> NewFile | None:
        """Return the file that a cell brings along, rather than its address."""
        return self._bytes(*loaded)[1] if (loaded := _file_in(value)) else None


def _said(answer: Any) -> Any:
    """Return the words in an answer that comes with facts about it, such as its model."""
    if not isinstance(answer, dict) or is_message(answer):
        return answer
    names = ("content", "text", "response", "output", "answer", "completion")
    words = first(answer, *names)
    if words is None:
        return "" if any(answer.get(n) == "" for n in names) else answer
    return words


def _named(words: str, digest: str) -> str:
    """Return a key that people can read: the first words, and what tells equal ones apart."""
    # A slash would make folders of it.
    words = " ".join(re.sub(r"[/\\\x00-\x1f]", " ", words[:1000]).split())
    if len(words) > _WORDS:
        words = words[: _WORDS + 1].rpartition(" ")[0] or words[:_WORDS]
    return f"{words} {digest[:12]}".strip()


def content_key(content: Record, name: str = "") -> str:
    """Return a key for a text or chat that has no id of its own: how it begins, and a code.

    The same content has the same key whenever it is imported. name stands for content that has no
    words, such as videos to compare.
    """
    digest = hashlib.sha256(json.dumps(storable(content), sort_keys=True).encode()).hexdigest()
    said = [m for m in content.get("messages", ()) if m["role"] != "system"]
    parts = [content.get("text"), content.get("topic"), *(m.get("content") for m in said)]
    texts = (
        p if isinstance(p, str) else next((x["text"] for x in p or () if x.get("text")), "")
        for p in parts
    )
    return _named(next((t for t in texts if t and t.strip()), name), digest)


def _key_of(item: Record, file: NewFile | None, name: str) -> str:
    """Return a key that is the same whenever the same content is imported."""
    if file:
        return _named(name, file.digest)
    if uri := item.get("uri"):
        bare = uri.partition("?")[0] if media_type_of(uri) else uri
        if len(bare) <= 1024:
            return bare
        return bare[:900] + hashlib.sha256(bare.encode()).hexdigest()[:32]
    return content_key(item["content"], name)


def _documents(value: Any) -> list[Record]:
    """Return the sources shown next to a chat."""
    value = parsed(value)
    found = []
    for one in value if isinstance(value, list) else [value]:
        if isinstance(one, dict):
            text = first(one, "text", "content", "page_content", "body")
            title = first(one, "title", "name")
            url = first(one, "url", "source", "link")
            text = as_text(text if text is not None else one)
            found.append(present({"title": title and str(title), "url": url and str(url)}))
            found[-1]["text"] = text
        elif one not in (None, ""):
            found.append({"text": as_text(one)})
    return found


def _criteria(value: Any) -> list[Record]:
    """Return what responses are judged by, or nothing when the cell holds something else.

    HealthBench has a criterion with points and tags. In Rubrics as Rewards it is a title with a
    description and a weight. A verdict that stands beside a criterion is a label and not a part of
    the item, so it is left out here. formats/rubrics.py reads it.
    """
    found: list[Record] = []
    listed = parsed(value)
    for n, one in enumerate(listed if isinstance(listed, list) else [], 1):
        about = {"criterion": one} if isinstance(one, str) else one
        if not isinstance(about, dict):
            return []
        left = dict(about)
        if verdict := verdict_in(about):
            left = {k: v for k, v in left.items() if k not in verdict.fields}
        named = next((c for c in ("criterion", "title", "name", "description") if left.get(c)), "")
        words = left.pop(named, None)
        if not isinstance(words, str) or not words.strip():
            return []
        own, others = str(left.pop("id", "")), {c["id"] for c in found}
        usable = re.fullmatch(r"[a-zA-Z0-9][\w.\-]{0,63}", own) and own not in others
        criterion: Record = {"id": own if usable else f"c{n}", "criterion": words}
        for name in ("points", "weight"):
            if (points := _number(left.get(name))) is not None:
                criterion["points"] = points
                del left[name]
                break
        tags = left.pop("tags", None)
        tags = [tags] if isinstance(tags, str) else tags
        found.append(present(criterion | {"tags": [str(t) for t in tags or ()]} | left))
    return found


class Verdict(NamedTuple):
    """Whether a response meets a criterion, as a file says beside it."""

    is_met: bool
    reason: str | None
    fields: tuple[str, ...]  # where that stands


def verdict_in(criterion: Record) -> Verdict | None:
    """Return the verdict beside a criterion, as in the rows that HealthBench writes."""
    name = next((n for n in _VERDICTS if isinstance(criterion.get(n), bool)), None)
    if name is None:
        return None
    reason = next((n for n in _REASONS if isinstance(criterion.get(n), str)), None)
    words = criterion[reason].strip() if reason else ""
    return Verdict(criterion[name], words or None, (name, reason) if reason else (name,))


_VERDICTS = ("criteria_met", "criterion_met", "is_met", "met", "satisfied", "passed")
_REASONS = ("explanation", "reason", "reasoning", "rationale", "justification")


def _number(cell: Any) -> float | None:
    """Return the number in a cell, also when it is written as text."""
    try:
        number = None if isinstance(cell, bool) else float(cell)
    except (TypeError, ValueError):
        return None
    if number is None or not math.isfinite(number):
        return None
    return int(number) if number.is_integer() else number


def _transcript(value: Any) -> list[Record]:
    r"""Return the turns of a conversation written as "\n\nHuman: ... \n\nAssistant: ...".

    The most used preference datasets come this way.
    """
    if not isinstance(value, str) or not re.match(r"\s*Human: ", value):
        return []
    pieces = re.split(r"(?:^|\n\n)\s*(Human|Assistant): ?", value)[1:]
    turns = zip(pieces[::2], pieces[1::2], strict=True)
    roles = {"Human": "user", "Assistant": "assistant"}
    return [{"role": roles[who], "content": said.strip()} for who, said in turns]


def _shared_start(answers: list[list[Record]]) -> int:
    """Return how many messages all answers begin with, leaving each at least its last one."""
    most = min(map(len, answers)) - 1
    for n in range(most):
        if any(a[n] != answers[0][n] for a in answers):
            return n
    return max(most, 0)


def candidates(
    rows: Iterable[tuple[int, Any]],
    columns: Columns,
    report: Report,
    key: Callable[[int], str] | None = None,
) -> Iterator[Candidate]:
    """Turn rows into items, and report those that make no sense.

    Args:
        rows: Row numbers with the rows.
        columns: Knows which column holds what.
        report: Collects the errors.
        key: Gives a row its key, for sources where the place of a row never changes.

    Raises:
        BadFile: If nothing in the first hundred rows can be labeled.
    """
    good = unrecognized = 0
    why = ""
    rows = iter(rows)
    head = list(islice(rows, _FIRST))
    columns.learn([value for _, value in head])
    rows = chain(head, rows)
    for number, value in columns.together(rows) if columns.has_turns else rows:
        own = key(number) if key else None
        try:
            yield columns.candidate(number, value, own)
            good += 1
        except Unrecognized as exc:
            unrecognized += 1
            why = why or exc.table
            if not good and unrecognized >= 100:
                break
            report.error(number, own, str(exc))
        except ValueError as exc:
            report.error(number, own, str(exc))
    if unrecognized and not good:
        raise BadFile(why)
