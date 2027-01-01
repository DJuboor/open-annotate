"""Scans that stay open while somebody points at things in them, as protocol.py describes.

A model that outlines in three dimensions only has to be a Scan, see examples/sam_med3d.py. What is
here keeps the scans of several people apart, forgets those that nobody uses any more, and sends
only the slices that changed.

This module needs openannotate-sdk, which reads the copies of scans that models get.
"""

import secrets
import threading
import time
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from typing import Protocol

import numpy as np
from fastapi import HTTPException
from numpy.typing import NDArray
from openannotate import files as copies

from openannotate_ml import shapes
from openannotate_ml.files import Files
from openannotate_ml.protocol import (
    Mark,
    Outlined,
    OutlinedSlice,
    Session,
    SessionRequest,
)

Solid = NDArray[np.bool_]  # slices x height x width


class Scan(Protocol):
    """A scan that a model is ready to be asked about. One thing is outlined at a time."""

    def mark(self, mark: Mark) -> Solid:
        """Take one more mark, and return all of the thing."""
        ...

    def undo(self) -> Solid:
        """Forget the last mark, and return the thing as it was before."""
        ...

    def clear(self) -> None:
        """Forget all marks."""
        ...

    def close(self) -> None:
        """Nobody needs it any more."""
        ...


@dataclass
class _Open:
    scan: Scan
    shape: tuple[int, int, int]
    shown: dict[int, NDArray[np.bool_]] = field(default_factory=dict)  # slices with something on it
    lock: threading.Lock = field(default_factory=threading.Lock)
    used_at: float = field(default_factory=time.monotonic)


class Sessions:
    """The scans that are open now."""

    def __init__(
        self,
        files: Files,
        look: Callable[[copies.Volume], Scan],
        *,
        at_most: int = 4,
        idle_seconds: float = 600,
    ) -> None:
        """Keep scans open.

        Args:
            files: Fetches them.
            look: Gets a model ready for a scan.
            at_most: How many fit into memory. One more takes the place of the one that was not
                used for the longest time.
            idle_seconds: How long one stays open that nobody uses.
        """
        self._files, self._look = files, look
        self._at_most, self._idle = at_most, idle_seconds
        self._open: dict[str, _Open] = {}
        self._lock = threading.Lock()

    def start(self, request: SessionRequest) -> Session:
        """Open a scan."""
        volume = copies.read(self._files.path(request.item).read_bytes())
        if not isinstance(volume, copies.Volume) or volume.values.ndim != 3:
            raise HTTPException(422, "This is no scan in shades of gray.")
        self._make_room(self._at_most - 1)
        scan = self._look(volume)
        session = Session(id=secrets.token_urlsafe(24))
        with self._lock:
            self._open[session.id] = _Open(scan, volume.values.shape)
        return session

    def mark(self, id_: str, mark: Mark) -> Outlined:
        """Take one more mark."""
        with self._use(id_) as now:
            size = now.shape[2], now.shape[1], now.shape[0]
            for place in mark.places:
                if not all(0 <= x <= n for x, n in zip(place, size, strict=True)):
                    raise HTTPException(422, "A place lies outside of the scan.")
            return _changes(now, now.scan.mark(mark))

    def undo(self, id_: str) -> Outlined:
        """Take the last mark back."""
        with self._use(id_) as now:
            return _changes(now, now.scan.undo())

    def clear(self, id_: str) -> Outlined:
        """Get ready for another thing in the same scan."""
        with self._use(id_) as now:
            now.scan.clear()
            return _changes(now, None)

    def end(self, id_: str) -> None:
        """Close a scan. Nothing happens when it is closed already."""
        with self._lock:
            gone = self._open.pop(id_, None)
        if gone:
            with gone.lock:
                gone.scan.close()

    @contextmanager
    def _use(self, id_: str) -> Iterator[_Open]:
        self._make_room(self._at_most)
        now = self._open.get(id_)
        if now is None:
            raise HTTPException(404, "This scan is not open any more.")
        with now.lock:  # clicks come one after the other, also from two windows
            now.used_at = time.monotonic()
            yield now
            now.used_at = time.monotonic()

    def _make_room(self, left: int) -> None:
        """Close what nobody used for long, and the longest unused ones beyond this many."""
        with self._lock:
            by_age = sorted(self._open, key=lambda i: self._open[i].used_at)
        for n, id_ in enumerate(by_age):
            now = self._open.get(id_)
            is_old = now and time.monotonic() - now.used_at > self._idle
            if is_old or n < len(by_age) - left:
                self.end(id_)


def _changes(now: _Open, solid: Solid | None) -> Outlined:
    """Return the slices that are not as they were after the last mark."""
    there = [] if solid is None else np.flatnonzero(solid.any((1, 2))).tolist()
    after = {} if solid is None else {n: np.array(solid[n], np.bool_) for n in there}
    changed = [
        n
        for n in sorted(now.shown.keys() | after.keys())
        if n not in after or n not in now.shown or not np.array_equal(after[n], now.shown[n])
    ]
    now.shown = after
    return Outlined(
        slices=[
            OutlinedSlice(slice=n, mask=shapes.to_mask(after[n]) if n in after else None)
            for n in changed
        ]
    )


def index_of(place: tuple[float, float, int], shape: tuple[int, ...]) -> tuple[int, int, int]:
    """Return the slice, row and column of the voxel that a place lies in."""
    x, y, n = place
    slices, height, width = shape
    return min(n, slices - 1), min(int(y), height - 1), min(int(x), width - 1)


def drawn(
    mark: Mark, shape: tuple[int, ...], thickness: int = 1
) -> tuple[Solid, tuple[slice, slice, slice]]:
    """Return the voxels of a box, a stroke or a lasso, and which part of the scan they are.

    The part is as thin as one voxel along the slices, the rows or the columns. The thickness is
    that of a stroke.
    """
    import cv2

    places = np.array([index_of(p, shape) for p in mark.places])
    low, high = places.min(0), places.max(0) + 1
    flat = int(np.argmin(high - low))
    across = [axis for axis in range(3) if axis != flat]
    around = thickness // 2 if mark.kind == "stroke" else 0
    low[across] = np.maximum(low[across] - around, 0)
    high[across] = np.minimum(high[across] + around, np.array(shape)[across])
    picture = np.zeros((high - low)[across], np.uint8)
    line = (places - low)[:, across][:, ::-1].astype(np.int32)  # x comes first in OpenCV
    if mark.kind == "box":
        picture[:] = 1
    elif mark.kind == "lasso":
        cv2.fillPoly(picture, [line], 1)
    else:
        cv2.polylines(picture, [line], isClosed=False, color=1, thickness=thickness)
    part = tuple(slice(int(a), int(b)) for a, b in zip(low, high, strict=True))
    return np.expand_dims(picture, flat).astype(np.bool_), part  # type: ignore[return-value]
