"""Time series: how the times of labels relate to those in the file, and what an item says of it.

A label counts milliseconds from the first sample, however the file counts: in seconds, in
nanoseconds since 1970, in dates, or in something that is no time at all, such as nanometres or
metres of depth. The axis of an item says how to get from one to the other, so exports are written
in the numbers of the file, and labels that come in may use them.
"""

import json
import math
import re
import struct
from datetime import UTC, datetime, timedelta
from typing import Any, Literal

import numpy as np
import obstore
from numpy.typing import NDArray
from pydantic import Field

from openannotate_server.schemas import Out
from openannotate_server.storage import own

Times = NDArray[np.float64]

_EPOCH = datetime(1970, 1, 1, tzinfo=UTC)
_CLOCK = re.compile(r"^(-?)(?:(\d+):)?(\d+):(\d+(?:\.\d*)?)$")


class Axis(Out):
    """What runs from left to right."""

    kind: Literal["date", "time", "number", "row"] = Field(
        description="date: points in time. time: since the start. number: something else, such "
        "as a wavelength. row: the file says nothing, so its rows are counted"
    )
    name: str | None = Field(None, description="Name of the column")
    unit: str | None = Field(
        None,
        description="What the numbers of the file count: ns, us, ms, s, or the unit of another "
        "axis. null when it writes dates (2026-01-31T12:00:00) or clock times (0:01:30)",
    )
    start: float | str = Field(
        0, description="The first number in the file, as text when it is too long for a float"
    )
    epoch_ms: float | None = Field(None, description="For dates, when the first sample was taken")
    utc: bool = Field(False, description="The dates are in UTC, and not in a local time")
    ms: float = Field(1000, description="Milliseconds in the time of labels for one unit")
    clock_ms: float | None = Field(
        None,
        description="Of a recording that counts seconds and says at what time of day it began: "
        "milliseconds from midnight to the first sample",
    )


class Clock(Out):
    """When the samples of some channels were taken."""

    count: int
    step: float | None = Field(description="Milliseconds between samples, null when that varies")
    gap: float | None = Field(
        None, description="When the time between two samples is longer, some are missing"
    )


class Channel(Out):
    """One thing that was measured."""

    name: str
    unit: str | None = None
    clock: int = 0


class Series(Out):
    """What a time series is made of."""

    axis: Axis
    length: float = Field(description="Milliseconds from the first sample to the end of the last")
    clocks: list[Clock]
    channels: list[Channel]
    reversed: bool = Field(False, description="The rows of the file begin with the latest")
    frame: float | None = Field(
        None,
        description="For WFDB records, the milliseconds of a frame. Annotation files count frames, "
        "also where a signal has several samples in each",
    )


def own_time(axis: dict[str, Any], ms: float) -> str | int | float:
    """Return a time of a label the way the file writes it."""
    if axis["unit"] is None and axis.get("epoch_ms") is not None:
        at = _EPOCH + timedelta(microseconds=round((axis["epoch_ms"] + ms) * 1000))
        exact = "microseconds" if at.microsecond % 1000 else "milliseconds"
        text = at.replace(tzinfo=None).isoformat(timespec=exact if at.microsecond else "seconds")
        return text + ("Z" if axis.get("utc") else "")
    if axis["unit"] is None and axis["kind"] == "time":
        return clock_text(float(axis["start"]) * 1000 + ms)
    passed = ms / axis["ms"]
    if isinstance(axis["start"], str):
        return int(axis["start"]) + round(passed)
    value = axis["start"] + passed
    # Floats add dust: 0.1 + 0.2 is not 0.3. Labels are exact to a microsecond.
    digits = max(0, math.ceil(math.log10(axis["ms"])) + 3)
    value = round(value, min(digits, 15))
    return int(value) if value == int(value) and abs(value) < 2**53 else value


def time_of_day(axis: dict[str, Any], ms: float) -> str | None:
    """Return when it was on the clock on the wall, such as 22:47:05, if the recording says so."""
    began = axis.get("clock_ms")
    if began is None:
        began = axis.get("epoch_ms")
    if began is None:
        return None
    micros = round((began + ms) * 1000) % 86_400_000_000
    minutes, rest = divmod(micros, 60_000_000)
    seconds = f"{rest / 1e6:09.6f}".removesuffix("000").removesuffix(".000")
    return f"{minutes // 60:02}:{minutes % 60:02}:{seconds}"


def ms_of(axis: dict[str, Any], value: str | float) -> float:
    """Return the time of a label for a time as the file writes it, or as a number of its unit.

    Raises:
        ValueError: If it is no such time.
    """
    if isinstance(value, str):
        value = value.strip()
        if clock := _CLOCK.match(value):
            sign, hours, minutes, seconds = clock.groups()
            passed = int(hours or 0) * 3600 + int(minutes) * 60 + float(seconds)
            return round((-passed if sign else passed) * 1000 - _start(axis) * 1000, 3)
        try:
            value = int(value)
        except ValueError:
            try:
                value = float(value)
            except ValueError:
                return _ms_of_date(axis, value)
    if isinstance(axis["start"], str):
        whole = int(axis["start"])
        passed = value - whole if isinstance(value, int) else value - float(whole)
        return round(passed * axis["ms"], 3)
    return round((value - axis["start"]) * axis["ms"], 3)


def _start(axis: dict[str, Any]) -> float:
    return float(axis["start"]) if axis["kind"] == "time" else 0


def _ms_of_date(axis: dict[str, Any], text: str) -> float:
    if axis.get("epoch_ms") is None:
        raise ValueError(f"{text!r} is no number, and this recording has no dates")
    try:
        at = datetime.fromisoformat(text)
    except ValueError:
        raise ValueError(f"{text!r} is not a time like 2026-01-31T12:00:00") from None
    at = at.replace(tzinfo=UTC) if at.tzinfo is None else at
    return round((at - _EPOCH) / timedelta(microseconds=1) / 1000 - axis["epoch_ms"], 3)


def clock_text(ms: float) -> str:
    """Write a time since the start as 1:02:03.456, or 2:03.456 below an hour."""
    micros = round(abs(ms) * 1000)
    minutes, rest = divmod(micros, 60_000_000)
    hours, minutes = divmod(minutes, 60)
    seconds = f"{rest / 1e6:09.6f}"
    seconds = seconds.removesuffix("000")
    front = f"{hours}:{minutes:02}" if hours else str(minutes)
    return f"{'-' if ms < 0 else ''}{front}:{seconds}"


def main_clock(series: dict[str, Any]) -> int:
    """Return the number of the clock that ticks most often, whose samples are the rows."""
    counts = [clock["count"] for clock in series["clocks"]]
    return counts.index(max(counts))


async def times_in(view_key: str) -> Times | None:
    """Return when each sample was taken, or None when they are evenly spaced.

    The copy for the editor has these times, see write_copy in media/series.py.
    """
    store = own().store
    start = bytes(await obstore.get_range_async(store, view_key, start=0, length=8))
    (length,) = struct.unpack("<I", start[4:])
    header = json.loads(
        bytes(await obstore.get_range_async(store, view_key, start=8, length=length))
    )
    number = main_clock(header)
    clock = header["clocks"][number]
    if clock["step"] is not None:
        return None
    level = clock["levels"][0]
    each = 8 + 4 * sum(c["clock"] == number for c in header["channels"])
    firsts = np.arange(0, level["count"], level["block"])
    starts = 8 + length + level["at"] + firsts * each
    lengths = np.minimum(level["block"], level["count"] - firsts) * 8
    parts = await obstore.get_ranges_async(
        store, view_key, starts=starts.tolist(), lengths=lengths.tolist()
    )
    return np.frombuffer(b"".join(bytes(p) for p in parts), "<f8")


def ms_of_row(clock: dict[str, Any], length: float, times: Times | None, row: int) -> float:
    """Return when a row of the file begins. The one after the last begins when it ends."""
    if clock["step"] is not None:
        return round(row * clock["step"], 3)
    assert times is not None
    return length if row >= len(times) else round(float(times[row]), 3)


def covered(times: Times, start: float, end: float) -> slice:
    """Return the samples that a label is about: those from its start to before its end.

    A moment is about the sample nearest to it.
    """
    if end > start:
        first, last = np.searchsorted(times, [start - 5e-4, end - 5e-4])
        return slice(int(first), int(last))
    after = int(np.searchsorted(times, start))
    near = [i for i in (after - 1, after) if 0 <= i < len(times)]
    best = min(near, key=lambda i: abs(times[i] - start))
    return slice(best, best + 1)
