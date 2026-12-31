"""Reading a part of a picture without the rest, so that one of any size fits into memory.

    with open_windows(path) as picture:
        part = picture.rows(0, 512)(0, 1024)     # its first 512 rows, and of them 1024 columns

TIFF is read by its tiles or strips. tifffile finds them, also in the slides of Aperio (SVS) and
Hamamatsu (NDPI), and Pillow unpacks them one by one: each is wrapped into a small file of its own.
JPEG and PNG have no parts. A JPEG is unpacked to a file, and a PNG from the top down.
"""

import contextlib
import io
import logging
import math
import os
import re
import struct
import zlib
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, NamedTuple, Self

import numpy as np
import tifffile
from numpy.typing import NDArray
from PIL import Image, ImageCms, JpegImagePlugin, TiffImagePlugin

from openannotate_server.ground import ground_in_tiff
from openannotate_server.media.files import Unreadable, unreadable

logging.getLogger("tifffile").setLevel(logging.ERROR)  # it warns about what does not matter here

Pixels = NDArray[Any]  # [row, column, color]
Columns = Callable[[int, int], Image.Image]

_ORIENTATION = 0x0112
# What a server decodes at once when a file leaves it no choice.
_MOST_AT_ONCE = 250_000_000
_BAND_BYTES = 200_000_000
AS_TILES = (
    "Save it as a TIFF in tiles, for example with: "
    "gdal_translate -of COG -co COMPRESS=DEFLATE picture.tif tiles.tif"
)


class Windows:
    """A picture to read in parts. A part may be simpler than its mode: gray, or without alpha."""

    width = 0
    height = 0
    mode = "RGB"  # or "L" for gray, or "RGBA" when parts of it may be empty
    side = 2048  # how many rows and columns to read at once, a multiple of 512
    ground: dict[str, Any] = {}  # where it lies or how large it is in reality, see ground.py
    orientation = 1  # as EXIF counts it, where the parts are still as the file has them
    is_lossy = False  # it was stored with a loss before, as JPEG does it

    def rows(self, top: int, bottom: int) -> Columns:
        """Return some rows, as a function from the first and the last column to a picture."""
        raise NotImplementedError

    def whole(self) -> Image.Image:
        """Return all of it, which has to fit into memory."""
        return self.rows(0, self.height)(0, self.width)

    def original(self, column: int, row: int) -> bytes | None:
        """Return a square of 512 pixels as JPEG when the file has it like that already."""
        del column, row
        return None

    def close(self) -> None:
        """Let go of the file."""

    def __enter__(self) -> Self:
        return self

    def __exit__(self, *_: object) -> None:
        self.close()


def rows_that_fit(width: int, bytes_a_pixel: int) -> int:
    """Return how many whole rows to hold at once, as a power of two from 512 to 2048."""
    for side in (2048, 1024):
        if width * side * bytes_a_pixel <= _BAND_BYTES:
            return side
    return 512


def as_picture(pixels: Pixels, opaque: NDArray[np.bool_] | None = None) -> Image.Image:
    """Return pixels [row, column, color] with 8 bits, and where there are any, as a picture."""
    if opaque is None or opaque.all():
        return Image.fromarray(pixels[..., 0] if pixels.shape[2] == 1 else np.asarray(pixels))
    colors = np.broadcast_to(pixels, (*pixels.shape[:2], 3))
    alpha = np.where(opaque, np.uint8(255), np.uint8(0))
    return Image.fromarray(np.dstack([colors, alpha]))


class Whole(Windows):
    """A picture of a kind that can only be decoded at once."""

    def __init__(
        self, picture: Image.Image, ground: dict[str, Any], *, is_lossy: bool = False
    ) -> None:
        self._picture, self.mode, self.ground = picture, picture.mode, ground
        self.is_lossy = is_lossy
        self.width, self.height = picture.size

    def rows(self, top: int, bottom: int) -> Columns:
        """See Windows."""
        return lambda left, right: self._picture.crop((left, top, right, bottom))


def size_of(path: Path) -> tuple[int, int] | None:
    """Return width and height of a TIFF, JPEG or PNG from its first bytes, or None."""
    with path.open("rb") as file:
        start = file.read(4)
        with contextlib.suppress(Exception):
            if start in _TIFF:
                with tifffile.TiffFile(path) as tiff:
                    page = _largest(tiff)
                    return page.imagewidth, page.imagelength
            if start == b"\x89PNG":
                file.seek(16)
                return struct.unpack(">II", file.read(8))
            if start[:2] == b"\xff\xd8":
                file.seek(0)
                frame = _frame_of(file)
                return frame.width, frame.height
    return None


def open_windows(path: Path, folder: Path) -> Windows | None:
    """Open a TIFF, JPEG or PNG to read it in parts. None means that it can only be decoded whole.

    Args:
        path: The file.
        folder: Where a JPEG is unpacked.

    Raises:
        Unreadable: With what to do about it.
    """
    with path.open("rb") as file:
        start = file.read(4)
    if start in _TIFF:
        return _Tiff(path)
    if start == b"\x89PNG":
        return _Png.opened(path)
    if start[:2] == b"\xff\xd8":
        return _Jpeg.opened(path, folder)
    return None


# --- TIFF --------------------------------------------------------------------------------

_TIFF = {b"II*\0", b"MM\0*", b"II+\0", b"MM\0+"}
_JPEG, _PACKED_JPEG_2000 = {7, 33007}, {33003, 33004, 33005, 34712}
_DEFLATE = {8, 32946}
_LIBTIFF = {5, 32773, 34925, 50000, 34926}  # LZW, PackBits, LZMA and Zstandard
_FAX = {2, 3, 4}
_ZSTD_OF_APERIO = 34926
_WEBP = {50001, 34927}
_COLOR_STEP = 46  # where a JPEG 2000 without a frame says how far apart its second color is
_BLACK_IS_0, _WHITE_IS_0, _RGB, _PALETTE, _CMYK, _YCBCR = 1, 0, 2, 3, 5, 6

# How bands are called in the files of satellites: by their color, or by their number, which is the
# same for Sentinel-2 and Landsat 8 and 9.
_NAMES = (("red", "b4", "b04"), ("green", "b3", "b03"), ("blue", "b2", "b02"))
_BAND_NAME = re.compile(
    r'<Item name="(COLORINTERP|DESCRIPTION)" sample="(\d+)"[^>]*>([^<]*)<', re.IGNORECASE
)


def _largest(tiff: tifffile.TiffFile) -> tifffile.TiffPage:
    """Return the page with the picture. The others are smaller copies of it, or labels."""
    pages = [p for p in tiff.pages[:32] if isinstance(p, tifffile.TiffPage)]
    return max(pages, key=lambda p: p.imagewidth * p.imagelength)


def _colors_of(page: tifffile.TiffPage) -> tuple[list[int], int | None]:
    """Return the bands to show, and the one that says where the picture is empty."""
    count = page.samplesperpixel
    extra = [int(e) for e in page.extrasamples or ()]
    alpha = next((count - len(extra) + i for i, e in enumerate(extra) if e in (1, 2)), None)
    photometric = int(page.photometric or 0)
    if photometric in (_RGB, _YCBCR) and count >= 3:
        return [0, 1, 2], alpha
    if photometric == _CMYK and count >= 4:
        return [0, 1, 2, 3], alpha
    if photometric not in (_BLACK_IS_0, _WHITE_IS_0, _PALETTE):
        raise Unreadable(f"Its colors are stored in a way that cannot be read. {AS_TILES}")
    names: dict[str, int] = {}
    for _, band, name in _BAND_NAME.findall(str(page.tags.valueof(42112) or "")):
        names.setdefault(name.strip().lower(), int(band))
    named = [next((names[n] for n in same if n in names), None) for same in _NAMES]
    if None not in named and max(b for b in named if b is not None) < count:
        return [b for b in named if b is not None], alpha
    colors = count - len([e for e in extra if e in (1, 2)])
    return ([0, 1, 2] if colors >= 3 else [0]), alpha


def _app14(transform: int) -> bytes:
    """Return the marker that says whether a JPEG has RGB (0) or YCbCr (1) in it."""
    return b"\xff\xee\x00\x0eAdobe\x00\x64\x00\x00\x00\x00" + bytes([transform])


class _Tiff(Windows):
    def __init__(self, path: Path) -> None:
        try:
            self._tiff = tifffile.TiffFile(path)
            self._page = page = _largest(self._tiff)
        except Exception as exc:  # it stumbles over damage in many ways
            raise unreadable("image/tiff") from exc
        self._descriptor = os.open(path, os.O_RDONLY)
        self.width, self.height = page.imagewidth, page.imagelength
        self._compression = int(page.compression)
        self._photometric = int(page.photometric or 0)
        self._count = page.samplesperpixel
        self._apart = page.planarconfig is not None and int(page.planarconfig) == 2
        self._bits = page.bitspersample
        self._shown, self._alpha = _colors_of(page)
        self._is_tiled = page.is_tiled or page.jpegheader is not None
        self._tile_width = page.tilewidth if self._is_tiled else self.width
        self._tile_height = (
            page.tilelength
            if self._is_tiled
            else min(page.rowsperstrip or self.height, self.height)
        )
        self._across = math.ceil(self.width / self._tile_width)
        self._down = math.ceil(self.height / self._tile_height)
        self.orientation = int(page.tags.valueof(_ORIENTATION) or 1)
        self.is_lossy = self._compression in _JPEG | _PACKED_JPEG_2000 | _WEBP
        self._refuse()
        if not self._is_tiled:
            bands = 1 if self._apart else self._count
            self.side = rows_that_fit(self.width, max(self._bits // 8, 1) * bands)
        self.ground = ground_in_tiff(page)
        self._nodata = self._empty_value()
        # Where nothing is stored, a map has no picture and a slide has white glass.
        self._is_map = "crs" in self.ground or self._nodata is not None or self._alpha is not None
        is_gray = len(self._shown) == 1 and self._photometric != _PALETTE
        self.mode = "RGBA" if self._is_map else "L" if is_gray else "RGB"
        self._profile = self._to_screen_colors()
        self._range = self._values_used() if self._stretches else None

    def close(self) -> None:
        os.close(self._descriptor)
        self._tiff.close()

    @property
    def _stretches(self) -> bool:
        return self._bits > 8 or (self._page.dtype is not None and self._page.dtype.kind != "u")

    def _refuse(self) -> None:
        page = self._page
        known = _JPEG | _PACKED_JPEG_2000 | _DEFLATE | _LIBTIFF | _FAX | _WEBP | {1}
        if self._compression not in known:
            name = str(getattr(page.compression, "name", page.compression))
            raise Unreadable(f"Its compression, {name}, cannot be read. {AS_TILES}")
        if self._bits == 12 or (self._compression in _JPEG and self._bits != 8):
            raise Unreadable(f"Pictures of {self._bits} bits like this cannot be read. {AS_TILES}")
        if page.dtype is None or page.dtype.kind not in "uif":
            raise Unreadable(f"Its numbers cannot be shown as a picture. {AS_TILES}")
        if self._bits < 8 and (self._count > 1 or self._photometric == _PALETTE):
            raise Unreadable(f"Pictures of {self._bits} bits like this cannot be read. {AS_TILES}")
        size = self._tile_width * self._tile_height * (1 if self._apart else self._count)
        if self._compression != 1 and size * max(self._bits // 8, 1) > 4 * _MOST_AT_ONCE:
            raise Unreadable(f"This picture is stored in one piece. {AS_TILES}")

    def _empty_value(self) -> float | None:
        text = str(self._page.tags.valueof(42113) or "").strip(" \0")
        with contextlib.suppress(ValueError):
            return float(text)
        return None

    def _to_screen_colors(self) -> ImageCms.ImageCmsTransform | None:
        """Return the way from the colors of a scanner or camera to those of screens.

        Slides keep theirs, as in other programs for them: the difference is hardly visible, and
        working it out takes longer than all the rest.
        """
        profile = self._page.tags.valueof(34675)
        is_slide = "microns_per_pixel" in self.ground
        if not profile or len(self._shown) != 3 or self._stretches or is_slide:
            return None
        with contextlib.suppress(ImageCms.PyCMSError, OSError):
            found = ImageCms.getOpenProfile(io.BytesIO(bytes(profile)))
            if "srgb" not in ImageCms.getProfileDescription(found).lower():
                screen = ImageCms.createProfile("sRGB")
                return ImageCms.buildTransform(found, screen, "RGB", "RGB")
        return None

    # --- From the file to numbers ---

    def _stored(self, index: int, most: int | None = None) -> bytes:
        size = self._page.databytecounts[index]
        return os.pread(
            self._descriptor, min(size, most or size), int(self._page.dataoffsets[index])
        )

    def _shape(self, index: int) -> tuple[int, int]:
        """Return rows and columns of a tile or strip. The last strip has fewer rows."""
        if self._is_tiled:
            return self._tile_height, self._tile_width
        row = index % self._down
        return min(self._tile_height, self.height - row * self._tile_height), self._tile_width

    def _unpacked(self, index: int) -> Pixels | None:
        """Return the numbers of a tile or strip, or None when nothing is stored for it."""
        if index >= len(self._page.dataoffsets) or not self._page.databytecounts[index]:
            return None
        rows, columns = self._shape(index)
        bands = 1 if self._apart else self._count
        data = self._stored(index)
        if self._compression in _JPEG:
            return self._from_jpeg(self._as_jpeg(data))
        if self._compression in _PACKED_JPEG_2000 or self._compression in _WEBP:
            with Image.open(io.BytesIO(data)) as image:
                pixels = _colors_in(np.asarray(image))
            # Pillow only sees that it is YCbCr when the colors are stored at half the width.
            if self._compression == 33003 and pixels.shape[2] == 3 and data[_COLOR_STEP] == 1:
                pixels = np.asarray(Image.fromarray(pixels, "YCbCr").convert("RGB"))
            return pixels
        if self._bits < 8 or self._compression in _FAX:
            return self._from_bits(data, rows, columns)
        assert self._page.dtype is not None
        kind = self._page.dtype.newbyteorder(self._tiff.byteorder)
        wide = columns * bands * kind.itemsize
        if self._compression in _DEFLATE:
            data = zlib.decompressobj().decompress(data)
        elif self._compression in _LIBTIFF:
            with _small_tiff(data, wide, rows, self._compression) as image:
                data = image.tobytes()
        if len(data) < rows * wide:
            data = data.ljust(rows * wide, b"\0")
        return self._without_predictor(data[: rows * wide], (rows, columns, bands), kind)

    def _without_predictor(
        self, data: bytes, shape: tuple[int, int, int], kind: np.dtype[Any]
    ) -> Pixels:
        predictor = int(self._page.predictor or 1)
        rows, columns, bands = shape
        if predictor == 3:  # the bytes of a row of floats, the first of each before the second
            raw = np.frombuffer(data, np.uint8).reshape(rows, columns * kind.itemsize, bands)
            raw = np.cumsum(raw, axis=1, dtype=np.uint8).reshape(rows, kind.itemsize, -1)
            raw = np.ascontiguousarray(raw.transpose(0, 2, 1))
            return raw.view(kind.newbyteorder(">")).reshape(shape)
        pixels = np.frombuffer(data, kind).reshape(shape)
        if predictor == 2:
            whole = np.dtype(f"u{kind.itemsize}")
            unsigned = pixels.view(whole.newbyteorder(self._tiff.byteorder))
            pixels = np.cumsum(unsigned, axis=1, dtype=whole).view(kind.newbyteorder("="))
        return pixels

    def _from_bits(self, data: bytes, rows: int, columns: int) -> Pixels:
        tags = {n: int(v) for n in (266, 292, 293) if (v := self._page.tags.valueof(n)) is not None}
        with _small_tiff(data, columns, rows, self._compression, self._bits, tags) as image:
            return np.asarray(image.convert("L"))[..., None]

    def _as_jpeg(self, data: bytes) -> bytes:
        """Return a tile as a JPEG that every program opens."""
        tables = self._page.jpegtables or b""
        colors = _app14(1 if self._photometric == _YCBCR else 0)
        if self._photometric == _RGB and data[6:10] == b"JFIF":  # which would mean YCbCr
            data = data[:6] + b"NONE" + data[10:]
        return b"\xff\xd8" + colors + bytes(tables[2:-2]) + data[2:]

    def _from_jpeg(self, data: bytes) -> Pixels:
        with JpegImagePlugin.JpegImageFile(io.BytesIO(data)) as image:
            pixels = _colors_in(np.asarray(image))
            # Pillow takes four colors for ink, and turns them around.
            return 255 - pixels if image.mode == "CMYK" else pixels

    def _slide_rows(self, left: int, top: int, right: int, bottom: int) -> Pixels:
        """Return tiles of an NDPI file, which is one JPEG that can be entered at many places.

        Many tiles are only 8 rows high. As many as fit are joined into one JPEG, which is much
        quicker than unpacking each by itself.
        """
        header = self._page.jpegheader or b""
        parts = [
            self._stored(row * self._across + column)
            for row in range(top, bottom)
            for column in range(left, right)
        ]
        joined = bytearray()
        for n, part in enumerate(parts):
            # Each ends with a marker that counts from 0 to 7, over and over.
            end = part[:-2] if part[-2:-1] == b"\xff" and 0xD0 <= part[-1] <= 0xD9 else part
            joined += end
            joined += b"\xff" + (bytes([0xD0 + n % 8]) if n + 1 < len(parts) else b"\xd9")
        frame = _frame_of(io.BytesIO(header + b"\xff\xda\x00\x02"))
        rows, columns = (bottom - top) * self._tile_height, (right - left) * self._tile_width
        size = struct.pack(">HH", rows, columns)
        whole = header[: frame.size_at] + size + header[frame.size_at + 4 :] + joined
        return self._from_jpeg(whole)

    # --- From tiles to a part of the picture ---

    def _read(self, left: int, top: int, right: int, bottom: int) -> tuple[Pixels, Any]:
        """Return the bands that are shown, and where there is a picture (None is everywhere)."""
        wanted = [*self._shown, *([self._alpha] if self._alpha is not None else [])]
        first, last = left // self._tile_width, math.ceil(right / self._tile_width)
        above, below = top // self._tile_height, math.ceil(bottom / self._tile_height)
        assert self._page.dtype is not None
        kind = self._page.dtype if self._bits >= 8 else np.dtype(np.uint8)
        if self._compression == 1 and not self._is_tiled and len(self._page.dataoffsets) == 1:
            pixels = self._from_one_piece(left, top, right, bottom)[..., wanted]
            return self._split(pixels, None)
        if self._page.jpegheader:
            found = self._slide_rows(first, above, last, below)
            y, x = top - above * self._tile_height, left - first * self._tile_width
            return found[y : y + bottom - top, x : x + right - left][..., wanted], None
        out = np.zeros((bottom - top, right - left, len(wanted)), kind)
        empty: NDArray[np.bool_] | None = None
        for row in range(above, below):
            for column in range(first, last):
                y, x = row * self._tile_height, column * self._tile_width
                to = (
                    slice(max(y - top, 0), min(y + self._tile_height, bottom) - top),
                    slice(max(x - left, 0), min(x + self._tile_width, right) - left),
                )
                index = row * self._across + column
                a_plane = self._across * self._down
                planes = [index + b * a_plane for b in wanted] if self._apart else [index]
                there = [self._unpacked(i) for i in planes]
                if any(p is None for p in there):
                    if empty is None:
                        empty = np.zeros(out.shape[:2], np.bool_)
                    empty[to] = True
                    continue
                size = (to[0].stop - to[0].start, to[1].stop - to[1].start)
                y, x = max(top - y, 0), max(left - x, 0)
                cut = (slice(y, y + size[0]), slice(x, x + size[1]))
                for n, band in enumerate(wanted):
                    from_ = there[n][..., 0] if self._apart else there[0][..., band]  # type: ignore[index]
                    out[(*to, n)] = from_[cut]
        return self._split(out, empty)

    def _from_one_piece(self, left: int, top: int, right: int, bottom: int) -> Pixels:
        """Return a part of a file without compression, whose rows need not be read whole."""
        assert self._page.dtype is not None
        kind = self._page.dtype.newbyteorder(self._tiff.byteorder)
        start = int(self._page.dataoffsets[0])
        if self._apart:
            raise Unreadable(f"Its bands are stored one after the other. {AS_TILES}")
        shape = (self.height, self.width, self._count)
        file = np.memmap(self._tiff.filehandle.path, kind, "r", start, shape)
        return np.array(file[top:bottom, left:right])

    def _split(self, pixels: Pixels, empty: NDArray[np.bool_] | None) -> tuple[Pixels, Any]:
        colors, opaque = pixels, None
        if self._alpha is not None:
            colors, opaque = pixels[..., :-1], pixels[..., -1] > _half(pixels.dtype)
        if self._nodata is not None:
            is_there = (
                ~np.isnan(colors).all(2)
                if math.isnan(self._nodata)
                else (colors != self._nodata).any(2)
            )
            opaque = is_there if opaque is None else opaque & is_there
        if empty is not None and self._is_map:
            opaque = ~empty if opaque is None else opaque & ~empty
        elif empty is not None:
            colors[empty] = 255
        return colors, opaque

    # --- From numbers to what people see ---

    def _values_used(self) -> list[tuple[float, float]]:
        """Return for each band the lowest and the highest value to show, from a hundred places.

        Cameras fill 12 of 16 bits, and one bright roof must not make all others dark. So half a
        percent at each end is left out.
        """
        seen: list[Pixels] = []
        size = 128
        downs = np.unique(np.linspace(0, max(self.height - size, 0), 10).astype(int))
        across = np.unique(np.linspace(0, max(self.width - size, 0), 10).astype(int))
        for top in downs:
            bottom = min(top + size, self.height)
            if not self._is_tiled:
                pixels, opaque = self._read(0, top, self.width, bottom)
                seen.append(pixels[opaque] if opaque is not None else pixels.reshape(-1, 1)[:0])
                if opaque is None:
                    seen[-1] = pixels[:, :: max(self.width // 1280, 1)].reshape(-1, pixels.shape[2])
                continue
            for left in across:
                pixels, opaque = self._read(left, top, min(left + size, self.width), bottom)
                seen.append(
                    pixels.reshape(-1, pixels.shape[2]) if opaque is None else pixels[opaque]
                )
        values = np.concatenate(seen).astype(np.float64)
        used = []
        for band in range(values.shape[1]):
            numbers = values[:, band][np.isfinite(values[:, band])]
            low, high = np.percentile(numbers, (0.5, 99.5)) if numbers.size else (0.0, 1.0)
            used.append((float(low), float(high)) if high > low else (float(low) - 1, low + 1.0))
        return used

    def _shown_as(self, pixels: Pixels, opaque: NDArray[np.bool_] | None) -> Image.Image:
        if self._range:
            lows = np.array([low for low, _ in self._range], np.float32)
            scale = np.array([255 / (high - low) for low, high in self._range], np.float32)
            numbers = np.nan_to_num((pixels.astype(np.float32) - lows) * scale, nan=0.0)
            pixels = np.clip(numbers, 0, 255).astype(np.uint8)
        elif self._photometric == _PALETTE:
            colors = np.asarray(self._page.colormap)
            colors = (colors >> 8 if colors.max() > 255 else colors).astype(np.uint8)
            pixels = colors.T[pixels[..., 0]]
        elif self._photometric == _CMYK:
            ink = np.ascontiguousarray(pixels)
            pixels = np.asarray(Image.fromarray(ink, "CMYK").convert("RGB"))
        if self._photometric == _WHITE_IS_0 and self._bits >= 8:
            pixels = 255 - pixels
        picture = as_picture(np.ascontiguousarray(pixels), opaque)
        if self._profile and picture.mode == "RGB":
            ImageCms.applyTransform(picture, self._profile, inPlace=True)
        return picture

    def whole(self) -> Image.Image:
        """See Windows. The EXIF orientation goes with it, as in a picture that Pillow opens."""
        picture = super().whole()
        picture.getexif()[_ORIENTATION] = self.orientation
        return picture

    def rows(self, top: int, bottom: int) -> Columns:
        if self._is_tiled:
            return lambda left, right: self._shown_as(*self._read(left, top, right, bottom))
        pixels, opaque = self._read(0, top, self.width, bottom)
        return lambda left, right: self._shown_as(
            pixels[:, left:right], None if opaque is None else opaque[:, left:right]
        )

    def original(self, column: int, row: int) -> bytes | None:
        is_same = (
            self._compression == 7
            and self._is_tiled
            and not self._page.jpegheader
            and self._tile_width == self._tile_height == 512
            and self._count in (1, 3)
            and not self._apart
            and self._nodata is None
            and self._profile is None
            and self._photometric in (_BLACK_IS_0, _RGB, _YCBCR)
        )
        index = row * self._across + column
        if not is_same or not self._page.databytecounts[index]:
            return None
        return self._as_jpeg(self._stored(index))


def _half(kind: np.dtype[Any]) -> float:
    return np.iinfo(kind).max / 2 if kind.kind in "ui" else 0.5


def _colors_in(pixels: Pixels) -> Pixels:
    return pixels[..., None] if pixels.ndim == 2 else pixels


def _small_tiff(
    data: bytes,
    width: int,
    height: int,
    compression: int,
    bits: int = 8,
    more: dict[int, int] | None = None,
) -> Image.Image:
    """Return packed bytes as a gray picture, by making them a TIFF of their own.

    Bytes are only unpacked then, whatever numbers they stand for.
    """
    compression = 50000 if compression == _ZSTD_OF_APERIO else compression
    is_white = compression in _FAX
    tags = {256: width, 257: height, 258: bits, 259: compression, 262: 0 if is_white else 1}
    tags |= {273: 0, 277: 1, 278: height, 279: len(data)} | (more or {})
    tags[273] = start = 8 + 2 + 12 * len(tags) + 4
    entries = b"".join(struct.pack("<HHII", tag, 4, 1, tags[tag]) for tag in sorted(tags))
    head = b"II*\0" + struct.pack("<IH", 8, len(tags)) + entries + bytes(4)
    assert len(head) == start
    return TiffImagePlugin.TiffImageFile(io.BytesIO(head + data))


# --- JPEG --------------------------------------------------------------------------------


class _Frame(NamedTuple):
    """What the header of a JPEG says."""

    width: int
    height: int
    size_at: int  # where height and width are written
    colors: int
    is_progressive: bool


def _frame_of(file: Any) -> _Frame:
    """Read the header of a JPEG.

    Raises:
        ValueError: If there is none.
    """
    at = 2
    while True:
        file.seek(at)
        marker, length = struct.unpack(">HH", file.read(4))
        if 0xFFC0 <= marker <= 0xFFCF and marker not in (0xFFC4, 0xFFC8, 0xFFCC):
            _, height, width, colors = struct.unpack(">BHHB", file.read(6))
            return _Frame(width, height, at + 5, colors, marker == 0xFFC2)
        if marker == 0xFFDA or marker < 0xFF01:
            raise ValueError("this JPEG has no header")
        at += 2 + length


_MOST_IN_JPEG = 1_000_000_000
_MOST_PROGRESSIVE = 300_000_000  # these are kept in memory as a whole to unpack them


class _Mapped(JpegImagePlugin.JpegImageFile):
    """A JPEG whose pixels go to a file, so the system decides how much of them is in memory."""

    pixels: NDArray[np.uint8]

    def unpack(self, path: Path) -> None:
        """Unpack all of it to a file, four bytes for each pixel with colors."""
        width, height = self.size
        is_gray = self.mode == "L"
        shape = (height, width) if is_gray else (height, width, 4)
        self.pixels = np.memmap(path, np.uint8, "w+", shape=shape)
        self._mode = "L" if is_gray else "RGBX"
        self.load()

    def load_prepare(self) -> None:
        """Give the decoder the file as the place to write to."""
        file = Image.frombuffer(self.mode, self.size, self.pixels, "raw", self.mode, 0, 1)
        self.im = file.im


class _Jpeg(Windows):
    """A JPEG that was unpacked to a file."""

    is_lossy = True

    def __init__(self, pixels: NDArray[np.uint8]) -> None:
        self._pixels = pixels
        self.mode = "L" if pixels.ndim == 2 else "RGB"
        self.height, self.width = pixels.shape[:2]

    @classmethod
    def opened(cls, path: Path, folder: Path) -> Self | None:
        """Unpack a JPEG. None means that its colors are of another kind."""
        with path.open("rb") as file:
            try:
                frame = _frame_of(file)
            except (ValueError, struct.error) as exc:
                raise unreadable("image/jpeg") from exc
            most = _MOST_PROGRESSIVE if frame.is_progressive else _MOST_IN_JPEG
            if frame.width * frame.height > most:
                raise Unreadable(
                    f"A JPEG of this kind can have {most // 1_000_000:,} megapixels at most. "
                    + AS_TILES
                )
            if frame.colors not in (1, 3):
                return None
            file.seek(0)
            try:
                # Opened by its own class, because Image.open refuses pictures of this size.
                image = _Mapped(file)
                orientation = _orientation_of(image)
                image.unpack(folder / "pixels")
            except MemoryError:
                raise
            except Exception as exc:
                if "truncated" in str(exc).lower():
                    raise Unreadable(
                        "This image is cut off: the end of the file is missing"
                    ) from exc
                raise unreadable("image/jpeg") from exc
        return cls(turned(image.pixels, orientation))

    def rows(self, top: int, bottom: int) -> Columns:
        """See Windows."""
        colors = (slice(3),) if self.mode == "RGB" else ()
        return lambda left, right: Image.fromarray(
            np.ascontiguousarray(self._pixels[(slice(top, bottom), slice(left, right), *colors)])
        )


def _orientation_of(image: Image.Image) -> int:
    with contextlib.suppress(Exception):
        return int(image.getexif().get(_ORIENTATION, 1))
    return 1


def turned(pixels: NDArray[Any], orientation: int) -> NDArray[Any]:
    """Return pixels upright by the EXIF orientation of a photo, without copying them."""
    match orientation:
        case 2:
            return pixels[:, ::-1]
        case 3:
            return pixels[::-1, ::-1]
        case 4:
            return pixels[::-1]
        case 5:
            return pixels.swapaxes(0, 1)
        case 6:
            return pixels.swapaxes(0, 1)[:, ::-1]
        case 7:
            return pixels.swapaxes(0, 1)[::-1, ::-1]
        case 8:
            return pixels.swapaxes(0, 1)[::-1]
    return pixels


# --- PNG ---------------------------------------------------------------------------------

_PNG = b"\x89PNG\r\n\x1a\n"
_GRAY, _PNG_RGB, _PNG_PALETTE, _GRAY_ALPHA, _RGBA = 0, 2, 3, 4, 6
_BYTES = {_GRAY: 1, _PNG_RGB: 3, _PNG_PALETTE: 1, _GRAY_ALPHA: 2, _RGBA: 4}
_AT_ONCE = 128  # rows that are unpacked together
_LIKE = {1: _GRAY, 2: _GRAY_ALPHA, 3: _PNG_RGB, 4: _RGBA}


def _chunk(name: bytes, data: bytes) -> bytes:
    return struct.pack(">I", len(data)) + name + data + struct.pack(">I", zlib.crc32(name + data))


class _Png(Windows):
    """A PNG, unpacked from the top down.

    Rows are stored as the difference to the row above. So the next ones become a small PNG of
    their own, with the last one before them on top.
    """

    def __init__(
        self, path: Path, head: tuple[int, int, int, int], extra: dict[bytes, bytes]
    ) -> None:
        self.width, self.height, self._bits, self._kind = head
        is_clear = self._kind in (_GRAY_ALPHA, _RGBA) or b"tRNS" in extra
        self.mode = "RGBA" if is_clear else "L" if self._kind == _GRAY else "RGB"
        self._extra = extra
        self._path = path
        self._wide = math.ceil(self.width * self._bits * _BYTES[self._kind] / 8)
        self.side = rows_that_fit(self.width, _BYTES[self._kind])
        self._start()

    @classmethod
    def opened(cls, path: Path) -> Self | None:
        """Open a PNG. None means that it is of a kind that can only be decoded whole."""
        extra: dict[bytes, bytes] = {}
        with path.open("rb") as file:
            file.seek(16)
            width, height, bits, kind, _, _, laced = struct.unpack(">IIBBBBB", file.read(13))
            if bits > 8 or laced or kind not in _BYTES:
                return None
            file.seek(4, io.SEEK_CUR)
            while name_and_size := file.read(8):
                size, name = struct.unpack(">I4s", name_and_size)
                if name == b"IDAT":
                    return cls(path, (width, height, bits, kind), extra)
                extra[name] = file.read(size)
                file.seek(4, io.SEEK_CUR)
        raise unreadable("image/png")

    def _start(self) -> None:
        self._at = 0
        self._before = bytes(self._wide)
        self._stream = self._unpacked()
        self._left = b""

    def _unpacked(self) -> Iterator[bytes]:
        unpack = zlib.decompressobj()
        with self._path.open("rb") as file:
            file.seek(8)
            while name_and_size := file.read(8):
                size, name = struct.unpack(">I4s", name_and_size)
                if name != b"IDAT":
                    file.seek(size + 4, io.SEEK_CUR)
                    continue
                while size:
                    part = file.read(min(size, 1 << 20))
                    if not part:
                        break
                    size -= len(part)
                    while part:
                        yield unpack.decompress(part, 1 << 24)
                        part = unpack.unconsumed_tail
                file.seek(4, io.SEEK_CUR)
        raise Unreadable("This image is cut off: the end of the file is missing")

    def _next(self, rows: int) -> Pixels:
        """Return the next rows as bytes [row, byte]."""
        size = rows * (self._wide + 1)
        parts, there = [self._left], len(self._left)
        try:
            while there < size:
                parts.append(next(self._stream))
                there += len(parts[-1])
        except zlib.error as exc:
            raise unreadable("image/png") from exc
        data = b"".join(parts)
        self._left = data[size:]
        each = _BYTES[self._kind] if self._bits == 8 else 1
        head = struct.pack(">IIBBBBB", self._wide // each, rows + 1, 8, _LIKE[each], 0, 0, 0)
        packed = zlib.compress(b"\0" + self._before + data[:size], 0)
        small = _PNG + _chunk(b"IHDR", head) + _chunk(b"IDAT", packed) + _chunk(b"IEND", b"")
        try:
            with Image.open(io.BytesIO(small)) as image:
                raw = np.asarray(image).reshape(rows + 1, self._wide)[1:]
        except Exception as exc:
            raise unreadable("image/png") from exc
        self._before = raw[-1].tobytes()
        self._at += rows
        return raw

    def rows(self, top: int, bottom: int) -> Columns:
        if top < self._at:
            self._start()
        while self._at < top:
            self._next(min(top - self._at, _AT_ONCE))
        raw = np.empty((bottom - top, self._wide), np.uint8)
        for row in range(0, len(raw), _AT_ONCE):
            raw[row : row + _AT_ONCE] = self._next(min(len(raw) - row, _AT_ONCE))
        if self._bits < 8:
            bits = np.unpackbits(raw, axis=1).reshape(len(raw), -1, self._bits)
            weights = 1 << np.arange(self._bits)[::-1]
            raw = (bits @ weights).astype(np.uint8)[:, : self.width]
            if self._kind == _GRAY:
                raw = raw * np.uint8(255 // (2**self._bits - 1))
        pixels = raw.reshape(len(raw), self.width, -1)
        return lambda left, right: self._shown_as(pixels[:, left:right])

    def _shown_as(self, pixels: Pixels) -> Image.Image:
        if self._kind == _PNG_PALETTE:
            colors = np.zeros((256, 3), np.uint8)
            named = np.frombuffer(self._extra.get(b"PLTE", b""), np.uint8).reshape(-1, 3)
            colors[: len(named)] = named
            clear = self._extra.get(b"tRNS")
            opaque = None
            if clear:
                alpha = np.full(256, 255, np.uint8)
                alpha[: len(clear)] = np.frombuffer(clear, np.uint8)
                opaque = alpha[pixels[..., 0]] > 127
            return as_picture(colors[pixels[..., 0]], opaque)
        if self._kind in (_GRAY_ALPHA, _RGBA):
            return as_picture(pixels[..., :-1], pixels[..., -1] > 127)
        return as_picture(np.ascontiguousarray(pixels))
