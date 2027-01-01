"""Scans on their way in: from folders full of DICOM and NIfTI files to one item for each scan.

A hospital gives people thousands of files that say who the patient is. They come here many at a
time, as a TAR that the browser makes of a folder, or in the ZIP that somebody has. receive() takes
the patient out of each file before anything is stored, and keeps the rest as a parcel: a ZIP with
the cleaned files, and index.json, which says what is in them. Once all parcels of a folder are
there, the import "scans" sorts out which files are one scan, and makes a file of each:

    a series of DICOM files   a ZIP with the files in the order of the slices
    one DICOM file            that file
    a NIfTI file              that file

Files in a connected bucket are not changed and not copied. The beginning of each is read to find
the scans, and a scan of several files is a list of their addresses.
"""

import hashlib
import io
import json
import re
import shutil
import tarfile
import tempfile
import zipfile
from collections import Counter
from collections.abc import Callable, Iterable, Iterator, Sequence
from dataclasses import dataclass, field, replace
from functools import partial
from pathlib import Path, PurePosixPath
from typing import IO, BinaryIO

from pydantic import TypeAdapter
from pydicom.dataset import Dataset

from openannotate_server.items import media_type_of, modality_of
from openannotate_server.labels import Modality
from openannotate_server.media import dicom, nifti
from openannotate_server.media.files import Unreadable
from openannotate_server.rows import BadFile, Candidate, NewFile, Report, check_archive

INDEX = "index.json"
DICOM, NIFTI, ZIP = "application/dicom", "application/x-nifti", "application/zip"
_START = 1024  # bytes that tell what a file is
# Folders and names that people give to label maps, which lie next to the scans they are about.
_LABELS = re.compile(
    r"(^|/)(labels?|labels?t[rs]|masks?|seg|segs|segmentations?|ground.?truth)/"
    r"|[_.-](labels?|masks?|seg|segs|segmentations?|gt)\.nii(\.gz)?$",
    re.IGNORECASE,
)
_NO_NAME = {"DICOMDIR", "LICENSE", "README", "VERSION"}


@dataclass(frozen=True)
class Entry:
    """A file that shows something, in a parcel or in a bucket."""

    path: str  # as people see it, without the patient
    at: str  # its name in the parcel, or its path in the bucket
    pictures: tuple[dicom.Picture, ...] = ()  # none for NIfTI
    label: str = ""  # what people call the series
    kind: str = ""  # the modality in the terms of DICOM
    may_show_names: bool = False  # written into the picture, where no program takes them out


@dataclass
class Index:
    """What is in a parcel."""

    entries: list[Entry] = field(default_factory=list)
    left_out: dict[str, int] = field(default_factory=dict)  # DICOM without a picture, by kind
    skipped: dict[str, int] = field(default_factory=dict)  # other files, by ending
    damaged: list[str] = field(default_factory=list)  # what is wrong with each of these

    def merge(self, other: "Index") -> None:
        """Add what is in another parcel."""
        self.entries += other.entries
        self.damaged += other.damaged
        self.left_out = dict(Counter(self.left_out) + Counter(other.left_out))
        self.skipped = dict(Counter(self.skipped) + Counter(other.skipped))


_INDEX = TypeAdapter(Index)


def is_scan(name: str) -> bool:
    """Return whether a file may be a scan, by its name. Those of DICOM often have no ending."""
    if modality_of(media_type_of(name)) == Modality.VOLUME:
        return True
    base = PurePosixPath(name).name
    ending = PurePosixPath(base).suffix[1:]
    return (not ending or ending.isdigit()) and not base.startswith(".") and base not in _NO_NAME


# --- Receiving ---------------------------------------------------------------------------


def receive(sent: IO[bytes], name: str, parcel: Path) -> Index:
    """Take the patient out of some files, and keep them as a parcel.

    Args:
        sent: A TAR, a ZIP, or one file.
        name: What it is called. That of a ZIP becomes the folder of what is in it.
        parcel: Where to put the parcel.

    Raises:
        BadFile: If nothing in it is a scan.
    """
    index = Index()
    with zipfile.ZipFile(parcel, "w") as packed:
        for path, file in _files_in(sent, name):
            _take(path, file, packed, index)
        packed.writestr(INDEX, _INDEX.dump_json(index))
    if not index.entries:
        said = " ".join(dicom.left_out(Counter(index.left_out)))
        damaged = index.damaged[0] if index.damaged else ""
        raise BadFile(damaged or said or "There is no DICOM or NIfTI file in this")
    return index


def _files_in(sent: IO[bytes], name: str) -> Iterator[tuple[str, IO[bytes]]]:
    start = sent.read(_START)
    sent.seek(0)
    if start[:4] == b"PK\x03\x04":
        folder = PurePosixPath(name).stem
        with zipfile.ZipFile(sent) as archive:
            members = [m for m in archive.infolist() if not m.is_dir()]
            check_archive(members, sent.seek(0, io.SEEK_END))
            for member in members:
                path = member.filename.replace("\\", "/")
                if path.startswith("__MACOSX/") or PurePosixPath(path).name.startswith("."):
                    continue
                with archive.open(member) as file:
                    yield path if path.startswith(f"{folder}/") else f"{folder}/{path}", file
    elif start[257:262] == b"ustar":
        with tarfile.open(fileobj=sent, mode="r:") as archive:
            for member in archive:
                if member.isfile() and (file := archive.extractfile(member)):
                    yield member.name, file
    else:
        yield name, sent


def _take(path: str, file: IO[bytes], packed: zipfile.ZipFile, index: Index) -> None:
    """Clean one file and add it to a parcel, or note why it is left out."""
    start = file.read(_START)
    at = f"{len(index.entries):05}"
    try:
        if dicom.is_dicom(start):
            with dicom.errors_without_values():
                ds = dicom.read(start + file.read())
                if not dicom.has_pictures(ds):
                    index.left_out[_kind(ds)] = index.left_out.get(_kind(ds), 0) + 1
                    return
                ds, who = dicom.clean(ds)
                packed.writestr(at, dicom.bytes_of(ds))
                index.entries.append(entry_of(ds, who, path, at))
        elif nifti.is_nifti(start):
            with tempfile.TemporaryDirectory(prefix="oa-scan-") as folder:
                source, target = Path(folder) / "in", Path(folder) / "out"
                with source.open("wb") as copy:
                    copy.write(start)
                    shutil.copyfileobj(file, copy, 1 << 20)
                packed.write(target if clean_nifti(source, target) else source, at)
            index.entries.append(Entry(path, at))
        else:
            ending = PurePosixPath(path).suffix[1:].lower() or "no extension"
            index.skipped[ending] = index.skipped.get(ending, 0) + 1
    except Unreadable as exc:
        index.damaged.append(str(exc))


def clean_nifti(source: Path, target: Path) -> bool:
    """Write a NIfTI file without the texts in its header, if it has any."""
    with nifti.open_file(source) as file:
        if not nifti.says_more(file.read(_START)):
            return False
    nifti.clean(source, target)
    return True


def entry_of(ds: Dataset, who: dicom.Identity, path: str, at: str) -> Entry:
    """Return what the import has to know about a file."""
    number = str(ds.get("SeriesNumber") or "")
    name = who.without(str(ds.get("SeriesDescription") or "")) or dicom.kind_of(ds)
    label = re.sub(r"[/\\\s]+", " ", f"{number} {name}").strip()
    return Entry(
        path=who.path(path),
        at=at,
        pictures=tuple(dicom.pictures_in(ds, 0)),
        label=label,
        kind=str(ds.get("Modality") or ""),
        may_show_names=dicom.may_show_names(ds),
    )


def look(path: str, at: str, start_of: Callable[[int], bytes], size: int) -> Index:
    """Return what a file in a bucket is, from its beginning.

    Args:
        path: As people see it.
        at: Where it is.
        start_of: Returns the first bytes of the file.
        size: How many it has.
    """
    start = start_of(_START)
    if nifti.is_nifti(start):
        return Index([Entry(path, at)])
    if not dicom.is_dicom(start):
        return Index(skipped={PurePosixPath(path).suffix[1:].lower() or "no extension": 1})
    try:
        with dicom.errors_without_values():
            ds = dicom.head(start_of, size)
            if not dicom.has_pictures(ds):
                return Index(left_out={_kind(ds): 1})
            return Index([entry_of(ds, dicom.identity_of(ds), path, at)])
    except Unreadable as exc:
        return Index(damaged=[str(exc)])


def _kind(ds: Dataset) -> str:
    """Return what a file without a picture is."""
    kind = str(ds.get("Modality") or "")
    return kind if re.fullmatch(r"[A-Z]{2,12}", kind) else "DICOMDIR"


def index_of(parcel: zipfile.ZipFile) -> Index:
    """Return what is in a parcel."""
    return _INDEX.validate_json(parcel.read(INDEX))


# --- One item for each scan --------------------------------------------------------------


@dataclass
class Found:
    """Files that are one item."""

    key: str
    entries: list[Entry]  # in the order of the slices


def sort_out(index: Index, report: Report) -> Iterator[Found]:
    """Say which files are one scan and what it is called, and tell what is left out."""
    for ending, n in index.skipped.items():
        report.skipped[ending] = report.skipped.get(ending, 0) + n
    for message in index.damaged:
        report.error(0, None, message)
    for sentence in dicom.left_out(Counter(index.left_out)):
        report.note(sentence)
    if n := sum(e.may_show_names for e in index.entries):
        of = "1 file says" if n == 1 else f"{n:,} files say"
        report.note(
            f"Look for names in the picture: {of} nothing about it, and they are of a kind that "
            "often has the name of the patient written into it"
        )
    yield from _nifti_files([e for e in index.entries if not e.pictures], report)
    yield from _series([e for e in index.entries if e.pictures], report)


def _nifti_files(entries: list[Entry], report: Report) -> Iterator[Found]:
    """Yield NIfTI files, without the label maps among them."""
    maps = [e for e in entries if _LABELS.search(e.path)]
    if len(maps) < len(entries):
        if maps:
            them = "1 file" if len(maps) == 1 else f"{len(maps):,} files"
            report.note(f"{them} with labels were left out. Import them as labels of a project")
        entries = [e for e in entries if not _LABELS.search(e.path)]
    for entry in entries:
        yield Found(entry.path, [entry])


def _series(entries: list[Entry], report: Report) -> Iterator[Found]:
    pictures = [replace(p, file=n) for n, e in enumerate(entries) for p in e.pictures]
    kinds = {p.series: e.kind for e in entries for p in e.pictures[:1]}
    named = []
    for scan in dicom.sort_out(pictures, kinds):
        files = [entries[n] for n in dict.fromkeys(p.file for p in scan.pictures)]
        folder = _folder_of([e.path for e in files])
        label = files[0].label + (f" ({scan.part})" if scan.part else "")
        named.append((folder, label, files, scan.notes))
    in_folder = Counter(folder for folder, _, files, _ in named if len(files) > 1)
    seen: Counter[str] = Counter()
    for folder, label, files, notes in named:
        if len(files) == 1 and not (folder and in_folder[folder]):
            key = files[0].path
        elif folder and in_folder[folder] == 1 and len(files) > 1:
            key = folder
        else:
            key = f"{folder}/{label}".lstrip("/")
        seen[key] += 1
        key = key if seen[key] == 1 else f"{key} #{seen[key]}"
        for note in notes:
            report.note(f"{key}: {note}")
        yield Found(key, files)


def _folder_of(paths: Sequence[str]) -> str:
    """Return the deepest folder that has all of some files."""
    parts = [p.split("/")[:-1] for p in paths]
    common = []
    for level in zip(*parts, strict=False):
        if len(set(level)) > 1:
            break
        common.append(level[0])
    return "/".join(common)


def candidates(
    index: Index,
    open_: Callable[[Entry], bytes | IO[bytes]],
    about: Callable[[Entry], tuple[str, int]],
    report: Report,
) -> list[Candidate]:
    """Return an item for each scan in some parcels.

    Args:
        index: What is in the parcels.
        open_: Returns the content of a file in them.
        about: Returns its checksum and its size.
        report: Where to tell what is left out.
    """
    rows = []
    for row, found in enumerate(sort_out(index, report), 1):
        known = [about(e) for e in found.entries]
        digest = hashlib.sha256("\n".join(d for d, _ in known).encode()).hexdigest()
        first = found.entries[0]
        media_type, ending = DICOM, ".dcm"
        read = partial(open_, first)
        if len(found.entries) > 1:
            media_type, ending = ZIP, ".zip"
            read = partial(_together, found.entries, open_)
        elif not first.pictures:
            media_type = NIFTI
            ending = ".nii.gz" if first.path.lower().endswith(".gz") else ".nii"
        base = PurePosixPath(found.key).name
        name = base if base.lower().endswith(ending) else base + ending
        item = {"key": found.key, "modality": Modality.VOLUME, "media_type": media_type}
        rows.append(Candidate(row, item, NewFile(name, digest, sum(n for _, n in known), read)))
    return rows


def _together(entries: list[Entry], open_: Callable[[Entry], bytes | IO[bytes]]) -> BinaryIO:
    """Return a ZIP of the files of a scan. Pixels hardly get smaller, so nothing is packed."""
    file = tempfile.TemporaryFile()  # noqa: SIM115  # closed when nobody needs it any more
    with zipfile.ZipFile(file, "w") as archive:
        for n, entry in enumerate(entries, 1):
            data = open_(entry)
            archive.writestr(
                zipfile.ZipInfo(f"{n:04}.dcm"), data if isinstance(data, bytes) else data.read()
            )
    file.seek(0)
    return file  # type: ignore[return-value]


# --- Files that came another way ---------------------------------------------------------


def cleaned(path: Path, folder: Path) -> Path | None:
    """Return a copy of an uploaded scan without the patient, or None when it says nothing.

    Raises:
        Unreadable: If it is no scan.
    """
    with dicom.errors_without_values():
        return _cleaned(path, folder)


def _cleaned(path: Path, folder: Path) -> Path | None:
    with path.open("rb") as file:
        start = file.read(_START)
    target = folder / f"cleaned{'.nii.gz' if start[:2] == b'\x1f\x8b' else '.nii'}"
    if nifti.is_nifti(start):
        return target if clean_nifti(path, target) else None
    if start[:4] != b"PK\x03\x04":
        ds = dicom.read(path.read_bytes())
        if dicom.is_clean(ds):
            return None
        target = folder / "cleaned.dcm"
        target.write_bytes(dicom.bytes_of(dicom.clean(ds)[0]))
        return target
    try:
        with zipfile.ZipFile(path) as archive:
            members = [m for m in archive.infolist() if not m.is_dir()]
            check_archive(members, path.stat().st_size)
            files = [n for n in members if dicom.is_dicom(_start(archive, n))]
            if all(dicom.is_clean(dicom.read(archive.read(n), pixels=False)) for n in files):
                return None
            target = folder / "cleaned.zip"
            with zipfile.ZipFile(target, "w") as packed:
                for n, member in enumerate(files, 1):
                    ds = dicom.read(archive.read(member))
                    packed.writestr(f"{n:04}.dcm", dicom.bytes_of(dicom.clean(ds)[0]))
        return target
    except (zipfile.BadZipFile, NotImplementedError, EOFError) as exc:
        raise Unreadable("This is not a readable ZIP") from exc
    except BadFile as exc:
        raise Unreadable(str(exc)) from exc


def in_one_file(files: Sequence[Path], folder: Path) -> Path:
    """Return a ZIP of the DICOM files of a scan, without the patient."""
    target = folder / "scan.zip"
    with dicom.errors_without_values(), zipfile.ZipFile(target, "w") as archive:
        for n, file in enumerate(files, 1):
            ds = dicom.read(file.read_bytes())
            archive.writestr(f"{n:04}.dcm", dicom.bytes_of(dicom.clean(ds)[0]))
    return target


def _start(archive: zipfile.ZipFile, member: zipfile.ZipInfo) -> bytes:
    with archive.open(member) as file:
        return file.read(_START)


def holds_scans(archive: zipfile.ZipFile) -> bool:
    """Return whether a ZIP is one of scans, from the first files in it."""
    names = [m for m in archive.infolist() if not m.is_dir() and is_scan(m.filename)][:20]
    starts = (_start(archive, m) for m in names)
    return any(dicom.is_dicom(s) or nifti.is_nifti(s) for s in starts)


def addresses_in(text: bytes) -> list[str]:
    """Return the files that a scan in a bucket consists of."""
    return [str(a) for a in json.loads(text)["files"]]


def addresses(files: Iterable[str]) -> bytes:
    """Return the list of the files of a scan in a bucket."""
    return json.dumps({"files": list(files)}, indent=1).encode()
