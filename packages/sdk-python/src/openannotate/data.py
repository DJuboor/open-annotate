"""Adding data: files go straight to storage, many at once; rows go to the server as a table."""

import base64
import datetime
import hashlib
import io
import json
import mimetypes
import os
import re
import tarfile
import tempfile
import warnings
import zipfile
from collections.abc import Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from itertools import chain, islice
from pathlib import Path
from typing import TYPE_CHECKING, Any

from openannotate.errors import JobFailed, OpenAnnotateError
from openannotate.progress import Progress

if TYPE_CHECKING:
    from openannotate.resources import Dataset, Job

_FILES_AT_ONCE = 200  # what an interruption can cost at most
_ROWS_AT_ONCE = 100_000
_BYTES_AT_ONCE = 200 * 1024 * 1024
_SCANS_AT_ONCE = 64 * 1024 * 1024
_TABLES = {".jsonl", ".ndjson", ".json", ".csv", ".tsv", ".parquet", ".zip"} | {
    ".xlsx",
    ".xls",
    ".xlsb",
    ".ods",
}
_COMPRESSED = (".gz", ".bz2", ".xz")
_FOLDERS = (".tar", ".tgz", ".tbz2", ".txz", *(f".tar{end}" for end in _COMPRESSED))
_MOST_TABLES = 20  # that say more about the files beside them
_POINTCLOUDS = {".pcd", ".ply", ".las", ".laz", ".bin"}
_SERIES = {".edf", ".bdf", ".hea"}
_SHEETS = {  # can be one recording
    ".csv", ".tsv", ".txt", ".parquet", ".jsonl", ".ndjson", ".xlsx", ".xls", ".xlsb", ".ods",
}  # fmt: skip
_MORE_MEDIA = {
    ".webp", ".avif", ".heic", ".jp2", ".j2k", ".psd", ".tga", ".flac", ".m4a", ".opus", ".ogg",
    ".oga", ".wma", ".amr", ".caf", ".mkv", ".m4v", ".ogv", ".wmv", ".flv", ".mxf", ".mts",
    ".m2ts", ".3gp", ".md", ".pdf", ".svs", ".ndpi", ".btf", ".tf8",
    ".docx", ".odt", ".html", ".htm", ".eml",
}  # fmt: skip
_ROBOTS = "meta/info.json"  # which every dataset of LeRobot has
# What is about the files beside it, as the server knows it.
_NOTE = re.compile(r"(read.?me|licen[cs]e|guidelines?|instructions?).*|.+\.md", re.IGNORECASE)
_MOST_NOTES = 3  # more texts than these are a collection
_TEXTS = {".txt", ".md", ".docx", ".odt", ".html", ".htm", ".eml"}
# Texts that nobody can label, but that their programs can save in another way.
_OLD_TEXTS = {".doc", ".docm", ".rtf", ".msg", ".ppt", ".pptx", ".odp", ".pages"}
# What tools write labels into, as the web app knows them.
_LABELS = (
    ".json", ".jsonl", ".ndjson", ".manifest", ".geojson", ".xml", ".txt", ".csv", ".tsv", ".yaml",
    ".yml", ".rttm", ".uem", ".ctm", ".textgrid", ".eaf", ".vtt", ".srt", ".names", ".md", ".ann",
    ".conf", ".nii", ".nii.gz", ".dcm", ".xlsx", ".xls", ".ods", "metadata.parquet",
)  # fmt: skip
# Columns that hold a file, and those that make a row a conversation, as the server knows them.
MEDIA_COLUMNS = ("image", "img", "picture", "photo", "audio", "speech", "video", "pdf")
PATH_COLUMNS = ("path", "file", "file_name", "filename", "file_path", "image_path", "audio_path")
_CHAT_COLUMNS = ("messages", "conversations", "prompt", "question", "responses", "chosen")


@dataclass
class Added:
    """What came of adding data.

    Attributes:
        created: New items.
        updated: Items that existed under the same key, and now have the new content. Rows of a
            table that repeat a text count here as well.
        described: Items that were there, and about which a table says more.
        skipped: Files that were there already, or that nobody can label.
        errors: What was not added, by key, and why. The first ones only when there are many.
        failed: How many were not added.
    """

    created: int = 0
    updated: int = 0
    described: int = 0
    skipped: int = 0
    failed: int = 0
    errors: dict[str, str] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)

    def fail(self, key: str, why: str) -> None:
        """Remember something that was not added."""
        self.failed += 1
        if len(self.errors) < 100:
            self.errors[key] = why

    def __str__(self) -> str:
        parts = [f"{self.created:,} added"]
        parts += [f"{n:,} {what}" for what, n in self._others() if n]
        return ", ".join(parts)

    def _others(self) -> Iterator[tuple[str, int]]:
        yield "updated", self.updated
        yield "described", self.described
        yield "skipped", self.skipped
        yield "failed", self.failed

    def warn(self) -> None:
        """Say what went wrong, so that it is not missed.

        Raises:
            OpenAnnotateError: If nothing at all was added.
        """
        first = next(iter(self.errors.items()), None)
        if first and not (self.created or self.updated or self.described or self.skipped):
            raise OpenAnnotateError(f"Nothing was added. {first[0]}: {first[1]}", code="not_added")
        if first:
            message = f"{self.failed:,} were not added. {first[0]}: {first[1]}"
            warnings.warn(message, stacklevel=4)
        for note in self.notes:
            warnings.warn(note, stacklevel=4)


@dataclass
class _File:
    key: str
    content: Path | bytes
    metadata: dict[str, Any] = field(default_factory=dict)
    modality: str | None = None
    beside: list[dict[str, Any]] = field(default_factory=list)  # the cameras of a recording

    @property
    def size(self) -> int:
        is_path = isinstance(self.content, Path)
        return self.content.stat().st_size if is_path else len(self.content)


def is_media(name: str | Path) -> bool:
    """Return whether a file is something that can be labeled, by its name."""
    suffix = Path(name).suffix.lower()
    if suffix in _MORE_MEDIA or suffix in _POINTCLOUDS or suffix in _SERIES:
        return True
    kind = (mimetypes.types_map.get(suffix) or "").partition("/")[0]
    return kind in ("image", "audio", "video") or suffix == ".txt"


def _is_table(name: str | Path) -> bool:
    """Return whether a file has many items in it, by its name. A table can be compressed."""
    path = Path(str(name).lower())
    return (Path(path.stem) if path.suffix in _COMPRESSED else path).suffix in _TABLES


def is_scan(path: Path) -> bool:
    """Return whether a file is NIfTI, or DICOM, which often has no ending."""
    if path.name.lower().endswith((".nii", ".nii.gz")):
        return True
    if is_media(path) or _is_table(path):
        return False
    with path.open("rb") as file:
        start = file.read(132)
    # Old files begin at once with the group 8, or 2, and a type of two letters.
    is_old = start[:1] in (b"\2", b"\x08") and start[1:2] == start[3:4] == b"\0"
    return start[128:] == b"DICM" or (is_old and start[4:6].isalpha())


def is_drive(path: Path) -> bool:
    """Return whether a file is a ZIP with laser scans, which is one item.

    One with the tables of nuScenes has many drives, and the server takes it apart.
    """
    if path.suffix.lower() != ".zip" or not zipfile.is_zipfile(path):
        return False
    with zipfile.ZipFile(path) as archive:
        names = [Path(n) for n in archive.namelist()]
    if any(n.name == "sample_data.json" for n in names):
        return False
    return any(n.suffix.lower() in _POINTCLOUDS for n in names)


def add(
    dataset: "Dataset",
    things: Any,
    *,
    columns: Mapping[str, str] | None,
    metadata: Mapping[str, Any] | None,
    modality: str | None,
    replace: bool,
    workers: int,
    progress: bool | None,
    limit: int | None = None,
) -> Added:
    """See Dataset.add."""
    from openannotate import lance_table  # which needs this module

    added = Added()
    about = dict(metadata or {})
    if (recordings := _with_cameras(things)) is not None:
        things = recordings
    if (table := lance_table.table_in(things)) is not None:
        found = lance_table.columns_of(table, columns or {})
        rows = lance_table.rows(table, found, added.notes)
        with Progress("Uploading", table.count_rows(), show=progress) as bar:
            named = found | {"id": "key"}
            _add_rows(dataset, rows, named, about, added, replace, workers, bar)
    elif isinstance(things, str | Path) and _is_here(things):
        path = Path(things)
        is_table = _is_table(path) and not is_drive(path)
        if (path / _ROBOTS).is_file():
            _add_robots(dataset, path, limit, added, workers, progress)
        elif path.is_file() and is_table and modality != "series":
            more = {"limit": limit} if limit else {}
            _import_file(dataset, path, dict(columns or {}), added, progress, **more)
        else:
            with tempfile.TemporaryDirectory() as place:
                if path.is_file() and path.name.lower().endswith(_FOLDERS):
                    path = _unpacked(path, Path(place))
                files, scans, tables = _files_of(path, about, added, modality)
                with Progress("Uploading", len(files) + len(scans), show=progress) as bar:
                    _upload(dataset, iter(files), added, replace, workers, bar)
                    _upload_scans(dataset, scans, about, added, bar)
                if files or scans:
                    _describe(dataset, path, tables, added)
                else:
                    _import_tables(dataset, path, tables, dict(columns or {}), added, progress)
    else:
        things_given, things = things, _rows_of(things)
        first = next(things, None)
        if first is None:
            return added
        rest = chain([first], things)
        total = len(things_given) if hasattr(things_given, "__len__") else None
        with Progress("Uploading", total, show=progress) as bar:
            named = dict(columns or {})
            _add_rows(dataset, rest, named, about, added, replace, workers, bar, modality)
    added.warn()
    return added


def _with_cameras(things: Any) -> list[dict[str, Any]] | None:
    """Return the rows of a JSON Lines file whose recordings have videos beside them.

    Their files lie where the table is, which can be anywhere on this computer.
    """
    if not isinstance(things, str | Path) or not str(things).lower().endswith(
        (".jsonl", ".ndjson")
    ):
        return None
    if not _is_here(things):
        return None
    with Path(things).open(encoding="utf-8") as lines:
        first = next((line for line in lines if line.strip()), "")
        if '"beside"' not in first:
            return None
        rows = [json.loads(line) for line in chain([first], lines) if line.strip()]
    here = Path(things).parent
    for row in rows:
        row["file"] = row.pop("file", None) or row.pop("url", None) or row.pop("uri", None)
        if "id" not in row:
            row.setdefault("key", row["file"])
        for place, name in ((row, "file"), *((one, "uri") for one in row.get("beside", ()))):
            if (here / str(place.get(name))).is_file():
                place[name] = str(here / place[name])
    return rows


def _is_here(name: str | Path, *, in_list: bool = False) -> bool:
    """Return whether this is a file or folder, and not a text or an address.

    Args:
        name: What somebody gave.
        in_list: It is one of many. A list of texts can hold N/A or 24/7, so there a slash in the
            middle does not make a path.

    Raises:
        FileNotFoundError: If it can only be meant as one, but there is none.
    """
    if isinstance(name, str) and ("\n" in name or "://" in name or len(name) > 1000):
        return False
    if Path(name).exists():
        return True
    words = str(name)
    is_path = words.endswith("/") or words.startswith(("/", "./", "../", "~/"))
    is_path |= "/" in words and not in_list
    is_path |= _is_table(name) or is_media(name) or words.lower().endswith(_FOLDERS)
    if isinstance(name, Path) or (is_path and not any(c.isspace() for c in words)):
        raise FileNotFoundError(f"There is no file or folder {name}")
    return False


def _rows_of(things: Any) -> Iterator[Any]:
    """Yield the rows of whatever people keep data in."""
    if isinstance(things, str | Path | Mapping):
        return iter([things])
    if hasattr(things, "to_dict") and hasattr(things, "columns"):  # pandas
        return (
            {k: v for k, v in row.items() if not (isinstance(v, float) and v != v)}
            for start in range(0, len(things), 1000)
            for row in things.iloc[start : start + 1000].to_dict("records")
        )
    if hasattr(things, "iter_rows"):  # polars
        return things.iter_rows(named=True)
    return iter(things)


# --- Files -------------------------------------------------------------------------------


def _unpacked(path: Path, place: Path) -> Path:
    """Unpack a TAR archive into a folder there, and return it.

    Its files are in the folder that all of them have in the archive, or else in one with its name,
    so that items are called as they are from a ZIP.
    """
    name = re.sub(r"\.(tar(\.\w+)?|t\w+)$", "", path.name, flags=re.IGNORECASE)
    folder = place / name
    try:
        with tarfile.open(path) as archive:
            parts = [Path(n).parts for n in archive.getnames()]
            has_folder = len({p[0] for p in parts if p}) == 1 and any(len(p) > 1 for p in parts)
            archive.extractall(folder if has_folder else folder / name, filter="data")
    except tarfile.TarError as exc:
        raise ValueError(f"{path} cannot be unpacked: {exc}") from exc
    return folder


def _files_of(
    path: Path, about: dict[str, Any], added: Added, modality: str | None
) -> tuple[list[_File], list[_File], list[Path]]:
    """Return a file, or those of a folder and all folders in it, medical images, and tables.

    Their paths become the keys. Of medical images all files of a series become one item, which the
    server names after the folder.
    """
    if path.is_file():
        one = [_file(path.name, path, about, modality)]
        return ([], one, []) if is_scan(path) else (one, [], [])
    has_labels = _has_labels(path)
    if has_labels:
        added.notes.append(
            f"The text files in {path} are labels of the pictures beside them, and were left out. "
            "Bring them into a project with import_labels, for example with format='yolo'"
        )
    files, scans, tables, old = [], [], [], set()
    for folder, folders, names in os.walk(path):
        folders[:] = sorted(f for f in folders if not f.startswith("."))
        for name in sorted(names):
            if name.startswith("."):
                continue
            file = Path(folder) / name
            is_sheet = modality == "series" and file.suffix.lower() in _SHEETS
            if has_labels and file.suffix.lower() == ".txt":
                added.skipped += 1
            elif is_sheet or is_media(name) or is_drive(file):
                files.append(_file(file.relative_to(path).as_posix(), file, about, modality))
            elif _is_table(file) and ".json" not in file.suffixes:
                tables.append(file)
            elif is_scan(file):
                # A scan is named after its folder, also when that is the one somebody gave.
                above = path.parent if file.parent == path else path
                scans.append(_File(file.relative_to(above).as_posix(), file))
            else:
                added.skipped += 1
                old |= {file.suffix.lower()} & _OLD_TEXTS
    if old:
        added.notes.append(
            f"Files with the ending {', '.join(sorted(old))} were left out. Save them as .docx or "
            "PDF to label them"
        )
    return _without_notes(files, bool(scans or tables), added), scans, tables


def _without_notes(files: list[_File], has_others: bool, added: Added) -> list[_File]:
    """Leave out a README and the like beside other files, as the server does in an archive."""
    notes, others = [], []
    for file in files:
        (notes if _NOTE.fullmatch(Path(file.key).name) else others).append(file)
    if not 0 < len(notes) <= _MOST_NOTES:
        return files
    has_others |= any(Path(file.key).suffix.lower() not in _TEXTS for file in others)
    if not has_others:  # beside texts it is one of them, unless folders below it hold the others
        below = [Path(file.key).parent.parents for file in others]
        if not others or any(Path(n.key).parent not in folders for n in notes for folders in below):
            return files
    added.skipped += len(notes)
    named = ", ".join(file.key for file in notes)
    added.notes.append(f"Left out {named}, which is about the other files")
    return others


def _describe(dataset: "Dataset", folder: Path, tables: list[Path], added: Added) -> None:
    """Let tables say more about the files beside them, which are items by now."""
    for n, table in enumerate(tables):
        why = "There are other files beside it"
        if n < _MOST_TABLES and table.suffix.lower() != ".zip":
            try:
                _import_file(dataset, table, {}, added, False, rows_are="descriptions")
                continue
            except JobFailed as exc:
                why = str(exc)
        added.skipped += 1
        name = table.relative_to(folder)
        added.notes.append(f"Left out {name}. {why}. Add it by itself if it holds items of its own")


def _import_tables(
    dataset: "Dataset",
    folder: Path,
    tables: list[Path],
    columns: dict[str, str],
    added: Added,
    progress: bool | None,
) -> None:
    """Import a folder of nothing but tables and archives. Tables are read as if they were one."""
    archives = [table for table in tables if table.suffix.lower() == ".zip"]
    for archive in archives:
        _import_file(dataset, archive, columns, added, progress)
    tables = [table for table in tables if table not in archives]
    if archives:
        _describe(dataset, folder, tables, added)
    elif len(tables) == 1:
        _import_file(dataset, tables[0], columns, added, progress)
    elif tables:
        with tempfile.TemporaryDirectory() as place:
            packed = Path(place) / f"{folder.absolute().name}.zip"
            with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED, compresslevel=1) as archive:
                for table in tables:
                    archive.write(table, table.relative_to(folder))
            _import_file(dataset, packed, columns, added, progress)


def _has_labels(folder: Path) -> bool:
    """Return whether text files belong to pictures of the same name, as those of YOLO do."""
    pictures = {
        file.relative_to(folder).with_suffix("").as_posix()
        for file in folder.rglob("*")
        if (mimetypes.types_map.get(file.suffix.lower()) or "").startswith("image/")
    }
    # The labels of images/train/1.jpg are beside it, or in labels/train/1.txt.
    names = (f.relative_to(folder).with_suffix("").as_posix() for f in folder.rglob("*.txt"))
    return any({n, f"/{n}".replace("/labels/", "/images/")[1:]} & pictures for n in names)


def pack_labels(folder: Path, into: Path) -> Path:
    """Put the label files of a folder into one archive, without the pictures they are about.

    Without any, the names of the files are enough when there is a folder for each class.

    Raises:
        FileNotFoundError: If there are neither.
    """
    everything = [f for f in sorted(folder.rglob("*")) if f.is_file()]
    files = [f for f in everything if f.name.lower().endswith(_LABELS)]
    if all(_NOTE.fullmatch(f.name) for f in files):
        names = [f.relative_to(folder).as_posix() for f in everything if f not in files]
        if not any("/" in name for name in names):
            raise FileNotFoundError(f"There are no files with labels in {folder}")
        listed = into / "files.txt"
        listed.write_text("\n".join(names), "utf-8")
        return listed
    packed = into / "labels.zip"
    with zipfile.ZipFile(packed, "w", zipfile.ZIP_DEFLATED) as archive:
        for file in files:
            archive.write(file, file.relative_to(folder))
    return packed


def _upload_scans(
    dataset: "Dataset", files: list[_File], about: dict[str, Any], added: Added, bar: Progress
) -> None:
    """Send the files of medical images together, and let the server find out what is one scan."""
    uris, rest = [], iter(files)
    file = next(rest, None)
    while file:
        with tempfile.TemporaryFile() as parcel:
            gnu = tarfile.GNU_FORMAT
            with tarfile.open(fileobj=parcel, mode="w", format=gnu, dereference=True) as archive:
                while file and (parcel.tell() < _SCANS_AT_ONCE):
                    archive.add(file.content, file.key, recursive=False)
                    bar.add()
                    file = next(rest, None)
            parcel.seek(0)
            where = f"/datasets/{dataset.id}/scans"
            uris.append(dataset.connection.send(where, parcel, name="scans.tar")["uri"])
    if uris:
        _take(added, dataset.start_import({"source": "scans", "uris": uris, "metadata": about}))


def _file(key: str, path: Path, about: dict[str, Any], modality: str | None) -> _File:
    """Return a file to add. A PhysioNet record goes up as one, its header with its signals."""
    content: Path | bytes = path
    if path.suffix.lower() == ".hea":
        lines = [n for n in path.read_text("latin-1").splitlines() if n and n[0] != "#"]
        signals = {path.parent / line.split()[0] for line in lines[1:]}
        packed = io.BytesIO()
        with zipfile.ZipFile(packed, "w") as archive:
            for part in (path, *sorted(p for p in signals if p.is_file())):
                archive.write(part, part.name)
        content = packed.getvalue()
    is_sheet = path.suffix.lower() in _SHEETS
    return _File(key, content, dict(about), modality if modality != "series" or is_sheet else None)


def _add_robots(
    dataset: "Dataset",
    folder: Path,
    limit: int | None,
    added: Added,
    workers: int,
    progress: bool | None,
) -> None:
    """Send the files of a dataset of LeRobot, and let the server make items of its episodes."""
    about = json.loads((folder / _ROBOTS).read_text("utf-8"))
    files = {
        path.relative_to(folder).as_posix(): path
        for part in ("meta", "data", "videos")
        for path in sorted((folder / part).rglob("*"))
        if path.is_file() and not path.name.startswith(".")
    }
    if limit and str(about.get("codebase_version")).startswith("v2"):  # a file for each episode
        numbers = ((re.search(r"episode_(\d+)\.\w+$", name), name) for name in list(files))
        for number, name in numbers:
            if number and int(number[1]) >= limit:
                del files[name]
    uris: dict[str, str] = {}
    with (
        ThreadPoolExecutor(workers) as pool,
        Progress("Uploading", len(files), show=progress) as bar,
    ):
        names = iter(files)
        while some := list(islice(names, _FILES_AT_ONCE)):
            wanted = [{"name": name, "size": files[name].stat().st_size} for name in some]
            where = f"/datasets/{dataset.id}/uploads"
            targets = dataset.connection.call("POST", where, {"files": wanted}, again=True)

            def send(target: dict[str, Any]) -> None:
                name = target["name"]
                dataset.connection.put_file(target["url"], files[name], target["headers"])
                bar.add()

            list(pool.map(send, targets))
            uris |= {target["name"]: target["uri"] for target in targets}
    body = {"source": "lerobot", "name": folder.resolve().name, "files": uris, "limit": limit}
    _take(added, dataset.start_import(body), progress)


def _key_of(path: Path) -> str:
    """Return the path from here, or the whole path when the file is somewhere else."""
    full = path.absolute()
    here = Path.cwd()
    inside = full.relative_to(here) if full.is_relative_to(here) else full.relative_to(full.anchor)
    return Path(os.path.normpath(inside)).as_posix()


def _upload(
    dataset: "Dataset",
    files: Iterator[_File],
    added: Added,
    replace: bool,
    workers: int,
    bar: Progress,
) -> None:
    """Send files to storage and add them, a few hundred at a time.

    What was added stays when this is interrupted, and is left out the next time.
    """
    with ThreadPoolExecutor(workers) as pool:
        while batch := list(islice(files, _FILES_AT_ONCE)):
            by_key: dict[str, _File] = {}
            for file in batch:
                if file.key in by_key:
                    added.fail(file.key, "two files have this key")
                else:
                    by_key[file.key] = file
            path = f"/datasets/{dataset.id}/uploads"
            wanted = [{"name": k, "size": f.size} for k, f in by_key.items()]
            body = {"files": wanted, "only_new": not replace}
            targets = dataset.connection.call("POST", path, body, again=True)
            added.skipped += len(by_key) - len(targets)
            bar.add(len(by_key) - len(targets))

            def send(target: dict[str, Any], by_key: dict[str, _File] = by_key) -> Any:
                try:
                    content = by_key[target["name"]].content
                    dataset.connection.put_file(target["url"], content, target["headers"])
                except (OpenAnnotateError, OSError) as exc:
                    return exc
                bar.add()
                return None

            rows, problems = [], []
            for target, problem in zip(targets, pool.map(send, targets), strict=True):
                key = target["name"]
                if problem:
                    problems.append(problem)
                    added.fail(key, str(problem))
                else:
                    file = by_key[key]
                    row = {"key": key, "uri": target["uri"], "metadata": file.metadata}
                    row |= {"modality": file.modality} if file.modality else {}
                    rows.append(row | ({"beside": file.beside} if file.beside else {}))
            if rows:
                _add_items(dataset, rows, added)
            elif problems and not added.created:
                raise problems[0]  # storage takes nothing, so the rest would fail as well


def _add_items(dataset: "Dataset", rows: list[dict[str, Any]], added: Added) -> None:
    path = f"/datasets/{dataset.id}/items"
    result = dataset.connection.call("POST", path, {"items": rows}, again=True)
    added.created += result["created"]
    added.updated += result["updated"]
    for error in result["errors"]:
        added.fail(error["key"] or f"row {error['row']}", error["message"])


# --- Rows --------------------------------------------------------------------------------


def _add_rows(
    dataset: "Dataset",
    rows: Iterator[Any],
    columns: dict[str, str],
    about: dict[str, Any],
    added: Added,
    replace: bool,
    workers: int,
    bar: Progress,
    modality: str | None = None,
) -> None:
    """Upload the rows that are files, and let the server import all the others as a table."""
    held: list[_File] = []
    held_bytes = 0
    sent: dict[Path, str] = {}  # videos, which several recordings can share
    with tempfile.TemporaryDirectory() as folder:
        table = Path(folder) / "rows.jsonl"
        while True:
            count = 0
            with table.open("w", encoding="utf-8") as lines:
                for given in rows:
                    row = dict(given) if isinstance(given, Mapping) else given
                    beside = _send_beside(dataset, row, sent)
                    file = _file_in(
                        {k: v for k, v in row.items() if k != "beside"} if beside else row, columns
                    )
                    if file:
                        if isinstance(file.content, Path):
                            kind = "series" if beside else modality
                            file = _file(file.key, file.content, file.metadata, kind)
                        file.beside = beside
                        file.metadata |= about
                        held.append(file)
                        held_bytes += len(file.content) if isinstance(file.content, bytes) else 0
                    else:
                        row = {"text": row} if isinstance(row, str) else row
                        row = {"url": row["text"]} if _is_address(row) else row
                        row = {"messages": row} if isinstance(row, list) else row
                        lines.write(json.dumps(dict(row) | about, default=plain) + "\n")
                        count += 1
                    if len(held) == _FILES_AT_ONCE or held_bytes > _BYTES_AT_ONCE:
                        _upload(dataset, iter(held), added, replace, workers, bar)
                        held, held_bytes = [], 0
                    if count == _ROWS_AT_ONCE or lines.tell() > _BYTES_AT_ONCE:
                        break
                else:
                    rows = iter(())
            if count:
                _import_file(dataset, table, columns, added, False)
                bar.add(count)
            elif held:
                _upload(dataset, iter(held), added, replace, workers, bar)
                held = []
            else:
                return


def _send_beside(dataset: "Dataset", row: Any, sent: dict[Path, str]) -> list[dict[str, Any]]:
    """Send the videos on this computer that lie beside a recording, and put their uris in its row.

    Returns:
        What lies beside it, or nothing for rows of another kind.
    """
    given = row.get("beside") if isinstance(row, dict) else None
    if not isinstance(given, list) or not all(isinstance(g, dict) and "uri" in g for g in given):
        return []
    row["beside"] = [dict(one) for one in given]
    for one in row["beside"]:
        path = _content(one["uri"], must_exist=True)
        if isinstance(path, Path):
            sent[path] = one["uri"] = sent.get(path) or upload_one(dataset, path)
    return row["beside"]


def _is_address(row: Any) -> bool:
    text = row.get("text") if isinstance(row, dict) and len(row) == 1 else None
    return isinstance(text, str) and "://" in text[:20] and not any(c.isspace() for c in text)


def _file_in(row: Any, columns: dict[str, str]) -> _File | None:
    """Return the file on this computer that a row stands for, if there is one."""
    if isinstance(row, str | Path):
        return _File(_key_of(Path(row)), Path(row)) if _is_here(row, in_list=True) else None
    if not isinstance(row, Mapping):
        return None
    chosen = [columns[c] for c in ("image", "audio", "video", "document", "url") if c in columns]
    is_chat = "messages" in columns or "prompt" in columns
    is_chat |= not chosen and any(c in row for c in _CHAT_COLUMNS)
    for column in (*chosen, *MEDIA_COLUMNS, *PATH_COLUMNS):
        value = row.get(column)
        content = _content(value, must_exist=column not in PATH_COLUMNS or "text" not in row)
        if content is None:
            continue
        if is_chat:  # shown in the first question
            data = content.read_bytes() if isinstance(content, Path) else content
            kind = mimetypes.guess_type(str(value))[0] or "image/png"
            row[column] = f"data:{kind};base64,{base64.b64encode(data).decode()}"
            return None
        used = (column, "id", "key", "metadata")
        left = {k: v for k, v in row.items() if k not in used and not isinstance(v, bytes)}
        nested = row.get("metadata")
        suffix = content.suffix if isinstance(content, Path) else _suffix_of(content)
        key = row.get("key", row.get("id"))
        if key is not None:
            named = is_media(str(key)) or str(key).endswith(suffix)
            key = str(key) if named else f"{key}{suffix}"  # it says what the file is
        elif isinstance(content, Path):
            key = _key_of(content)
        else:
            key = hashlib.sha256(content).hexdigest()[:32] + suffix
        metadata = left | (nested if isinstance(nested, dict) else {})
        return _File(key, content, json.loads(json.dumps(metadata, default=plain)))
    return None


def _content(value: Any, *, must_exist: bool) -> Path | bytes | None:
    """Return the file that a cell holds or names. None for addresses and everything else."""
    if isinstance(value, bytes):
        return value
    if hasattr(value, "save") and hasattr(value, "getbands"):  # a picture of Pillow
        out = io.BytesIO()
        value.save(out, "PNG")
        return out.getvalue()
    if isinstance(value, dict) and isinstance(value.get("bytes"), bytes):  # Hugging Face
        return value["bytes"]
    if isinstance(value, Path) or (
        isinstance(value, str) and value and "://" not in value and not value.startswith("data:")
    ):
        path = Path(value)
        if path.is_file():
            return path
        if must_exist:
            raise FileNotFoundError(f"There is no file {value}")
    return None


def _suffix_of(content: bytes) -> str:
    """Return the usual ending of files that begin like this one."""
    known = {
        b"\xff\xd8": ".jpg",
        b"RIFF": ".wav",
        b"GIF8": ".gif",
        b"%PDF": ".pdf",
        b"fLaC": ".flac",
        b"OggS": ".ogg",
        b"ID3": ".mp3",
        b"\xff\xfb": ".mp3",
        b"\x1aE\xdf\xa3": ".webm",
    }
    if content[8:12] == b"WEBP":
        return ".webp"
    if content[4:8] == b"ftyp":
        return {b"avif": ".avif", b"M4A ": ".m4a"}.get(content[8:12], ".mp4")
    return next((s for start, s in known.items() if content.startswith(start)), ".png")


def plain(value: Any) -> Any:
    """Turn what JSON does not know into something it does."""
    if hasattr(value, "tolist"):  # numpy
        return value.tolist()
    if isinstance(value, datetime.date | datetime.datetime):
        return value.isoformat()
    if isinstance(value, set | tuple):
        return list(value)
    return str(value)


def _import_file(
    dataset: "Dataset",
    path: Path,
    columns: dict[str, str],
    added: Added,
    progress: bool | None,
    **more: Any,
) -> None:
    """Let the server read a table or an archive of files."""
    uri = upload_one(dataset, path)
    body = {"source": "file", "uri": uri, "columns": columns} | more
    _take(added, dataset.start_import(body), progress)


def _take(added: Added, job: "Job", progress: bool | None = False) -> None:
    """Wait for an import, and add up what it did."""
    result = job.wait(progress=progress).result or {}
    added.created += result["created"]
    if result.get("rows_are") == "descriptions":
        added.described += result["updated"]
    else:
        added.updated += result["updated"] + result["repeated"]
    added.failed += result["failed"]
    added.notes += [n for n in result["notes"] if n not in added.notes]
    added.skipped += sum(result["skipped"].values())
    for error in result["errors"]:
        added.errors[error["key"] or f"row {error['row']}"] = error["message"]


def upload_one(dataset: "Dataset", path: Path) -> str:
    """Send one file to storage and return where it is, for an import to read."""
    files = [{"name": path.name, "size": path.stat().st_size}]
    where = f"/datasets/{dataset.id}/uploads"
    [target] = dataset.connection.call("POST", where, {"files": files}, again=True)
    dataset.connection.put_file(target["url"], path, target["headers"])
    return target["uri"]
