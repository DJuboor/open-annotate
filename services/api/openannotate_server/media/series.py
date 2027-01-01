"""Time series: writes the copy of a recording for the editor, and draws its picture.

The files are read by sheets.py and signals.py. The layout of the copy is described in the
docstring of openannotate_server.media.
"""

import json
import shutil
import struct
import zipfile
import zlib
from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image, ImageDraw

from openannotate_server.media.files import Measured, Unreadable, unreadable
from openannotate_server.media.images import save_thumbnail
from openannotate_server.media.recordings import Channel, Clock, Recording, Values
from openannotate_server.media.sheets import read_sheet, read_workbook
from openannotate_server.media.signals import is_edf, read_edf, read_wfdb
from openannotate_server.rows import format_of

_REDUCED = 8  # samples, or buckets of the level below, in a bucket
_OVERVIEW = 4096  # buckets of the coarsest level at most
_BLOCK_BYTES = 512 * 1024
_SAMPLE, _BUCKET = 4, 8  # bytes for each channel
_MOST_CHANNELS = 2000
_AT_ONCE = 1 << 20

_BACKGROUND = (17, 24, 39)
# The colors of the traces, as in the editor when it is dark. They are not those of classes.
_TRACES = ((96, 165, 250), (45, 212, 191), (251, 191, 36), (244, 114, 182), (167, 139, 250))
_THUMB = (512, 384)
_MOST_DRAWN = 8
_WAVES = 75  # samples in a second, from where the shape of a wave is what matters
_STRETCH = 1200  # samples


@dataclass
class _Prepared:
    """A channel on its way into the file."""

    offset: float
    low: float
    high: float
    typical: tuple[float, float]
    levels: list[NDArray[np.float32]] = field(default_factory=list)  # finest first, low and high


def _reduced(low: Values, high: Values) -> tuple[Values, Values]:
    """Return the lowest and highest of every eight buckets."""
    whole = len(low) // _REDUCED * _REDUCED
    parts = [(low[:whole].reshape(-1, _REDUCED), high[:whole].reshape(-1, _REDUCED))]
    if whole < len(low):
        parts.append((low[None, whole:], high[None, whole:]))
    lows = [np.fmin.reduce(a, axis=1) for a, _ in parts]
    highs = [np.fmax.reduce(b, axis=1) for _, b in parts]
    return np.concatenate(lows), np.concatenate(highs)


def _levels_of(count: int) -> int:
    """Return how many times samples are reduced until an overview is left."""
    levels = 0
    while count > _OVERVIEW:
        count = -(-count // _REDUCED)
        levels += 1
    return levels


def _prepare(values: Values, levels: int) -> _Prepared:
    pieces = [
        _reduced(values[i : i + _AT_ONCE], values[i : i + _AT_ONCE])
        for i in range(0, len(values), _AT_ONCE)
    ]
    lows = np.concatenate([a for a, _ in pieces]) if pieces else np.zeros(0)
    highs = np.concatenate([b for _, b in pieces]) if pieces else np.zeros(0)
    if not np.isfinite(lows).any():
        return _Prepared(
            0,
            0,
            0,
            (0, 0),
            [np.full((_size(len(values), n), 2), np.nan, np.float32) for n in range(1, levels + 1)],
        )
    low, high = float(np.nanmin(lows)), float(np.nanmax(highs))
    # A float32 has seven digits. They go to what changes when all values are far from zero.
    offset = low if max(abs(low), abs(high)) > 64 * (high - low) > 0 else 0.0
    found = _Prepared(offset, low, high, _usual(values, lows, highs))
    for n in range(levels):
        if n:
            lows, highs = _reduced(lows, highs)
        found.levels.append(np.stack([lows - offset, highs - offset], axis=1).astype(np.float32))
    return found


def _usual(values: Values, lows: Values, highs: Values) -> tuple[float, float]:
    """Return between which values a channel lies most of the time, for the scale it opens with.

    Where nothing changes, a sensor was off or at its limit. That would flatten all the rest.
    """
    at = np.arange(0, len(values), max(1, len(values) // 100_000))
    lows, highs = _reduced(lows, highs)
    changes = (highs > lows)[at // _REDUCED**2]
    some = np.asarray(values[at[changes]] if changes.any() else values[at])
    some = some[np.isfinite(some)]
    if not len(some):
        return float(np.nanmin(lows)), float(np.nanmax(highs))
    low, high = np.quantile(some, (0.005, 0.995))
    return float(low), float(high)


def _size(count: int, level: int) -> int:
    for _ in range(level):
        count = -(-count // _REDUCED)
    return count


def _block(channels: int, bytes_each: int) -> int:
    """Return how many buckets lie together, so that a part of the file has a handy size."""
    block = 65536
    while block > 1024 and block * channels * bytes_each > _BLOCK_BYTES:
        block //= 2
    return block


def _times_at(clock: Clock, level: int, start: int, end: int) -> bytes:
    """Return when buckets begin and end, or when samples were taken."""
    assert clock.times is not None
    if level == 0:
        return np.asarray(clock.times[start:end], "<f8").tobytes()
    size = _REDUCED**level
    firsts = np.arange(start, end) * size
    lasts = np.minimum(firsts + size, clock.count) - 1
    return np.stack([clock.times[firsts], clock.times[lasts]], axis=1).astype("<f8").tobytes()


def write_copy(recording: Recording, path: Path) -> list[_Prepared]:
    """Write the copy for the editor, and return what was found out about each channel."""
    most = [_levels_of(clock.count) for clock in recording.clocks]
    prepared = [_prepare(c.values, most[c.clock]) for c in recording.channels]
    clocks: list[dict[str, Any]] = []
    members = [
        [i for i, c in enumerate(recording.channels) if c.clock == n]
        for n in range(len(recording.clocks))
    ]
    order: list[tuple[int, int]] = []  # the overviews of all clocks, then finer ones
    for back in range(max(most) + 1):
        order += [(n, top - back) for n, top in enumerate(most) if top - back >= 0]
    at = 0
    for n, clock in enumerate(recording.clocks):
        clocks.append(
            {"count": clock.count, "step": clock.step, "gap": clock.gap, "levels": []}
            | {"levels": [{} for _ in range(most[n] + 1)]}
        )
    for n, level in order:
        clock, count = recording.clocks[n], _size(recording.clocks[n].count, level)
        each = _BUCKET if level else _SAMPLE
        times = 0 if clock.times is None else 2 * each
        clocks[n]["levels"][level] = {
            "at": at,
            "count": count,
            "block": _block(len(members[n]) + (2 if times else 0), each),
        }
        size = count * (times + each * len(members[n]))
        at += size + -size % 8
    header = {
        "version": 1,
        "axis": recording.axis,
        "length": length_of(recording),
        "reversed": recording.reversed,
        "clocks": clocks,
        "channels": [
            {"name": c.name, "unit": c.unit, "clock": c.clock, "offset": p.offset}
            | {"low": p.low, "high": p.high, "typical": p.typical}
            for c, p in zip(recording.channels, prepared, strict=True)
        ],
    }
    text = json.dumps(header, ensure_ascii=False, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 8)
    with path.open("wb") as file:
        file.write(b"OATS" + struct.pack("<I", len(text)) + text)
        for n, level in order:
            info, clock = clocks[n]["levels"][level], recording.clocks[n]
            written = 0
            for start in range(0, info["count"], info["block"]):
                end = min(start + info["block"], info["count"])
                parts = [] if clock.times is None else [_times_at(clock, level, start, end)]
                for i in members[n]:
                    if level:
                        part = prepared[i].levels[level - 1][start:end]
                    else:
                        values = recording.channels[i].values[start:end]
                        part = (values - prepared[i].offset).astype("<f4")
                    parts.append(part.tobytes())
                block = b"".join(parts)
                written += file.write(block)
            file.write(bytes(-written % 8))
    return prepared


def length_of(recording: Recording) -> float:
    """Return the milliseconds from the first sample to the end of the last."""
    return round(max(clock.end for clock in recording.clocks), 3)


_LONGEST_PAUSES = 4  # times the samples, when they are put at even distances


def _evenly(times: Values, values: Values, gap: float | None) -> tuple[Values, float]:
    """Return values at even distances in time, which are not there in pauses, and the distance."""
    span = float(times[-1] - times[0])
    step = max(float(np.median(np.diff(times))), span / (_LONGEST_PAUSES * len(times)))
    even = np.arange(times[0], times[-1] + step / 2, step)
    found = np.interp(even, times, values)
    if gap is not None:
        after = np.clip(np.searchsorted(times, even), 1, len(times) - 1)
        found[times[after] - times[after - 1] > gap] = np.nan
    return found, step


def names_in(copy: Path) -> list[str]:
    """Return what the channels of a copy are called, in their order."""
    head, _ = _head(np.memmap(copy, np.uint8, "r"))
    return [channel["name"] for channel in head["channels"]]


def _head(data: NDArray[np.uint8]) -> tuple[dict[str, Any], int]:
    """Return the header of a copy, and how many bytes it has."""
    (length,) = struct.unpack("<I", data[4:8].tobytes())
    return json.loads(data[8 : 8 + length].tobytes()), length


def channels_in(copy: Path, names: Collection[str] | None = None) -> Iterator[tuple[Values, float]]:
    """Yield the samples of each channel of a copy at even distances, and how many in a second.

    Args:
        copy: The copy for the editor.
        names: The channels to read, when not all of them are needed. They come in the order of
            the recording.
    """
    data = np.memmap(copy, np.uint8, "r")
    head, length = _head(data)
    members: dict[int, list[int]] = {}
    for i, channel in enumerate(head["channels"]):
        members.setdefault(channel["clock"], []).append(i)
    for i, channel in enumerate(head["channels"]):
        if names is not None and channel["name"] not in names:
            continue
        clock, beside = head["clocks"][channel["clock"]], members[channel["clock"]]
        level, before = clock["levels"][0], 0 if clock["step"] else 8
        width = before + 4 * len(beside)  # bytes for the time and the values of each moment

        def column(at: int, kind: str, level: Any = level, width: int = width) -> Values:
            """Return what is this many bytes after the beginning of each moment."""
            found, start = [], 8 + length + level["at"]
            for first in range(0, level["count"], level["block"]):
                count = min(level["block"], level["count"] - first)
                found.append(np.frombuffer(data, kind, count, start + at * count))
                start += width * count
            return np.concatenate(found).astype(np.float64)

        values = column(before + 4 * beside.index(i), "<f4") + channel["offset"]
        if step := clock["step"]:
            yield values, 1000 / step
        else:
            values, step = _evenly(column(0, "<f8"), values, clock["gap"])
            yield values, 1000 / step


# --- The picture ---------------------------------------------------------------------------


def _drawn(recording: Recording) -> list[int]:
    """Return the channels that a small picture shows: those where most happens, in their order."""
    alive = [
        i
        for i, c in enumerate(recording.channels)
        if len(some := np.asarray(c.values[:: max(1, len(c.values) // 5000)]))
        and np.isfinite(some).any()
        and np.nanmax(some) > np.nanmin(some)
    ]
    return alive[:_MOST_DRAWN]


def draw(recording: Recording) -> Image.Image:
    """Draw the channels one below the other, from the beginning to the end of the recording.

    Of an ECG or sound of half an hour nothing would be seen but a band. When there are that many
    samples in a second, a short stretch from the middle shows what it is.
    """
    width, height, margin = _THUMB[0] * 2, _THUMB[1] * 2, 28
    shown = [recording.channels[i] for i in _drawn(recording)]
    inside = width - 2 * margin
    start, end = 0.0, length_of(recording)
    clocks = [recording.clocks[c.clock] for c in shown]
    if clocks and recording.axis["kind"] in ("date", "time"):
        fastest = max(clocks, key=lambda clock: clock.count)
        if fastest.count > max(8 * _STRETCH, _WAVES * (end - start) / 1000):
            start, end = _stretch(fastest)
    strokes = [list(_strokes(c, recording, start, end, inside)) for c in shown]
    image = Image.new("RGB", (width, height), _BACKGROUND)
    pen = ImageDraw.Draw(image)
    for row, pieces in enumerate(strokes):
        top = margin + row * (height - 2 * margin) / len(shown)
        tall = (height - 2 * margin) / len(shown) * 0.86
        color = _TRACES[row % len(_TRACES)]
        for xs, ys in pieces:
            points = [(margin + x, top + (1 - y) * tall) for x, y in zip(xs, ys, strict=True)]
            if len(points) > 1:
                pen.line(points, fill=color, width=3, joint="curve")
            else:
                x, y = points[0]
                pen.ellipse((x - 2, y - 2, x + 2, y + 2), fill=color)
    return image


def _stretch(clock: Clock) -> tuple[float, float]:
    """Return a short time from the middle of a recording, or elsewhere if it paused then."""
    found = []
    for part in (4, 5, 3, 6, 2):
        first = clock.count * part // 8
        last = min(first + _STRETCH, clock.count - 1)
        if clock.step is not None:
            return first * clock.step, last * clock.step
        assert clock.times is not None
        found.append((float(clock.times[first]), float(clock.times[last])))
    return min(found, key=lambda ends: ends[1] - ends[0])


def _strokes(
    channel: Channel, recording: Recording, start: float, end: float, width: int
) -> Iterator[tuple[Values, Values]]:
    """Yield the lines of a channel, with x in pixels and y from 0 to 1. Gaps separate them."""
    clock, values = recording.clocks[channel.clock], channel.values
    if clock.step is not None:
        first, last = int(start / clock.step), min(int(end / clock.step) + 1, clock.count)
    else:
        assert clock.times is not None
        first, last = (int(n) for n in np.searchsorted(clock.times, [start, end + 1e-3]))
    if last <= first:
        return
    size = max(1, (last - first) // (width // 2))
    starts = np.arange(first, last, size)
    times = np.asarray(starts * clock.step if clock.times is None else clock.times[starts])
    part = np.asarray(values[first:last])
    low = np.fmin.reduceat(part, starts - first)
    high = np.fmax.reduceat(part, starts - first)
    seen = np.isfinite(low)
    if not seen.any():
        return
    least, most = np.quantile(low[seen], 0.002), np.quantile(high[seen], 0.998)
    spread = max(most - least, 1e-12)
    xs = np.repeat((times - start) / (end - start) * width, 2)
    ys = np.clip((np.stack([low, high], axis=1).ravel() - least) / spread, 0, 1)
    far = np.zeros(len(starts), bool)
    if clock.gap is not None:
        far[1:] = np.diff(times) > max(clock.gap, 3 * (end - start) / width)
    breaks = np.flatnonzero(~seen | far)
    for some in np.split(np.arange(len(starts)), breaks):
        there = some[seen[some]]
        if len(there):
            both = np.stack([there * 2, there * 2 + 1], axis=1).ravel()
            yield xs[both], ys[both]


# --- An item -------------------------------------------------------------------------------


def measure_series(
    path: Path, media_type: str, folder: Path, rate: float | None = None
) -> Measured:
    """Read a recording, and make its copy for the editor and its picture.

    Args:
        path: The file, or the folder with the files of a WFDB record.
        media_type: The type that the item says it has.
        folder: Where the files go.
        rate: Samples a second, for tables that do not say when anything was measured.

    Raises:
        Unreadable: If it is no time series. The message says what to change.
    """
    parts = folder / "columns"
    parts.mkdir(exist_ok=True)
    if path.is_dir():
        return write_recording(read_wfdb(path, parts), folder)
    with path.open("rb") as file:
        start = file.read(256)
        file.seek(0)
        is_workbook = format_of(file, path.name) == "excel"
    if is_workbook:
        return write_recording(read_workbook(path, parts, rate), folder)
    if start.startswith(b"PK"):
        return write_recording(read_wfdb(_unpacked(path, folder), parts), folder)
    if is_edf(start):
        return write_recording(read_edf(path, parts), folder)
    if start.startswith(b"PAR1"):
        kind = ".parquet"
    elif start.lstrip().startswith(b"{"):
        kind = ".jsonl"
    else:
        kind = ".csv"
    if media_type in ("application/x-edf", "application/x-wfdb"):
        raise unreadable(media_type)
    return write_recording(read_sheet(path, kind, parts, rate), folder)


def _unpacked(path: Path, folder: Path) -> Path:
    """Unpack the files of a WFDB record, by their names alone."""
    target = folder / "record"
    target.mkdir()
    try:
        with zipfile.ZipFile(path) as archive:
            for member in archive.infolist():
                name = PurePosixPath(member.filename).name
                if member.is_dir() or not name:
                    continue
                with archive.open(member) as source, (target / name).open("wb") as file:
                    shutil.copyfileobj(source, file, 1 << 20)
    except (zipfile.BadZipFile, zlib.error, EOFError, NotImplementedError) as exc:
        raise Unreadable("This is not a readable ZIP file") from exc
    return target


def write_recording(recording: Recording, folder: Path) -> Measured:
    """Make the copy and the picture of a recording.

    Raises:
        Unreadable: If nothing in it can be shown.
    """
    if not recording.channels or max(clock.count for clock in recording.clocks) == 0:
        raise Unreadable("This file has no columns of numbers to show")
    if len(recording.channels) > _MOST_CHANNELS:
        raise Unreadable(
            f"This file has {len(recording.channels):,} channels, and at most "
            f"{_MOST_CHANNELS:,} can be shown. Split it into several files"
        )
    _name_apart(recording.channels)
    view = folder / "series.oats"
    write_copy(recording, view)
    length = length_of(recording)
    picture = draw(recording)
    series = {
        "axis": recording.axis,
        "length": length,
        "clocks": [{"count": c.count, "step": c.step, "gap": c.gap} for c in recording.clocks],
        "channels": [
            {"name": c.name, "unit": c.unit, "clock": c.clock} for c in recording.channels
        ],
        "reversed": recording.reversed,
    }
    if recording.frame:
        series["frame"] = recording.frame
    values: dict[str, Any] = {
        "notes": recording.notes,
        "duration_ms": max(1, round(length)),
        "series": series,
        "signals": {
            "channels": len(recording.channels),
            "samples": max(clock.count for clock in recording.clocks),
        },
    }
    return Measured(values, {"view_key": view, "thumb_key": save_thumbnail(picture, folder)})


def _name_apart(channels: Sequence[Channel]) -> None:
    """Give every channel a name of its own, as labels call channels by their names."""
    seen: dict[str, int] = {}
    for channel in channels:
        name = channel.name = channel.name.strip() or "Channel"
        seen[name] = seen.get(name, 0) + 1
        if seen[name] > 1:
            channel.name = f"{name} ({seen[name]})"
