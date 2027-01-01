"""Processing files: what every item goes through between its upload and its first label.

The job "items.process" opens each file, records its size and what filters need, and stores a
thumbnail. When browsers cannot open a file, or do not agree on it, a copy that they can open is
stored next to it (view_key). Labels always refer to the original: width and height are those of
the original even when the copy is smaller.

    image       A copy for TIFF, 16-bit, CMYK, JPEG 2000 and other formats browsers do not show.
                Images of more than 8 bits are stretched to the range of values they use. One that
                is too large for a canvas gets two: a small one of the whole, and one in squares
                (levels_key), in the layout below, from which an editor loads what is seen.
    video       A copy when browsers cannot play the file or its frame rate varies: H.264 with a
                constant frame rate, so frame n is on screen from n / fps to (n + 1) / fps.
    audio       A copy when browsers cannot play the file, or cannot seek in it precisely. It has
                at most 48,000 samples a second, so higher sounds are read from the original, see
                sounds.py.
    document    Width and height are those of the first page, in points.
    pointcloud  Always a copy, in the layouts below. A ZIP is a drive: scans that follow each other,
                see drives.py, and so is a drive.json alone, whose files stay in a bucket. A single
                scan with "calib" and "image" in its metadata, a calibration in the form of KITTI
                and the key or address of a picture, is a drive of one scan.
    series      Always a copy, in the layout below. A table with one row for each moment, an EDF
                file, or a WFDB record, whose files are in a ZIP or beside the header. "rate" in
                the metadata is the number of samples a second, for tables without a time. Of the
                videos beside it, such as those of a robot's cameras, the part that belongs to the
                recording is copied (videos), and the first one gives the thumbnail.
    volume      Always a copy, in the layout at the end. A medical image is one file, a ZIP with the
                DICOM files of a series, or a list of their addresses in a bucket (scans.py). An
                original that was uploaded is stored without the patient, see dicom.py, and people
                who label only get the copy.
    text        The decoded text moves into content, and the item no longer has a uri. Of a Word
                file, a web page or a mail, these are its words, see written.py.

Waveforms (peaks_key) are signed bytes, 100 a second: the lowest and the highest value of every
20 milliseconds, one after the other, where 127 is full volume. When a recording has channels that
differ, such as a microphone for each person, the peaks of each of them follow, one channel after
the other, so the file is that many times longer. In those 127 is where the channel is loudest.

The copy of a very large image in squares starts with the whole picture at a small size, so that
one small request shows it:

    bytes 0-3    "OALV"
    bytes 4-7    length of the header in bytes, as a little-endian uint32
    header       JSON in UTF-8, padded with spaces to a multiple of 4
    index        for each square two little-endian uint32: where it begins after the overview, in
                 units of 16 bytes, and how many bytes it has. 0 bytes: the picture is empty there
    overview     the last level as one WebP, of as many bytes as the header says
    squares      each a JPEG, or a WebP where a part of it is empty

    {"version": 1, "width": 40868, "height": 42719, "tile": 512, "levels": 6, "overview": 81234}

"levels" of them are in squares. Level 0 is the picture itself, and each further one has half the
width and height, rounded up, so a pixel of level n covers 2 to the power of n pixels. The overview
is level number "levels". The index goes through the levels from 0 on, and in each of them row by
row. Squares have "tile" pixels a side; those at the right and the bottom may be filled up to it,
and what is outside of the picture means nothing.

The copy of a point cloud is one file for one fetch:

    bytes 0-3    "OAPC"
    bytes 4-7    length of the header in bytes, as a little-endian uint32
    header       JSON in UTF-8, padded with spaces, so the data starts at a multiple of 4
    positions    count x 3 little-endian float32: x, y, z, x, y, z, ...
    scans        count x 3 little-endian uint16, when "scans" is true: the scan of each point, and
                 the first and the last one that saw something there, in all scans of a drive
    intensity    count x uint8, when "intensity" is true: 0 is the weakest return, 255 the strongest
    color        count x 3 uint8, when "color" is true: red, green, blue, ...

    {"version": 1, "count": 120000, "total": 120000, "offset": [0, 0, 0],
     "min": [-70, -40, -3], "max": [70, 40, 5], "intensity": true, "color": false}

"count" points are in the copy and "total" in the original; large clouds are thinned evenly.
Positions, min and max are relative to "offset", which is not zero when coordinates are too large
for float32, as in maps. A cuboid is labeled in the coordinates of the original, so its center is
the position in the copy plus the offset.

The copy of a drive holds the copies of its scans one after the other, so that an editor can load
one of them without the others:

    bytes 0-3    "OADR"
    bytes 4-7    length of the header in bytes, as a little-endian uint32
    header       JSON in UTF-8, padded with spaces to a multiple of 4
    scans        each in the layout above, and after it the pictures of its cameras as JPEG, and
                 the scans between it and the next one
    whole        all scans added up in the world and thinned, in the layout above, see whole.py

    {"version": 1, "fps": 10,
     "scans": [{"at": 0, "bytes": 1920144, "pose": [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0],
                "pictures": {"Camera": [1920144, 310022]}, "file": "lidar/0.bin", "ms": 0,
                "shots": {"Camera": {"file": "camera/0.jpg", "ms": 40, "pose": [...]}},
                "between": [{"at": 2230166, "bytes": 1920144, "ms": 50, "pose": [...]}]}],
     "cameras": {"Camera": {"width": 1242, "height": 375, "matrix": [721.5, ...],
                 "lens": {"kind": "pinhole", "matrix": [...], "distortion": [...], "pose": [...]}}},
     "start": 1533151603.5, "origin": [...], "mount": [...], "whole": [4150310, 31500000]}

"at" and the first number of a picture count from the end of the header, the second is its length.
A pose holds the first three rows of the matrix from the scan to the world, where the world is what
the first scan saw; "pose" is missing where nobody knows it. The matrix of a camera leads from the
scan to pixels of the original picture, which has this width and height.

Everything from "file" on is missing in older copies, and where nobody knows it. "ms" counts from
the first scan, which was at "start", in seconds since 1970. The pose of a shot is that of the
scanner when the picture was taken. A lens has its own matrix, three rows of three, the numbers of
its distortion as OpenCV has them, and the pose that leads from the camera to the scan; "matrix"
beside it is the same without distortion. "origin" leads from the world of the copy to that of the
files, and "mount" from the scanner to the vehicle. A name in "file" is the one that the scan or
picture had.

The copy of a time series holds every sample, and in front of them the lowest and the highest of
every 8, of every 64 and so on, so that an editor draws any stretch of a long recording from a few
parts of the file:

    bytes 0-3    "OATS"
    bytes 4-7    length of the header in bytes, as a little-endian uint32
    header       JSON in UTF-8, padded with spaces to a multiple of 8
    levels       little-endian numbers, from the coarsest level to the samples themselves

    {"version": 1, "length": 1805555.556, "reversed": false,
     "axis": {"kind": "time", "name": null, "unit": "s", "start": 0, "ms": 1000, ...},
     "clocks": [{"count": 650000, "step": 2.777, "gap": null,
                 "levels": [{"at": 1300224, "count": 650000, "block": 65536}, ...]}],
     "channels": [{"name": "MLII", "unit": "mV", "clock": 0, "offset": 0,
                   "low": -2.7, "high": 2.1, "typical": [-0.6, 1.2]}]}

The axis is described in openannotate_server.series. Times are milliseconds from the first sample.
A clock is shared by the channels that were sampled together: sample n is at n x step, or at a time
of its own when step is null, and then a time longer than "gap" between two of them means that
some are missing. levels[0] of a clock are the samples, and a bucket of levels[n] stands for
8 to the power of n samples. "at" counts from the end of the header.

A level is cut into blocks of "block" samples or buckets, of which the last is shorter. In a block,
the channels of the clock follow each other in their order: a float32 for each sample, or the lowest
and the highest as two float32 for each bucket. NaN is no value. "offset" has to be added to them:
it is not zero where a float32 would not be precise enough. When step is null, the block begins with
the times as float64: one for each sample, or that of the first and the last sample of each bucket.

The copy of a medical image holds the slices as they are shown, with their real values. A slice can
be loaded without the others, so the one that says most is on the screen after a small request:

    bytes 0-3    "OAVL"
    bytes 4-7    length of the header in bytes, as a little-endian uint32
    header       JSON in UTF-8, padded with spaces to a multiple of 4
    slices       from "start" outward, each compressed by itself (zlib, which browsers unpack with
                 DecompressionStream("deflate"))

    {"version": 1, "kind": "CT", "width": 512, "height": 512, "slices": 204, "color": false,
     "start": 102, "spacing": [0.74, 0.74, 2.5],
     "matrix": [0.74, 0, 0, -190, 0, 0.74, 0, -174, 0, 0, 2.5, -440.25],
     "letters": {"left": "R", "right": "L", "top": "A", "bottom": "P", "first": "I", "last": "S"},
     "slope": 1, "intercept": -1024, "unit": "HU", "lowest": -1024, "highest": 1702,
     "inverted": false, "windows": [{"name": "Soft tissue", "center": 40, "width": 400}],
     "at": [[21038112, 98211], [20938001, 100111]]}

A slice of gray values, unpacked, has width x height low bytes and then as many high bytes. Together
they are the difference to the pixel on the left, modulo 65,536; that of the first pixel of a row is
the pixel itself. Added up, they are signed 16-bit numbers n, and n * slope + intercept is the value
in "unit" (which is null where nobody knows it). A slice of colors has all red bytes, then all green
and all blue ones, each as the difference to the left modulo 256; it has none of the keys from
"slope" to "windows".

    slices       1 for a single picture, such as an X-ray. The item then has no frame_count
    start        the slice that says most, which is shown first; 0 in a loop
    fps          only in loops over time, such as ultrasound: how fast they play
    spacing      millimeters between columns, rows and slices, or null. A single picture has two
                 numbers; with "at_detector": true they were measured at the detector, so what is
                 in the body is a little smaller
    matrix       the first three rows of the matrix from (column, row, slice) to millimeters in the
                 patient, where x goes to the left, y to the back and z to the head, or null. It
                 takes the middle of a pixel, so a label at x, y is at column x - 0.5, row y - 0.5
    positions    only when slices are missing or not evenly apart: how many millimeters each lies
                 after the first one. The matrix then has the mean distance
    letters      which side of the patient is where: L, R, A(nterior), P(osterior), S(uperior) or
                 I(nferior), on the screen and at the first and the last slice, or null
    windows      what to show: values from center - width / 2 (black) to center + width / 2 (white).
                 The first is the default, then come the usual ones, "Contrast" and "All values"
    inverted     whether low values are white, as in some X-rays
    lowest       and highest: the values that occur
    suv          only in a PET that says enough about the dose: what a value is multiplied with to
                 become SUV by body weight
    at           for each slice, where it begins after the end of the header, and how many bytes it
                 has
"""

import asyncio
import logging
import os
import shutil
import tempfile
import time
import uuid
from collections import Counter
from collections.abc import Callable, Sequence
from concurrent.futures import ThreadPoolExecutor
from datetime import timedelta
from functools import cache
from pathlib import Path
from typing import Any

from sqlalchemy import exists, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import patients, scans
from openannotate_server.db import session
from openannotate_server.items import (
    delete_unused_uploads,
    map_soon,
    media_type_of,
    signals_in,
)
from openannotate_server.labels import Modality
from openannotate_server.media.documents import measure_pdf, measure_text
from openannotate_server.media.drives import (
    described,
    in_one_file,
    measure_drive,
    measure_with_picture,
)
from openannotate_server.media.ffmpeg import cut_video, measure_audio, measure_video
from openannotate_server.media.files import (
    Measured,
    Source,
    Unreachable,
    Unreadable,
    checksum_of,
    temporary_folder,
)
from openannotate_server.media.images import measure_image, needs_parts, picture_for_text
from openannotate_server.media.pointclouds import measure_pointcloud
from openannotate_server.media.recorders import recorder_facts
from openannotate_server.media.series import measure_series
from openannotate_server.media.signals import files_of, signal_files, without_patient
from openannotate_server.media.volumes import measure_volume
from openannotate_server.models import Dataset, Item, ItemState, ModelConnection, StorageConnection
from openannotate_server.queue import Running, enqueue, handler, periodic
from openannotate_server.storage import UPLOADS, delete_files, store_file, upload_key

log = logging.getLogger(__name__)

# Files of one job that are open at once. Most of the time goes to waiting for storage.
_AT_ONCE = 8
_NOTHING_MEASURED: dict[str, Any] = {
    "width": None,
    "height": None,
    "duration_ms": None,
    "fps": None,
    "frame_count": None,
    "page_count": None,
    "size_bytes": None,
    "checksum": None,
    "look": None,
    "phash": None,
    "signals": {},
    "thumb_key": None,
    "view_key": None,
    "levels_key": None,
    "peaks_key": None,
    "words_key": None,
    "series": None,
    "origin_key": None,
    "videos": None,
    "notes": [],
    "error": None,
}
_MEASURE: dict[str, Callable[[Path, str, Path], Measured]] = {
    Modality.IMAGE: measure_image,
    Modality.DOCUMENT: measure_pdf,
    Modality.POINTCLOUD: measure_pointcloud,
    Modality.TEXT: measure_text,
    Modality.SERIES: measure_series,
}


@cache
def _threads() -> ThreadPoolExecutor:
    """Return the threads that decode files. One processor stays free to answer requests."""
    return ThreadPoolExecutor(max((os.cpu_count() or 2) - 1, 1), thread_name_prefix="media")


@cache
def _one_thread() -> ThreadPoolExecutor:
    """Return the thread for very large images, which take minutes: one of them after the other."""
    return ThreadPoolExecutor(1, thread_name_prefix="large-media")


async def _measure_image(path: Path, media_type: str, folder: Path) -> Measured:
    """Measure an image, without keeping the other files waiting for a very large one."""
    if not await _in_thread(needs_parts, path):
        return await _in_thread(measure_image, path, media_type, folder)
    loop = asyncio.get_running_loop()
    return await loop.run_in_executor(_one_thread(), measure_image, path, media_type, folder)


async def _in_thread[T](fn: Callable[..., T], *args: Any) -> T:
    return await asyncio.get_running_loop().run_in_executor(_threads(), fn, *args)


async def _picture_beside(db: AsyncSession, item: Item) -> Source:
    """Return the picture of a scan: another item of its dataset, or a file at an address."""
    name = str(item.meta["image"])
    dataset = await db.get_one(Dataset, item.dataset_id)
    connection = dataset.connection_id and await db.get(StorageConnection, dataset.connection_id)
    other = select(Item.uri).where(Item.dataset_id == item.dataset_id, Item.key == name)
    if uri := await db.scalar(other):
        return Source(uri, connection or None)
    if "://" not in name or name.startswith("upload://"):
        # It may be on its way, so the job tries again.
        raise Unreachable(
            f"The metadata of this scan names the picture {name}, which is not in the dataset"
        )
    return Source(name, connection or None)


async def _without_patient(item: Item, path: Path, folder: Path) -> Path:
    """Put an EDF that does not say who was measured in the place of an upload that does."""
    if item.media_type != "application/x-edf" or not str(item.uri).startswith(UPLOADS):
        return path
    async with session() as db:
        keep_date = await db.scalar(select(Dataset.keep_dates).where(Dataset.id == item.dataset_id))
    with path.open("rb") as file:
        start = without_patient(file, keep_date=bool(keep_date))
    if start is None:
        return path
    cleaned = folder / f"cleaned{'.bdf' if start[:1] == b'\xff' else '.edf'}"
    await _in_thread(shutil.copyfile, path, cleaned)
    with cleaned.open("r+b") as file:
        file.write(start)
    await _replace(item, cleaned)
    return cleaned


async def _with_signals(
    item: Item, connection: StorageConnection | None, path: Path, folder: Path
) -> Path:
    """Return the file of a recording, or for a header in a bucket a folder with its signals."""
    with path.open("rb") as file:
        start = file.read(65_536)
    if item.media_type != "application/x-wfdb" or start.startswith(b"PK"):
        return path
    record = folder / "record"
    record.mkdir()
    shutil.copy(path, record / "record.hea")
    beside, _, _ = str(item.uri).rpartition("/")
    at_once = asyncio.Semaphore(_AT_ONCE)

    async def fetch(names: list[str]) -> None:
        async def one(name: str) -> None:
            async with at_once:
                with tempfile.TemporaryDirectory(dir=folder) as there:
                    found = await Source(f"{beside}/{name}", connection).on_disk(Path(there))
                    shutil.copy(found, record / name)

        await asyncio.gather(*map(one, names))

    def header_of(name: str) -> str:
        return (record / name).read_text("latin-1")

    # Those of a record in segments are headers, which name files themselves.
    header = start.decode("latin-1")
    first = signal_files(header)
    await fetch(first)
    await fetch([name for name in files_of(header, header_of) if name not in first])
    return record


async def files_in_bucket(
    listed: Path, connection: StorageConnection | None, folder: Path
) -> list[Path]:
    """Return the files of a scan that stay in a bucket, after copying them into a folder.

    Args:
        listed: The file with their addresses, which is what the item has, see scans.py.
        connection: Of the dataset.
        folder: An empty place.
    """
    addresses = await _in_thread(lambda: scans.addresses_in(listed.read_bytes()))
    return await _copied(addresses, connection, folder)


async def _copied(
    addresses: Sequence[str], connection: StorageConnection | None, folder: Path
) -> list[Path]:
    at_once = asyncio.Semaphore(_AT_ONCE)

    async def fetch(n: int, address: str) -> Path:
        if address.startswith((UPLOADS, "http://", "https://")) or "://" not in address:
            raise Unreadable("The files of this scan are not in the bucket of the dataset")
        place = folder / f"file-{n}"
        place.mkdir()
        async with at_once:
            return await Source(address, connection).on_disk(place)

    return await asyncio.gather(*(fetch(n, a) for n, a in enumerate(addresses)))


async def drive_in_bucket(listed: Path, connection: StorageConnection | None, folder: Path) -> Path:
    """Return the ZIP of a drive whose files stay in a bucket.

    Args:
        listed: The file with a drive.json that has their addresses.
        connection: Of the dataset.
        folder: An empty place.
    """
    text = listed.read_bytes()
    addresses = await _in_thread(lambda: list(dict.fromkeys(described(text).files())))
    paths = await _copied(addresses, connection, folder)
    files = dict(zip(addresses, paths, strict=True))
    return await _in_thread(in_one_file, text, files, folder)


async def _measure_volume(
    item: Item, connection: StorageConnection | None, path: Path, folder: Path
) -> tuple[Measured, int]:
    """Measure a medical image, and return the size of its files as well.

    An upload that names the patient is replaced by one that does not.
    """
    if item.media_type == "application/json":
        paths = await files_in_bucket(path, connection, folder)
        measured = await _in_thread(measure_volume, paths, folder)
        return measured, sum(p.stat().st_size for p in paths)
    if item.uri and item.uri.startswith(UPLOADS):
        try:
            cleaned = await _in_thread(scans.cleaned, path, folder)
        except Unreadable:
            await delete_files([item.uri.removeprefix(UPLOADS)])  # it may name somebody
            raise
        if cleaned:
            await _replace(item, cleaned)
            path = cleaned
    return await _in_thread(measure_volume, path, folder), path.stat().st_size


async def _add_videos(
    item: Item, connection: StorageConnection | None, measured: Measured, folder: Path
) -> None:
    """Cut the videos beside a recording to its length. The first one becomes its picture."""
    if measured.values["series"]["axis"]["kind"] not in ("date", "time"):
        raise Unreadable(
            "This recording does not say when anything was measured, so no video can be shown "
            "beside it. Give it a column with the time, or say in its metadata how many samples "
            "a second it has, as “rate”"
        )
    videos = measured.values["videos"] = []
    for n, other in enumerate(item.beside or []):
        there = folder / f"video-{n}"
        there.mkdir()
        media_type = media_type_of(other["uri"]) or "video/mp4"
        seconds = measured.values["duration_ms"] / 1000
        try:
            async with Source(other["uri"], connection).address() as address:
                found = await cut_video(
                    address, media_type, there, other["start_ms"] / 1000, seconds
                )
        except (Unreadable, Unreachable) as exc:
            raise type(exc)(f"“{other['name']}” beside it: {exc}") from exc
        videos.append(found.values)
        measured.files[there.name] = found.files["view_key"]
        if n == 0:
            measured.files["thumb_key"] = found.files["thumb_key"]


async def _replace(item: Item, path: Path) -> None:
    """Put another file in the place of an upload, and delete that."""
    old, new = item.uri, UPLOADS + await _put(item, path)
    async with session() as db:
        same = (Item.id == item.id, Item.uri == old)
        await db.execute(update(Item).where(*same).values(uri=new))
        await delete_unused_uploads(db, item.org_id, [old])
        await db.commit()
    item.uri = new


async def _measure(
    item: Item, source: Source, connection: StorageConnection | None, folder: Path
) -> Measured:
    if item.modality == Modality.VIDEO:
        size = await source.size()
        async with source.address() as address:
            measured = await measure_video(address, item.media_type, folder)
    else:
        path = await source.on_disk(folder)
        size = path.stat().st_size
        if size == 0:
            raise Unreadable("This file is empty")
        if item.modality == Modality.AUDIO:
            measured = await measure_audio(f"file:{path}", item.media_type, folder)
            measured.values["metadata"] = await _in_thread(recorder_facts, path)
        elif item.modality == Modality.SERIES:
            path = await _without_patient(item, path, folder)
            path = await _with_signals(item, connection, path, folder)
            rate = item.meta.get("rate")
            rate = float(rate) if isinstance(rate, int | float) and rate > 0 else None
            measured = await _in_thread(measure_series, path, item.media_type, folder, rate)
            if item.beside:
                await _add_videos(item, connection, measured, folder)
        elif item.modality == Modality.VOLUME:
            measured, size = await _measure_volume(item, connection, path, folder)
        elif item.modality == Modality.POINTCLOUD and item.media_type == "application/json":
            path = await drive_in_bucket(path, connection, folder)
            size = path.stat().st_size
            measured = await _in_thread(measure_drive, path, item.media_type, folder)
        elif item.media_type == "application/zip":
            measured = await _in_thread(measure_drive, path, item.media_type, folder)
        elif item.modality == Modality.POINTCLOUD and {"calib", "image"} <= item.meta.keys():
            async with session() as db:
                picture = await _picture_beside(db, item)
            beside = folder / "picture"
            beside.mkdir()
            measured = await _in_thread(
                measure_with_picture,
                path,
                await picture.on_disk(beside),
                str(item.meta["calib"]),
                folder,
            )
        elif item.modality == Modality.IMAGE:
            measured = await _measure_image(path, item.media_type, folder)
        else:
            measured = await _in_thread(_MEASURE[item.modality], path, item.media_type, folder)
        if path.is_file():
            measured.values["checksum"] = await _in_thread(checksum_of, path)
    measured.values["size_bytes"] = size
    signals = measured.values.setdefault("signals", {})
    if size is not None:
        signals["file_mb"] = round(size / 1e6, 3)
    if duration := measured.values.get("duration_ms"):
        signals["seconds"] = round(duration / 1000, 2)
    if pages := measured.values.get("page_count"):
        signals["pages"] = pages
    if content := measured.values.get("content"):
        signals |= signals_in(content)
    return measured


async def picture_of(path: Path, modality: Modality) -> bytes:
    """Return the thumbnail of a file that is no item, such as one of an example project.

    Raises:
        Unreadable: If the file is damaged.
    """
    media_type = media_type_of(path.name) or "application/octet-stream"
    with tempfile.TemporaryDirectory(prefix="oa-media-", ignore_cleanup_errors=True) as folder:
        if modality == Modality.VIDEO:
            measured = await measure_video(f"file:{path}", media_type, Path(folder))
        elif modality == Modality.AUDIO:
            measured = await measure_audio(f"file:{path}", media_type, Path(folder))
        elif modality == Modality.VOLUME:
            measured = await _in_thread(measure_volume, path, Path(folder))
        elif media_type == "application/zip":
            measured = await _in_thread(measure_drive, path, media_type, Path(folder))
        else:
            measured = await _in_thread(_MEASURE[modality], path, media_type, Path(folder))
        return measured.files["thumb_key"].read_bytes()


async def for_text(data: bytes) -> bytes:
    """Return a picture as it stands in a text, see images.picture_for_text.

    Raises:
        Unreadable: If it is not a picture.
    """
    with tempfile.TemporaryDirectory(prefix="oa-media-", ignore_cleanup_errors=True) as folder:
        path = Path(folder) / "picture"
        path.write_bytes(data)
        return (await _in_thread(picture_for_text, path, Path(folder))).read_bytes()


async def _put(item: Item, path: Path) -> str:
    """Store a file made from an item, and return its key."""
    key = upload_key(item.org_id, item.dataset_id, filename=path.name)
    media_type = media_type_of(path.name) or "application/octet-stream"
    await store_file(key, path, media_type)
    return key


async def _save(item: Item, values: dict[str, Any], files: dict[str, Path]) -> None:
    """Store what was measured, unless the item changed or was finished in the meantime."""
    made = {column: await _put(item, path) for column, path in files.items()}
    for n, video in enumerate(values.get("videos") or ()):
        video["view_key"] = made.pop(f"video-{n}")
    found = values.pop("metadata", {})
    async with session() as db:
        current = await db.get(Item, item.id, with_for_update=True)
        same = current and (current.uri, current.beside) == (item.uri, item.beside)
        if current and current.state == ItemState.PROCESSING and same:
            unused = [current.thumb_key, current.view_key, current.levels_key]
            unused += [current.peaks_key, current.words_key, current.origin_key]
            unused += [video["view_key"] for video in current.videos or ()]
            for column, value in (_NOTHING_MEASURED | values | made).items():
                setattr(current, column, value)
            current.meta = found | current.meta
            await db.commit()
        else:
            unused = [*made.values(), *(v["view_key"] for v in values.get("videos") or ())]
    await delete_files([key for key in unused if key])


async def _process(item_id: uuid.UUID, *, last_try: bool) -> str:
    """Process one item. Returns "ready", "failed", "skipped" or "later"."""
    async with session() as db:
        found = await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id == item_id, Item.state == ItemState.PROCESSING, Item.uri.is_not(None))
        )
        row = found.one_or_none()
    if row is None:
        return "skipped"
    item, connection = row
    try:
        async with temporary_folder("oa-media-") as folder:
            source = Source(item.uri, connection)
            measured = await _measure(item, source, connection, folder)
            await _save(item, measured.values | {"state": ItemState.READY}, measured.files)
        return "ready"
    except Unreadable as exc:
        error = str(exc)
    except Exception as exc:
        log.warning("item not processed", exc_info=exc, extra={"item": str(item_id)})
        if not last_try:
            return "later"
        ours = "The server could not process this file. Its log says why"
        error = str(exc) if isinstance(exc, Unreachable) else f"{ours} ({type(exc).__name__})"
    await _save(item, {"state": ItemState.FAILED, "error": error}, {})
    return "failed"


@handler("items.process")
async def process_items(job: Running) -> dict[str, Any]:
    """Measure the files of a batch of items. A bad file fails alone.

    Items that are finished are skipped, so running again only does what is left.
    """
    at_once = asyncio.Semaphore(_AT_ONCE)

    async def one(item_id: str) -> str:
        async with at_once:
            return await _process(uuid.UUID(item_id), last_try=job.last_try)

    tasks = [asyncio.create_task(one(i)) for i in job.payload["item_ids"]]
    counts: Counter[str] = Counter()
    reported = time.monotonic()
    try:
        for done in asyncio.as_completed(tasks):
            counts[await done] += 1
            if time.monotonic() - reported > 1:
                reported = time.monotonic()
                n = counts.total()
                await job.progress(n / len(tasks), f"{n:,} of {len(tasks):,} files")
    finally:
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
    if counts["ready"]:
        async with session() as db:
            ours = select(Item.dataset_id).where(Item.id.in_(job.payload["item_ids"]))
            for dataset in await db.scalars(select(Dataset).where(Dataset.id.in_(ours))):
                await map_soon(db, dataset)
            scanned = ours.where(Item.modality == Modality.VOLUME, Item.frame_count > 1)
            for dataset in await db.scalars(select(Dataset).where(Dataset.id.in_(scanned))):
                await patients.link_soon(db, dataset)
            await _find_words_soon(db, job.payload["item_ids"])
            await db.commit()
    if counts["later"]:
        raise RuntimeError(f"{counts['later']} files could not be processed yet")
    return {"ready": counts["ready"], "failed": counts["failed"]}


async def _find_words_soon(db: AsyncSession, item_ids: list[str]) -> None:
    """Have a model find the words of scans, when a server is connected. See page_words.py."""
    connected = exists().where(
        ModelConnection.org_id == Item.org_id, ModelConnection.kind == "http"
    )
    scans = await db.execute(
        select(Item.id, Item.org_id).where(
            Item.id.in_(item_ids),
            Item.modality == Modality.DOCUMENT,
            Item.state == ItemState.READY,
            Item.file_text.is_(None),
            connected,
        )
    )
    if found := scans.all():
        ids = {"item_ids": [str(row.id) for row in found]}
        enqueue(db, "items.find_words", ids, org_id=found[0].org_id)


@periodic(timedelta(minutes=5))
async def give_up_on_crashes() -> None:
    """Fail the items of jobs that ended without finishing them.

    A file that makes the whole worker stop, by using up its memory for example, never gets to
    say so itself, and its item would stay in processing for ever.
    """
    async with session() as db:
        await db.execute(
            text("""
                UPDATE items SET state = 'failed', updated_at = now(), error =
                    'The server stopped every time it processed this file. '
                    'It may need more memory than the server has'
                FROM jobs
                WHERE jobs.kind = 'items.process' AND jobs.state = 'failed'
                    AND jobs.finished_at > now() - interval '1 day'
                    AND items.id IN (
                        SELECT CAST(jsonb_array_elements_text(jobs.payload -> 'item_ids') AS uuid)
                    )
                    AND items.state = 'processing' AND items.updated_at < jobs.finished_at
            """)
        )
        await db.commit()
