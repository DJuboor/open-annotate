"""Recordings of the body: reads EDF, EDF+ and BDF, and the records of PhysioNet (WFDB).

A WFDB record is a header (.hea) that names the files with its signals. As one recording is one
item, they come together in a ZIP: the browser packs them when a folder is dropped, and imports
from buckets do the same. A long one can be split into segments, which are records themselves. Then
the header names those, and a segment without a signal leaves a gap in it.

WFDB counts time in frames. A signal can have several samples in each, when it was measured more
often than others, and annotations still count frames.
"""

import io
import re
import shutil
import subprocess
from collections import defaultdict
from collections.abc import Callable, Collection, Iterator
from dataclasses import dataclass
from fractions import Fraction
from pathlib import Path, PurePosixPath
from typing import IO, Any

import numpy as np
from numpy.typing import NDArray

from openannotate_server.media.files import Unreadable
from openannotate_server.media.recordings import Channel, Clock, Column, Recording

_AT_ONCE = 32 * 1024 * 1024
_NOTES = ("EDF Annotations", "BDF Annotations")


def _seconds_axis(clock_ms: float | None = None) -> dict[str, Any]:
    return {"kind": "time", "name": None, "unit": "s", "start": 0} | (
        {"epoch_ms": None, "utc": False, "ms": 1000.0, "clock_ms": clock_ms}
    )


def _time_of_day(text: str) -> float | None:
    """Return the milliseconds after midnight of a time such as 22.47.05, 22:47:05 or 47:05.

    Midnight to the second is what remains when somebody took the time out, so it says nothing.
    """
    parts = re.split(r"[:.]", text.strip(), maxsplit=2)
    try:
        passed = sum(float(part) * 60**i for i, part in enumerate(reversed(parts)))
    except ValueError:
        return None
    return round(passed * 1000, 3) if 0 < passed < 86_400 else None


# --- EDF -----------------------------------------------------------------------------------


@dataclass
class _Edf:
    """The header of an EDF file."""

    header_bytes: int
    is_bdf: bool
    records: int
    seconds: Fraction  # in a record
    labels: list[str]
    units: list[str]
    scale: list[tuple[float, float]]  # physical = digital * gain + offset
    samples: list[int]  # in a record
    clock_ms: float | None  # after midnight, when the recording began

    @property
    def width(self) -> int:
        """Return the bytes of a sample."""
        return 3 if self.is_bdf else 2


def is_edf(start: bytes) -> bool:
    """Return whether a file begins like EDF, EDF+ or BDF."""
    return start.startswith((b"0       ", b"\xffBIOSEMI"))


def _edf_header(file: IO[bytes]) -> _Edf:
    size = file.seek(0, io.SEEK_END)
    file.seek(0)
    fixed = file.read(256)
    if len(fixed) < 256 or not is_edf(fixed):
        raise Unreadable("This is not a readable EDF file")
    try:
        count = int(fixed[252:256])
        text = file.read(256 * count).decode("latin-1")
        at = 0

        def fields(width: int) -> list[str]:
            nonlocal at
            found = [text[at + i * width : at + (i + 1) * width].strip() for i in range(count)]
            at += width * count
            return found

        labels, _, units = fields(16), fields(80), fields(8)
        low, high = [_float(v) for v in fields(8)], [_float(v) for v in fields(8)]
        least, most = [_float(v) for v in fields(8)], [_float(v) for v in fields(8)]
        fields(80)
        samples = [int(v) for v in fields(8)]
        header_bytes, records = int(fixed[184:192]), int(fixed[236:244])
        seconds = Fraction(fixed[244:252].decode("ascii").strip().replace(",", "."))
    except (ValueError, UnicodeDecodeError) as exc:
        raise Unreadable("The header of this EDF file is damaged") from exc
    scale = []
    for a, b, c, d in zip(low, high, least, most, strict=True):
        gain = (b - a) / (d - c) if d != c else 1.0
        scale.append((gain, a - c * gain))
    is_bdf = fixed[:1] == b"\xff"
    each = sum(samples) * (3 if is_bdf else 2)
    # A recording that was interrupted does not know how long it is, and says -1.
    there = (size - header_bytes) // each if each else 0
    records = min(records, there) if records >= 0 else there
    clock_ms = _time_of_day(fixed[176:184].decode("latin-1"))
    return _Edf(header_bytes, is_bdf, records, seconds, labels, units, scale, samples, clock_ms)


def _float(text: str) -> float:
    return float(text.replace(",", ".")) if text else 0.0


def _edf_records(file: IO[bytes], head: _Edf) -> Iterator[NDArray[np.uint8]]:
    """Yield the bytes of some records at a time: records x bytes of a record."""
    each = sum(head.samples) * head.width
    if each == 0 or head.records <= 0:
        return
    some = max(1, _AT_ONCE // each)
    file.seek(head.header_bytes)
    for start in range(0, head.records, some):
        part = file.read(each * min(some, head.records - start))
        yield np.frombuffer(part, np.uint8).reshape(-1, each)


def _whole_numbers(part: NDArray[np.uint8], *, is_bdf: bool) -> NDArray[Any]:
    """Return samples of 16 or 24 bits as numbers."""
    if not is_bdf:
        return np.ascontiguousarray(part).view("<i2")
    parts = part.reshape(-1, 3).astype(np.int32)
    return ((parts[:, 0] | parts[:, 1] << 8 | parts[:, 2] << 16) ^ 0x800000) - 0x800000


def _notes_in(record: bytes) -> list[tuple[float, float | None, str]]:
    """Return the annotations in the bytes of one record: when, for how long, and what."""
    found = []
    for entry in record.split(b"\0"):
        times, *texts = entry.split(b"\x14")
        onset, _, duration = times.partition(b"\x15")
        try:
            start = float(onset)
        except ValueError:
            continue
        for text in texts or [b""]:
            found.append(
                (start, float(duration) if duration else None, text.decode("utf8", "replace"))
            )
    return found


def edf_notes(file: IO[bytes]) -> list[tuple[float, float | None, str]]:
    """Return the annotations of an EDF+ file: seconds from its first sample, how long, and what.

    Raises:
        Unreadable: If it is no EDF file.
    """
    head = _edf_header(file)
    ends = np.cumsum([0, *head.samples]) * head.width
    where = [slice(ends[i], ends[i + 1]) for i, name in enumerate(head.labels) if name in _NOTES]
    notes = [
        note
        for records in _edf_records(file, head)
        for record in records
        for part in where
        for note in _notes_in(record[part].tobytes())
    ]
    # The first one of every record is empty and says when the record begins.
    began = notes[0][0] if notes else 0
    return [(start - began, duration, text) for start, duration, text in notes if text]


# Where the first 256 bytes of an EDF say who was measured, by whom and where, and on which day.
_PATIENT, _RECORDING, _DAY = slice(8, 88), slice(88, 168), slice(168, 176)
_DAY_IN_WORDS = re.compile(rb"Startdate (\d\d-[A-Z]{3}-\d{4}) ")


def without_patient(file: IO[bytes], *, keep_date: bool) -> bytes | None:
    """Return the first bytes of an EDF or BDF file without who was measured, and where.

    EDF+ says what stands there instead: X for everything unknown, and January 1, 1985, for the day.
    The time of day stays.

    Args:
        file: The file, which is not changed.
        keep_date: Whether the day stays too.

    Returns:
        What to write over the beginning, or None if the file says none of it.
    """
    file.seek(0)
    start = bytearray(file.read(256))
    if len(start) < 256 or not is_edf(bytes(start)):
        return None
    before = bytes(start)
    day = _DAY_IN_WORDS.match(before[_RECORDING]) if keep_date else None
    start[_PATIENT] = b"X X X X".ljust(80)
    start[_RECORDING] = (b"Startdate %s X X X" % (day[1] if day else b"X")).ljust(80)
    if not keep_date:
        start[_DAY] = b"01.01.85"
    return bytes(start) if start != before else None


def read_edf(path: Path, folder: Path) -> Recording:
    """Read an EDF, EDF+ or BDF file.

    Raises:
        Unreadable: If it is damaged, or holds annotations and no signals.
    """
    with path.open("rb") as file:
        head = _edf_header(file)
        signals = [i for i, n in enumerate(head.labels) if n not in _NOTES and head.samples[i]]
        if not signals:
            raise Unreadable(
                "This EDF file has annotations and no signals. Give it the name of the recording "
                "that it belongs to, and import it as labels"
            )
        if head.records <= 0:
            raise Unreadable("This EDF file has no data after its header")
        ends = np.cumsum([0, *head.samples]) * head.width
        columns = {i: Column(folder) for i in signals}
        notes = [i for i, name in enumerate(head.labels) if name in _NOTES][:1]
        begins: list[float | None] = []
        for records in _edf_records(file, head):
            for i in signals:
                gain, offset = head.scale[i]
                part = _whole_numbers(records[:, ends[i] : ends[i + 1]], is_bdf=head.is_bdf)
                columns[i].add(part.reshape(-1) * gain + offset)
            for i in notes:
                for record in records:
                    first = _notes_in(record[ends[i] : ends[i + 1]].tobytes())[:1]
                    begins.append(first[0][0] if first else None)
    clocks, clock_of = _edf_clocks(head, signals, begins)
    began = head.clock_ms
    if began is not None and begins and begins[0]:  # a part of a second after that of the header
        began = round(began + begins[0] * 1000, 3) % 86_400_000
    channels = [
        Channel(
            head.labels[i], columns[i].values(), head.units[i] or None, clock_of[head.samples[i]]
        )
        for i in signals
    ]
    return Recording(_seconds_axis(began), clocks, channels)


def _edf_clocks(
    head: _Edf, signals: list[int], begins: list[float | None]
) -> tuple[list[Clock], dict[int, int]]:
    """Return a clock for each sampling rate. Files of the kind EDF+D have pauses."""
    rates = sorted({head.samples[i] for i in signals}, reverse=True)
    clock_of = {samples: n for n, samples in enumerate(rates)}
    seconds = float(head.seconds) or 1.0
    evenly = np.arange(head.records) * seconds
    known = np.array([evenly[n] if at is None else at for n, at in enumerate(begins)])
    has_pauses = len(known) == head.records and bool(
        (np.abs(known - known[0] - evenly) > 1e-4).any()
    )
    clocks = []
    for samples in rates:
        step = seconds * 1000 / samples
        if not has_pauses:
            clocks.append(Clock(head.records * samples, step))
            continue
        starts = (known - known[0]) * 1000
        if (np.diff(starts) < 0).any():
            raise Unreadable("The parts of this EDF file are not in the order of their times")
        times = (starts[:, None] + np.arange(samples) * step).reshape(-1)
        clocks.append(Clock(len(times), times=times, gap=6 * step))
    return clocks, clock_of


# --- WFDB ----------------------------------------------------------------------------------


@dataclass
class _Signal:
    """A line of a header, about one signal."""

    file: str
    format: int
    per_frame: int
    skew: int  # frames that were recorded before the first one
    skip: int  # bytes before the first sample
    gain: float
    baseline: float
    initial: int  # the value before the first one, for the format that stores differences
    unit: str
    name: str


_SIGNAL = re.compile(r"^(?P<format>\d+)(?:x(?P<per>\d+))?(?::(?P<skew>\d+))?(?:\+(?P<skip>\d+))?$")
_GAIN = re.compile(r"^(?P<gain>[-+\d.eE]+)(?:\((?P<base>-?\d+)\))?(?:/(?P<unit>\S+))?$")
# What stands for a sample that is not there.
_MISSING = {212: -2048, 310: -512, 311: -512, 8: None, 80: -128, 24: -(2**23), 32: -(2**31)}
_FORMATS = (8, 16, 24, 32, 61, 80, 160, 212, 310, 311, 508, 516, 524)
_DIFFERENCES = 8  # the format in which every sample is how much was added to the last one
_MOST = 2**31  # samples in a record. A header can claim any time without a signal
_FLAC = 500  # formats from here on are sound files, with samples of this many bits less


def signal_files(header: str) -> list[str]:
    """Return the files that a WFDB header names, in order: signals, or headers of its segments."""
    lines = _header_lines(header)
    names = [PurePosixPath(line.split()[0]).name for line in lines[1:] if line.split()]
    names = [name for name in dict.fromkeys(names) if name != "~"]
    return [f"{name}.hea" for name in names] if _is_split(lines) else names


def files_of(header: str, read: Callable[[str], str | None]) -> list[str]:
    """Return all files that belong to a record: its signals, or its segments with theirs.

    Args:
        header: The text of its header.
        read: Returns the text of another header beside it, None when it is not there.
    """
    names = signal_files(header)
    if not _is_split(_header_lines(header)):
        return names
    inside = [name for segment in names for name in signal_files(read(segment) or "")]
    return list(dict.fromkeys([*names, *inside]))


def segments_among(paths: Collection[str], read: Callable[[str], str | None]) -> set[str]:
    """Return the headers of segments among the paths of files, which are no records of their own.

    Only headers without signals beside them that are called the same can name segments.
    """
    found = set()
    for path in paths:
        if path.endswith(".hea") and f"{path.removesuffix('.hea')}.dat" not in paths:
            text, folder = read(path) or "", path.rpartition("/")[0]
            if _is_split(_header_lines(text)):
                found |= {f"{folder}/{name}".lstrip("/") for name in signal_files(text)}
    return found


def _is_split(lines: list[str]) -> bool:
    return bool(lines) and "/" in lines[0].split()[0]


def _header_lines(header: str) -> list[str]:
    return [line for line in header.splitlines() if line.strip() and not line.startswith("#")]


def _wfdb_header(text: str) -> tuple[Fraction, int, float | None, list[_Signal]]:
    """Return the frames in a second, how many (0 if unknown), the time of day, and the signals."""
    lines = _header_lines(text)
    record = lines[0].split()
    count = 0 if _is_split(lines) else int(record[1])
    rate = Fraction(re.split(r"[/(]", record[2])[0]) if len(record) > 2 else Fraction(250)
    frames = int(record[3]) if len(record) > 3 else 0
    clock_ms = _time_of_day(record[4]) if len(record) > 4 else None
    signals = []
    for n, line in enumerate(lines[1 : count + 1]):
        words = line.split(maxsplit=8)
        form = _SIGNAL.match(words[1])
        if form is None:
            raise Unreadable(f"The header of this record cannot be read: {line[:80]}")
        gain, base, unit = 200.0, None, "mV"
        if len(words) > 2 and (found := _GAIN.match(words[2])):
            gain = float(found["gain"]) or 200.0
            base = float(found["base"]) if found["base"] else None
            unit = found["unit"] or "mV"
        zero = float(words[4]) if len(words) > 4 else 0.0
        signals.append(
            _Signal(
                PurePosixPath(words[0]).name,
                int(form["format"]),
                int(form["per"] or 1),
                int(form["skew"] or 0),
                int(form["skip"] or 0),
                gain,
                zero if base is None else base,
                int(words[5]) if len(words) > 5 else 0,
                unit,
                words[8].strip() if len(words) > 8 else f"Signal {n + 1}",
            )
        )
    return rate, frames, clock_ms, signals


def _samples(data: NDArray[np.uint8], form: int) -> NDArray[Any]:
    """Return the samples in some bytes, which begin at a whole group of them."""
    if form == 212:
        whole = data[: len(data) // 3 * 3].reshape(-1, 3).astype(np.int16)
        first = whole[:, 0] | (whole[:, 1] & 0x0F) << 8
        second = whole[:, 2] | (whole[:, 1] & 0xF0) << 4
        found = np.stack([first, second], axis=1).reshape(-1)
        rest = data[len(whole) * 3 :].astype(np.int16)
        if len(rest) == 2:  # an odd number of samples
            found = np.append(found, rest[0] | (rest[1] & 0x0F) << 8)
        return np.where(found > 2047, found - 4096, found)
    if form in (310, 311):
        whole = data[: len(data) // 4 * 4].reshape(-1, 4).astype(np.int32)
        if form == 310:
            low, high = whole[:, 0] | whole[:, 1] << 8, whole[:, 2] | whole[:, 3] << 8
            third = (low >> 11 & 0x1F) | (high >> 11 & 0x1F) << 5
            parts = [low >> 1 & 0x3FF, high >> 1 & 0x3FF, third]
        else:
            word = whole[:, 0] | whole[:, 1] << 8 | whole[:, 2] << 16 | whole[:, 3] << 24
            parts = [word & 0x3FF, word >> 10 & 0x3FF, word >> 20 & 0x3FF]
        found = np.stack(parts, axis=1).reshape(-1)
        return np.where(found > 511, found - 1024, found)
    if form == 80:
        return data.astype(np.int16) - 128
    if form == 24:
        return _whole_numbers(data[: len(data) // 3 * 3], is_bdf=True)
    kind = {8: "i1", 16: "<i2", 61: ">i2", 160: "<u2", 32: "<i4"}[form]
    size = np.dtype(kind).itemsize
    found = data[: len(data) // size * size].view(kind)
    return found.astype(np.int32) - 32768 if form == 160 else found


# Bytes and samples of the smallest group that begins and ends at a whole byte.
_GROUPS = {212: (3, 2), 310: (4, 3), 311: (4, 3), 24: (3, 1), 32: (4, 1), 8: (1, 1), 80: (1, 1)}


@dataclass
class _Segment:
    """A part of a record. All of a record that is not split is one."""

    frames: int  # 0 if unknown
    signals: list[_Signal]  # none where nothing was recorded


@dataclass
class _Track:
    """A signal of a record, from its first segment to its last."""

    name: str
    unit: str
    per_frame: int
    column: Column


def read_wfdb(record: Path, folder: Path) -> Recording:
    """Read a WFDB record.

    Args:
        record: A folder with its files.
        folder: Where numbers are kept while they are read.

    Raises:
        Unreadable: If it is damaged, or a file is not there. The message says which.
    """
    headers = {path.name: path.read_text("latin-1") for path in sorted(record.glob("*.hea"))}
    segments = segments_among(headers, headers.get)
    header = next((name for name in headers if name not in segments), None)
    if header is None:
        raise Unreadable("This ZIP has no header (.hea) of a recording")
    try:
        rate, frames, clock_ms, signals = _wfdb_header(headers[header])
        is_split = _is_split(_header_lines(headers[header]))
        parts = _segments_of(header, headers) if is_split else [_Segment(frames, signals)]
    except (ValueError, IndexError) as exc:
        raise Unreadable("The header of this record is damaged") from exc
    by_name = _tracks_of(parts, folder)
    tracks = list(by_name.values())
    if not tracks:
        raise Unreadable("This record has annotations and no signals")
    if is_split and sum(p.frames for p in parts) * sum(t.per_frame for t in tracks) > _MOST:
        raise Unreadable("This record is too long for one item. Split it into several")
    names = {path.name for path in record.iterdir()}
    done = 0
    for part in parts:
        if not part.frames and is_split:
            continue  # it only says which signals there are
        if gone := [s.file for s in part.signals if s.file not in names]:
            raise Unreadable(
                f"The file {gone[0]} is missing. Add it together with {header}, which names it"
            )
        own = {id(signal): by_name[key] for key, signal in _named(part.signals)}
        groups: dict[str, list[_Signal]] = defaultdict(list)
        for signal in part.signals:
            groups[signal.file].append(signal)
        for name, members in groups.items():
            _read_signals(record / name, members, own, part.frames, folder)
        done += part.frames
        if is_split or any(signal.skew for signal in part.signals):
            for track in tracks:
                _fill(track.column, done * track.per_frame)
    rates = sorted({(track.per_frame, track.column.count) for track in tracks}, reverse=True)
    clocks = [Clock(count, float(1000 / (rate * per))) for per, count in rates]
    channels = [
        Channel(t.name, t.column.values(), t.unit, rates.index((t.per_frame, t.column.count)))
        for t in tracks
    ]
    return Recording(_seconds_axis(clock_ms), clocks, channels, frame=float(1000 / rate))


def _segments_of(header: str, headers: dict[str, str]) -> list[_Segment]:
    """Return the segments of a record in their order. ~ is a time in which nothing was recorded."""
    found = []
    for line in _header_lines(headers[header])[1:]:
        name, frames = line.split()[:2]
        if name != "~" and f"{name}.hea" not in headers:
            raise Unreadable(
                f"The file {name}.hea is missing. Add it together with {header}, which names it"
            )
        signals = _wfdb_header(headers[f"{name}.hea"])[3] if name != "~" else []
        found.append(_Segment(int(frames), signals))
    return found


def _tracks_of(parts: list[_Segment], folder: Path) -> dict[tuple[str, int], _Track]:
    """Return the signals of a record by their names. Segments need not have the same ones."""
    tracks: dict[tuple[str, int], _Track] = {}
    for part in parts:
        for key, signal in _named(part.signals):
            if key not in tracks:
                tracks[key] = _Track(signal.name, signal.unit, 1, Column(folder))
            tracks[key].per_frame = max(tracks[key].per_frame, signal.per_frame)
    return tracks


def _named(signals: list[_Signal]) -> Iterator[tuple[tuple[str, int], _Signal]]:
    """Yield signals with their names, counted where several are called the same."""
    seen: dict[str, int] = defaultdict(int)
    for signal in signals:
        yield (signal.name, seen[signal.name]), signal
        seen[signal.name] += 1


def _fill(column: Column, count: int) -> None:
    """Add what is missing up to a number of samples."""
    while column.count < count:
        column.add(np.full(min(count - column.count, _AT_ONCE // 8), np.nan))


def _read_signals(
    path: Path, members: list[_Signal], tracks: dict[int, _Track], frames: int, folder: Path
) -> None:
    """Read the signals of one file, whose samples take turns."""
    form = members[0].format
    if form not in _FORMATS:
        raise Unreadable(f"This record is stored in format {form}, which cannot be read")
    if path.stat().st_size <= members[0].skip:
        raise Unreadable(f"The file {members[0].file} is empty")
    missing = _MISSING.get(form % _FLAC if form > _FLAC else form, -32768)
    in_frame = sum(s.per_frame for s in members)
    left = frames or None
    skewed = {id(s): s.skew * s.per_frame for s in members}
    last = {id(s): s.initial for s in members}
    for values in _pieces(path, members, folder):
        whole = len(values) // in_frame
        if left is not None:
            whole = min(whole, left)
            left -= whole
        table = values[: whole * in_frame].reshape(whole, in_frame)
        at = 0
        for signal in members:
            part = table[:, at : at + signal.per_frame].reshape(-1)
            at += signal.per_frame
            if form == _DIFFERENCES and len(part):
                part = last[id(signal)] + np.cumsum(part, dtype=np.int64)
                last[id(signal)] = int(part[-1])
            before = min(skewed[id(signal)], len(part))
            skewed[id(signal)] -= before
            part = part[before:]
            numbers = (part.astype(np.float64) - signal.baseline) / signal.gain
            if missing is not None:
                numbers[part == missing] = np.nan
            track = tracks[id(signal)]
            if track.per_frame != signal.per_frame:  # measured more often in other segments
                more = np.arange(len(part) * track.per_frame // signal.per_frame)
                numbers = numbers[more * signal.per_frame // track.per_frame]
            track.column.add(numbers)
        if left == 0:
            break


def _pieces(path: Path, members: list[_Signal], folder: Path) -> Iterator[NDArray[Any]]:
    """Yield the samples of a file in pieces, each of which holds whole frames."""
    form, in_frame = members[0].format, sum(s.per_frame for s in members)
    if form > _FLAC:
        yield from _from_flac(path, members, folder)
        return
    data = np.memmap(path, np.uint8, "r", members[0].skip)
    size, _ = _GROUPS.get(form, (2, 1))
    # Pieces that hold whole groups and whole frames.
    piece = size * in_frame * max(1, _AT_ONCE // (size * in_frame * 8))
    for start in range(0, len(data), piece):
        yield _samples(np.asarray(data[start : start + piece]), form)


def _from_flac(path: Path, members: list[_Signal], folder: Path) -> Iterator[NDArray[Any]]:
    """Yield the samples of a FLAC file, in which every signal is a channel."""
    per_frame, count = members[0].per_frame, len(members)
    if any(s.per_frame != per_frame for s in members):
        raise Unreadable(f"The signals in {members[0].file} do not have the same rate")
    raw = folder / f"{path.name}.raw"
    wanted = ("-v", "error", "-y", "-f", "flac", "-i", f"file:{path}", "-f", "s32le", str(raw))
    program = shutil.which("ffmpeg")
    if program is None:
        raise Unreadable("This record is stored as FLAC. Install ffmpeg on the server to read it")
    done = subprocess.run([program, *wanted], stdin=subprocess.DEVNULL, capture_output=True)  # noqa: S603  # no name in it was chosen by anybody
    if done.returncode or not raw.stat().st_size:
        raise Unreadable(f"The file {members[0].file} is damaged")
    data = np.memmap(raw, "<i4", "r")
    if len(data) % count:
        raise Unreadable(f"The file {members[0].file} does not have {count} signals")
    piece = count * per_frame * max(1, _AT_ONCE // (count * per_frame * 4))
    for start in range(0, len(data), piece):
        # ffmpeg fills all 32 bits. Those of a signal in one frame have to lie side by side.
        part = np.asarray(data[start : start + piece]) >> (32 - members[0].format % _FLAC)
        whole = len(part) // (count * per_frame)
        part = part[: whole * count * per_frame].reshape(whole, per_frame, count)
        yield part.swapaxes(1, 2).reshape(-1)
    raw.unlink()


# --- WFDB annotations ----------------------------------------------------------------------

# The symbols of PhysioBank for the codes of its annotation files, by which people know them.
CODES = {
    **{1: "N", 2: "L", 3: "R", 4: "a", 5: "V", 6: "F", 7: "J", 8: "A", 9: "S", 10: "E", 11: "j"},
    **{12: "/", 13: "Q", 14: "~", 16: "|", 18: "s", 19: "T", 20: "*", 21: "D", 22: '"', 23: "="},
    **{24: "p", 25: "B", 26: "^", 27: "t", 28: "+", 29: "u", 30: "?", 31: "!", 32: "[", 33: "]"},
    **{34: "e", 35: "n", 36: "@", 37: "x", 38: "f", 39: "(", 40: ")", 41: "r"},
}
NAMES = {
    **{"N": "Normal beat", "L": "Left bundle branch block beat"},
    **{"R": "Right bundle branch block beat", "a": "Aberrated atrial premature beat"},
    **{"V": "Premature ventricular contraction", "J": "Nodal (junctional) premature beat"},
    **{"F": "Fusion of ventricular and normal beat", "A": "Atrial premature beat"},
    **{"S": "Supraventricular premature beat", "E": "Ventricular escape beat"},
    **{"j": "Nodal (junctional) escape beat", "/": "Paced beat", "Q": "Unclassifiable beat"},
    **{"~": "Change in signal quality", "|": "Isolated QRS-like artifact", "s": "ST change"},
    **{"T": "T-wave change", "*": "Systole", "D": "Diastole", '"': "Comment"},
    **{"=": "Measurement", "p": "P-wave peak", "B": "Bundle branch block beat"},
    **{"^": "Pacemaker artifact", "t": "T-wave peak", "+": "Rhythm change", "u": "U-wave peak"},
    **{"?": "Learning", "!": "Ventricular flutter wave", "[": "Start of ventricular flutter"},
    **{"]": "End of ventricular flutter", "e": "Atrial escape beat"},
    **{"n": "Supraventricular escape beat", "@": "Link to external data"},
    **{"x": "Non-conducted P-wave (blocked APC)", "f": "Fusion of paced and normal beat"},
    **{"(": "Waveform onset", ")": "Waveform end", "r": "R-on-T premature beat"},
}


@dataclass
class Beat:
    """An annotation of a WFDB file."""

    sample: int
    code: int
    subtype: int = 0
    channel: int = 0
    number: int = 0
    text: str = ""


def read_beats(data: bytes) -> tuple[list[Beat], float | None]:
    """Read a WFDB annotation file (.atr and others) in the MIT format.

    Returns:
        The annotations, and the ticks in a second when the file says so and its clock is not
        that of the record.

    Raises:
        Unreadable: If it is no such file.
    """
    beats: list[Beat] = []
    at, sample, channel, number = 0, 0, 0, 0
    rate = None
    while at + 1 < len(data):
        low, high = data[at], data[at + 1]
        at += 2
        code, passed = high >> 2, low | (high & 3) << 8
        if code == 0 and passed == 0:
            break
        if code == 59:  # a long way: 32 bits, the higher half first
            half = int.from_bytes(data[at : at + 2], "little", signed=True)
            sample += (half << 16) + int.from_bytes(data[at + 2 : at + 4], "little")
            at += 4
        elif code == 60:
            number = passed - 1024 if passed > 511 else passed
            if beats:
                beats[-1].number = number
        elif code == 61:
            if beats:
                beats[-1].subtype = passed - 1024 if passed > 511 else passed
        elif code == 62:
            channel = passed
            if beats:
                beats[-1].channel = channel
        elif code == 63:
            text = data[at : at + passed].decode("latin-1").rstrip("\0")
            at += passed + passed % 2
            if beats:
                beats[-1].text = text
                if beats[-1].code == 22 and beats[-1].sample == 0:
                    if found := re.match(r"^## time resolution: ([\d.]+)", text):
                        rate = float(found[1])
                    if text.startswith("##"):
                        beats.pop()
        elif code < 50:
            sample += passed
            if code:  # without one only time passes, as behind what WFDB says about a file
                beats.append(Beat(sample, code, 0, channel, number))
        else:
            raise Unreadable("This is not a readable WFDB annotation file")
    else:  # any text can be read as beats, but only such a file says where they end
        raise Unreadable("This is not a readable WFDB annotation file")
    return beats, rate


def write_beats(beats: list[Beat], rate: float | None = None) -> bytes:
    """Return annotations as a WFDB file in the MIT format.

    Args:
        beats: The annotations, in order.
        rate: The ticks in a second, to say so in the file. Without it they are the frames of the
            record that the file lies beside.
    """
    out = bytearray()

    def word(code: int, value: int) -> None:
        out.extend((value & 0xFF, code << 2 | value >> 8 & 3))

    last, channel, number = 0, 0, 0
    if rate:
        # WFDB writes it like this: a comment, one tick back, and a tick without an annotation.
        said = f"## time resolution: {rate:.12g}".encode()
        word(22, 0)
        word(63, len(said))
        out.extend(said + bytes(len(said) % 2))
        word(59, 0)
        out.extend(b"\xff\xff\xff\xff")
        word(0, 1)
    for beat in beats:
        passed = beat.sample - last
        if passed > 1023:
            word(59, 0)
            out.extend(
                (passed >> 16).to_bytes(2, "little") + (passed & 0xFFFF).to_bytes(2, "little")
            )
            passed = 0
        word(beat.code, passed)
        last = beat.sample
        if beat.subtype:
            word(61, beat.subtype & 0x3FF)
        if beat.channel != channel:
            word(62, beat.channel & 0x3FF)
            channel = beat.channel
        if beat.number != number:
            word(60, beat.number & 0x3FF)
            number = beat.number
        if beat.text:
            text = beat.text.encode("latin-1", "replace")[:1023]
            word(63, len(text))
            out.extend(text + bytes(len(text) % 2))
    out.extend(b"\0\0")
    return bytes(out)
