"""A part of a very large image as an image of its own.

Models take a picture of a few megapixels. Of a mosaic or a slide they get the part that somebody
has on the screen, from the copy in squares, and what they find is moved to where it is in the
whole.
"""

import asyncio
import hashlib
import io
import json
import struct
from collections.abc import AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from typing import Annotated, Any

import obstore
from PIL import Image
from pydantic import Field

from openannotate_server import geometry
from openannotate_server.errors import Problem
from openannotate_server.media.levels import TILE, sizes_of
from openannotate_server.models import Item
from openannotate_server.protocol import Example, PredictedLabel, Prompt
from openannotate_server.storage import delete_files, own, store_file, upload_key

Part = tuple[float, float, Annotated[float, Field(gt=0)], Annotated[float, Field(gt=0)]]

_MOST = 2048  # pixels on the longer side of what a model gets. Models look at 1536 or fewer
_HEAD = 1 << 18  # bytes with the header and the index of nearly every copy


@dataclass
class Cutout:
    """A part of an item, and where it lies."""

    item: Item  # as if the part were all of it. It is not in the database
    left: int
    top: int
    scale: int  # pixels of the whole for each of the part
    size: tuple[int, int]  # width and height of the whole

    def asked(self, prompt: Prompt) -> Prompt:
        """Return a prompt about the whole as one about the part."""

        def moved(x: float, y: float, w: float, h: float) -> tuple[float, float, float, float]:
            s = self.scale
            return (x - self.left) / s, (y - self.top) / s, w / s, h / s

        def is_shown(e: Example) -> bool:
            x, y, *_ = moved(e.x + e.w / 2, e.y + e.h / 2, 0, 0)
            return 0 <= x <= (self.item.width or 0) and 0 <= y <= (self.item.height or 0)

        examples = [
            Example(**dict(zip("xywh", moved(e.x, e.y, e.w, e.h), strict=True)), r=e.r)
            for e in prompt.examples
            if is_shown(e)
        ]
        points = [(*moved(x, y, 0, 0)[:2], kind) for x, y, kind in prompt.points]
        box = prompt.box and moved(*prompt.box)
        return prompt.model_copy(update={"points": points, "box": box, "examples": examples})

    def on_whole(self, label: PredictedLabel) -> PredictedLabel:
        """Return what was found in the part as a label of the whole."""
        s, left, top = self.scale, self.left, self.top
        data = label.data

        def moved(points: Sequence[Sequence[float]]) -> list[list[Any]]:
            return [[x * s + left, y * s + top, *rest] for x, y, *rest in points]

        match label.kind:
            case "bbox":
                [[x, y]] = moved([(data["x"], data["y"])])
                data = data | {"x": x, "y": y, "w": data["w"] * s, "h": data["h"] * s}
            case "table":
                [[x, y]] = moved([(data["x"], data["y"])])
                data = geometry.scaled_table(data, s, s) | {"x": x, "y": y}
            case "polygon":
                data = data | {"rings": [moved(ring) for ring in data["rings"]]}
            case "polyline":
                data = data | {"points": moved(data["points"])}
            case "keypoints":
                data = data | {"points": {i: moved([p])[0] for i, p in data["points"].items()}}
            case "mask":
                bitmap, x, y = geometry.cropped(data)
                width, height = self.size
                place = (left + x * s, top + y * s)
                data = geometry.placed(bitmap, *place, (height, width), scale=s)
        return label.model_copy(update={"data": data})


@asynccontextmanager
async def cut(item: Item, part: Part) -> AsyncIterator[Cutout]:
    """Yield a part of an image that has a copy in squares. Its file is gone afterwards.

    Raises:
        Problem: If the part lies outside of the image.
    """
    assert item.levels_key and item.width and item.height
    x, y, w, h = part
    left, top = max(0, int(x)), max(0, int(y))
    right, bottom = min(item.width, round(x + w)), min(item.height, round(y + h))
    if right <= left or bottom <= top:
        raise Problem(422, "invalid", "part: this lies outside of the image")
    level = 0
    while max(right - left, bottom - top) > _MOST << level:
        level += 1
    scale = 1 << level
    box = (left // scale, top // scale, -(-right // scale), -(-bottom // scale))
    picture = await read(item.levels_key, level, box)
    out = io.BytesIO()
    await asyncio.to_thread(picture.save, out, "JPEG", quality=92)
    key = upload_key(item.org_id, item.dataset_id, filename="part.jpg")
    await store_file(key, out.getvalue(), "image/jpeg")
    # The same part has the same id, so that a model need not look at it again.
    name = f"{item.levels_key} {level} {box}"
    shown = Item(
        id=item.id,
        org_id=item.org_id,
        dataset_id=item.dataset_id,
        key=item.key,
        modality=item.modality,
        media_type="image/jpeg",
        view_key=key,
        checksum=hashlib.sha256(name.encode()).hexdigest(),
        width=picture.width,
        height=picture.height,
        meta=item.meta,
    )
    try:
        size = (item.width, item.height)
        yield Cutout(shown, box[0] * scale, box[1] * scale, scale, size)
    finally:
        await delete_files([key])


async def read(key: str, level: int, box: tuple[int, int, int, int]) -> Image.Image:
    """Return a box of a level of a copy in squares, see media/__init__.py for the layout."""
    store = own().store
    first = bytes(await obstore.get_range_async(store, key, start=0, length=_HEAD))
    (length,) = struct.unpack("<I", first[4:8])
    head = json.loads(first[8 : 8 + length])
    sizes = sizes_of(head["width"], head["height"])[: head["levels"]]
    grids = [(-(-width // TILE), -(-height // TILE)) for width, height in sizes]
    counts = [across * down for across, down in grids]
    index, squares = 8 + length, 8 + length + sum(counts) * 8 + head["overview"]
    left, top, right, bottom = box
    across = grids[level][0]
    cells = [
        (column, row)
        for row in range(top // TILE, -(-bottom // TILE))
        for column in range(left // TILE, -(-right // TILE))
    ]
    start = index + (sum(counts[:level]) + cells[0][1] * across) * 8
    rows = cells[-1][1] - cells[0][1] + 1
    places = first[start : start + rows * across * 8]
    if len(places) < rows * across * 8:
        places = bytes(
            await obstore.get_range_async(store, key, start=start, length=rows * across * 8)
        )
    found = []
    for column, row in cells:
        at = ((row - cells[0][1]) * across + column) * 8
        begins, size = struct.unpack("<II", places[at : at + 8])
        if size:
            found.append((column, row, squares + begins * 16, size))
    picture = Image.new("RGB", (right - left, bottom - top), "white")
    if not found:
        return picture
    data = await obstore.get_ranges_async(
        store, key, starts=[f[2] for f in found], lengths=[f[3] for f in found]
    )

    def paste() -> None:
        for (column, row, _, _), square in zip(found, data, strict=True):
            with Image.open(io.BytesIO(bytes(square))) as tile:
                place = (column * TILE - left, row * TILE - top)
                is_partly_empty = tile.mode == "RGBA"
                picture.paste(tile, place, tile if is_partly_empty else None)

    await asyncio.to_thread(paste)
    return picture
