"""Imports: bringing many items into a dataset in the background.

A source is an iterator of candidates (see rows.py) that runs in a thread, because listing
buckets and decoding files block. The job takes up to a thousand at a time, stores the files that
come with them, and adds them with items.add_items. Keys follow from the source, and stored files
from their content, so an import that runs again updates what is there and adds what is new.
"""

import asyncio
import contextlib
import hashlib
import io
import json
import re
import shutil
import tempfile
import time
import uuid
import zipfile
import zlib
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, dataclass, field, replace
from functools import partial
from itertools import chain, islice
from pathlib import Path, PurePosixPath
from types import SimpleNamespace
from typing import IO, Any, BinaryIO
from urllib.parse import urlsplit

import httpx
import numpy as np
import obstore
from obstore.exceptions import BaseError as StorageError
from obstore.exceptions import PermissionDeniedError, UnauthenticatedError
from pydantic import Field, ValidationError
from sqlalchemy import select

from openannotate_server import lerobot, net, scans
from openannotate_server.buckets import LIST, READ, check_again, explain
from openannotate_server.config import cfg_get
from openannotate_server.datasets import change_each
from openannotate_server.db import session
from openannotate_server.descriptions import Description, Finder, recognize
from openannotate_server.drives import in_archive, in_bucket, tables_in_bucket
from openannotate_server.errors import Problem
from openannotate_server.events import emit
from openannotate_server.formats.nuscenes_tables import folders_in
from openannotate_server.items import (
    WRITTEN,
    ItemIn,
    add_items,
    connection_of,
    media_type_of,
    modality_of,
    preview_of,
    storable,
    thumb_url,
)
from openannotate_server.labels import Modality
from openannotate_server.letters import decoded
from openannotate_server.media import sheets
from openannotate_server.media.drives import is_drive
from openannotate_server.media.signals import files_of, segments_among
from openannotate_server.models import Dataset, Item, StorageConnection
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.rows import (
    FIELDS,
    BadFile,
    Candidate,
    Columns,
    FirstRow,
    NewFile,
    RangeReader,
    Report,
    RowsAre,
    Turns,
    candidates,
    check_archive,
    content_key,
    format_of,
    plain_file,
    read_csv,
    read_json,
    read_parquet,
    read_table,
)
from openannotate_server.schemas import Out
from openannotate_server.storage import (
    SCHEMES,
    UPLOADS,
    connected,
    delete_files,
    is_upload_of,
    item_link,
    locate,
    own,
    writing,
)
from openannotate_server.together import (
    Table,
    Together,
    first_item_in,
    folders_of,
    tables_in,
)
from openannotate_server.traces import Unreadable, read_traces

_CHUNK_ROWS = 1000
_CHUNK_BYTES = 64 * 1024 * 1024
_CHUNK_SECONDS = 5  # so that progress shows and cancelling works when little is found
_IN_MEMORY = 16 * 1024 * 1024
_TOGETHER = 16  # files read or stored at the same time
_SIDECAR_BYTES = 64 * 1024
_TABLE_BYTES = 256 * 1024  # enough of a table to see whether it holds measurements
_INLINE_TEXT = 1024 * 1024
_TABLES = ("metadata.csv", "metadata.jsonl")
_OTHER_TABLES = re.compile(r"\.(csv|tsv|xlsx|xlsb|xls|ods|jsonl|ndjson|parquet)$", re.IGNORECASE)
# What people read about the files beside it, and nobody labels. The web app has the same rule.
_NOTE = re.compile(
    r"(^|/)((read.?me|licen[cs]e|guidelines?|instructions?)[^/]*|[^/]+\.md)$", re.IGNORECASE
)
_MOST_NOTES = 3  # more texts than these are a collection
_MOST_TABLES = 20  # more of them are data of their own, such as what a system writes every day
_FIRST = 100  # rows that say whether a table describes items
_FAR = 5000  # rows to look through for the first one about an item that is here
_PLAIN = {"text/plain", "text/markdown"}
# Endings of texts that cannot be opened, but that their programs can save in another way.
_OLD_TEXTS = {"doc", "docm", "rtf", "msg", "ppt", "pptx", "odp", "pages"}
_SCHEME_OF = {provider: scheme for scheme, provider in SCHEMES.items()}


@dataclass
class _Table:
    """A table in a bucket or archive, which can describe the files beside it."""

    folder: str  # as the keys of those items begin
    name: str
    open: Callable[[], BinaryIO]


class _Rows:
    """The rows of a table, the first of which can be looked at before they are taken."""

    def __init__(
        self, rows: Iterator[tuple[int, Any]], columns_of: Callable[[Report], Columns]
    ) -> None:
        """Take rows with their numbers, and what makes new Columns for them."""
        self._rows, self.columns_of = rows, columns_of

    def __iter__(self) -> Iterator[tuple[int, Any]]:
        return self._rows

    def first(self, n: int) -> list[Any]:
        """Return the first rows, which stay among all rows."""
        head = list(islice(self._rows, n))
        self._rows = chain(head, self._rows)
        return [value for _, value in head]


@dataclass
class _Source:
    """Where candidates come from. None among them means: nothing yet, but still at work."""

    found: Iterator[Candidate | None]
    fraction: Callable[[int], float]  # how far it is, given the number of candidates so far
    tables: list[_Table] = field(default_factory=list)
    is_private: bool = False  # the file that was uploaded is deleted at the end
    rows: _Rows | None = None  # of a table, which can also say something about items
    together: Together | None = None  # where these rows are from
    episodes: int | None = None  # of a dataset of LeRobot, all that it has


def check(wanted: dict[str, Any], org_id: uuid.UUID, connection: StorageConnection | None) -> None:
    """Refuse an import that cannot work, before it becomes a job.

    Raises:
        Problem: With what to do about it.
    """
    if unknown := set(wanted.get("columns", {})) - set(FIELDS):
        message = f"columns: there is no field {sorted(unknown)[0]!r}. Use {', '.join(FIELDS)}"
        raise Problem(422, "unknown_field", message)
    if wanted["source"] == "bucket":
        if connection is None:
            raise Problem(
                409, "no_bucket", "Connect a bucket to this dataset first, in its settings"
            )
        if ".." in wanted["path"].split("/"):
            raise Problem(422, "bad_path", "path: must stay below the prefix of the connection")
    uris = [*wanted.get("uris", []), *wanted.get("files", {}).values()]
    for uri in [*filter(None, [wanted.get("uri")]), *uris]:
        _place_of(uri, org_id, connection)


def _place_of(uri: str, org_id: uuid.UUID, connection: StorageConnection | None) -> tuple[Any, str]:
    """Return the store and key of the file to import."""
    try:
        found = locate(uri, connection)
    except LookupError as exc:
        raise Problem(422, "not_connected", f"{exc}, or upload the file") from exc
    if found is None or (uri.startswith(UPLOADS) and not is_upload_of(org_id, uri)):
        raise Problem(422, "bad_uri", "uri: upload the file first, and give the uri of the upload")
    return found[0].store, found[1]


# --- Reading from storage ----------------------------------------------------------------


def _open_stored(store: Any, key: str) -> tuple[BinaryIO, RangeReader]:
    """Open a stored file for reading piece by piece."""
    size = obstore.head(store, key)["size"]
    reader = RangeReader(size, lambda a, b: bytes(obstore.get_range(store, key, start=a, end=b)))
    return io.BufferedReader(reader, 1024 * 1024), reader


def _position(reader: RangeReader) -> Callable[[int], float]:
    return lambda _: reader.tell() / max(reader.size, 1)


def labelable(name: str) -> bool:
    """Return whether a file of this name can become an item."""
    media_type = media_type_of(name)
    kind = modality_of(media_type)
    return kind is not None and (kind != Modality.TEXT or media_type in _PLAIN | WRITTEN)


class _Measurements:
    """Tells tables of measurements from lists of things to label.

    The first table of a folder answers for all others there with the same ending, so that a
    thousand of them do not take a thousand requests.
    """

    def __init__(self, read: Callable[[str, bool, int], tuple[bytes, bool]]) -> None:
        """Take a function that returns the beginning or the end of a file, and whether it is all.

        Args:
            read: Called with a path, whether its end is meant, and how many bytes.
        """
        self._read = read
        self._known: dict[tuple[str, str], bool] = {}

    def has(self, path: str) -> bool:
        """Return whether a file is a time series."""
        folder, _, name = path.rpartition("/")
        suffix = PurePosixPath(name.lower()).suffix
        if suffix not in sheets.SUFFIXES or name in _TABLES:
            return False
        if (folder, suffix) not in self._known:
            most = _IN_MEMORY if suffix in sheets.WORKBOOKS else _TABLE_BYTES
            start, whole = self._read(path, suffix == ".parquet", most)
            found = sheets.recognized(start, suffix, whole=whole)
            self._known[folder, suffix] = found is not None
        return self._known[folder, suffix]


def _sidecar(name: str) -> str:
    """Return the file that would hold the metadata of another: a/cat.jpg -> a/cat.json."""
    return name.rpartition(".")[0] + ".json"


def _parse_sidecar(data: bytes) -> dict[str, Any]:
    """Return the metadata in name.json.

    Raises:
        ValueError: If it is something else.
    """
    if len(data) > _SIDECAR_BYTES:
        raise ValueError("it is larger than 64 KB, so it was not read as metadata")
    found = json.loads(data)
    if not isinstance(found, dict):
        raise ValueError("it does not hold a JSON object")
    return found


# --- Buckets -----------------------------------------------------------------------------


def path_pattern(pattern: str) -> re.Pattern[str]:
    """Return a file name pattern as a regular expression, which ignores case.

    * and ? stay within a folder and ** does not. A pattern without a slash is about the name of
    the file, whatever folder it is in.
    """
    if "/" not in pattern:
        pattern = "**/" + pattern
    pieces = {"**/": "(?:.*/)?", "**": ".*", "*": "[^/]*", "?": "[^/]"}
    parts = re.split(r"(\*\*/|\*\*|\*|\?)", pattern.lstrip("/"))
    return re.compile("".join(pieces.get(p) or re.escape(p) for p in parts), re.IGNORECASE)


def _families(pages: Iterable[Iterable[dict[str, Any]]]) -> Iterator[list[str]]:
    """Return paths in lists that never part a.jpg from a.json. Buckets list names in order."""
    waiting: list[str] = []
    for page in pages:
        # Consoles create empty objects to show a folder.
        waiting += [f["path"] for f in page if f["size"] or "." in f["path"].rpartition("/")[2]]
        cut = len(waiting)
        while cut and waiting[cut - 1].rpartition(".")[0] == waiting[-1].rpartition(".")[0]:
            cut -= 1
        yield waiting[:cut]
        waiting = waiting[cut:]
    yield waiting


def _bucket(
    wanted: dict[str, Any],
    connection: StorageConnection,
    report: Report,
    *,
    only_names: bool = False,
) -> _Source:
    """List a connected bucket. Items keep their address there. only_names reads no metadata."""
    store = connected(connection).store
    prefix = connection.prefix.rstrip("/")
    folder = "/".join(p for p in (prefix, wanted["path"].strip("/")) if p)
    matches = path_pattern(wanted["pattern"]).fullmatch
    address = f"{_SCHEME_OF[connection.provider]}://{connection.bucket}/"
    limit = wanted.get("limit")
    robots = _RobotsInBucket(store, folder, address, connection.prefix)
    if lerobot.INFO in robots.below("meta") and (source := _robots(robots, report, limit)):
        return source
    tables: list[_Table] = []

    def key_of(path: str) -> str:
        return path.removeprefix(prefix).lstrip("/")

    def table(path: str) -> _Table:
        parent, _, name = key_of(path).rpartition("/")
        return _Table(f"{parent}/" if parent else "", name, lambda: _open_stored(store, path)[0])

    def read(path: str) -> bytes:
        return bytes(obstore.get_range(store, path, start=0, end=_SIDECAR_BYTES + 1))

    def piece(path: str, is_end: bool, most: int) -> tuple[bytes, bool]:
        size = obstore.head(store, path)["size"]
        some = min(size, most)
        start = size - some if is_end else 0
        return bytes(obstore.get_range(store, path, start=start, length=some)), some == size

    measurements = _Measurements(piece)

    def segments_in(folder: str) -> set[str]:
        """Return the headers in a folder that are parts of long recordings, in any order there."""
        there = obstore.list_with_delimiter(store, f"{folder}/" if folder else None)
        paths = {f["path"] for f in there["objects"]}
        return segments_among(paths, lambda p: read(p).decode("latin-1") if p in paths else None)

    def is_item(path: str) -> bool:
        is_zip = path.lower().endswith(".zip")
        return labelable(path) and (not is_zip or is_drive(_open_stored(store, path)[0]))

    def with_metadata(paths: list[str], names: set[str], pool: ThreadPoolExecutor) -> Iterator[Any]:
        sidecars = [p for p in paths if _sidecar(p) in names]
        loaded = dict(zip(sidecars, pool.map(lambda p: read(_sidecar(p)), sidecars), strict=True))
        for path in paths:
            metadata = {}
            if path in loaded:
                try:
                    metadata = _parse_sidecar(loaded[path])
                except ValueError as exc:
                    report.note(f"{_sidecar(path)}: {exc}")
            yield path, metadata

    def items_of(scan_files: list[str], pool: ThreadPoolExecutor) -> Iterator[dict[str, Any]]:
        """Yield an item for each scan among the files of a folder and of those below it."""

        def look(path: str) -> scans.Index:
            size = obstore.head(store, path)["size"]
            part = partial(obstore.get_range, store, path, start=0)
            return scans.look(key_of(path), path, lambda n: bytes(part(end=min(n, size))), size)

        index = scans.Index()
        for one in pool.map(look, scan_files):
            index.merge(one)
        for scan in scans.sort_out(index, report):
            files = [address + e.at for e in scan.entries]
            about = {"key": scan.key, "modality": Modality.VOLUME}
            if len(files) > 1:
                text = scans.addresses(files)
                yield about | {"media_type": "application/json", "list": text}
            else:
                kind = scans.DICOM if scan.entries[0].pictures else scans.NIFTI
                yield about | {"media_type": kind, "uri": files[0]}

    def drives() -> Iterator[Candidate]:
        """Yield the drives of data sets with the layout of nuScenes, when there are any."""
        opens = SimpleNamespace(open=lambda path: _open_stored(store, path)[0])
        for of_tables in tables_in_bucket(store, folder):
            yield from in_bucket(
                store, opens, of_tables, key_of, address, report, only_names=only_names
            )

    def found() -> Iterator[Candidate | None]:
        count = 0
        segments: dict[str, set[str]] = {}  # headers of parts of long recordings, by folder
        for drive in islice(drives(), limit):
            count += 1
            yield drive
        if count:
            return
        waiting: list[str] = []  # files that may be scans, of one folder and those below it
        with ThreadPoolExecutor(_TOGETHER) as pool:
            for paths in chain(
                _families(obstore.list(store, folder or None, chunk_size=1000)), [None]
            ):
                names = set() if only_names else {p for p in paths or [] if p.endswith(".json")}
                wanted_here, ready = [], []
                used = {_sidecar(p) for p in paths or [] if labelable(p)}
                for parent in {p.rpartition("/")[0] for p in paths or [] if p.endswith(".hea")}:
                    if parent not in segments:
                        segments[parent] = segments_in(parent)
                    used |= segments[parent]
                records = {p.removesuffix(".hea") for p in paths or [] if p.endswith(".hea")}
                series: set[str] = set()
                for path in paths or []:
                    if path.rpartition("/")[2] in _TABLES:
                        tables.append(table(path))
                    elif path in used or not matches(path.removeprefix(folder).lstrip("/")):
                        continue
                    elif path.rpartition(".")[0] in records and not path.endswith(".hea"):
                        continue  # the signals and the notes of a recording
                    elif measurements.has(path):
                        series.add(path)
                        wanted_here.append(path)
                    elif scans.is_scan(path):
                        if waiting and not path.startswith(waiting[0].rpartition("/")[0]):
                            ready.append(waiting)
                            waiting = []
                        waiting.append(path)
                    elif is_item(path):
                        wanted_here.append(path)
                    elif _OTHER_TABLES.search(path):
                        tables.append(table(path))
                    else:
                        report.skip(path)
                if paths is None:  # the end
                    ready.append(waiting)
                for item in chain(
                    (
                        {"key": key_of(path), "uri": address + path, "metadata": metadata}
                        | ({"modality": Modality.SERIES} if path in series else {})
                        for path, metadata in with_metadata(wanted_here, names, pool)
                    ),
                    chain.from_iterable(items_of(files, pool) for files in ready),
                ):
                    if limit and count >= limit:
                        return
                    count += 1
                    if text := item.pop("list", None):
                        digest = hashlib.sha256(text).hexdigest()
                        file = NewFile("scan.json", digest, len(text), partial(bytes, text))
                        yield Candidate(count, item, file)
                    else:
                        yield Candidate(count, item)
                yield None
        if not count and tables:  # as pipelines write them, one after the other
            inside = [t.folder + t.name for t in tables]
            opened = [partial(_read_stored, t) for t in tables]
            sizes = [0] * len(tables)
            tables.clear()
            together = Together(
                [Table(*t) for t in zip(inside, folders_of(inside), sizes, opened, strict=True)],
                lambda r: Columns({}, r, _base_of(connection)),
                report,
            )
            columns = Columns({}, report, _base_of(connection))
            for one in islice(together.candidates(together, columns), limit):
                count += 1
                yield one
            together.say_where()
        if not count:
            where = f"below {wanted['path']!r}" if wanted["path"] else "in this bucket"
            report.note(f"No file {where} matches {wanted['pattern']!r} and can be labeled")

    return _Source(found(), lambda n: n / limit if limit else 0, tables)


# --- Files -------------------------------------------------------------------------------


def _stored_file(
    wanted: dict[str, Any],
    org_id: uuid.UUID,
    connection: StorageConnection | None,
    report: Report,
    columns_of: Callable[..., Columns] = Columns,
) -> _Source:
    """Read an uploaded table, archive or file of traces."""
    store, key = _place_of(wanted["uri"], org_id, connection)
    try:
        file, reader = _open_stored(store, key)
    except FileNotFoundError as exc:
        raise BadFile("The file to import is no longer there. Upload it again") from exc
    if reader.size == 0:
        raise BadFile("This file is empty")
    if wanted["source"] == "traces":
        return _Source(_traces(file, wanted["format"], report), _position(reader))
    file, name = plain_file(file, key.rpartition("/")[2])
    stem = PurePosixPath(name).stem
    base = _base_of(connection) if connection else None

    def read(tables: list[Table]) -> _Source:
        chosen = wanted["columns"]
        together = Together(
            tables, lambda r: Columns(chosen, r, base, stem), report, wanted["first_row"]
        )
        table = _Rows(iter(together), lambda r: columns_of(chosen, r, base, stem))
        found = together.candidates(table, table.columns_of(report))
        return _Source(found, _position(reader), rows=table, together=together)

    kind = format_of(file, name) if wanted["format"] == "auto" else wanted["format"]
    if kind == "zip":
        with contextlib.suppress(zipfile.BadZipFile, NotImplementedError):
            archive = zipfile.ZipFile(file)
            if scans.holds_scans(archive):
                return _archive_of_scans(file, name, report)
            if (folder := lerobot.is_dataset(archive.namelist())) is not None:
                check_archive(archive.infolist(), file.seek(0, io.SEEK_END))
                robots = _RobotsInArchive(archive, folder, PurePosixPath(name).stem)
                if source := _robots(robots, report, wanted.get("limit")):
                    return source
        return _archive(file, name, report, read)
    if kind == "excel":
        return read(tables_in(file))
    return read([Table(name, stem, 0, partial(read_table, kind, file))])


def _base_of(connection: StorageConnection) -> str:
    """Return where relative addresses in a table of a bucket lead."""
    prefix = connection.prefix.rstrip("/")
    address = f"{_SCHEME_OF[connection.provider]}://{connection.bucket}/"
    return address + (f"{prefix}/" if prefix else "")


def _archive_of_scans(file: BinaryIO, name: str, report: Report) -> _Source:
    """Read a ZIP of scans that was uploaded as it is. Nothing that names a patient is kept."""
    parcel = tempfile.NamedTemporaryFile(suffix=".zip")  # noqa: SIM115  # read until the end
    file.seek(0)
    scans.receive(file, name, Path(parcel.name))
    return replace(_parcels([zipfile.ZipFile(parcel)], report), is_private=True)


def _stored_parcels(wanted: dict[str, Any], org_id: uuid.UUID, report: Report) -> _Source:
    """Read the parcels of a folder of scans, see scans.py."""
    opened = []
    for uri in wanted["uris"]:
        try:
            opened.append(zipfile.ZipFile(_open_stored(*_place_of(uri, org_id, None))[0]))
        except FileNotFoundError as exc:
            raise BadFile("The scans to import are no longer there. Upload them again") from exc
        except zipfile.BadZipFile as exc:
            raise BadFile("Send the files of scans to /datasets/{id}/scans first") from exc
    about = {k: wanted[k] for k in ("tags", "metadata") if wanted[k]}
    return _parcels(opened, report, about)


def _parcels(
    parcels: list[zipfile.ZipFile], report: Report, more: dict[str, Any] | None = None
) -> _Source:
    """Read the scans in ZIPs of cleaned files. Every item gets `more` as well."""
    index = scans.Index()
    for n, parcel in enumerate(parcels):
        one = scans.index_of(parcel)
        one.entries = [replace(e, at=f"{n}/{e.at}") for e in one.entries]
        index.merge(one)

    def member(entry: scans.Entry) -> tuple[zipfile.ZipFile, zipfile.ZipInfo]:
        n, _, name = entry.at.partition("/")
        return parcels[int(n)], parcels[int(n)].getinfo(name)

    def open_(entry: scans.Entry) -> bytes | IO[bytes]:
        parcel, info = member(entry)
        return parcel.read(info) if info.file_size <= _IN_MEMORY else parcel.open(info)

    def about(entry: scans.Entry) -> tuple[str, int]:
        info = member(entry)[1]
        return f"{info.CRC} {info.file_size}", info.file_size

    found = scans.candidates(index, open_, about, report)
    if more:
        found = [replace(c, item=c.item | more) for c in found]
    return _Source(iter(found), lambda n: n / max(len(found), 1))


def _traces(file: BinaryIO, wanted: str, report: Report) -> Iterator[Candidate]:
    for trace in read_traces(read_json(file, report), wanted):
        if isinstance(trace, Unreadable):
            report.error(trace.row, trace.key, trace.message)
            continue
        item = {
            "key": trace.key or content_key(trace.content),
            "content": trace.content,
            "metadata": trace.metadata,
            "tags": trace.tags,
        }
        yield Candidate(trace.row, item, by_content=trace.key is None)


class _ColumnsOfArchive(Columns):
    """Columns of a table that lies in a ZIP next to the videos it names."""

    def __init__(self, report: Report, find: Callable[[str], NewFile | None], name: str) -> None:
        super().__init__({}, report, name=name)
        self._find = find

    def _opened(self, value: Any) -> NewFile | None:
        return (self._find(value) if isinstance(value, str) else None) or super()._opened(value)


def _archive(
    file: BinaryIO, name: str, report: Report, read: Callable[[list[Table]], _Source]
) -> _Source:
    """Read a ZIP of media files. Its name becomes the folder of the items.

    Args:
        file: The archive.
        name: What it is called.
        report: Learns what is left out.
        read: Reads tables, when there is nothing else in it.
    """
    try:
        archive = zipfile.ZipFile(file)
    except (zipfile.BadZipFile, NotImplementedError) as exc:
        raise BadFile(f"This ZIP file is damaged: {exc}") from exc
    check_archive(archive.infolist(), file.seek(0, io.SEEK_END))
    members = [m for m in archive.infolist() if not m.is_dir() and not _is_hidden(m.filename)]
    names = {m.filename: m for m in members}
    folder = name.rpartition(".")[0] or name
    if folders_in(names):
        return _Source(in_archive(archive, names, folder, report), lambda n: 0)
    used = {_sidecar(n) for n in names if labelable(n)}
    tables: list[_Table] = []

    def key_of(path: str) -> str:
        return path if path.startswith(f"{folder}/") else f"{folder}/{path}"

    def file_of(member: zipfile.ZipInfo) -> NewFile:
        # The checksum in the directory tells content apart without unpacking it first.
        said = f"{member.filename}\n{member.CRC}\n{member.file_size}"
        small = member.file_size <= _IN_MEMORY
        read = (lambda: archive.read(member)) if small else (lambda: archive.open(member))
        digest = hashlib.sha256(said.encode()).hexdigest()
        return NewFile(member.filename, digest, member.file_size, read)

    def piece(path: str, is_end: bool, most: int) -> tuple[bytes, bool]:
        size = names[path].file_size
        with archive.open(names[path]) as opened:
            if is_end:
                opened.seek(max(0, size - most))
            return opened.read(most), size <= most

    measurements = _Measurements(piece)
    # More archives are no items, but for those with the scans of a drive.
    closed = {n for n in names if n.lower().endswith(".zip")}
    closed -= {n for n in closed if is_drive(archive.open(n))}

    def text_of(path: str) -> str | None:
        return archive.read(path).decode("latin-1") if path in names else None

    segments = segments_among(names.keys(), text_of)

    def is_item(path: str) -> bool:
        is_one = labelable(path) or measurements.has(path)
        return is_one and path not in closed and path not in segments

    def record_of(member: zipfile.ZipInfo) -> NewFile:
        """Return the header of a recording together with its signals, as a ZIP of its own."""
        folder = member.filename.rpartition("/")[0]

        def there(name: str) -> str:
            return f"{folder}/{name}".lstrip("/")

        header = archive.read(member).decode("latin-1")
        beside = [there(name) for name in files_of(header, lambda name: text_of(there(name)))]
        parts = [member, *(names[name] for name in beside if name in names)]

        def read() -> BinaryIO:
            packed = tempfile.TemporaryFile()  # noqa: SIM115  Whoever reads it closes it
            with zipfile.ZipFile(packed, "w") as record:
                for part in parts:
                    name = part.filename.rpartition("/")[2]
                    with archive.open(part) as source, record.open(name, "w") as target:
                        shutil.copyfileobj(source, target, 1024 * 1024)
            packed.seek(0)
            return packed

        said = "\n".join(f"{p.filename}\n{p.CRC}\n{p.file_size}" for p in parts)
        digest = hashlib.sha256(said.encode()).hexdigest()
        return NewFile(member.filename, digest, sum(p.file_size for p in parts), read)

    def compared(table: zipfile.ZipInfo, report: Report) -> Iterator[Candidate]:
        """Yield the rows of a table that names several videos to compare in each."""
        parent = table.filename.rpartition("/")[0]

        def find(value: str) -> NewFile | None:
            path = f"{parent}/{value.removeprefix('./')}".lstrip("/")
            member = names.get(path) or names.get(value)
            return file_of(member) if member else None

        columns = _ColumnsOfArchive(report, find, PurePosixPath(table.filename).stem)
        opened = io.BytesIO(archive.read(table))
        is_csv = table.filename.endswith(".csv")
        rows = read_csv(opened, report, "names") if is_csv else read_json(opened, report)
        for row, value in rows:
            try:
                candidate = columns.candidate(row, value)
            except ValueError as exc:
                report.error(row, None, str(exc))
                continue
            if len(candidate.pieces) > 1:
                yield candidate

    def is_table(path: str) -> bool:
        """Return whether a file has rows to label: by its ending, or else by what is in it."""
        if _OTHER_TABLES.search(path) or len(names) > _MOST_TABLES:
            return _OTHER_TABLES.search(path) is not None
        if "." in path.rpartition("/")[2] and not path.lower().endswith(".json"):
            return False
        columns = Columns({}, Report())
        try:
            head = [r for _, r in islice(_read_member(archive, names[path], Report()), _FIRST)]
        except BadFile:
            return False
        columns.learn(head)
        return first_item_in(head, columns) is not None

    def item_of(row: int, member: zipfile.ZipInfo) -> Candidate:
        path = member.filename
        item: dict[str, Any] = {"key": key_of(path)}
        if (about := names.get(_sidecar(path))) and about.file_size <= _SIDECAR_BYTES:
            try:
                item["metadata"] = _parse_sidecar(archive.read(about))
            except ValueError as exc:
                report.note(f"{about.filename}: {exc}")
        if path.endswith(".hea"):
            return Candidate(row, item, record_of(member))
        if measurements.has(path):
            item["modality"] = Modality.SERIES
            return Candidate(row, item, file_of(member))
        if media_type_of(path) in _PLAIN and member.file_size <= _INLINE_TEXT:
            with contextlib.suppress(UnicodeError):  # what is no text says so as a file
                item["content"] = {"text": decoded(archive.read(member))}
                return Candidate(row, item)
        return Candidate(row, item, file_of(member))

    records = {n.removesuffix(".hea") for n in names if n.endswith(".hea")}
    notes = {n for n in names if _NOTE.search(n)}
    others = [n for n in names if n not in notes and is_item(n)]
    if not others and (inside := [n for n in names if n not in notes and is_table(n)]):
        return read(
            [
                Table(n, folder, names[n].file_size, partial(_read_member, archive, names[n]))
                for n, folder in zip(inside, folders_of(inside), strict=True)
            ]
        )
    if all(labelable(n) and modality_of(media_type_of(n)) == Modality.TEXT for n in others):
        notes = {n for n in notes if _is_above(n, others)}  # else a text to label, like the others
    if len(notes) > _MOST_NOTES:
        notes = set()

    def found() -> Iterator[Candidate]:
        for row, member in enumerate(members, 1):
            path = member.filename
            base = path.rpartition("/")[2]
            if path in used:
                continue
            if path in notes:
                report.note(f"{path} is about the other files, and was left out")
            elif base in _TABLES:
                parent = key_of(path).rpartition("/")[0] + "/"
                tables.append(_Table(parent, base, lambda m=member: archive.open(m)))
            elif path.rpartition(".")[0] in records and not path.endswith(".hea"):
                continue  # the signals and the notes of a recording
            elif not is_item(path):
                if _OTHER_TABLES.search(path):
                    parent = key_of(path).rpartition("/")[0] + "/"
                    tables.append(_Table(parent, base, lambda m=member: archive.open(m)))
                else:
                    report.skip(path)
            else:
                try:
                    yield item_of(row, member)
                except _DAMAGED as exc:
                    report.error(row, key_of(path), f"this file cannot be unpacked: {exc}")

    comparisons = [
        m
        for m in members
        if m.filename.endswith((".csv", ".jsonl"))
        and m.file_size <= _IN_MEMORY
        and next(compared(m, Report()), None)
    ]
    if comparisons:  # the files belong to the rows, and are no items of their own
        rows = chain.from_iterable(compared(m, report) for m in comparisons)
        return _Source(rows, lambda n: 0)
    return _Source(found(), lambda n: n / max(len(members), 1), tables)


def _is_above(note: str, others: Sequence[str]) -> bool:
    """Return whether all others are in folders beside a note, as in a set of sorted texts."""
    folder = note[: note.rfind("/") + 1]
    return bool(others) and all(
        n.startswith(folder) and "/" in n.removeprefix(folder) for n in others
    )


def _is_hidden(path: str) -> bool:
    return path.startswith("__MACOSX/") or path.rpartition("/")[2].startswith(".")


def _read_stored(
    table: _Table, report: Report, first_row: FirstRow | None = None
) -> Iterator[tuple[int, Any]]:
    """Read a table in a bucket."""
    file, name = plain_file(table.open(), table.name)
    return read_table(format_of(file, name), file, report, first_row)


def _read_member(
    archive: zipfile.ZipFile,
    member: zipfile.ZipInfo,
    report: Report,
    first_row: FirstRow | None = None,
) -> Iterator[tuple[int, Any]]:
    """Read a table in an archive."""
    file: Any = archive.open(member)
    if b"\0" in file.read(1024) and not PurePosixPath(member.filename).suffix:
        raise BadFile("This is no table")
    file.seek(0)
    kind = format_of(file, member.filename)
    if kind in ("excel", "parquet"):  # which are not read from the beginning to the end
        with file as packed:
            file = tempfile.TemporaryFile()  # noqa: SIM115  Whoever reads it closes it
            shutil.copyfileobj(packed, file, 1024 * 1024)
    return read_table(kind, file, report, first_row)


_DAMAGED = (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError)


# --- Hugging Face ------------------------------------------------------------------------


async def _get(web: httpx.AsyncClient, url: str, **headers: str) -> httpx.Response:
    """Fetch an address, trying again when the network or the server is having a moment."""
    for pause in (1, 4, None):
        try:
            response = await web.get(url, headers=headers)
            if response.status_code != 429 and response.status_code < 500:
                return response
            problem = f"{urlsplit(url).hostname} answered {response.status_code}"
        except net.Blocked:
            raise
        except httpx.TransportError as exc:
            problem = f"{urlsplit(url).hostname} cannot be reached: {exc}"
        if pause is not None:
            await asyncio.sleep(pause)
    raise ConnectionError(problem)


def _hub() -> str:
    return str(cfg_get("huggingface", "url")).rstrip("/")


async def hub_configs(web: httpx.AsyncClient, repo: str) -> dict[str, dict[str, list[str]]]:
    """Return the addresses of the Parquet files of a public dataset, by config and split."""
    response = await _get(web, f"{_hub()}/api/datasets/{repo}/parquet")
    if response.status_code in (401, 403, 404):
        raise BadFile(_not_public(repo))
    configs = response.json() if response.is_success else None
    if not isinstance(configs, dict) or not configs:
        raise BadFile(
            f"The Hub has no Parquet files for {repo!r}. It prepares them for new datasets within"
            " hours, but not for all. If there are none later, download the files and import those"
        )
    return configs


def _not_public(repo: str) -> str:
    return (
        f"There is no public dataset {repo!r}, or its viewer is switched off. Private and"
        " gated datasets cannot be read: download the files and import those"
    )


async def _parquet_files(
    web: httpx.AsyncClient, wanted: dict[str, Any], report: Report
) -> tuple[str, list[str]]:
    """Return the config that was meant and the addresses of its Parquet files."""
    repo, config, split = wanted["repo"], wanted["config"], wanted["split"]
    configs = await hub_configs(web, repo)
    if config not in configs and config == "default" and len(configs) == 1:
        config = next(iter(configs))
    if config not in configs:
        raise BadFile(f"{repo} has no config {config!r}. Choose one of {', '.join(configs)}")
    splits = configs[config]
    if split not in splits and f"partial-{split}" in splits:
        split = f"partial-{split}"
        report.note("This dataset is large, and the Hub offers only the first 5 GB of it this way")
    if split not in splits:
        raise BadFile(f"{repo} has no split {split!r}. Choose one of {', '.join(splits)}")
    # Mirrors repeat the addresses of the original, so only the path is taken from them.
    return config, [_hub() + urlsplit(url).path for url in splits[split]]


async def _huggingface(
    web: httpx.AsyncClient,
    wanted: dict[str, Any],
    report: Report,
    columns_of: Callable[..., Columns] = Columns,
) -> _Source:
    """Read the Parquet files of a public dataset, only as far as they are needed."""
    config, urls = await _parquet_files(web, wanted, report)
    loop = asyncio.get_running_loop()
    limit = wanted["limit"]
    now: dict[str, Any] = {"file": 0, "reader": None}

    async def fetch(url: str, start: int, end: int) -> httpx.Response:
        response = await _get(web, url, Range=f"bytes={start}-{end - 1}")
        if response.status_code in (401, 403):  # gated datasets are listed all the same
            raise BadFile(_not_public(wanted["repo"]))
        if response.status_code != 206:
            raise BadFile(f"{urlsplit(url).hostname} answered {response.status_code} for {url}")
        return response

    def read(url: str, start: int, end: int) -> httpx.Response:
        waiting = asyncio.run_coroutine_threadsafe(fetch(url, start, end), loop)
        return waiting.result(timeout=300)

    def rows() -> Iterator[tuple[int, Any]]:
        number = 0
        for now["file"], url in enumerate(urls):
            size = int(read(url, 0, 1).headers["content-range"].rpartition("/")[2])
            reader = RangeReader(size, lambda a, b, url=url: read(url, a, b).content)
            now["reader"] = reader
            for _, record in read_parquet(io.BufferedReader(reader, 64 * 1024)):
                yield number, record  # counted from 0, as the viewer on the Hub does
                number += 1

    def fraction(count: int) -> float:
        reader = now["reader"]
        inside = reader.tell() / reader.size if reader else 0
        return max(count / limit, (now["file"] + inside) / len(urls))

    parts = [wanted["repo"], *([config] if config != "default" else []), wanted["split"]]
    folder = "/".join(parts)
    found = candidates(
        islice(rows(), limit),
        columns_of(wanted["columns"], report),
        report,
        key=lambda n: f"{folder}/{n:07}",
    )
    return _Source(found, fraction)


# --- Datasets of LeRobot -----------------------------------------------------------------


@dataclass
class _RobotsInArchive:
    """A dataset of LeRobot in a ZIP."""

    archive: zipfile.ZipFile
    folder: str
    name: str

    def below(self, folder: str) -> list[str]:
        inside = f"{self.folder}{folder}/"
        names = [n for n in self.archive.namelist() if n.startswith(inside) and n[-1] != "/"]
        return sorted(n.removeprefix(self.folder) for n in names)

    def open(self, path: str) -> BinaryIO:
        try:
            member = self.archive.getinfo(self.folder + path)
        except KeyError as exc:
            raise FileNotFoundError(path) from exc
        if member.file_size <= _IN_MEMORY:
            return io.BytesIO(self.archive.read(member))
        file = tempfile.TemporaryFile()  # noqa: SIM115  Whoever reads it closes it
        with self.archive.open(member) as packed:
            shutil.copyfileobj(packed, file, 1024 * 1024)
        file.seek(0)
        return file

    def video(self, path: str) -> NewFile:
        try:
            member = self.archive.getinfo(self.folder + path)
        except KeyError as exc:
            raise BadFile(f"{path} is not in this ZIP, and the dataset says that it is") from exc
        said = f"{member.filename}\n{member.CRC}\n{member.file_size}"
        digest = hashlib.sha256(said.encode()).hexdigest()
        return NewFile(path, digest, member.file_size, lambda: self.archive.open(member))


@dataclass
class _RobotsInBucket:
    """A dataset of LeRobot in a folder of a bucket, where its videos stay."""

    store: Any
    folder: str
    address: str
    prefix: str

    @property
    def name(self) -> str:
        return self.folder.removeprefix(self.prefix).strip("/") or self.folder or "robots"

    def _path(self, path: str) -> str:
        return f"{self.folder}/{path}".lstrip("/")

    def below(self, folder: str) -> list[str]:
        pages = obstore.list(self.store, self._path(folder))
        start = len(self._path(""))
        return sorted(file["path"][start:] for page in pages for file in page)

    def open(self, path: str) -> BinaryIO:
        return _open_stored(self.store, self._path(path))[0]

    def video(self, path: str) -> str:
        return self.address + self._path(path)


@dataclass
class _RobotsUploaded:
    """A dataset of LeRobot whose files were uploaded one by one."""

    name: str
    uris: dict[str, str]
    org_id: uuid.UUID

    def below(self, folder: str) -> list[str]:
        return sorted(path for path in self.uris if path.startswith(folder + "/"))

    def open(self, path: str) -> BinaryIO:
        if path not in self.uris:
            raise FileNotFoundError(path)
        return _open_stored(*_place_of(self.uris[path], self.org_id, None))[0]

    def video(self, path: str) -> str:
        if path not in self.uris:
            raise BadFile(f"{path} was not uploaded, and the dataset says that it is there")
        return self.uris[path]


@dataclass
class _RobotsOnHub:
    """A dataset of LeRobot on the Hub, where its videos stay. It is used in a worker thread."""

    web: httpx.AsyncClient
    loop: asyncio.AbstractEventLoop
    name: str
    version: str = "main"  # the commit that was read first, so that later ones change nothing

    def _ask(self, url: str, **headers: str) -> httpx.Response:
        waiting = asyncio.run_coroutine_threadsafe(_get(self.web, url, **headers), self.loop)
        return waiting.result(timeout=300)

    def below(self, folder: str) -> list[str]:
        url = f"{_hub()}/api/datasets/{self.name}/tree/{self.version}/{folder}?recursive=true"
        found: list[str] = []
        while url:
            answer = self._ask(url)
            if not answer.is_success:
                raise BadFile(f"{urlsplit(url).hostname} answered {answer.status_code} for {url}")
            found += [file["path"] for file in answer.json() if file["type"] == "file"]
            url = answer.links.get("next", {}).get("url", "")
        return sorted(found)

    def video(self, path: str) -> str:
        return f"{_hub()}/datasets/{self.name}/resolve/{self.version}/{path}"

    def open(self, path: str) -> BinaryIO:
        url = self.video(path)

        def read(start: int, end: int) -> httpx.Response:
            answer = self._ask(url, Range=f"bytes={start}-{end - 1}")
            if answer.status_code in (401, 403, 404):
                raise FileNotFoundError(path)
            if not answer.is_success:
                raise BadFile(f"{urlsplit(url).hostname} answered {answer.status_code} for {url}")
            return answer

        first = read(0, _IN_MEMORY)
        if path == lerobot.INFO:
            self.version = first.headers.get("x-repo-commit", self.version)
        size = int(first.headers.get("content-range", "").rpartition("/")[2] or len(first.content))
        if size <= len(first.content):
            return io.BytesIO(first.content)
        return io.BufferedReader(RangeReader(size, lambda a, b: read(a, b).content), 1024 * 1024)


def _robots(files: lerobot.Files, report: Report, most: int | None) -> _Source | None:
    """Read a dataset of LeRobot, or return None if it is none."""
    try:
        dataset = lerobot.Dataset(files)
    except FileNotFoundError:
        return None
    episodes = int(dataset.info["total_episodes"])
    total = min(episodes, most or episodes)
    found = lerobot.candidates(dataset, report, most)
    return _Source(found, lambda n: n / max(total, 1), episodes=episodes)


async def _named_robots(
    web: httpx.AsyncClient, wanted: dict[str, Any], org_id: uuid.UUID, report: Report
) -> _Source | None:
    """Read a dataset of LeRobot on the Hub or from a folder that was uploaded."""
    if wanted["source"] not in ("huggingface", "lerobot"):
        return None  # a bucket or a ZIP shows what it is when it is opened
    files: lerobot.Files
    if wanted["source"] == "huggingface":
        files = _RobotsOnHub(web, asyncio.get_running_loop(), wanted["repo"])
    else:
        files = _RobotsUploaded(wanted["name"], wanted["files"], org_id)
    source = await asyncio.to_thread(_robots, files, report, wanted["limit"])
    if source is None and wanted["source"] == "lerobot":
        raise BadFile(f"{lerobot.INFO} is missing, so this is no dataset of LeRobot")
    return source


# --- Looking before importing -------------------------------------------------------------

_LOOK_SECONDS = 8
_LOOK_AT = 200  # rows of a table
_EXAMPLES = 3
_EXAMPLE_LENGTH = 200


class PreviewColumn(Out):
    """A column of a table and what it will become."""

    name: str
    becomes: str = Field(description="A name of rows.FIELDS, or metadata, or nothing")
    examples: list[str]


class PreviewItem(Out):
    """An item as it would be added."""

    key: str
    modality: Modality | None
    preview: str | None
    thumb_url: str | None = Field(None, description="The picture itself, if it can be linked")
    tags: list[str]


class ImportPreview(Out):
    """What an import would do, from its first rows, or from all file names of a bucket."""

    count: int = Field(description="Items found so far")
    repeated: int = Field(description="Rows with the text of an earlier one, which are one item")
    more: bool = Field(description="There are more than were counted")
    kinds: dict[Modality, int]
    first_row: FirstRow | None = Field(
        description="What the first row of a CSV or Excel file is. Null for other files"
    )
    rows_are: RowsAre = Field(
        "items", description="Whether rows are items, or describe items that are in the dataset"
    )
    missing: int = Field(0, description="Rows that describe something that is not in the dataset")
    columns: list[PreviewColumn]
    items: list[PreviewItem]
    skipped: dict[str, int]
    failed: int
    errors: list[dict[str, Any]]
    notes: list[str]
    problem: str | None = Field(description="Why nothing can be imported this way")
    episodes: int | None = Field(None, description="How many a dataset of LeRobot has")
    configs: dict[str, list[str]] = Field({}, description="Splits by config on the Hub")
    config: str | None = None
    split: str | None = None


class _Watched(Columns):
    """Columns that remember what they held and what became of them."""

    def __init__(self, *args: Any) -> None:
        super().__init__(*args)
        self.seen: dict[str, PreviewColumn] = {}

    def candidate(self, row: int, value: Any, key: str | None = None) -> Candidate:
        rows = value.rows if isinstance(value, Turns) else [value]
        used: dict[str, str] = {}
        for one in rows:
            if isinstance(one, dict):
                used |= {column: name for name, column in self._pick(dict(one))[1].items()}
                self.see(one)
        for column, name in used.items():
            self.seen[column].becomes = name
        made = super().candidate(row, value, key)
        for column in self.seen.keys() & made.item["metadata"].keys():
            if used.get(column) != "tags":
                self.seen[column].becomes = "metadata"
        return made

    def see(self, row: dict[str, Any]) -> None:
        """Remember which columns a row has, and what is in them."""
        for name, cell in row.items():
            about = self.seen.setdefault(
                name, PreviewColumn(name=name, becomes="nothing", examples=[])
            )
            if cell not in (None, "") and len(about.examples) < _EXAMPLES:
                about.examples.append(_example(cell))


def _example(cell: Any) -> str:
    if isinstance(cell, bytes) or (isinstance(cell, dict) and isinstance(cell.get("bytes"), bytes)):
        return "a file"
    cell = storable(cell)
    text = cell if isinstance(cell, str) else json.dumps(cell, ensure_ascii=False)
    return text[:_EXAMPLE_LENGTH]


def _shown(candidate: Candidate) -> PreviewItem:
    item = candidate.item
    content = item.get("content")
    if content:
        kind = Modality.TEXT if isinstance(content.get("text"), str) else Modality.CHAT
    else:
        name = item.get("media_type") or media_type_of(item.get("uri") or item["key"])
        kind = Modality(item["modality"]) if "modality" in item else modality_of(name)
    return PreviewItem(
        key=item["key"],
        modality=kind,
        preview=preview_of(content),
        thumb_url=item.get("uri") if kind is Modality.IMAGE else None,
        tags=item.get("tags", []),
    )


async def _linked(uri: str, connection: StorageConnection | None) -> str | None:
    """Return a link that a browser can show, or nothing for a file outside of the connection.

    A table may name any address, so files in this installation's own storage get no link here.
    """
    if uri.startswith(UPLOADS):
        return None
    try:
        return await item_link(uri, connection)
    except LookupError:
        return None


def _nothing_in(report: Report, *, has_rows: bool) -> str:
    """Return why a file without a problem has nothing to import."""
    if not report.skipped:
        return "There are no rows in it" if has_rows else "There are no files to label in it"
    if report.skipped.keys() == {"zip"}:
        return "There are only more archives in it. Unpack it, and add those"
    kinds = [f".{k}" if k.isalnum() else k for k in list(report.skipped)[:8]]
    said = f"None of the files in it can be labeled: {', '.join(kinds)}"
    if old := [f".{k}" for k in report.skipped if k in _OLD_TEXTS]:
        said += f". Save {', '.join(old)} files as .docx or PDF to label them"
    return said


async def _description_in(
    dataset: Dataset, table: _Rows, wanted: dict[str, Any]
) -> Description | None:
    """Return how the rows of a table describe items that are here, or None if they are items.

    Raises:
        BadFile: If somebody said that they do, but they name none.
    """
    rows_are, naming = wanted.get("rows_are"), wanted["columns"].get("id")
    if rows_are == "items":
        return None
    own = table.columns_of(Report())  # what is learned from the rows as items
    head = await asyncio.to_thread(table.first, _FIRST)
    own.learn(head)
    row = None if rows_are else first_item_in(head, own)
    if row and row.get("uri"):
        return None
    finder, columns = Finder(dataset), table.columns_of(Report())
    async with session() as db:
        about = await recognize(db, finder, head, columns, naming=naming)
        if about is None and row is None:  # they can begin with files that are not here
            more = await asyncio.to_thread(table.first, _FAR)
            about = await recognize(db, finder, more, columns, naming=naming)
        if about and row:
            # A caption is called like its picture. Texts that are here can come in again.
            changes, _ = await about.read(db, head)
            texts = select(Item.id).where(Item.content.is_not(None)).limit(1)
            is_text = await db.scalar(texts.where(Item.id.in_([c.id for c in changes])))
            about = None if is_text and not own.is_guess else about
    if about is None and rows_are:
        raise BadFile(
            f"Nothing in the column {naming!r} is called like an item of this dataset"
            if naming
            else "No column of this table names items of this dataset, such as by their file names"
        )
    return about


async def _preview_of(about: Description, table: _Rows, report: Report) -> ImportPreview:
    """Say what the first rows of a table add to which items."""
    rows = await asyncio.to_thread(table.first, _LOOK_AT + 1)
    looked_at = rows[:_LOOK_AT]
    async with session() as db:
        changes, missing = await about.read(db, looked_at)
        found = select(Item).where(Item.id.in_([c.id for c in changes]))
        items = {item.id: item for item in await db.scalars(found)}
    shown = [(items[c.id], c.add_tags) for c in changes[: _EXAMPLES * 2] if c.id in items]
    return ImportPreview(
        count=len(items),
        repeated=0,
        more=len(rows) > _LOOK_AT,
        kinds=Counter(Modality(item.modality) for item in items.values()),
        first_row=report.first_row,
        rows_are="descriptions",
        missing=len(missing),
        columns=_columns_of(about, looked_at),
        items=[
            PreviewItem(
                key=item.key,
                modality=Modality(item.modality),
                preview=preview_of(item.content),
                thumb_url=await thumb_url(item),
                tags=tags,
            )
            for item, tags in shown
        ],
        skipped={},
        failed=0,
        errors=[],
        notes=[*report.notes, *about.notes],
        problem=None,
    )


def _columns_of(about: Description, rows: Sequence[Any]) -> list[PreviewColumn]:
    """Return what becomes of the columns of a table that describes items."""
    columns = _Watched({}, Report())
    for row in rows:
        if isinstance(row, dict):
            columns.see(row)
    tagged = about.columns.column_of_tags(columns.seen)
    for name, column in columns.seen.items():
        if name == about.naming:
            column.becomes = "id"
        elif name == tagged:
            column.becomes = "tags"
        elif column.examples and name not in about.differing:
            column.becomes = "metadata"
    return list(columns.seen.values())


async def preview(
    wanted: dict[str, Any],
    org_id: uuid.UUID,
    connection: StorageConnection | None,
    dataset: Dataset | None = None,
) -> ImportPreview:
    """Try an import on its first rows, without adding anything. Buckets are counted.

    Args:
        wanted: What somebody wants to import.
        org_id: Whose files it may read.
        connection: The bucket of the dataset.
        dataset: Where the items go, if there is one already.
    """
    report = Report()
    watched: list[_Watched] = []
    found: dict[str, Any] = {"kinds": {}, "items": [], "problem": None}

    def columns_of(*args: Any) -> _Watched:
        watched.append(_Watched(*args))
        return watched[-1]

    def look(source: _Source) -> None:
        is_table = bool(watched)
        kinds: Counter[Modality] = Counter()
        keys: set[str] = set()  # of rows. Those of files in a bucket differ, and are many
        rows = 0
        until = time.monotonic() + _LOOK_SECONDS
        try:
            for candidate in source.found:
                if candidate is not None and candidate.item["key"] in keys:
                    report.twice(candidate)
                elif candidate is not None:
                    rows += 1
                    if is_table or candidate.by_content:
                        keys.add(candidate.item["key"])
                    shown = _shown(candidate)
                    if shown.modality:
                        kinds[shown.modality] += 1
                    if len(found["items"]) < _EXAMPLES * 2:
                        found["items"].append(shown)
                enough = is_table and rows + report.repeated + report.failed >= _LOOK_AT
                if source.episodes is not None and rows >= _EXAMPLES:
                    kinds[Modality.SERIES] = source.episodes
                    break
                if enough or time.monotonic() > until:
                    found["more"] = True
                    break
        finally:
            found["kinds"] = kinds

    try:
        async with net.client(seconds=30, follow_redirects=True) as web:
            source = await _named_robots(web, wanted, org_id, report)
            if source:
                pass
            elif wanted["source"] == "huggingface":
                configs = await hub_configs(web, wanted["repo"])
                found["configs"] = {name: list(splits) for name, splits in configs.items()}
                config = wanted["config"] if wanted["config"] in configs else next(iter(configs))
                splits = list(configs[config])
                split = wanted["split"] if wanted["split"] in splits else splits[0]
                found |= {"config": config, "split": split}
                chosen = wanted | {"config": config, "split": split, "limit": _LOOK_AT}
                source = await _huggingface(web, chosen, report, columns_of)
            elif wanted["source"] == "bucket":
                assert connection is not None  # check() has made sure
                source = await asyncio.to_thread(
                    _bucket, wanted, connection, report, only_names=True
                )
            else:
                source = await asyncio.to_thread(
                    _stored_file, wanted, org_id, connection, report, columns_of
                )
                if source.rows and dataset and dataset.item_count:
                    about = await _description_in(dataset, source.rows, wanted)
                    if about:
                        return await _preview_of(about, source.rows, report)
            found["episodes"] = source.episodes
            await asyncio.to_thread(look, source)
            if source.tables:
                names = ", ".join(t.name for t in source.tables[:3])
                report.note(f"What tables say about the files beside them comes in too: {names}")
            if source.together:
                source.together.say_where()
        for item in found["items"]:
            item.thumb_url = item.thumb_url and await _linked(item.thumb_url, connection)
    except (BadFile, net.Blocked) as exc:
        found["problem"] = str(exc)
    except (StorageError, FileNotFoundError, ConnectionError) as exc:
        found["problem"] = str(_explained(exc, connection))
    is_empty = not found["items"] and not report.failed and not found.get("more")
    if is_empty and wanted["source"] != "bucket":  # which has a line about that of its own
        has_rows = bool(watched) or wanted["source"] == "traces"
        found["problem"] = found["problem"] or _nothing_in(report, has_rows=has_rows)
    return ImportPreview(
        **{"more": False} | found,
        count=sum(found["kinds"].values()),
        repeated=report.repeated,
        first_row=report.first_row,
        columns=list(watched[0].seen.values()) if watched else [],
        skipped=report.skipped,
        failed=report.failed,
        errors=report.errors[:10],
        notes=report.notes,
    )


# --- The job -----------------------------------------------------------------------------


def _take(source: _Source) -> tuple[list[Candidate], bool]:
    """Return the next candidates, and whether there can be more."""
    chunk: list[Candidate] = []
    size, until = 0, time.monotonic() + _CHUNK_SECONDS
    for candidate in source.found:
        if candidate is not None:
            chunk.append(candidate)
            size += candidate.file.size if candidate.file else 0
        if len(chunk) >= _CHUNK_ROWS or size >= _CHUNK_BYTES or time.monotonic() > until:
            return chunk, True
    return chunk, False


def _stored_key(org_id: uuid.UUID, dataset_id: uuid.UUID, file: NewFile) -> str:
    name = re.sub(r"[^\w.\- ]", "_", file.name.rpartition("/")[2])[-100:].strip(". ") or "file"
    return f"{org_id}/{dataset_id}/{file.digest[:32]}/{name}"


def _put(key: str, file: NewFile) -> None:
    """Copy a file that came with an import into our own storage."""
    content = file.read()
    if isinstance(content, bytes):
        obstore.put(own().store, key, content, **writing())
        return
    # The store cannot read a part of one of its files, such as a ZIP, while it writes another one.
    with tempfile.TemporaryFile() as copy:
        shutil.copyfileobj(content, copy, 1024 * 1024)
        copy.seek(0)
        obstore.put(own().store, key, copy, **writing())


async def store_files(
    org_id: uuid.UUID, dataset_id: uuid.UUID, chunk: list[Candidate], report: Report
) -> list[Candidate]:
    """Store the files that candidates bring, except those stored by an earlier run."""
    await _store_pieces(org_id, dataset_id, chunk, report)
    bringing = [c for c in chunk if c.file]
    if not bringing:
        return chunk
    for candidate in bringing:
        assert candidate.file is not None
        candidate.item["uri"] = UPLOADS + _stored_key(org_id, dataset_id, candidate.file)
    async with session() as db:
        keys = [storable(c.item["key"]) for c in bringing]
        known = select(Item.uri).where(Item.dataset_id == dataset_id, Item.key.in_(keys))
        stored = set(await db.scalars(known))
    failed: set[int] = set()
    limit = asyncio.Semaphore(_TOGETHER)

    async def store(candidate: Candidate) -> None:
        assert candidate.file is not None
        if candidate.item["uri"] in stored:
            return
        async with limit:
            try:
                key = candidate.item["uri"].removeprefix(UPLOADS)
                await asyncio.to_thread(_put, key, candidate.file)
            except _DAMAGED as exc:
                failed.add(id(candidate))
                message = f"this file cannot be unpacked: {exc}"
                report.error(candidate.row, candidate.item["key"], message)

    async with asyncio.TaskGroup() as group:
        for candidate in bringing:
            group.create_task(store(candidate))
    return [c for c in chunk if id(c) not in failed]


async def _store_pieces(
    org_id: uuid.UUID, dataset_id: uuid.UUID, chunk: list[Candidate], report: Report
) -> None:
    """Store the files inside chats and beside recordings, and put their addresses there."""
    limit = asyncio.Semaphore(_TOGETHER)
    begun: set[str] = set()  # several episodes of a robot can be in one video

    async def store(candidate: Candidate, piece: dict[str, Any], file: NewFile) -> None:
        key = _stored_key(org_id, dataset_id, file)
        piece["uri" if "uri" in piece else "url"] = UPLOADS + key
        if key in begun:
            return
        begun.add(key)
        async with limit:
            try:
                await asyncio.to_thread(_put, key, file)
            except _DAMAGED as exc:
                report.note(f"{candidate.item['key']}: {file.name} cannot be unpacked: {exc}")

    async with asyncio.TaskGroup() as group:
        for candidate in chunk:
            for piece, file in candidate.pieces:
                group.create_task(store(candidate, piece, file))


class _Seen:
    """The keys that came before in an import, as 8 bytes each: a table can have millions."""

    def __init__(self) -> None:
        self._sorted = np.empty(0, np.int64)

    def without_repeated(self, chunk: list[Candidate], report: Report) -> list[Candidate]:
        """Return the rows with new keys, and count or report the others."""
        hashes = np.array([hash(storable(c.item["key"])) for c in chunk], np.int64)
        new, first = np.unique(hashes, return_index=True)
        places = np.searchsorted(self._sorted, new)
        known = np.zeros(len(new), np.bool_)
        inside = places < len(self._sorted)
        known[inside] = self._sorted[places[inside]] == new[inside]
        self._sorted = np.insert(self._sorted, places[~known], new[~known])
        fresh = set(first[~known].tolist())
        for n, candidate in enumerate(chunk):
            if n not in fresh:
                report.twice(candidate)
        return [c for n, c in enumerate(chunk) if n in fresh]


def _items_of(chunk: list[Candidate], report: Report) -> list[tuple[int, ItemIn]]:
    """Return the rows that make valid items."""
    ready: list[tuple[int, ItemIn]] = []
    for candidate in chunk:
        key = candidate.item["key"]
        try:
            ready.append((candidate.row, ItemIn(**candidate.item | {"key": storable(key)})))
        except ValidationError as exc:
            first = exc.errors()[0]
            message = f"{'.'.join(map(str, first['loc']))}: {first['msg']}".lstrip(": ")
            report.error(candidate.row, key[:200], message.replace("Value error, ", ""))
    return ready


async def add_chunk(dataset_id: uuid.UUID, chunk: list[Candidate], report: Report) -> None:
    """Add candidates whose files are stored to a dataset."""
    ready = _items_of(chunk, report)
    if not ready:
        return
    async with session() as db:
        dataset = await db.get(Dataset, dataset_id)
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted during the import")
        added = await add_items(db, dataset, [item for _, item in ready])
        await db.commit()
    report.created += added.created
    report.updated += added.updated
    for problem in added.errors:
        report.error(ready[problem.row][0], problem.key, problem.message)


async def _describe(
    job: Running,
    dataset_id: uuid.UUID,
    about: Description,
    table: _Rows,
    fraction: Callable[[int], float],
) -> tuple[int, list[str]]:
    """Add what a table says about items to them.

    Returns:
        How many items it was about, and what to say about the rest of it.
    """
    described: set[uuid.UUID] = set()
    missing, example, count = 0, "", 0
    while chunk := await asyncio.to_thread(lambda: list(islice(table, _CHUNK_ROWS))):
        async with session() as db:
            changes, gone = await about.read(db, [row for _, row in chunk])
            await change_each(db, dataset_id, changes)
            await db.commit()
        described |= {change.id for change in changes}
        missing, example = missing + len(gone), example or next(iter(gone), "")
        count += len(chunk)
        await job.progress(fraction(count), f"{len(described):,} items described")
    notes = about.notes
    if missing:
        rows = "1 row is" if missing == 1 else f"{missing:,} rows are"
        notes.append(f"{rows} about something that is not in this dataset, such as {example}")
    return len(described), notes


async def _add_tables(
    job: Running, dataset_id: uuid.UUID, tables: list[_Table], report: Report
) -> None:
    """Add what the tables in a bucket or archive say to the items that they describe."""
    if sum(t.name not in _TABLES for t in tables) > _MOST_TABLES:
        for table in tables:
            if table.name not in _TABLES:
                report.skip(table.name)
        tables = [t for t in tables if t.name in _TABLES]
    if not tables:
        return
    async with session() as db:
        finder = Finder(await db.get_one(Dataset, dataset_id))
    for table in tables:
        where = table.folder + table.name
        await job.progress(1, f"Reading {where}")
        try:
            rows = await asyncio.to_thread(_rows_of, table)
            head = await asyncio.to_thread(rows.first, _FIRST)
            async with session() as db:
                about = await recognize(
                    db, finder, head, rows.columns_of(Report()), folder=table.folder
                )
        except BadFile as exc:
            report.note(f"{where}: {exc}")
            continue
        if about:
            _, notes = await _describe(job, dataset_id, about, rows, lambda _: 1)
            for note in notes:
                report.note(f"{where}: {note}")
        elif table.name in _TABLES:
            report.note(f"{where}: none of its columns names a file that was imported")
        else:
            report.skip(table.name)


def _rows_of(table: _Table) -> _Rows:
    """Open a table that lies beside files."""
    (file, name), report = plain_file(table.open(), table.name), Report()
    rows = read_table(format_of(file, name), file, report)
    return _Rows(rows, lambda report: Columns({}, report))


async def _open(
    web: httpx.AsyncClient,
    wanted: dict[str, Any],
    org_id: uuid.UUID,
    connection: StorageConnection | None,
    report: Report,
) -> _Source:
    if source := await _named_robots(web, wanted, org_id, report):
        return source
    if wanted["source"] == "huggingface":
        return await _huggingface(web, wanted, report)
    if wanted["source"] == "bucket":
        if connection is None:
            raise BadFile("The bucket of this dataset was disconnected")
        return await asyncio.to_thread(_bucket, wanted, connection, report)
    if wanted["source"] == "scans":
        return await asyncio.to_thread(_stored_parcels, wanted, org_id, report)
    return await asyncio.to_thread(_stored_file, wanted, org_id, connection, report)


async def _run(
    job: Running, dataset: Dataset, connection: StorageConnection | None, report: Report
) -> None:
    async with net.client(seconds=60, follow_redirects=True) as web:
        wanted = job.payload["import"]
        source = await _open(web, wanted, dataset.org_id, connection, report)
        if source.rows and dataset.item_count:
            about = await _description_in(dataset, source.rows, wanted)
            if about:
                report.updated, notes = await _describe(
                    job, dataset.id, about, source.rows, source.fraction
                )
                report.rows_are, report.notes = "descriptions", [*report.notes, *notes]
                return
        count, more, seen = 0, True, _Seen()
        tags = wanted["tags"] if wanted["source"] == "file" else []
        while more:
            chunk, more = await asyncio.to_thread(_take, source)
            count += len(chunk)
            for one in chunk if tags else ():
                one.item["tags"] = list(dict.fromkeys([*one.item.get("tags", []), *tags]))
            chunk = seen.without_repeated(chunk, report)
            chunk = await store_files(dataset.org_id, dataset.id, chunk, report)
            await add_chunk(dataset.id, chunk, report)
            done = report.created + report.updated
            await job.progress(source.fraction(count), f"{done:,} items imported")
        await _add_tables(job, dataset.id, source.tables, report)
        if source.together:
            source.together.say_where()
    # The items have files of their own, and what somebody uploaded may name patients.
    if wanted["source"] == "scans" or source.is_private:
        uris = [*filter(None, [wanted.get("uri")]), *wanted.get("uris", [])]
        await delete_files([u.removeprefix(UPLOADS) for u in uris if u.startswith(UPLOADS)])


def _explained(exc: Exception, connection: StorageConnection | None) -> Exception:
    """Return what to do about an error of a bucket, or the error itself when it may pass."""
    refused = isinstance(exc, PermissionDeniedError | UnauthenticatedError)
    lasting = refused or isinstance(exc, FileNotFoundError)
    # Listing has no errors of its own: every status is the same type.
    lasting = lasting or re.search(r"status code: (301|40[0134])", str(exc))
    if connection is None or not lasting:
        return ConnectionError(str(exc).partition("\n")[0])
    return Permanent(explain(exc, connection, READ if refused else LIST))


@handler("dataset.import")
async def import_items(job: Running) -> dict[str, Any]:
    """Run an import. The result is a rows.Report."""
    async with session() as db:
        dataset = await db.get(Dataset, uuid.UUID(job.payload["dataset_id"]))
        if dataset is None or dataset.deleted_at:
            raise Permanent("The dataset was deleted before the import began")
        connection = await connection_of(db, dataset)
    report = Report()
    try:
        await _run(job, dataset, connection, report)
    except (BadFile, net.Blocked) as exc:
        raise Permanent(str(exc)) from exc
    except Problem as exc:
        raise Permanent(str(exc.detail)) from exc
    except (StorageError, FileNotFoundError) as exc:
        if connection:
            await check_again(connection)  # the list of buckets says it when this one stopped
        raise _explained(exc, connection) from exc
    if report.first_row == "data" and job.payload["import"].get("first_row") is None:
        report.note("The first row does not name the columns, so it was taken as one of the rows")
    result = asdict(report)
    async with session() as db:
        counts = {k: result[k] for k in ("created", "updated", "failed")}
        about = {"job_id": str(job.id), "dataset_id": str(dataset.id), "name": dataset.name}
        await emit(db, "import.finished", about | counts, org_id=dataset.org_id)
        await db.commit()
    return result
