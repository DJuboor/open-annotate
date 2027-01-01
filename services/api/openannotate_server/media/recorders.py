"""What a recorder wrote into a WAV file: when and where it stood, as metadata.

Recorders for birds and bats write GUANO (https://guano-md.org), lines of text in a part of the file
of its own. An AudioMoth writes a sentence into the comment.
"""

import contextlib
import math
import re
from collections.abc import Iterator
from datetime import datetime
from pathlib import Path
from typing import Any, BinaryIO

_LONGEST = 1 << 16  # bytes of a part with text
_LONGEST_NAME = 100
_LARGE = 0xFFFFFFFF  # the size is in ds64, in files of more than 4 GB
_AUDIOMOTH = re.compile(
    r"Recorded at (\d\d:\d\d:\d\d) (\d\d)/(\d\d)/(\d{4}) \(UTC(?:([+-])(\d{1,2})(?::(\d\d))?)?\)"
)


def recorder_facts(path: Path) -> dict[str, Any]:
    """Return where, when and with what a recording was made, in the names that photos use.

    Files without it, and broken ones, say nothing. See photo_facts in images.py.
    """
    found: dict[str, Any] = {}
    with contextlib.suppress(Exception), path.open("rb") as file:
        for name, content in _parts(file):
            text = content.decode("utf-8", errors="replace")
            found |= _from_guano(text) if name == b"guan" else _from_comment(text)
    return found


def _parts(file: BinaryIO) -> Iterator[tuple[bytes, bytes]]:
    """Yield the parts of a WAV file that can hold text about it."""
    start = file.read(12)
    if start[:4] not in (b"RIFF", b"RF64") or start[8:] != b"WAVE":
        return
    large = 0
    while len(head := file.read(8)) == 8:
        name, size = head[:4], int.from_bytes(head[4:], "little")
        size = large if size == _LARGE else size
        after = file.tell() + size + size % 2
        if name == b"ds64":
            large = int.from_bytes(file.read(16)[8:], "little")
        elif name in (b"guan", b"LIST") and size <= _LONGEST:
            yield name, file.read(size)
        file.seek(after)


def _from_guano(text: str) -> dict[str, Any]:
    lines = (line.partition(":") for line in text.split("\n"))
    given = {name.strip(): value.strip("\0 \r") for name, _, value in lines}
    names = {"maker": given.get("Make"), "model": given.get("Model")}
    found: dict[str, Any] = {k: v[:_LONGEST_NAME] for k, v in names.items() if v}
    with contextlib.suppress(KeyError, ValueError):
        found["taken_at"] = datetime.fromisoformat(given["Timestamp"]).isoformat()
    with contextlib.suppress(KeyError, ValueError):
        latitude, longitude = map(float, given["Loc Position"].split())
        is_place = abs(latitude) <= 90 and abs(longitude) <= 180
        if is_place and (latitude, longitude) != (0, 0):  # what some write before they know
            found |= {"latitude": latitude, "longitude": longitude}
            height = float(given["Loc Elevation"])
            found |= {"altitude_m": height} if math.isfinite(height) else {}
    return found


def _from_comment(text: str) -> dict[str, Any]:
    match = _AUDIOMOTH.search(text)
    if not match:
        return {}
    time, day, month, year, sign, hours, minutes = match.groups()
    zone = f"{sign or '+'}{int(hours or 0):02}:{minutes or '00'}"
    taken = datetime.fromisoformat(f"{year}-{month}-{day}T{time}{zone}")
    return {"taken_at": taken.isoformat(), "model": "AudioMoth"}
