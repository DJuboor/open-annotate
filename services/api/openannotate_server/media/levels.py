"""Pictures larger than a browser can hold: a copy in squares, so that it loads what is seen.

The layout is described in the package. It is made in one pass over the original: squares of the
picture itself, and from them those of half the size, and so on, until the whole fits on a screen.
"""

import io
import json
import shutil
import struct
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, NamedTuple

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from openannotate_server.media.windows import Columns, Windows

MAGIC = b"OALV"
TILE = 512
_OVERVIEW = 1024  # the longest side of the whole picture, which comes first
_VIEW = 4096  # that of the picture for those who want a single one
_ALIGNED = 16  # squares begin at a multiple of it, so 32 bits can count to 64 GB
_QUALITY = 85
_THREADS = 3  # reading and packing are quick in a few threads, and leave the others alone
_SMALL = 4096  # squares of glass or water are the same bytes, and are stored once


class Size(NamedTuple):
    """The size of a picture in pixels."""

    width: int
    height: int


def sizes_of(width: int, height: int) -> list[Size]:
    """Return the size of each level, from the picture itself to the last, which is the whole."""
    sizes = [Size(width, height)]
    while max(sizes[-1]) > _OVERVIEW:
        sizes.append(Size((sizes[-1].width + 1) // 2, (sizes[-1].height + 1) // 2))
    return sizes


def _across(size: Size) -> int:
    return -(-size.width // TILE)


def _down(size: Size) -> int:
    return -(-size.height // TILE)


def _packed(tile: Image.Image) -> bytes:
    """Return a square as JPEG, or as WebP when a part of it is empty. Nothing when all of it is."""
    out = io.BytesIO()
    if tile.mode == "RGBA":
        lowest, highest = tile.getchannel("A").getextrema()
        if highest == 0:
            return b""
        if lowest != 255:
            tile.save(out, "WEBP", quality=_QUALITY, method=1)
            return out.getvalue()
        tile = tile.convert("RGB")
    tile.save(out, "JPEG", quality=_QUALITY)
    return out.getvalue()


class _Copy:
    """The file with the squares, while it is written."""

    def __init__(self, sizes: list[Size], path: Path) -> None:
        self._sizes = sizes
        self._first = np.cumsum([0] + [_across(s) * _down(s) for s in sizes]).tolist()
        self._index = np.zeros((self._first[-1], 2), np.uint32)
        self._path = path
        self._file = path.open("wb")
        self._at = 0
        self._same: dict[bytes, int] = {}

    def add(self, level: int, column: int, row: int, data: bytes) -> None:
        if not data:
            return
        start = self._same.get(data) if len(data) < _SMALL else None
        if start is None:
            start = self._at // _ALIGNED
            self._file.write(data.ljust(-(-len(data) // _ALIGNED) * _ALIGNED, b"\0"))
            self._at = self._file.tell()
            if len(data) < _SMALL:
                self._same[data] = start
        place = self._first[level] + row * _across(self._sizes[level]) + column
        self._index[place] = start, len(data)

    def finish(self, path: Path, overview: Image.Image) -> None:
        self._file.close()
        first = io.BytesIO()
        overview.save(first, "WEBP", quality=80, method=2)
        head = {
            "version": 1,
            "width": self._sizes[0].width,
            "height": self._sizes[0].height,
            "tile": TILE,
            "levels": len(self._sizes) - 1,
            "overview": first.tell(),
        }
        text = json.dumps(head, separators=(",", ":")).encode()
        text = text.ljust(-(-len(text) // 4) * 4)
        index = self._index[: self._first[-2]].astype("<u4").tobytes()
        with path.open("wb") as file:
            for part in (MAGIC, struct.pack("<I", len(text)), text, index, first.getvalue()):
                file.write(part)
            with self._path.open("rb") as squares:
                shutil.copyfileobj(squares, file, 1 << 24)
        self._path.unlink()


class _Band:
    """Rows of a level that came in, which become squares, and rows of the next level."""

    def __init__(self, size: Size, rows: int, colors: int) -> None:
        shape = (min(rows, size.height), size.width, colors)
        self.pixels: NDArray[np.uint8] = np.zeros(shape, np.uint8)
        self.top = 0  # the row of the level that the first of these is
        self.filled = 0

    def part(self, left: int, top: int, right: int, bottom: int) -> Image.Image:
        found = self.pixels[top:bottom, left:right]
        return Image.fromarray(
            np.ascontiguousarray(found[..., 0] if found.shape[2] == 1 else found)
        )


def write_levels(picture: Windows, folder: Path) -> tuple[Path, Image.Image]:
    """Write the copy in squares. Returns its path, and a picture of the whole of up to 4096."""
    sizes = sizes_of(picture.width, picture.height)
    copy = _Copy(sizes, folder / "squares")
    colors = {"L": 1, "RGB": 3, "RGBA": 4}[picture.mode]
    side = picture.side
    # Half of what is read at once fills a whole number of squares, or waits until it does.
    bands = [
        _Band(size, size.height if max(size) <= _VIEW else max(side // 2, TILE), colors)
        for size in sizes[1:]
    ]

    def read(columns: Columns, left: int, top: int) -> list[tuple[int, int, bytes]]:
        """Read a block, put its half into the next level, and return its squares."""
        right = min(left + side, picture.width)
        block = columns(left, right)
        if block.mode != picture.mode:
            block = block.convert(picture.mode)
        squares = []
        for y in range(0, block.height, TILE):
            for x in range(0, block.width, TILE):
                column, row = (left + x) // TILE, (top + y) // TILE
                box = (x, y, min(x + TILE, block.width), min(y + TILE, block.height))
                data = picture.original(column, row) or _packed(block.crop(box))
                squares.append((column, row, data))
        _put(bands[0], left // 2, block)
        return squares

    def pack(level: int, left: int, top: int, bottom: int) -> tuple[int, bytes]:
        band = bands[level - 1]
        right = min(left + TILE, sizes[level].width)
        return left // TILE, _packed(band.part(left, top, right, bottom))

    def pass_on(level: int, *, last: bool, pool: ThreadPoolExecutor) -> None:
        """Turn the rows of a level into squares and the next level, when there are enough."""
        band = bands[level - 1]
        if level == len(sizes) - 1 or not (last or band.filled == len(band.pixels)):
            return
        lefts = range(0, sizes[level].width, TILE)
        for top in range(0, band.filled, TILE):
            bottom = min(top + TILE, band.filled)
            row = (band.top + top) // TILE
            for column, data in pool.map(lambda x: pack(level, x, top, bottom), lefts):  # noqa: B023
                copy.add(level, column, row, data)
        for left in range(0, sizes[level].width, 4096):
            right = min(left + 4096, sizes[level].width)
            _put(bands[level], left // 2, band.part(left, 0, right, band.filled))
        bands[level].filled += (band.filled + 1) // 2
        band.top, band.filled = band.top + band.filled, 0
        pass_on(level + 1, last=last, pool=pool)

    with ThreadPoolExecutor(_THREADS, thread_name_prefix="squares") as pool:
        for top in range(0, picture.height, side):
            bottom = min(top + side, picture.height)
            columns = picture.rows(top, bottom)
            for squares in pool.map(lambda x: read(columns, x, top), range(0, picture.width, side)):  # noqa: B023
                for column, row, data in squares:
                    copy.add(0, column, row, data)
            bands[0].filled += (bottom - top + 1) // 2
            pass_on(1, last=bottom == picture.height, pool=pool)
    path = folder / "levels.oalv"
    copy.finish(path, bands[-1].part(0, 0, *sizes[-1]))
    view = next(n for n, size in enumerate(sizes) if n and max(size) <= _VIEW)
    return path, bands[view - 1].part(0, 0, *sizes[view])


def _put(band: _Band, left: int, block: Image.Image) -> None:
    """Put a block into the next level at half its size."""
    half = _colors_in(np.asarray(block.reduce(2)))
    rows, columns = half.shape[:2]
    band.pixels[band.filled : band.filled + rows, left : left + columns] = half


def _colors_in(pixels: NDArray[Any]) -> NDArray[Any]:
    return pixels[..., None] if pixels.ndim == 2 else pixels
