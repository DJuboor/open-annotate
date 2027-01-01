"""What every file format works with: records in, files out, and the other way round.

Exports can hold millions of labels, so writers get one item at a time and must not collect
them. A file that grows with every item is opened once with Archive.open; small files of single
items are written with Archive.write.
"""

import codecs
import io
import json
import mimetypes
import re
import shutil
import tempfile
import time
import uuid
import zipfile
from collections import defaultdict
from collections.abc import Callable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from pathlib import Path, PurePosixPath
from typing import IO, Any, Literal, Protocol

import numpy as np
from numpy.typing import NDArray

from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.voxels import Origin, Region

# --- What gets lost ----------------------------------------------------------------------

_COUNTED = re.compile(r"\{n (\w+)\}")


def describe(warnings: dict[str, int]) -> list[str]:
    """Return counted warnings as sentences: "Rotation was dropped from {n boxes}", 12 times."""

    def sentence(message: str, n: int) -> str:
        def counted(match: re.Match[str]) -> str:
            noun = match[1]
            if n == 1:
                noun = noun[:-2] if noun.endswith("xes") else noun.removesuffix("s")
            return f"{n:,} {noun}"

        if _COUNTED.search(message):
            return _COUNTED.sub(counted, message)
        return message if n == 1 else f"{message} ({n:,} times)"

    return [sentence(message, n) for message, n in warnings.items()]


# --- Records -----------------------------------------------------------------------------


def safe_name(key: str, media_type: str = "") -> str:
    """Return a key as a relative path that is safe to unpack on every system.

    Files whose key has no extension get the usual one for their type, because programs that
    read data sets go by it.
    """
    parts = re.sub(r'[<>:"|?*\x00-\x1f]', "_", key.replace("\\", "/")).split("/")
    parts = [p.strip().rstrip(".") for p in parts if p.strip(" .")]
    name = "/".join(parts) or "item"
    suffix = PurePosixPath(name).suffix.lower()
    if suffix in _SUFFIXES:
        return name
    return name + (_TYPES.guess_extension(media_type) or "")


_TYPES = mimetypes.MimeTypes()  # without the lists of the machine, which differ
_SUFFIXES = set(_TYPES.types_map[True]) | {
    f".{s}" for s in ("pcd", "ply", "las", "laz", "bin", "webp", "avif", "heic", "mkv")
}


@dataclass(frozen=True)
class ExportItem:
    """An item, as formats see it."""

    id: uuid.UUID
    key: str
    modality: Modality
    media_type: str
    uri: str | None = None
    content: dict[str, Any] | None = None
    metadata: dict[str, Any] = field(default_factory=dict)
    tags: list[str] = field(default_factory=list)
    width: int | None = None
    height: int | None = None
    duration_ms: int | None = None
    fps: float | None = None
    frame_count: int | None = None
    page_count: int | None = None
    # What a time series is made of, see series.Series, and for formats that need_times the time of
    # each row in milliseconds, unless they are evenly spaced.
    series: dict[str, Any] | None = None
    times: NDArray[np.float64] | None = None
    # The file itself, for formats that need_file and when it is one that was uploaded.
    file: bytes | None = None
    # Where the sensor of a drive was at each scan, scans x 4 x 4, when that is known.
    poses: NDArray[np.float64] | None = None
    # What the copy of a drive or scan says, see media, with the "key" of its file, for formats
    # that need_drives.
    drive: dict[str, Any] | None = None
    # Where the slices of a medical image came from.
    origin: Origin | None = None
    # What people call it among the scans of the patient, and the names of those that lie beside it,
    # for formats that join them.
    series_name: str | None = None
    others: Sequence[str] = ()
    # Loads the copy of a medical image with its values, for formats that need_values.
    copy: Callable[[], bytes] | None = None
    beside: Sequence["ExportBeside"] = ()  # with their values, for formats that need_values


@dataclass(frozen=True)
class ExportBeside:
    """Another scan of the patient, whose place is known."""

    name: str
    lead: Sequence[Sequence[float]]  # the 4 x 4 matrix from the voxels of the item to its own
    copy: Callable[[], bytes]


@dataclass(frozen=True)
class ExportLabel:
    """A label. data is the canonical payload of its kind, see labels.py."""

    id: uuid.UUID
    class_id: str
    kind: Kind
    data: dict[str, Any]
    attributes: dict[str, Any] = field(default_factory=dict)
    source: str = "human"
    confidence: float | None = None
    edited: bool = False


@dataclass(frozen=True)
class LabelSource:
    """The labels one person or model made, for formats that keep everybody's."""

    labels: Sequence[ExportLabel]
    stage: str  # annotate, review or suggest
    user: str | None = None  # email, or the name of somebody without an account
    origin: str | None = None  # the model or file, when no person made them
    is_final: bool = False
    active_ms: int = 0
    submitted_at: str | None = None
    turns: list[dict[str, Any]] | None = None  # the conversation these labels are about
    is_skipped: bool = False  # this person opened the item and did not label it


@dataclass(frozen=True)
class Record:
    """One item with its final labels. everybody holds all label sets when they were asked for.

    turns is the conversation that somebody held with models about the item, as labels.Turn has
    it, in projects where people do that.
    """

    item: ExportItem
    labels: Sequence[ExportLabel]
    state: str | None = None  # of its task or "gold", where not all of the export is finished
    split: str | None = None
    task_id: uuid.UUID | None = None
    agreement: float | None = None
    completed_at: str | None = None
    finished_by: str | None = None  # what made its labels final without a person opening it
    everybody: Sequence[LabelSource] = ()
    canary: str | None = None
    media_path: str | None = None  # where the archive holds the file, when media is included
    name: str = ""  # the key as a file name that is safe, and unique in the export
    turns: list[dict[str, Any]] | None = None
    turn: int | None = None  # when it is only this one of a conversation

    def __post_init__(self) -> None:
        if not self.name:
            object.__setattr__(self, "name", safe_name(self.item.key, self.item.media_type))

    @property
    def content(self) -> dict[str, Any] | None:
        """What the labels are about: the content of the item, and what was said in it."""
        if self.turns is None:
            return self.item.content
        return (self.item.content or {}) | {"turns": self.turns}


@dataclass(frozen=True)
class ExportInfo:
    """What the export as a whole is."""

    project: str
    name: str
    created_at: str
    schema: LabelSchema
    schema_version: int
    splits: Sequence[str] = ()
    keep_together: str | None = None  # what items share that are in one split
    since: str | None = None  # the export or the time whose changes this one holds
    canary: str | None = None
    has_tags: bool = False  # whether any item of the project has a tag
    talk: dict[str, Any] | None = None  # how people talked with models, without their ids
    # When questions were added to the label schema, apart from those of its first version.
    asked_since: dict[str, datetime] = field(default_factory=dict)
    # Which pairs of responses to leave out: where the answer to this question is yes, and those of
    # which fewer people preferred the better one.
    leave_out_if: str | None = None
    min_votes: int = 0
    # Leave out items where the answer to this question is no.
    keep_if: str | None = None
    # Of documents: which class the blocks that models find become, see reading.py, and whether
    # headers, footers and page numbers are wanted.
    blocks: dict[str, str | None] = field(default_factory=dict)
    page_edges: bool = False


# --- Writing -----------------------------------------------------------------------------


class Archive:
    """The ZIP file an export becomes."""

    def __init__(self, path: Path, schema: LabelSchema | None = None) -> None:
        self._zip = zipfile.ZipFile(path, "w", zipfile.ZIP_DEFLATED, compresslevel=5)
        classes = schema.classes if schema else ()
        self.attribute_names = {(c.id, a.id): a.name for c in classes for a in c.attributes}
        self._growing: dict[str, IO[bytes]] = {}
        self.warnings: dict[str, int] = {}
        self.left_out = 0  # labels
        self.answers_left_out = 0  # those of them that are answers to questions

    def write(self, name: str, content: str | bytes | Any) -> None:
        """Add a whole file. Anything but text and bytes is written as JSON."""
        if not isinstance(content, str | bytes):
            content = json.dumps(content, ensure_ascii=False, indent=2)
        self._zip.writestr(name, content)

    def open(self, name: str) -> IO[bytes]:
        """Return a file to append to until the export ends. The same name gives the same file."""
        if name not in self._growing:
            self._growing[name] = tempfile.TemporaryFile()  # noqa: SIM115  # closed in close()
        return self._growing[name]

    def discard(self, name: str) -> None:
        """Leave out a file that grew."""
        self._growing.pop(name).close()

    def copy(self, name: str, source: IO[bytes]) -> None:
        """Add a media file, which is compressed already."""
        self._add(name, source, zipfile.ZIP_STORED)

    def _add(self, name: str, source: IO[bytes], compress_type: int) -> None:
        # Without a date, programs that unpack it would say that the file is from 1980.
        info = zipfile.ZipInfo(name, time.localtime()[:6])
        info.compress_type = compress_type
        with self._zip.open(info, "w", force_zip64=True) as target:
            shutil.copyfileobj(source, target, 1 << 20)

    def warn(self, message: str) -> None:
        """Note something the format cannot hold. The same message is counted, not repeated.

        Write {n boxes} where the count belongs, as in "Rotation was dropped from {n boxes}".
        """
        self.warnings[message] = self.warnings.get(message, 0) + 1

    def leave_out(self, message: str, labels: int = 1, *, is_answer: bool = False) -> None:
        """Note why labels are not in the file, so that nobody counts them.

        A format that holds other labels too says when what it left out is an answer.
        """
        self.warn(message)
        self.left_out += labels
        self.answers_left_out += labels if is_answer else 0

    def close(self) -> None:
        """Add the files that grew, and finish."""
        for name, content in self._growing.items():
            content.seek(0)
            self._add(name, content, zipfile.ZIP_DEFLATED)
            content.close()
        self._zip.close()


class Writer(Protocol):
    """Writes records to an archive."""

    def add(self, record: Record) -> None:
        """Write one item."""

    def finish(self) -> None:
        """Write what is only known at the end, such as the list of classes."""


class JsonList:
    """A JSON array in a growing file, written one element at a time."""

    def __init__(self, target: IO[bytes]) -> None:
        self._target, self._empty = target, True

    def add(self, element: Any) -> None:
        """Append an element."""
        self._target.write(b"[\n" if self._empty else b",\n")
        self._target.write(json.dumps(element, ensure_ascii=False).encode())
        self._empty = False

    def finish(self) -> None:
        """Close the array."""
        self._target.write(b"[]" if self._empty else b"\n]")


# --- Reading -----------------------------------------------------------------------------


@dataclass
class ImportLabel:
    """A label from a file. class_name is an id or name; the import finds the class.

    Names of keypoints, attributes and options may be ids or names as well, and the keypoints of
    a file that only counts them are called "0", "1" and so on. names.NameIndex finds the ids.
    """

    class_name: str
    kind: Kind
    data: dict[str, Any]
    attributes: dict[str, Any] = field(default_factory=dict)
    confidence: float | None = None
    id: uuid.UUID | None = None
    source: str | None = None  # who made it first, in formats that say so
    edited: bool = False
    # An answer that somebody wrote, however few there are. False is for one of several to choose
    # from, however many these are.
    is_typed: bool | None = None
    # The same object as another kind, for classes that are not labeled with this one.
    also: list[tuple[Kind, dict[str, Any]]] = field(default_factory=list)
    # Voxels of a medical image in place of data. Only the item says on which slices they are.
    region: Region | None = None


@dataclass
class ImportSet:
    """What one person or model said about an item, in files that keep more than one opinion.

    is_final says that a person chose these labels over all others: a reviewer accepted them, or
    they are marked as the truth.
    """

    who: str  # an address, or any name. Empty when the file does not say
    labels: list[ImportLabel]
    stage: str = "annotate"  # or review or suggest
    submitted_at: datetime | None = None
    active_ms: int = 0
    is_final: bool = False
    is_unread: bool = False  # it had labels, and none of them could be read
    turns: list[dict[str, Any]] | None = None  # the conversation with models it is about
    is_skipped: bool = False  # they opened it and did not want to label it
    by_person: bool = True  # otherwise who is only where the labels came from


@dataclass
class ImportItem:
    """The labels a file has for one item.

    key is what the file calls the item. It matches an item with that key, or else the only one
    whose file name is the same with or without its extension. Files of DICOM name the series they
    are about in its place, and in instances some of its pictures, as several items can come from
    one series. When the pictures are of more than one of them, places decides: where its masks
    are, in millimeters.

    When coordinates are relative, a rotated box comes as its four corners in {"rings": [...]},
    because its angle is only known once the size of the image is.
    """

    key: str
    labels: list[ImportLabel]
    instances: frozenset[str] = frozenset()
    places: frozenset[tuple[float, ...]] = frozenset()
    relative: bool = False  # coordinates are shares of the width and height, as in YOLO
    # Coordinates are places on the earth in this system, or, when it is "", either in degrees or in
    # the system of the picture, or pixels after all. A box comes as its four corners then.
    crs: str | None = None
    # Attributes are the columns of a table, of which new classes do not need all.
    is_table: bool = False
    # What the times of segments count: milliseconds, what the recording itself counts, its rows, or
    # the frames of a WFDB record, which are rows where nothing says how long a frame is.
    times: Literal["ms", "file", "row", "frame"] = "ms"
    size: tuple[int, int] | None = None  # width and height according to the file
    content: dict[str, Any] | None = None  # the item itself, in formats that contain it
    # The parts of a chat that the offsets of its labels refer to, in formats that have only those.
    texts: dict[str | None, str] | None = None
    # What making a new item needs, in formats that say so.
    uri: str | None = None  # the address of the file
    file: str | None = None  # the path of the file in the same archive
    modality: Modality | None = None  # for an address that does not show it by its ending
    metadata: dict[str, Any] = field(default_factory=dict)
    tags: list[str] = field(default_factory=list)
    is_suggested: bool = False  # a model made these labels, and nobody has looked at them
    is_unread: bool = False  # the file has labels for it, and none of them could be read
    # Somebody looked at it, so without labels there is nothing in it. Tools that export items
    # which nobody has opened yet do not say this.
    is_checked: bool = False
    # What each person said, when the file has that. labels are then the best choice among them.
    everybody: list[ImportSet] = field(default_factory=list)
    turns: list[dict[str, Any]] | None = None  # the conversation with models that labels are about

    @property
    def people(self) -> int:
        """How many people labeled this item, as far as the file says who they are."""
        return len({s.who for s in self._labeled if s.who})

    @property
    def has_choice(self) -> bool:
        """Whether labels are one of several opinions."""
        return len(self._labeled) > 1

    @property
    def was_skipped(self) -> bool:
        """Whether everybody who opened this item skipped it."""
        return any(s.is_skipped for s in self.everybody) and not self._labeled

    @property
    def _labeled(self) -> list[ImportSet]:
        return [s for s in self.everybody if s.stage == "annotate" and not s.is_skipped]

    def one_by_one(self) -> list[tuple[ImportSet, "ImportItem"]]:
        """Return the item once for each person, with the labels of that person only."""
        return [
            (s, replace(self, labels=s.labels, turns=s.turns, everybody=[])) for s in self.everybody
        ]


def moment(value: Any) -> datetime | None:
    """Return a time as files write it, in ISO 8601 or as seconds since 1970, or None."""
    try:
        if isinstance(value, int | float) and not isinstance(value, bool):
            return datetime.fromtimestamp(value, UTC)
        found = datetime.fromisoformat(value) if isinstance(value, str) else None
    except (ValueError, OverflowError, OSError):
        return None
    return found.replace(tzinfo=UTC) if found and found.tzinfo is None else found


_JSON_LINES = (".ndjson", ".manifest")  # besides .jsonl


class Source:
    """A file to read labels from: a ZIP archive, or a single file that acts like one.

    A preview reads the first items only, from a file that may be large and far away. Readers
    that must look ahead stop early when is_preview is set.
    """

    def __init__(self, path: Path | IO[bytes], name: str, *, is_preview: bool = False) -> None:
        self.name = PurePosixPath(name).name
        self.is_preview = is_preview
        # What the labels are for, when that is known. KITTI has an object in a scan and an image.
        self.modality: Modality | None = None
        # What the project asks that they are for, by title and id. A table has no other way to say
        # which of its columns are answers than to call them like that.
        self.questions: frozenset[str] = frozenset()
        self.warnings: dict[str, int] = {}
        # The keypoints of each class by its name, all of them and in the order of the file, and the
        # edges between them.
        self.skeletons: dict[str, tuple[list[str], list[tuple[str, str]]]] = {}
        # The classes that the file lists, whether something is labeled with them or not, and
        # their colors.
        self.classes: dict[str, str | None] = {}
        # What classes belong to by the name of the class, such as "vehicle" for "car" in COCO.
        self.parents: dict[str, str] = {}
        # Where stretches of time lie in others, by the name of the class: what it lies in, and
        # whether it fills that without gaps.
        self.layers: dict[str, tuple[str, bool]] = {}
        # What the file says about attributes, whether a label has them or not: the values that are
        # allowed, or none for any text. By the name of the class and of the attribute.
        self.fields: dict[str, dict[str, list[str]]] = defaultdict(dict)
        # The classes that mark moments, also those that nothing is marked with.
        self.moments: set[str] = set()
        # COCO calls classes by number. The names of the numbers and the file inside that has them,
        # and the numbers in results of a model that no file here has a name for. YOLO has the same,
        # and counts from 0.
        self.categories: dict[str, str] = {}
        self.categories_from = ""
        self.unnamed: set[str] = set()
        self.first_number = 1
        # Pictures inside that are labels themselves, so nobody labels them.
        self.drawn: set[str] = set()
        # Some labels are of a group that nobody separated, so any class may need to say that.
        self.has_crowds = False
        self._path = path
        # A workbook is a ZIP as well, and one file to whoever has it.
        is_archive = not name.lower().endswith((".xlsx", ".ods")) and zipfile.is_zipfile(path)
        self._zip = zipfile.ZipFile(path) if is_archive else None

    def warn(self, message: str) -> None:
        """Note something in the file that has no place here. See Archive.warn."""
        self.warnings[message] = self.warnings.get(message, 0) + 1

    def files(self, *suffixes: str) -> list[str]:
        """Return the names of the files inside, in order, that end with one of these.

        JSON Lines has several endings, and each stands for all of them.
        """
        if ".jsonl" in suffixes:
            suffixes = (*suffixes, *_JSON_LINES)
        names = [self.name] if self._zip is None else self._zip.namelist()
        return sorted(
            n
            for n in names
            if not n.endswith("/")
            and not any(part.startswith((".", "__MACOSX")) for part in n.split("/"))
            and (not suffixes or n.lower().endswith(suffixes))
        )

    def all_files(self) -> list[str]:
        """Return the names of all files inside, also hidden ones, as they are stored."""
        return [self.name] if self._zip is None else self._zip.namelist()

    def open(self, name: str) -> IO[bytes]:
        """Open one of the files."""
        if self._zip is not None:
            return self._zip.open(name)
        if isinstance(self._path, Path):
            return self._path.open("rb")
        self._path.seek(0)
        return io.BufferedReader(KeepOpen(self._path))

    def text(self, name: str) -> str:
        """Return the content of one of the files. UTF-16, from Windows, says so at its start."""
        with self.open(name) as f:
            raw = f.read()
        is_wide = raw.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE))
        try:
            return raw.decode("utf-16" if is_wide else "utf-8-sig")
        except UnicodeDecodeError as exc:
            raise ValueError(f"{name} is not UTF-8 text. Save it with that encoding") from exc

    def lines(self, name: str) -> Iterator[str]:
        """Return the lines of one of the files that are not empty."""
        with self.open(name) as f:
            for line in io.TextIOWrapper(f, "utf-8-sig"):
                if line.strip():
                    yield line

    def json(self, name: str) -> Any:
        """Return a file parsed as JSON."""
        try:
            return json.loads(self.text(name))
        except json.JSONDecodeError as exc:
            raise ValueError(f"{name} is not valid JSON: {exc}") from exc


class KeepOpen(io.RawIOBase):
    """Reads a file that belongs to somebody else, so closing this leaves it open."""

    def __init__(self, file: IO[bytes]) -> None:
        self._file = file

    def readable(self) -> bool:
        """Always."""
        return True

    def seekable(self) -> bool:
        """Always."""
        return True

    def readinto(self, buffer: Any) -> int:
        """Read into a buffer."""
        data = self._file.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)

    def seek(self, offset: int, whence: int = io.SEEK_SET) -> int:
        """Move to another place."""
        return self._file.seek(offset, whence)

    def tell(self) -> int:
        """Return the current place."""
        return self._file.tell()


# --- The registry ------------------------------------------------------------------------


def _in_media_folder(record: Record) -> str:
    return f"media/{record.name}"


@dataclass(frozen=True)
class Format:
    """A file format, and what it can hold.

    writer is called once with the archive and what the export is, then gets every record.
    reader yields the items of a file, and raises ValueError when it is not in this format.
    holds_everybody is for a format with a place for what each person said about an item.
    needs_times is for a format that writes something for each row of a time series.
    needs_file is for a format that writes the file of an item again, with labels in it.
    needs_values is for a format that says what the values of a medical image are in a label.
    joins_series is for a format that holds all scans of a patient. Its writer has number_of(),
    which says after the last record which channel a series is, or None when it is left out.
    needs_drives is for a format that says when and where each scan and picture was taken.
    drive_files gives the files of a drive a name each, for a format that has no ZIP for them.
    counts_votes is for a format that needs the labels of everybody next to the final ones.
    uses_ids is for a format that calls questions and options by their ids. Then README.txt says
    what these mean, because people never see them.
    media_path says where the archive holds the file of an item, for programs that expect it in a
    certain place. Medical images are written as what its end says: .nii.gz, .png, or / for a folder
    of DICOM files. A writer with a method of this name decides it from the labels, and an empty
    path leaves the file out. how_to_load goes into the README.txt of every archive.
    """

    id: str
    name: str
    description: str
    modalities: frozenset[Modality]
    kinds: frozenset[Kind]
    writer: Callable[[Archive, ExportInfo], Writer] | None = None
    reader: Callable[[Source], Iterator[ImportItem]] | None = None
    lossless: bool = False
    holds_everybody: bool = False
    counts_votes: bool = False
    holds_turns: bool = False  # and what is about them, in conversations with models
    needs_times: bool = False  # of each row of a time series
    needs_file: bool = False
    needs_values: bool = False  # of the voxels of a medical image
    joins_series: bool = False
    needs_drives: bool = False
    uses_ids: bool = False
    media_path: Callable[[Record], str] = _in_media_folder
    drive_files: Callable[[Record], dict[str, str]] | None = None
    how_to_load: str = ""


FORMATS: dict[str, Format] = {}


def register(new: Format) -> None:
    """Offer a format to people who export and import."""
    if new.id in FORMATS:
        raise ValueError(f"two formats are called {new.id!r}")
    FORMATS[new.id] = new
