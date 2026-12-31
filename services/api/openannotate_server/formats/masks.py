"""Masks: pictures whose pixels say what is there.

An export has two PNG files per image, one with the class of every pixel and one with the object.
Others are read as well: a picture per image with the numbers or the colors of classes, one thing
in white on black, or a folder per image with a picture for each object.
"""

import csv
import io
import re
from collections import Counter, defaultdict
from collections.abc import Collection, Iterator, Sequence
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import NamedTuple

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from openannotate_server import geometry
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    Bitmap,
    csv_row,
    drop_attributes,
    fits_in_one_picture,
    leave_out,
    size_of,
    stem,
    warn_about_canary,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.POLYGON, Kind.MASK})


def png_of(numbers: np.ndarray, palette: bytes | None = None) -> bytes:
    """Return a picture of whole numbers: 8 bits a pixel when they fit, or else 16."""
    small = numbers.max() < 256
    image = Image.fromarray(numbers.astype(np.uint8 if small else np.uint16))
    if palette and small:
        image.putpalette(palette)
    out = io.BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        self._names = unique_names(info.schema.markable)
        self._index = {c.id: n for n, c in enumerate(info.schema.markable, 1)}
        colors = ["#000000", *(c.color for c in info.schema.markable)][:256]
        self._palette = b"".join(bytes.fromhex(c[1:]) for c in colors)
        table = [
            csv_row(["index", "name", "id", "color"]),
            csv_row([0, "background", "", colors[0]]),
        ]
        for c in info.schema.markable:
            table.append(csv_row([self._index[c.id], self._names[c.id], c.id, c.color]))
        archive.write("classes.csv", b"".join(table))
        self._objects = archive.open("instances.csv")
        self._objects.write(csv_row(["image", "instance", "class_index", "class", "label_id"]))

    def add(self, record: Record) -> None:
        size = size_of(self._archive, record)
        if size is None or not fits_in_one_picture(self._archive, record):
            return
        shape = (size[1], size[0])
        classes, objects = np.zeros(shape, np.uint16), np.zeros(shape, np.uint16)
        name = f"{record.split}/{record.name}" if record.split else record.name
        count = 0
        for label in record.labels:
            if label.kind not in _KINDS:
                leave_out(self._archive, label.kind)
                continue
            drop_attributes(self._archive, label)
            count += 1
            area = geometry.rasterize(label.kind, label.data, shape)
            index = self._index[label.class_id]
            classes[area], objects[area] = index, count
            row = [name, count, index, self._names[label.class_id], label.id]
            self._objects.write(csv_row(row))
        self._archive.write(f"semantic/{stem(name)}.png", png_of(classes, self._palette))
        self._archive.write(f"instance/{stem(name)}.png", png_of(objects))

    def finish(self) -> None:
        """Everything is written already."""


# --- Which pictures are masks, and of what -------------------------------------------------

_PICTURES = (".png", ".gif", ".bmp", ".tif", ".tiff", ".jpg", ".jpeg", ".webp")
# What the web app writes beside masks when the pictures that they belong to stay behind.
_LIST = "pictures-not-masks.txt"
_FEW = 20
# Folders, also with a word before it: "train_masks" belongs to "train" or "train_images".
_OF_MASKS = re.compile(
    r"(.*?)[ _-]?(masks?|labels?|annotations?|annots?|gt|gtfine|gtcoarse|ground[ _-]?truths?|segs?|"
    r"segmentations?|segmentation(class|object)(aug)?|semantic|instances?)",
    re.IGNORECASE,
)
_OF_PHOTOS = re.compile(
    r"(.*?)[ _-]?(images?|imgs?|jpegimages|photos?|pictures?|leftimg8bit|inputs?|rgb)",
    re.IGNORECASE,
)
_ENDING = re.compile(
    r"(?i:(_gt(fine|coarse))?[ ._-](labelids|labeltrainids|instanceids|instancetrainids|colou?r|"
    r"masks?|seg|segmentation|labels?|gt))$|_L$"
)
_ROBOFLOW = re.compile(r"_[a-z]{3,4}\.rf\.\w+$", re.IGNORECASE)
# In our own export these hold the whole keys of items, also "semantic/photos/1.png".
_OWN = ("semantic", "instance")
_PARTS = {"train", "training", "val", "valid", "validation", "test", "testing", "dev"}
_PLAIN = _PARTS | {"data", "output", "outputs", "result", "results", "predictions", "all"}


class _Place(NamedTuple):
    """What the path of a picture says."""

    root: str  # up to the folder that is called like one of masks, or ""
    folder: str  # without the words for masks and pictures
    stem: str
    ending: str  # such as "_mask"

    @property
    def names(self) -> list[str]:
        """What the picture that this one belongs to can be called, the most exact first."""
        base = self.stem.removesuffix(self.ending)
        return [n.lower() for n in dict.fromkeys([self.stem, base, _ROBOFLOW.sub("", base)])]


def _place(path: str, above: int) -> _Place:
    """Read a path, without the folders that all pictures are in."""
    *folders, _ = PurePosixPath(path).parts[above:]
    root, kept = "", []
    for n, folder in enumerate(folders, 1):
        of_masks, of_photos = _OF_MASKS.fullmatch(folder), _OF_PHOTOS.fullmatch(folder)
        if found := of_masks or of_photos:
            root = "/".join(folders[:n]) if of_masks else ""
            kept += [found[1]] if found[1] else []
        else:
            kept.append(folder)
    if folders and folders[0] in _OWN:
        root = folders[0]
    stem = PurePosixPath(path).stem
    ending = _ENDING.search(stem)
    is_all = ending is None or ending.start() == 0
    return _Place(root, "/".join(kept), stem, "" if is_all else ending[0])


def _above(paths: Collection[str]) -> int:
    """Return how many folders all of these are in."""
    folders = [PurePosixPath(p).parts[:-1] for p in paths]
    first, last = min(folders), max(folders)
    same = (a == b for a, b in zip(first, last, strict=False))
    return next((n for n, is_same in enumerate(same) if not is_same), min(len(first), len(last)))


class _Photos:
    """Finds the picture that a mask belongs to."""

    def __init__(self, paths: Collection[str], places: dict[str, _Place]) -> None:
        self._places = places
        self._by_place: dict[tuple[str, str], list[str]] = defaultdict(list)
        self._by_name: dict[str, list[str]] = defaultdict(list)
        self._by_folder: dict[str, list[str]] = defaultdict(list)
        self._called = {
            (str(PurePosixPath(p).parent), n) for p, x in places.items() for n in x.names
        }
        for path in paths:
            place = places[path]
            name = place.stem.lower().removesuffix("_leftimg8bit")
            self._by_place[place.folder, name].append(path)
            self._by_name[name].append(path)
            self._by_folder[place.folder].append(path)

    def of(self, mask: str) -> str | None:
        """Return the picture with the name of a mask, or the only one beside its folder."""
        place, folder = self._places[mask], PurePosixPath(mask).parent
        part = _parts_in(place.folder)
        for name in place.names:
            # Of many pictures with one name, the folders say which it is.
            for some in (
                self._by_place.get((place.folder, name), []),
                self._by_name.get(name, [])[:_FEW],
            ):
                found = [
                    p
                    for p in some
                    if p != mask
                    and _parts_in(self._places[p].folder) == part
                    and (name != place.stem.lower() or PurePosixPath(p).parent != folder)
                ]
                if found:
                    return max(found, key=lambda p: _shared_end(p, mask))
        beside = self._by_folder.get(place.folder, []) if place.root else []
        if len(beside) != 1 or (str(folder), self._places[beside[0]].stem.lower()) in self._called:
            return None  # its own mask is there, so this one is of a picture that is missing
        return beside[0]


def _parts_in(folder: str) -> set[str]:
    return _PARTS.intersection(folder.lower().split("/"))


def _shared_end(a: str, b: str) -> int:
    """Return how many folders before the name are the same."""
    pairs = zip(PurePosixPath(a).parts[-2::-1], PurePosixPath(b).parts[-2::-1], strict=False)
    return next((n for n, (x, y) in enumerate(pairs) if x != y), 0)


def _masks_among(source: Source, pictures: list[str], places: dict[str, _Place]) -> set[str]:
    """Return the pictures that are masks of others here, going by names and then by pixels."""
    photos = _Photos([p for p in pictures if not places[p].root], places)
    groups: dict[tuple[str, str], list[str]] = defaultdict(list)
    for path in pictures:
        root, _, _, ending = places[path]
        if root or ending:
            groups[PurePosixPath(root).name, "" if root else ending.lower()].append(path)
    masks: set[str] = set()
    for (root, _), some in groups.items():
        first = some[:_FEW]
        own = [p for p in some if root or photos.of(p)]
        if 2 * sum(photos.of(p) is not None for p in first) >= len(first) and all(
            _is_drawn(source, p) for p in own[:3]
        ):
            masks.update(own)
    return masks or _drawn_folders(source, pictures, photos)


def _drawn_folders(source: Source, pictures: list[str], photos: _Photos) -> set[str]:
    """Return the pictures of folders that say nothing, with the names of photos in another."""
    pairs: dict[tuple[str, str], list[tuple[str, str]]] = defaultdict(list)
    alone: Counter[str] = Counter()
    for path in pictures:
        photo = photos.of(path)
        if photo is None:
            alone[str(PurePosixPath(path).parent)] += 1
            continue
        shared = _shared_end(path, photo)
        roots = ["/".join(PurePosixPath(p).parts[: -1 - shared]) for p in (path, photo)]
        pairs[roots[0], roots[1]].append((path, photo))
    masks: set[str] = set()
    for some in pairs.values():
        is_certain = not any(alone[str(PurePosixPath(p).parent)] for p, _ in some[:_FEW])
        if is_certain and all(
            _is_drawn(source, p) and not _is_drawn(source, photo) for p, photo in some[:3]
        ):
            masks.update(p for p, _ in some)
    return masks


def _belonging(source: Source) -> tuple[dict[str, list[str]], set[str]]:
    """Return the masks of each picture by its path, and the paths of pictures.

    One that did not come along is called what its masks say.

    Raises:
        ValueError: If there are none.
    """
    pictures = source.files(*_PICTURES)
    if not pictures:
        raise ValueError("there are no pictures in it")
    listed = next((n for n in source.files(".txt") if n == _LIST), None)
    photos = [line.rstrip("\r\n") for line in source.lines(listed)] if listed else []
    above = _above([*pictures, *photos])
    places = {p: _place(p, above) for p in [*pictures, *photos]}
    if listed:
        masks = set(pictures) - set(photos)
    else:
        masks = _masks_among(source, pictures, places)
        photos = [p for p in pictures if p not in masks]
        if not masks:
            if others := _other_labels(source):
                raise ValueError(f"its pictures belong to {others[0]}")
            masks, photos = set(pictures), []
    are_frames = all("Annotations" in p.split("/")[:-2] for p in masks) and all(
        places[p].stem.isdecimal() for p in masks
    )
    if are_frames and source.modality is not Modality.IMAGE:
        raise ValueError("these are masks of the frames of videos")
    find, found = _Photos(photos, places), defaultdict[str, list[str]](list)
    all_end = all(places[p].ending for p in masks)
    for mask in sorted(masks):
        place = places[mask]
        name = place.stem.removesuffix(place.ending) if all_end else place.stem
        guessed = "/".join(filter(None, [place.folder, name]))
        if place.root in _OWN:
            guessed = str(PurePosixPath(*PurePosixPath(mask).parts[above + 1 :]).with_suffix(""))
        found[find.of(mask) or guessed].append(mask)
    source.drawn |= masks
    return found, set(photos)


def _other_labels(source: Source) -> list[str]:
    """Return the files with labels in another format."""
    own = {*_LISTS, _LIST, "instances.csv", "train.txt", "val.txt", "test.txt", "trainval.txt"}
    return [
        n
        for n in source.files(".txt", ".csv", ".json", ".jsonl", ".xml", ".geojson", ".yaml")
        if PurePosixPath(n).name.lower() not in own
        and "ImageSets" not in n.split("/")
        and not re.search(r"(^|/)(readme|licen[cs]e)[^/]*$|_polygons\.json$", n, re.IGNORECASE)
    ]


# --- What the numbers and colors mean -------------------------------------------------------

_LISTS = ("labelmap.txt", "classes.csv", "_classes.csv", "class_dict.csv", "id2label.json")
_LISTS += ("label_colors.txt", "classes.txt")
_NOTHING = {"background", "bg", "unlabeled", "unlabelled", "void", "ignore"}
_VOID = 255  # what nobody decided on, such as the border around objects in Pascal VOC
_VOID_COLOR = 0xE0E0C0  # the same in its colors
_RGB = r"(?P<r>\d+)[\s,]+(?P<g>\d+)[\s,]+(?P<b>\d+)"
_LINES = (
    r"(?P<name>[^:]*):\s*(" + _RGB + r")?\s*:.*",  # labelmap.txt of CVAT
    _RGB + r"[\s,:]+(?P<name>\D.*)",
    r"(?P<name>\D.*?)[\s,:]+" + _RGB,
    r"(?P<number>\d+)[\s,:]+(?P<name>\D.*)",
    r"(?P<name>.+)",
)


def _is_nothing(name: str) -> bool:
    return name.strip(" _").casefold() in _NOTHING


def _hex(color: int) -> str:
    return f"#{color:06X}"


@dataclass
class _Names:
    """What a file says that the numbers and the colors of classes mean."""

    file: str = ""
    numbers: dict[int, str] = field(default_factory=dict)
    colors: dict[int, str] = field(default_factory=dict)

    @property
    def things(self) -> list[str]:
        """The classes without the background, each once."""
        both = [*self.numbers.values(), *self.colors.values()]
        return [n for n in dict.fromkeys(both) if not _is_nothing(n)]


def _names_in(source: Source) -> _Names:
    """Return the names of the classes, from the first file that has some."""
    files = source.files(".txt", ".csv", ".json")
    for wanted in _LISTS:
        for file in (f for f in files if PurePosixPath(f).name.lower() == wanted):
            if rows := list(_rows(source, file)):
                numbers = {n if number is None else number: x for n, (number, x, _) in rows}
                colors = {color: x for _, (_, x, color) in rows if color is not None}
                return _Names(file, numbers, colors)
    return _Names()


def _rows(source: Source, file: str) -> Iterator[tuple[int, tuple[int | None, str, int | None]]]:
    """Yield the place, number, name and color of each class in a file."""
    if file.lower().endswith(".json"):
        content = source.json(file)
        content = content.get("id2label", content) if isinstance(content, dict) else {}
        for n, (number, name) in enumerate(content.items()):
            if not number.isdecimal():
                raise ValueError(f"{file}: expected the number of a class but found {number!r:.80}")
            yield n, (int(number), str(name), None)
        return
    found: list[dict[str, str | None]]
    if file.lower().endswith(".csv"):
        table = csv.DictReader(io.StringIO(source.text(file)), skipinitialspace=True)
        same = {"class": "name", "label": "name", "class_name": "name", "index": "number"}
        same |= {"pixel value": "number", "red": "r", "green": "g", "blue": "b"}
        heads = [h.strip().lower() for h in table.fieldnames or []]
        table.fieldnames = [same.get(h, h) for h in heads]
        if "name" not in table.fieldnames:
            return  # _classes.csv is also what answers about whole pictures are called
        found = list(table)
    else:
        lines = [x.strip() for x in source.lines(file) if not x.lstrip().startswith("#")]
        for pattern in _LINES:
            matches = [re.fullmatch(pattern, line) for line in lines]
            if all(matches):
                found = [m.groupdict() for m in matches if m]
                break
    for n, row in enumerate(found):
        color = None
        try:
            number = int(row["number"]) if row.get("number") else None
            if row.get("r"):
                parts = [int(row[k] or 0) for k in "rgb"]
                color = int.from_bytes(bytes(parts))
            elif re.fullmatch("#[0-9a-fA-F]{6}", row.get("color") or ""):
                color = int(str(row["color"])[1:], 16)
        except (ValueError, KeyError) as exc:
            raise ValueError(f"{file}, class {n + 1}: expected numbers up to 255: {exc}") from exc
        if name := (row["name"] or "").strip():
            yield n, (number, name, color)


# --- Pixels ----------------------------------------------------------------------------------


class _Drawn(NamedTuple):
    """The pixels of a mask."""

    numbers: NDArray[np.int64]  # as stored, or red, green and blue as one number
    values: list[int]  # each once
    is_color: bool
    is_soft: bool  # two ends with some gray between them, or with the noise of JPEG
    palette: list[int]  # the color of each number, where the file has that
    is_short: bool  # 8 bits a pixel


def _pixels(source: Source, name: str) -> _Drawn:
    """Read a mask.

    Raises:
        ValueError: If it is a photo or no picture.
    """
    try:
        with source.open(name) as file, Image.open(file) as image:
            mode, is_lossy = image.mode, image.format in ("JPEG", "WEBP")
            palette: list[int] = []
            if mode == "P":
                raw = np.array(image.getpalette("RGB") or [], np.int64).reshape(-1, 3)
                palette = (raw @ _SHARES).tolist()
                pixels = np.asarray(image)
            elif mode in ("1", "L", "F") or mode.startswith("I"):
                pixels = np.asarray(image)
            elif mode == "LA":
                pixels = np.asarray(image.getchannel("L"))
            else:
                pixels = np.asarray(image.convert("RGB"))
                if "A" in image.getbands():
                    pixels = pixels * (np.asarray(image.getchannel("A")) > 0)[:, :, None]
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError) as exc:
        raise ValueError(f"{name} cannot be opened as a picture: {exc}") from exc
    is_short = pixels.dtype == np.uint8
    if pixels.dtype == np.bool_:
        pixels = pixels * np.uint8(255)
    numbers = pixels.astype(np.int64)
    is_color = False
    if numbers.ndim == 3:
        off = max(np.ptp(numbers, axis=2).max(initial=0), 0)
        is_color = bool(off > (_NOISE if is_lossy else 0))
        numbers = numbers @ _SHARES if is_color else numbers[:, :, 0]
    values = np.unique(numbers)
    if not values.size or values[0] < 0 or (pixels.dtype.kind == "f" and (pixels % 1).any()):
        raise ValueError(f"{name} has other numbers than those of classes")
    is_soft = not is_color and not palette and _has_two_ends(numbers, is_lossy=is_lossy)
    if not is_soft and values.size > _FEW_VALUES:
        # The same few hundred numbers are in areas in a mask, and all over a photo.
        same = np.count_nonzero(numbers[:, 1:] == numbers[:, :-1]) / max(numbers[:, 1:].size, 1)
        if same < 0.8 or values.size > _MOST_VALUES:
            raise ValueError(f"{name} is no mask: it has {values.size:,} different colors")
    return _Drawn(numbers, values.tolist(), is_color, is_soft, palette, is_short)


_SHARES = np.array([256**2, 256, 1])  # of red, green and blue in the number of a color
_NOISE = 16  # how far JPEG moves a color
_FEW_VALUES = 32
_MOST_VALUES = 2000


def _has_two_ends(numbers: NDArray[np.int64], *, is_lossy: bool) -> bool:
    """Return whether a gray picture is black and white, with soft edges or noise."""
    if numbers.max() > 255:
        return False
    counts = np.bincount(numbers.ravel(), minlength=256) / numbers.size
    near = _NOISE if is_lossy else 2
    between = counts[near + 1 : 255 - near]
    if is_lossy:
        return bool(between.sum() <= 0.3)
    # Numbers of classes with a border of 255 have large areas between the ends, or nothing.
    has_both = counts[0] > 0 and counts[255] > 0
    return bool(has_both and np.count_nonzero(between) >= 3 and between.max() <= 0.05) and bool(
        between.sum() <= 0.3
    )


def _is_drawn(source: Source, name: str) -> bool:
    """Return whether a picture has the few colors of a mask."""
    try:
        _pixels(source, name)
    except ValueError:
        return False
    return True


# --- Reading -----------------------------------------------------------------------------------

_BLACK_AND_WHITE = {0, 0xFFFFFF}


class _Reader:
    """Reads masks that mean the same in all pictures: numbers, colors, or one thing."""

    def __init__(self, source: Source, masks: Sequence[str]) -> None:
        """Look at some of the masks.

        Raises:
            ValueError: If most of them are none.
        """
        self._source, self._names = source, _names_in(source)
        self.is_named = len(self._names.things) == 1
        looked, problems = [], []
        for name in masks[:: max(1, len(masks) // 12)][:_FEW]:
            try:
                looked.append(self._open(name))
            except ValueError as exc:
                problems.append(exc)
        if len(problems) > len(looked):
            raise problems[0]
        seen = {v for x in looked for v in ([0, 255] if x.is_soft else x.values)}
        is_color = any(x.is_color for x in looked)
        is_numbered = len(self._names.things) > 1 and _VOID not in seen
        # One number that is neither the first nor white can be one class of many.
        things = seen - {0}
        self.is_empty = not things
        self.is_one = len(things) == 1 and not is_color and not is_numbered
        self.is_one &= things == {1} or min(things, default=0) >= 128
        self._in_colors = is_color
        names = self._names
        self._zero = False  # whether 0 is a class
        has_own_colors = is_color or bool(names.colors and any(x.palette for x in looked))
        if not (self.is_one or has_own_colors or _is_nothing(names.numbers.get(0, "void"))):
            # As in Cityscapes, where 255 is nothing, or as in ADE20K, where 0 is.
            if _VOID in seen and max(things - {_VOID}, default=0) <= max(names.numbers):
                self._zero = True
            else:
                names.numbers = {n + 1: name for n, name in names.numbers.items()}
                source.warn(
                    f"{names.file} has no name for the background, so 0 was left out, and 1 is "
                    f"{names.numbers[1]!r}"
                )
        colors = {name: _hex(color) for color, name in names.colors.items()}
        source.classes |= {name: colors.get(name) for name in names.things}

    def _open(self, name: str) -> _Drawn:
        found = _pixels(self._source, name)
        used = {found.palette[v] for v in found.values if v < len(found.palette)}
        if found.palette and used <= _BLACK_AND_WHITE and len(self._names.things) < 2:
            white = np.array([255 * (c > 0) for c in found.palette])[found.numbers]
            return found._replace(numbers=white, values=np.unique(white).tolist(), palette=[])
        return found

    def one(self, name: str) -> Bitmap | None:
        """Return the pixels of the one thing in a mask, or None when it has more than one."""
        found = self._open(name)
        if found.is_color or (not found.is_soft and len(set(found.values) - {0}) > 1):
            return None
        return found.numbers > (127 if found.is_soft or max(found.values) > 1 else 0)

    def classes(self, name: str) -> tuple[NDArray[np.int64], dict[int, str]]:
        """Return the numbers in a mask, and the names of those that are classes."""
        found = self._open(name)
        numbers, values, names = found.numbers, found.values, self._names
        is_color = found.is_color
        if self._in_colors and not is_color and not found.palette:  # it has only grays
            numbers, values = numbers * 0x010101, [v * 0x010101 for v in values]
            is_color = True
        known: dict[int, str] = {}
        for value in values:
            color = value if is_color else (dict(enumerate(found.palette)).get(value))
            said = names.colors.get(color) if color is not None else None
            if not is_color:
                said = said or names.numbers.get(value)
            if value == 0 and not self._zero:
                continue
            if said is None and (value == _VOID_COLOR if is_color else self._is_void(value, found)):
                self._source.warn(
                    "Left out the border around objects in {n images}, which is no class"
                )
                continue
            if said and _is_nothing(said):
                continue
            known[value] = said or (_hex(value) if is_color else str(value))
            if said is None and color is not None:
                self._source.classes.setdefault(known[value], _hex(color))
        return numbers, known

    @staticmethod
    def _is_void(value: int, found: _Drawn) -> bool:
        return value == _VOID and found.is_short

    def objects(self, name: str) -> NDArray[np.int64]:
        """Return the number of the object at every pixel."""
        return _pixels(self._source, name).numbers

    def thing(self, mask: str, photo: str, *, is_here: bool) -> str:
        """Return what the one thing in a mask is called: by a list, or else by its folder.

        is_here says that the picture of the mask came along.
        """
        if self.is_named:
            return self._names.things[0]
        *_, folder = ["", *PurePosixPath(mask).parts[:-1]]
        said = _OF_MASKS.fullmatch(folder)
        name = said[1] if said else folder
        # A folder of each patient or street, with the same one for pictures, says no class.
        is_shared = folder == PurePosixPath(photo).parent.name
        if name.lower() in _PLAIN or (is_shared and re.search(r"\d", name)):
            return "Object"
        # Beside the pictures it is the folder of everything.
        is_beside = is_here and PurePosixPath(mask).parent == PurePosixPath(photo).parent
        return "Object" if not name or is_beside else name


_ORDER = ("class", "train", "color", "object")


def _role(place: _Place) -> str:
    """Return what a mask shows, where a picture has several."""
    word = f"{PurePosixPath(place.root).name}{place.ending}".lower()
    if re.search("instance|object", word):
        return "object"
    if re.search("colou?r", word):
        return "color"
    return "train" if "trainids" in word else "class"


def _read(source: Source) -> Iterator[ImportItem]:
    found, photos = _belonging(source)
    places = {m: _place(m, 0) for masks in found.values() for m in masks}
    reader = _Reader(source, [m for masks in found.values() for m in _best(masks, places)])
    if not photos and reader.is_empty:
        raise ValueError("there is nothing in these masks")
    if reader.is_one and not reader.is_named:
        # masks/cat/1.png and masks/dog/1.png are of one picture.
        merged = defaultdict[str, list[str]](list)
        for photo, masks in found.items():
            *folders, name = photo.split("/")
            plain = [f for f in folders if f.lower() in _PLAIN]
            merged[photo if photo in photos else "/".join([*plain, name])] += masks
        found = merged
    for _ in _other_labels(source):
        source.warn("Left out {n files} with other labels. Bring them in without the masks")
    for photo, masks in found.items():
        try:
            is_here = photo in photos
            things = _things(source, reader, photo, masks, places, is_here=is_here)
            labels, size = things or _classes(source, reader, masks, places)
        except ValueError:
            source.warn("Left out {n images} whose mask cannot be opened, or has too many colors")
            yield ImportItem(photo, [], file=photo, is_unread=True)
            continue
        yield ImportItem(photo, labels, file=photo, size=size, is_checked=True)


Found = tuple[list[ImportLabel], tuple[int, int]]
_TWICE = "Took one of several masks that show the same in {n images}"


def _best(masks: list[str], places: dict[str, _Place]) -> list[str]:
    """Return those of several masks of a picture that say most about classes."""
    best = min((_role(places[m]) for m in masks), key=_ORDER.index)
    return [m for m in masks if _role(places[m]) == best]


def _label(name: str, area: Bitmap) -> ImportLabel:
    return ImportLabel(name, Kind.MASK, geometry.encode(area))


def _things(
    source: Source,
    reader: _Reader,
    photo: str,
    masks: list[str],
    places: dict[str, _Place],
    *,
    is_here: bool,
) -> Found | None:
    """Return a label for each mask of a picture, or None when they have several things."""
    best = _best(masks, places)
    if not reader.is_one or any(_role(places[m]) == "object" for m in masks if m not in best):
        return None
    labels: list[ImportLabel] = []
    size = None
    taken: dict[str, tuple[PurePosixPath, str]] = {}
    for mask in best:
        area = reader.one(mask)
        if area is None:
            return None
        name = reader.thing(mask, photo, is_here=is_here)
        # Several in one folder are several objects, those in others show the same again.
        series = PurePosixPath(mask).parent, places[mask].ending
        size = size or (area.shape[1], area.shape[0])
        if taken.setdefault(name, series) != series:
            source.warn(_TWICE)
        elif (area.shape[1], area.shape[0]) != size:
            source.warn("Left out {n masks} of another size than the first one of their picture")
        elif area.any():
            labels.append(_label(name, area))
    return labels, size or (0, 0)


def _classes(source: Source, reader: _Reader, masks: list[str], places: dict[str, _Place]) -> Found:
    """Return a label for each class in a mask, or for each object when another mask has those."""
    best = _best(masks, places)
    if len(best) > 1:
        source.warn(_TWICE)
    other = next((m for m in masks if _role(places[m]) == "object"), None)
    objects = reader.objects(other) if other else None
    if objects is not None and other == best[0]:  # nothing says what they are
        found = [_label("Object", objects == n) for n in np.unique(objects[objects != 0])]
        return found, (objects.shape[1], objects.shape[0])
    area = reader.one(best[0]) if reader.is_one else None
    if area is None:
        numbers, names = reader.classes(best[0])
    else:
        numbers, names = area.astype(np.int64), {1: reader.thing(best[0], "", is_here=False)}
    left = np.isin(numbers, list(names))
    labels = []
    if objects is not None and objects.shape == numbers.shape:
        for value in np.unique(objects[left & (objects != 0)]):
            area = left & (objects == value)
            classes, counts = np.unique(numbers[area], return_counts=True)
            labels.append(_label(names[int(classes[counts.argmax()])], area))
        left &= objects == 0
    for value, name in names.items():
        area = left & (numbers == value)
        if area.any():
            labels.append(_label(name, area))
    return labels, (numbers.shape[1], numbers.shape[0])


register(
    Format(
        id="masks",
        name="PNG masks",
        description="Two pictures per image: the class of every pixel, and the object it is in.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: "/".join(filter(None, ["images", r.split, r.name])),
        how_to_load=(
            "semantic/ has a PNG per image whose pixels are class numbers, which classes.csv\n"
            "explains; 0 is background. instance/ has a PNG per image whose pixels number the\n"
            "objects of that image, which instances.csv lists. Where objects overlap, the\n"
            "one that was labeled last is on top.\n\n"
            "    import numpy\n"
            "    from PIL import Image\n"
            '    classes = numpy.array(Image.open("semantic/0001.png"))'
        ),
    )
)
