"""Pictures of any size and kind are read in parts, and become a copy in sharp squares."""

import io
import json
import math
import re
import struct
from pathlib import Path

import numpy as np
import pytest
import tifffile
from PIL import Image
from sqlalchemy import update

from openannotate_server import queue
from openannotate_server.db import session
from openannotate_server.ground import ground_of
from openannotate_server.media import images
from openannotate_server.media.files import Measured, Unreadable
from openannotate_server.media.windows import open_windows
from openannotate_server.models import Item
from tests import sample_files as sample
from tests.world import World

WIDTH, HEIGHT = 3001, 2100
# The first pixel is at 806000, 617000 of UTM zone 30, and each has 5 centimeters.
IN_ACCRA = [
    (33550, "d", 3, (0.05, 0.05, 0), True),
    (33922, "d", 6, (0, 0, 0, 806_000, 617_000, 0), True),
    (34735, "H", 12, (1, 1, 0, 2, 1024, 0, 1, 1, 3072, 0, 1, 32630), True),
]


@pytest.fixture(autouse=True)
def _small_canvas(monkeypatch):
    """Let pictures of a few megapixels be as large as others of a hundred."""
    monkeypatch.setattr(images, "_CANVAS_PIXELS", 1_000_000)


def picture() -> np.ndarray:
    """Return a picture with something else in every part of it."""
    pixels = np.asarray(sample.photo(WIDTH, HEIGHT)).copy()
    pixels[::, ::50] = 255
    pixels[700:900, 1300:1900] = (250, 200, 0)
    return pixels


def measured(data: bytes, folder: Path, name: str = "file") -> Measured:
    path = folder / name
    path.write_bytes(data)
    made = folder / f"{name}-made"
    made.mkdir()
    return images.measure_image(path, "image/*", made)


def level_in(copy: bytes, n: int) -> np.ndarray:
    """Return one level of a copy as RGBA, by the layout that the package describes."""
    assert copy[:4] == b"OALV"
    length = struct.unpack("<I", copy[4:8])[0]
    head = json.loads(copy[8 : 8 + length])
    sizes = [(math.ceil(head["width"] / 2**i), math.ceil(head["height"] / 2**i)) for i in range(20)]
    grids = [(math.ceil(w / 512), math.ceil(h / 512)) for w, h in sizes[: head["levels"]]]
    count = sum(a * d for a, d in grids)
    index = np.frombuffer(copy, "<u4", count * 2, 8 + length).reshape(-1, 2)
    start = 8 + length + count * 8
    if n == head["levels"]:
        whole = Image.open(io.BytesIO(copy[start : start + head["overview"]]))
        return np.asarray(whole.convert("RGBA"))
    across, down = grids[n]
    first = sum(a * d for a, d in grids[:n])
    out = Image.new("RGBA", (across * 512, down * 512))
    for i, (at, size) in enumerate(index[first : first + across * down].tolist()):
        if size:
            at = start + head["overview"] + at * 16
            square = Image.open(io.BytesIO(copy[at : at + size])).convert("RGBA")
            out.paste(square, (i % across * 512, i // across * 512))
    return np.asarray(out.crop((0, 0, *sizes[n])))


def tiff(pixels: np.ndarray, **options) -> bytes:
    file = io.BytesIO()
    tifffile.imwrite(file, pixels, **({"photometric": "rgb"} | options))
    return file.getvalue()


def tiff_around(parts: list[bytes], tags: dict[int, int | list[int]]) -> bytes:
    """Return a TIFF with parts that are packed already. All tags are 32-bit numbers."""
    is_tiled = 322 in tags
    starts, sizes = (324, 325) if is_tiled else (273, 279)
    tags = {256: WIDTH, 257: HEIGHT, starts: [0] * len(parts), sizes: [*map(len, parts)]} | tags
    lists = {tag: v if isinstance(v, list) else [v] for tag, v in sorted(tags.items())}
    at = 8 + 2 + 12 * len(lists) + 4
    beside = sum(4 * len(v) for v in lists.values() if len(v) > 1)
    ends = np.cumsum([at + beside, *map(len, parts)]).tolist()
    lists[starts] = ends[:-1]
    entries, numbers = b"", b""
    for tag, values in lists.items():
        where = at + len(numbers) if len(values) > 1 else values[0]
        entries += struct.pack("<HHII", tag, 4, len(values), where)
        numbers += struct.pack(f"<{len(values)}I", *values) if len(values) > 1 else b""
    head = b"II*\0" + struct.pack("<IH", 8, len(lists)) + entries + bytes(4) + numbers
    return head + b"".join(parts)


def in_jpeg(pixels: np.ndarray, *, is_rgb: bool = False) -> bytes:
    """Return a TIFF with tiles of 512 pixels as JPEG, as drones and scanners store pictures."""
    parts = []
    for y in range(0, HEIGHT, 512):
        for x in range(0, WIDTH, 512):
            tile = np.zeros((512, 512, 3), np.uint8)
            part = pixels[y : y + 512, x : x + 512]
            tile[: part.shape[0], : part.shape[1]] = part
            options = {"keep_rgb": True} if is_rgb else {}
            parts.append(sample.encoded(Image.fromarray(tile), "JPEG", quality=95, **options))
    colors = {259: 7, 262: 2 if is_rgb else 6, 277: 3, 258: 8}
    return tiff_around(parts, colors | {322: 512, 323: 512})


def ndpi(pixels: np.ndarray) -> bytes:
    """Return a slide as Hamamatsu stores it: one JPEG that can be entered at its restarts."""
    pixels = pixels[: HEIGHT // 16 * 16, : WIDTH // 512 * 512]
    whole = sample.encoded(
        Image.fromarray(pixels), "JPEG", quality=95, subsampling="4:2:2", restart_marker_blocks=32
    )
    scan = whole.index(b"\xff\xda")
    starts = [scan + 2 + struct.unpack(">H", whole[scan + 2 : scan + 4])[0]]
    starts += [scan + m.end() for m in re.finditer(rb"\xff[\xd0-\xd7]", whole[scan:])]
    size = {256: pixels.shape[1], 257: len(pixels), 278: len(pixels)}
    return tiff_around(
        [whole], size | {259: 7, 262: 6, 277: 3, 258: 8, 271: 0, 65420: 1, 65426: starts}
    )


def files() -> dict[str, bytes]:
    pixels = picture()
    image = Image.fromarray(pixels)
    turned = Image.Exif()
    turned[0x0112] = 6
    wide = pixels.astype(np.uint16) * 16  # 12 of 16 bits
    near = np.dstack([wide[..., ::-1], wide[..., 0]])  # blue, green, red and one nobody can see
    names = "".join(
        f'<Item name="DESCRIPTION" sample="{n}" role="description">{name}</Item>'
        for n, name in enumerate(("B02", "B03", "B04", "B08"))
    )
    satellite = [(42112, "s", 0, f"<GDALMetadata>{names}</GDALMetadata>", True)]
    return {
        "strips": tiff(pixels, rowsperstrip=7),
        "one piece": tiff(pixels),
        "tiles": tiff(pixels, tile=(240, 240), compression="deflate", predictor=True),
        "lzw": sample.encoded(image, "TIFF", compression="tiff_lzw"),
        "large file": tiff(pixels, tile=(256, 256), bigtiff=True, byteorder=">"),
        "bands apart": tiff(pixels.transpose(2, 0, 1), tile=(256, 256), planarconfig="separate"),
        "16 bits": tiff(wide, tile=(256, 256), compression="deflate", predictor=True),
        "floats": tiff(wide.astype(np.float32), rowsperstrip=64, compression="deflate"),
        "satellite": tiff(
            near, photometric="minisblack", planarconfig="contig", extratags=satellite
        ),
        "jpeg in tiles": in_jpeg(pixels),
        "jpeg in rgb": in_jpeg(pixels, is_rgb=True),
        "photo": sample.encoded(image, "JPEG", quality=95),
        "progressive": sample.encoded(image, "JPEG", quality=95, progressive=True),
        "sideways": sample.encoded(
            image.transpose(Image.Transpose.ROTATE_90), "JPEG", quality=95, exif=turned
        ),
        "drawing": sample.encoded(image, "PNG"),
        "jpeg 2000": sample.encoded(image, "JPEG2000"),
    }


def test_every_kind_of_file_becomes_the_same_sharp_copy(tmp_path):
    """Given one picture in all the ways files store it, every level of each copy shows it."""
    pixels = picture()
    wanted = [np.asarray(Image.fromarray(pixels).reduce(2**n)).astype(int) for n in range(3)]
    for name, data in files().items():
        found = measured(data, tmp_path, name)
        assert (found.values["width"], found.values["height"]) == (WIDTH, HEIGHT), name
        copy = found.files["levels_key"].read_bytes()
        for n, level in enumerate(wanted):
            shown = level_in(copy, n).astype(int)
            assert shown.shape[:2] == level.shape[:2], name
            assert (shown[..., 3] == 255).all(), name
            # Half a percent of the darkest and brightest is cut off where there are more bits.
            most = 12 if name in ("16 bits", "floats", "satellite") else 4
            assert np.abs(shown[..., :3] - level).mean() < most, (name, n)
        with Image.open(found.files["view_key"]) as view:
            assert max(view.size) == 1501, name


def test_pictures_of_which_people_see_a_part_come_in_squares(tmp_path, monkeypatch):
    """Given pictures that a canvas could hold, those come in squares that need an overview.

    A map of 4,000 pixels does, and any of 25 megapixels, upright. A photo of 4,000 does not.
    """
    monkeypatch.setattr(images, "_CANVAS_PIXELS", 100_000_000)
    strip = np.zeros((40, 4000, 3), np.uint8)
    assert "levels_key" in measured(tiff(strip, extratags=IN_ACCRA), tmp_path, "map").files
    assert "levels_key" not in measured(tiff(strip), tmp_path, "photo").files
    monkeypatch.setattr(images, "_SQUARES_PIXELS", 4000 * 40)
    upright = Image.fromarray(np.asarray(sample.photo(4000, 40)))
    turned = Image.Exif()
    turned[0x0112] = 6
    sideways = upright.transpose(Image.Transpose.ROTATE_90)
    for kind in ("TIFF", "JPEG"):
        found = measured(sample.encoded(sideways, kind, exif=turned), tmp_path, kind)
        assert (found.values["width"], found.values["height"]) == (4000, 40)
        whole = level_in(found.files["levels_key"].read_bytes(), 0)[..., :3].astype(int)
        assert np.abs(whole - np.asarray(upright.convert("RGB"))).mean() < 12


def test_slides_are_read_by_their_restarts(tmp_path):
    """Given a slide that is a single JPEG, each part of it is right."""
    path = tmp_path / "slide.tif"
    path.write_bytes(ndpi(picture()))
    slide = open_windows(path, tmp_path)
    assert slide is not None
    wanted = picture()[100:900, 700:1800].astype(int)
    shown = np.asarray(slide.rows(100, 900)(700, 1800)).astype(int)
    assert np.abs(shown - wanted).mean() < 4


def test_squares_that_are_jpeg_already_stay_as_they_are(tmp_path):
    """Given tiles of 512 pixels as JPEG, the copy has the same pixels and not new ones."""
    found = measured(in_jpeg(picture()), tmp_path)
    copy = found.files["levels_key"].read_bytes()
    with tifffile.TiffFile(tmp_path / "file") as original:
        page = original.pages[0]
        tile = (tmp_path / "file").read_bytes()[page.dataoffsets[7] :][: page.databytecounts[7]]
    stored = np.asarray(Image.open(io.BytesIO(tile)))
    assert (level_in(copy, 0)[512:1024, 512:1024, :3] == stored).all()


def test_the_empty_parts_of_a_mosaic_are_not_black(tmp_path):
    """Given a mosaic whose corner has no picture, that corner is clear and takes no space."""
    pixels = picture()
    pixels[:1000, :1000] = 0
    tags = [*IN_ACCRA, (42113, "s", 0, "0", True)]
    found = measured(tiff(pixels, tile=(256, 256), extratags=tags), tmp_path)
    level = level_in(found.files["levels_key"].read_bytes(), 0)
    assert (level[:995, :995, 3] == 0).all() and (level[1005:, 1005:, 3] == 255).all()

    assert found.values["metadata"] == {
        "crs": "EPSG:32630",
        "transform": [0.05, 0, 806_000, 0, -0.05, 617_000],
    }
    ground = ground_of(found.values["metadata"])
    assert ground is not None
    corners = np.array([[0.0, 0.0], [WIDTH, HEIGHT]])
    places = ground.to_degrees(corners)
    assert places[0].tolist() == pytest.approx([-0.2381277, 5.5755294], abs=1e-6)
    assert np.abs(ground.to_pixels(places) - corners).max() < 0.001


def test_files_that_cannot_be_read_say_what_to_do(tmp_path):
    """Given a compression that nobody unpacks here, the message names it and a way out."""
    data = bytearray(tiff(picture(), rowsperstrip=100))
    at = data.index(struct.pack("<HHI", 259, 3, 1)) + 8
    data[at : at + 2] = struct.pack("<H", 34887)
    with pytest.raises(Unreadable, match=r"LERC.*gdal_translate"):
        measured(bytes(data), tmp_path)


async def test_the_editor_gets_the_squares_the_place_and_what_was_seen(world: World):
    """Given a mosaic, whoever opens it gets its squares and place, and goes on where they were."""
    lena = await world.person("annotator")
    project = await world.project(lena, images=1)
    uri = await world.upload("mosaic.tif", tiff(picture(), extratags=IN_ACCRA))
    async with session() as db:
        change = update(Item).where(Item.dataset_id == (await world.dataset_of(project)).id)
        item_id = await db.scalar(change.values(uri=uri, state="processing").returning(Item.id))
        queue.enqueue(db, "items.process", {"item_ids": [str(item_id)]})
        await db.commit()
    await world.run_jobs()
    task = await lena.post(f"/projects/{project.id}/next")
    item = task["item"]
    assert (item["width"], item["height"]) == (WIDTH, HEIGHT)
    squares = await lena.client.get(item["levels_url"], headers={"Range": "bytes=0-3"})
    assert (squares.status_code, squares.content) == (206, b"OALV")
    assert len(item["ground"]["degrees"]) == 17 * 17
    assert item["ground"]["degrees"][0] == pytest.approx([-0.2381277, 5.5755294], abs=1e-6)

    assert task["work"]["seen"] is None
    path = f"/tasks/{task['task']['id']}"
    save = {"base_version": task["work"]["version"], "seen": "//8="}
    saved = await lena.put(f"{path}/annotations", save)
    await lena.put(f"{path}/annotations", {"base_version": saved["version"], "active_ms": 5})
    assert (await lena.get(path))["work"]["seen"] == "//8="
