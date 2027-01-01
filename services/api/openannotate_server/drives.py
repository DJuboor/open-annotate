"""The drives in a data set that has the layout of nuScenes: one item for each scene.

An import finds them in a ZIP or in a bucket, and everything else beside the tables is left alone.
From a ZIP, a drive gets its files as a ZIP of its own. In a bucket they stay where they are, and
the item is a drive.json with their addresses, see media/drives.py.
"""

import hashlib
import json
import re
import shutil
import tempfile
import zipfile
from collections import deque
from collections.abc import Callable, Iterator, Mapping
from functools import partial
from typing import Any, BinaryIO

import obstore
from obstore.store import ObjectStore

from openannotate_server.formats.nuscenes_tables import Opens, Scene, Tables, folders_in, key_of
from openannotate_server.labels import Modality
from openannotate_server.rows import Candidate, NewFile, Report

_TABLES = re.compile(r"v\d.*|annotation")  # v1.0-mini, and that of T4
_PROBED = 30  # folders of a bucket that are looked into before it has none


def _scenes(
    files: Opens,
    folder: str,
    has: Callable[[str], bool],
    name: Callable[[str], str],
    report: Report,
) -> Iterator[tuple[Tables, Scene, dict[str, Any]]]:
    """Yield the scenes of a data set that are complete enough, each with its drive.json."""
    try:
        tables = Tables(files, folder)
    except (KeyError, TypeError, ValueError) as exc:
        report.note(f"The tables of nuScenes in {folder!r} cannot be read: {exc}")
        return
    for channel in tables.other_scanners:
        report.note(f"Left out the scans of {channel}, as a drive has those of one scanner")
    for scene in tables.scenes:
        try:
            drive, gone = tables.drive(scene, lambda f: has(tables.root + f), name)
        except (KeyError, TypeError, ValueError) as exc:
            report.error(0, scene.name, f"this drive cannot be read: {exc}")
            continue
        if gone:
            report.note(f"{scene.name} lacks {gone:,} pictures or scans that its tables name")
        yield tables, scene, drive


def in_archive(
    archive: zipfile.ZipFile, members: Mapping[str, zipfile.ZipInfo], folder: str, report: Report
) -> Iterator[Candidate]:
    """Yield the drives of a ZIP whose tables folders_in found.

    Args:
        archive: The ZIP.
        members: Its files by name.
        folder: What the keys of its items begin with.
        report: Learns what is missing.
    """
    row = 0
    for place in folders_in(members):
        for tables, scene, drive in _scenes(archive, place, members.__contains__, str, report):
            row += 1
            names = dict.fromkeys(_files_of(drive))
            parts = [members[tables.root + name] for name in names]
            text = json.dumps(drive).encode()
            said = text + "\n".join(f"{p.filename}\n{p.CRC}\n{p.file_size}" for p in parts).encode()
            size = sum(p.file_size for p in parts)
            read = partial(_packed, archive, text, dict(zip(names, parts, strict=True)))
            file = NewFile(f"{scene.name}.zip", hashlib.sha256(said).hexdigest(), size, read)
            yield Candidate(row, {"key": key_of(tables, scene, folder)}, file)


def _files_of(drive: dict[str, Any]) -> Iterator[str]:
    for scan in drive["scans"]:
        yield scan["file"]
        yield from (image["file"] for image in scan["images"].values())
        yield from (sweep["file"] for sweep in scan["between"])


def _packed(archive: zipfile.ZipFile, text: bytes, files: dict[str, zipfile.ZipInfo]) -> BinaryIO:
    """Return the files of a drive as a ZIP of their own."""
    packed = tempfile.TemporaryFile()  # noqa: SIM115  Whoever reads it closes it
    with zipfile.ZipFile(packed, "w") as drive:
        drive.writestr("drive.json", text)
        for name, member in files.items():
            with archive.open(member) as source, drive.open(name, "w") as target:
                shutil.copyfileobj(source, target, 1024 * 1024)
    packed.seek(0)
    return packed


def tables_in_bucket(store: ObjectStore, folder: str) -> Iterator[str]:
    """Yield the folders with the tables of a data set, at most two folders down."""
    waiting, left = deque([(folder, 0)]), _PROBED
    while waiting and left:
        here, depth = waiting.popleft()
        left -= 1
        listed = obstore.list_with_delimiter(store, here or None)
        if _TABLES.fullmatch(here.rpartition("/")[2]) and folders_in(
            o["path"] for o in listed["objects"]
        ):
            yield here
            left = _PROBED
        elif depth < 3:
            waiting.extend((p.rstrip("/"), depth + 1) for p in listed["common_prefixes"])


def in_bucket(
    store: ObjectStore,
    files: Opens,
    folder: str,
    key_of_path: Callable[[str], str],
    address: str,
    report: Report,
    *,
    only_names: bool,
) -> Iterator[Candidate]:
    """Yield the drives of a data set whose files stay in a bucket.

    Args:
        store: The bucket.
        files: Opens the files in it.
        folder: With the tables.
        key_of_path: Returns what an item is called, by a path in the bucket.
        address: What the addresses of the files begin with.
        report: Learns what is missing.
        only_names: Read only what the drives are called, for a preview.
    """
    if only_names:
        with files.open(f"{folder}/scene.json") as listed:
            for row, scene in enumerate(json.load(listed), 1):
                name = f"{folder.rpartition('/')[0]}/{scene['name']}.zip".lstrip("/")
                yield Candidate(row, {"key": key_of_path(name), "modality": Modality.POINTCLOUD})
        return
    known: dict[str, set[str]] = {}

    def has(path: str) -> bool:
        parent = path.rpartition("/")[0]
        if parent not in known:
            pages = obstore.list(store, parent, chunk_size=1000)
            known[parent] = {o["path"] for page in pages for o in page}
        return path in known[parent]

    root = folder.rpartition("/")[0]
    place = address + (f"{root}/" if root else "")
    found = _scenes(files, folder, has, lambda file: place + file, report)
    for row, (tables, scene, drive) in enumerate(found, 1):
        text = json.dumps(drive).encode()
        about = {
            "key": key_of_path(key_of(tables, scene)),
            "modality": Modality.POINTCLOUD,
            "media_type": "application/json",
        }
        digest = hashlib.sha256(text).hexdigest()
        yield Candidate(row, about, NewFile("drive.json", digest, len(text), partial(bytes, text)))
