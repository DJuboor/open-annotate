"""Small pictures of a part of an image: an object that a model found, with some surroundings.

They are cut from the original each time somebody has none of it in the cache. Their address says
what to cut and is signed, like the links to files, so showing a page of them asks the database for
nothing. Several objects are often in one picture, which is why the last ones that were opened are
kept for a moment.
"""

import asyncio
import io
import time
import uuid
from collections import OrderedDict
from collections.abc import Sequence
from dataclasses import dataclass
from urllib.parse import urlencode

import obstore
from PIL import Image, ImageOps

from openannotate_server import net
from openannotate_server.cutout import read
from openannotate_server.db import session
from openannotate_server.geometry import Bounds
from openannotate_server.models import Item, StorageConnection
from openannotate_server.security import sign, verify_signature
from openannotate_server.storage import OWN, Place, connected, locate, own, window

Box = tuple[int, int, int, int]  # left, top, width and height in pixels of the image

SIZES = (160, 240, 320, 480, 640, 960)  # the longer side of a tile. Few, so that the cache helps
_SQUARES = "levels"  # the copy of a very large image in squares, see media/levels.py
_WEB = "web"
_LEAST = 40  # pixels around a tiny object, or nothing of what it is would be seen
_MOST_BYTES = 100 * 1024 * 1024
_KEPT_PIXELS = 24_000_000  # about 70 MB of opened pictures


def around(bounds: Bounds, size: tuple[int, int], times: float) -> Box:
    """Return a square around an object, moved to lie in the picture where there is room for it.

    Args:
        bounds: Left, top, right and bottom of the object.
        size: Width and height of the picture.
        times: How much larger than the object it is.
    """
    left, top, right, bottom = bounds
    side = max((right - left) * times, (bottom - top) * times, _LEAST)
    width, height = (round(min(side, whole)) for whole in size)
    x = min(max((left + right - width) / 2, 0), size[0] - width)
    y = min(max((top + bottom - height) / 2, 0), size[1] - height)
    return round(x), round(y), max(width, 1), max(height, 1)


@dataclass(frozen=True)
class Tile:
    """What to cut, and how large it is shown."""

    place: str  # where the picture is, see _source
    key: str
    size: tuple[int, int]  # of the picture, in whose pixels the box is
    box: Box
    side: int

    def _message(self, expires: int) -> str:
        return "\n".join(
            map(str, (self.place, self.key, *self.size, *self.box, self.side, expires))
        )

    def link(self) -> str:
        """Return an address that works without signing in, until it expires."""
        expires, _ = window()
        asked = {
            "place": self.place,
            "key": self.key,
            "size": ",".join(map(str, self.size)),
            "box": ",".join(map(str, self.box)),
            "side": self.side,
            "e": expires,
            "s": sign("tile", self._message(expires)),
        }
        return f"/api/v1/tiles?{urlencode(asked)}"

    def is_signed(self, expires: int, signature: str) -> bool:
        """Check an address that this installation gave out."""
        is_valid = verify_signature("tile", self._message(expires), signature)
        return is_valid and expires > time.time()


def _source(item: Item, connection: StorageConnection | None) -> tuple[str, str]:
    """Return where the picture of an item is: a place and a key in it.

    Raises:
        LookupError: If it lies outside the bucket of its dataset.
    """
    if item.levels_key:
        return _SQUARES, item.levels_key
    if item.view_key:
        return OWN, item.view_key
    found = locate(item.uri or "", connection)
    return (found[0].id, found[1]) if found else (_WEB, item.uri or "")


def tile_of(item: Item, connection: StorageConnection | None, box: Box, side: int) -> Tile:
    """Return a tile of a part of an image, in the next size that is large enough.

    Raises:
        LookupError: If the picture lies outside the bucket of its dataset.
    """
    assert item.width and item.height
    large_enough = next((s for s in SIZES if s >= side), SIZES[-1])
    return Tile(*_source(item, connection), (item.width, item.height), box, large_enough)


# --- Cutting -----------------------------------------------------------------------------


async def cut(tile: Tile) -> bytes:
    """Return a tile as a JPEG.

    Raises:
        OSError: If the picture cannot be read.
    """
    left, top, width, height = tile.box
    scale = tile.side / max(width, height)
    if tile.place == _SQUARES:
        level = 0
        while scale * (2 << level) <= 1:
            level += 1
        by = 1 << level
        part = (left // by, top // by, -(-(left + width) // by), -(-(top + height) // by))
        return await asyncio.to_thread(_finish, await read(tile.key, level, part), None, tile.side)
    picture = await _opened(tile.place, tile.key, tile.size, scale)
    x, y = (shown / whole for shown, whole in zip(picture.size, tile.size, strict=True))
    part = (left * x, top * y, (left + width) * x, (top + height) * y)
    return await asyncio.to_thread(_finish, picture, part, tile.side)


def _finish(picture: Image.Image, part: Sequence[float] | None, side: int) -> bytes:
    """Cut a part out of a picture and write it in the size it is shown in, but never larger."""
    left, top, right, bottom = part or (0, 0, *picture.size)
    scale = min(side / max(right - left, bottom - top), 1)
    size = (max(round((right - left) * scale), 1), max(round((bottom - top) * scale), 1))
    # The gap makes reading quick where much is to be made small.
    cut_out = picture.resize(size, Image.Resampling.BILINEAR, (left, top, right, bottom), 2.0)
    out = io.BytesIO()
    cut_out.save(out, "JPEG", quality=85)
    return out.getvalue()


_kept: OrderedDict[tuple[str, str, int], asyncio.Task[Image.Image]] = OrderedDict()


async def _opened(place: str, key: str, size: tuple[int, int], scale: float) -> Image.Image:
    """Return a picture, opened once for all of its tiles that are asked for at about one time."""
    # A JPEG is opened at an eighth, a quarter or half of its size in a fraction of the time.
    smaller = next((n for n in (8, 4, 2) if scale * n <= 1), 1)
    name = (place, key, smaller)
    if name not in _kept:
        _kept[name] = asyncio.create_task(_open(place, key, size, smaller))
        _make_room()
    _kept.move_to_end(name)
    try:
        return await asyncio.shield(_kept[name])
    except Exception:
        _kept.pop(name, None)  # the next one tries again
        raise


def _make_room() -> None:
    """Let go of the pictures that nobody asked for the longest time."""
    pixels = 0
    for name, opening in reversed([*_kept.items()]):
        if opening.done() and not opening.cancelled() and not opening.exception():
            width, height = opening.result().size
            pixels += width * height
            if pixels > _KEPT_PIXELS:
                del _kept[name]


async def _open(place: str, key: str, size: tuple[int, int], smaller: int) -> Image.Image:
    content = await _bytes_of(place, key)

    def decode() -> Image.Image:
        with Image.open(io.BytesIO(content)) as picture:
            picture.draft("RGB", tuple(side // smaller or 1 for side in size))
            upright = ImageOps.exif_transpose(picture)
            if upright.mode in ("RGBA", "LA", "P"):
                see_through = upright.convert("RGBA")
                upright = Image.new("RGBA", see_through.size, "white")
                upright.alpha_composite(see_through)
            return upright.convert("RGB")

    return await asyncio.to_thread(decode)


async def _bytes_of(place: str, key: str) -> bytes:
    if place == _WEB:
        content = b""
        async with net.client(seconds=30) as web, web.stream("GET", key) as answer:
            answer.raise_for_status()
            async for chunk in answer.aiter_bytes():
                content += chunk
                if len(content) > _MOST_BYTES:
                    raise OSError("it is larger than 100 MB")
        return content
    found = await obstore.get_async((await _place(place)).store, key)
    if found.meta["size"] > _MOST_BYTES:
        raise OSError("it is larger than 100 MB")
    return bytes(await found.bytes_async())


async def _place(place: str) -> Place:
    if place == OWN:
        return own()
    async with session() as db:
        connection = await db.get(StorageConnection, uuid.UUID(place))
    if connection is None:
        raise OSError("the storage connection of this file was removed")
    return connected(connection)
