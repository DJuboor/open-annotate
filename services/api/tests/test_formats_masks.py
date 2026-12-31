"""Labels that are pictures: whose masks they are, what is in them, and what they are called."""

import io
import json
from typing import Any

import numpy as np
import pytest
from PIL import Image

from openannotate_server import geometry
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import ImportItem, Source, describe
from openannotate_server.formats.recognize import recognize
from tests.formats_help import label, read, record, write
from tests.test_moving import packed

WIDTH, HEIGHT = 100, 80
NUMBERS = np.zeros((HEIGHT, WIDTH), np.uint8)  # a cat of 2000 pixels and a dog of 600
NUMBERS[10:60, 10:50] = 1
NUMBERS[30:50, 60:90] = 2
CAT = np.where(NUMBERS == 1, 255, 0).astype(np.uint8)
DOG = np.where(NUMBERS == 2, 255, 0).astype(np.uint8)
VOC = [0, 0, 0, 128, 0, 0, 0, 128, 0]
VOC_NAMES = "# label:color_rgb:parts:actions\nbackground:0,0,0::\ncat:128,0,0::\ndog:0,128,0::\n"


def drawn(pixels: Any, kind: str = "PNG", palette: list[int] | None = None) -> bytes:
    """Return pixels as a picture."""
    image = Image.fromarray(np.asarray(pixels))
    if palette:
        image.putpalette(palette)
    out = io.BytesIO()
    image.save(out, kind)
    return out.getvalue()


def photo(size: tuple[int, int] = (WIDTH, HEIGHT), seed: int = 0) -> bytes:
    pixels = np.random.default_rng(seed).integers(0, 255, (size[1], size[0], 3), np.uint8)
    return drawn(pixels, "JPEG")


def colors(first: tuple[int, ...] = (128, 0, 0), second: tuple[int, ...] = (0, 128, 0)) -> Any:
    return np.array([(0, 0, 0), first, second], np.uint8)[NUMBERS]


def masks(files: dict[str, Any], name: str = "labels.zip") -> tuple[list[ImportItem], list[str]]:
    """Read masks from a ZIP. Returns the items and what is said about them."""
    found, warnings = read("masks", packed(files), name)
    return found, describe(warnings)


def said(item: ImportItem) -> dict[str, int]:
    """Return the pixels of each class."""
    return {x.class_name: int(geometry.decode(x.data).sum()) for x in item.labels}


@pytest.mark.parametrize("folder", ["street", "street/photos"])
def test_our_own_export_comes_back(folder: str):
    """Given two cars that touch, each is a label of its own again, with the pixels it had."""
    schema = {"classes": [{"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["mask"]}]}
    areas = [np.zeros((HEIGHT, WIDTH), bool) for _ in range(2)]
    areas[0][:40], areas[1][40:] = True, True
    given = [label("mask", "car", **geometry.encode(a)) for a in areas]
    size = {"width": WIDTH, "height": HEIGHT}
    out = write(
        "masks",
        schema,
        record("image", *given, key=f"{folder}/a.jpg", **size),
        record("image", key=f"{folder}/b.jpg", **size),
    )
    [one, empty], warnings = read("masks", out.zipped)
    assert not warnings and (one.key, empty.key) == (f"{folder}/a", f"{folder}/b")
    assert [x.data for x in one.labels] == [x.data for x in given]
    assert {x.class_name for x in one.labels} == {"Car"}
    assert empty.is_checked and not empty.labels
    source = Source(out.zipped, "export.zip")
    assert recognize(source).id == "masks"


@pytest.mark.parametrize(
    ("file", "text"),
    [
        ("classes.txt", "background\ncat\ndog\n"),
        ("train/_classes.csv", "Pixel Value, Class\n0, background\n1, cat\n2, dog\n"),
        ("id2label.json", json.dumps({"0": "background", "1": "cat", "2": "dog"})),
        ("labelmap.txt", VOC_NAMES),
        ("labelmap.txt", "background:::\ncat:::\ndog:::\n"),
    ],
)
def test_numbers_have_the_names_of_a_list(file: str, text: str):
    """Given a picture of numbers, a file beside it says what they are, whoever wrote it."""
    pixels = NUMBERS.copy()
    pixels[0, :7] = 255
    [found], warnings = masks({"train/cat1_mask.png": drawn(pixels), file: text})
    assert (found.key, found.size) == ("cat1", (WIDTH, HEIGHT))
    assert said(found) == {"cat": 2000, "dog": 600}
    assert warnings == ["Left out the border around objects in 1 image, which is no class"]


def test_numbers_without_names_are_their_own():
    """Given 16 bits, or the colors of Pascal VOC, classes are called by number, in color."""
    [wide], _ = masks({"masks/cat1.png": drawn(NUMBERS.astype(np.uint16) * 300)})
    assert said(wide) == {"300": 2000, "600": 600}
    source = Source(io.BytesIO(drawn(NUMBERS, palette=VOC)), "cat1.png")
    [found] = FORMATS["masks"].reader(source)
    assert said(found) == {"1": 2000, "2": 600} and found.key == "cat1"
    assert source.classes == {"1": "#800000", "2": "#008000"}


def test_lists_that_do_not_name_the_background():
    """Given a list that begins with a class, 0 is still nothing, unless 255 is that."""
    names = json.dumps({"0": "wall", "1": "building"})
    [found], warnings = masks({"a/1.png": drawn(NUMBERS), "id2label.json": names})
    assert said(found) == {"wall": 2000, "building": 600}
    assert "id2label.json has no name for the background" in warnings[0]
    pixels = np.where(NUMBERS == 2, 255, NUMBERS)
    [found], _ = masks({"a/1.png": drawn(pixels), "id2label.json": names})
    assert said(found) == {"wall": 100 * 80 - 2600, "building": 2000}


@pytest.mark.parametrize(
    ("file", "text"),
    [
        ("class_dict.csv", "name,r,g,b\nVoid,0,0,0\ncat,128,0,0\ndog,0,128,0\n"),
        ("label_colors.txt", "0 0 0\tVoid\n128 0 0\tcat\n0 128 0\tdog\n"),
        ("labelmap.txt", VOC_NAMES),
        (None, None),
    ],
)
def test_colors_are_classes(file: str | None, text: str):
    """Given a picture in colors, each is a class, called by a list or by its color."""
    named = {file: text} if file else {}
    [found], warnings = masks({"masks/cat1_L.png": drawn(colors()), **named})
    names = ("cat", "dog") if file else ("#800000", "#008000")
    assert said(found) == dict(zip(names, (2000, 600), strict=True))
    assert found.key == "cat1" and not warnings


@pytest.mark.parametrize("kind", ["PNG", "GIF", "BMP", "TIFF", "JPEG", "resized", "ones"])
def test_one_thing_against_a_background(kind: str):
    """Given white on black in any kind of file, also with soft edges, it is one thing."""
    pixels = CAT // 255 if kind == "ones" else CAT
    if kind == "resized":
        big = Image.fromarray(CAT).resize((300, 240), Image.Resampling.BICUBIC)
        pixels = np.asarray(big.resize((WIDTH, HEIGHT), Image.Resampling.BILINEAR))
    file = drawn(pixels, "PNG" if kind in ("resized", "ones") else kind)
    [found], warnings = masks({"masks/cat1.png": file})
    [(name, area)] = said(found).items()
    assert name == "Object" and abs(area - 2000) <= 20 and not warnings


def test_folders_of_masks_say_what_the_thing_is():
    """Given a folder for each class, a picture has the labels of all of them."""
    files = {f"masks/{n}/0001.png": drawn(p) for n, p in (("cat", CAT), ("dog", DOG))}
    [found], _ = masks(files)
    assert found.key == "0001" and said(found) == {"cat": 2000, "dog": 600}
    [found], _ = masks({"images/0001.jpg": photo()} | files)
    assert found.key == "images/0001.jpg" and said(found) == {"cat": 2000, "dog": 600}


def test_a_folder_for_each_photo_with_a_mask_for_each_object():
    """Given nuclei as in the Data Science Bowl, each file is a label of the photo beside it."""
    files = {}
    for photo_id in ("e1f0", "a77c"):
        files[f"train/{photo_id}/images/{photo_id}.png"] = photo()
        for n, pixels in enumerate((CAT, DOG)):
            files[f"train/{photo_id}/masks/{n}b{photo_id}9.png"] = drawn(pixels)
    found, warnings = masks(files)
    assert [f.key for f in found] == [f"train/{p}/images/{p}.png" for p in ("a77c", "e1f0")]
    assert [len(f.labels) for f in found] == [2, 2] and not warnings


ENDINGS = ["_mask", "-mask", "_seg", "_label", "_gt", "_segmentation", "_gtFine_labelIds", "_L"]


@pytest.mark.parametrize("name", [f"cat1{ending}" for ending in ["", *ENDINGS]])
def test_names_of_masks(name: str):
    """Given a mask with one of the usual names, it belongs to the photo, beside it or not."""
    [found], _ = masks({"images/cat1.jpg": photo(), f"masks/{name}.png": drawn(NUMBERS)})
    assert found.key == found.file == "images/cat1.jpg"
    [found], _ = masks({f"{name}.png": drawn(NUMBERS)})
    assert found.key == "cat1"
    if name != "cat1":
        [found], _ = masks({"cat1.jpg": photo(), f"{name}.png": drawn(NUMBERS)})
        assert found.key == "cat1.jpg" and len(found.labels) == 2


def test_several_pictures_of_the_same_labels_are_taken_once():
    """Given the files of Cityscapes, classes come from one and objects from another."""
    name = "aachen_000000_000019"
    numbers = np.where(NUMBERS > 0, 26, 7).astype(np.uint8)
    objects = np.where(NUMBERS > 0, 26000 + NUMBERS.astype(int), 7).astype(np.uint16)
    files = {
        f"leftImg8bit/train/aachen/{name}_leftImg8bit.png": photo(),
        f"gtFine/train/aachen/{name}_gtFine_color.png": drawn(colors()),
        f"gtFine/train/aachen/{name}_gtFine_instanceIds.png": drawn(objects),
        f"gtFine/train/aachen/{name}_gtFine_labelIds.png": drawn(numbers),
        f"gtFine/train/aachen/{name}_gtFine_polygons.json": "{}",
    }
    [found], warnings = masks(files)
    assert found.key.endswith("_leftImg8bit.png") and not warnings
    areas = [(x.class_name, int(geometry.decode(x.data).sum())) for x in found.labels]
    assert areas == [("7", 5400), ("26", 2000), ("26", 600)]


def test_what_is_no_mask_is_refused():
    """Given photos, alone, in two folders with the same names, or beside other labels."""
    both = {f"{side}/{n}.png": photo(seed=n) for side in ("left", "right") for n in range(3)}
    boxes = {"images/a.png": drawn(CAT), "labels/a.txt": "0 .5 .5 .1 .1"}
    frames = {f"Annotations/bear/{n:05}.png": drawn(NUMBERS) for n in range(2)}
    empty = {"train/cat/a.png": drawn(NUMBERS * 0)}
    for files in ({"a.jpg": photo()}, both, boxes, frames, empty):
        with pytest.raises(ValueError, match=r"mask|labels/a\.txt"):
            masks(files)


def test_masks_in_folders_that_say_nothing():
    """Given two folders with the same names, the one with few colors has the masks."""
    files = {f"{f}/{n}.png": photo(seed=n) for f in ("x",) for n in range(3)}
    files |= {f"y/{n}.png": drawn(NUMBERS) for n in range(3)}
    found, _ = masks(files)
    assert [f.key for f in found] == ["x/0.png", "x/1.png", "x/2.png"]


def test_a_mask_that_cannot_be_read_is_said():
    """Given one damaged file among others, those come in and it is counted."""
    files = {f"masks/{n}.png": drawn(NUMBERS) for n in range(3)} | {"masks/3.png": b"nothing"}
    found, warnings = masks(files)
    assert [f.is_unread for f in found] == [False, False, False, True]
    assert warnings == [
        "Left out 1 image whose mask cannot be opened, or has too many colors",
    ]


def test_parts_with_the_same_names_stay_apart():
    """Given train and val that both begin at 1, no mask goes to the picture of the other."""
    files: dict[str, Any] = {"set/train/images/1.jpg": photo(), "set/train/images/2.jpg": photo()}
    files |= {"set/val/images/1.jpg": photo()}
    files |= {"set/train/masks/1.png": drawn(NUMBERS), "set/val/masks/1.png": drawn(NUMBERS)}
    files |= {"set/val/masks/2.png": drawn(NUMBERS)}
    found, _ = masks(files)
    assert [f.key for f in found] == ["set/train/images/1.jpg", "set/val/images/1.jpg", "val/2"]
