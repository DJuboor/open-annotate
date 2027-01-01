"""COCO: boxes, segmentations and keypoints of images in one JSON file per split.

COCO knows only pictures. Each page of a document is one here, as in DocLayNet and PubLayNet, with
the document and the page in fields of their own.
"""

import json
import math
import shutil
import tempfile
from array import array
from collections.abc import Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import IO, Any

from openannotate_server import geometry
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    JsonList,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    groups_of,
    leave_out,
    outlines_of,
    short,
    stem,
    united,
)
from openannotate_server.formats.documents import order_of
from openannotate_server.formats.language import json_objects
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import (
    ABSENT,
    CROWD,
    NOT_EXHAUSTIVE,
    Kind,
    LabelSchema,
    Modality,
    class_lists,
    is_crowd,
)

# What LVIS calls the answers to the two questions about classes, see labels.class_lists.
_LISTS = {ABSENT: "neg_category_ids", NOT_EXHAUSTIVE: "not_exhaustive_category_ids"}
# What is kept of an image while the annotations are read. There can be a million images.
_ABOUT = ("id", "width", "height", "page", *_LISTS.values())
# And while results are read, which have only the numbers of their images.
_NAMED = ("file_name", "coco_url", "document", "width", "height", "page")

# --- Writing -----------------------------------------------------------------------------


def _categories(schema: LabelSchema) -> list[dict[str, Any]]:
    names = unique_names(schema.classes)  # a category can belong to a class that is only a heading
    found = []
    for n, c in enumerate(schema.markable, 1):
        category: dict[str, Any] = {
            "id": n,
            "name": names[c.id],
            "supercategory": names[c.parent] if c.parent else "",
        }
        if c.skeleton:
            points = [p.id for p in c.skeleton.points]
            category["keypoints"] = points
            category["skeleton"] = [
                [points.index(a) + 1, points.index(b) + 1] for a, b in c.skeleton.edges
            ]
        found.append(category)
    return found


class CocoFile:
    """One JSON file. Annotations wait in a second file, because images come before them."""

    def __init__(
        self,
        target: IO[bytes],
        info: ExportInfo,
        split: str | None,
        categories: list[dict[str, Any]],
    ) -> None:
        about = {
            "description": f"{info.project}: {info.name}" + (f", {split}" if split else ""),
            "version": str(info.schema_version),
            "year": int(info.created_at[:4]),
            "date_created": info.created_at,
        }
        if info.canary:
            about["canary"] = info.canary
        self._target = target
        head = {"info": about, "licenses": [], "categories": categories}
        target.write(json.dumps(head, ensure_ascii=False)[:-1].encode() + b',\n"images": ')
        self._images, self._image_count = JsonList(target), 0
        self._waiting = tempfile.TemporaryFile()  # noqa: SIM115  # closed in finish()
        self._annotations, self._annotation_count = JsonList(self._waiting), 0

    def add_image(self, image: dict[str, Any]) -> None:
        """Add a picture, which the next annotations are about."""
        self._image_count += 1
        self._images.add({"id": self._image_count, **image})

    def add_annotation(self, annotation: dict[str, Any]) -> None:
        """Add what is in the last picture."""
        # Ids start at 1: the COCO evaluation takes an annotation with id 0 for a missing one.
        self._annotation_count += 1
        ids = {"id": self._annotation_count, "image_id": self._image_count}
        self._annotations.add(ids | annotation)

    def finish(self) -> None:
        """Put the annotations behind the pictures."""
        self._images.finish()
        self._target.write(b',\n"annotations": ')
        self._annotations.finish()
        self._waiting.seek(0)
        shutil.copyfileobj(self._waiting, self._target, 1 << 20)
        self._waiting.close()
        self._target.write(b"}\n")


class CocoWriter:
    """Writes a file for each split. Another format can write other annotations to it."""

    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive, self._info = archive, info
        self._attributes = AttributeNames(info.schema, own=(*CROWD, "occluded"))
        self._category = {c.id: n for n, c in enumerate(info.schema.markable, 1)}
        self._skeletons = {
            c.id: [p.id for p in c.skeleton.points] for c in info.schema.markable if c.skeleton
        }
        self._lists = {
            question: {option: self._category[c] for option, c in options.items()}
            for question, options in class_lists(info.schema).items()
        }
        self._files = {split: self._open(split) for split in info.splits or [None]}

    def categories(self) -> list[dict[str, Any]]:
        """Return what the annotations can be."""
        return _categories(self._info.schema)

    def _open(self, split: str | None) -> CocoFile:
        name = f"annotations/instances_{split}.json" if split else "annotations/instances.json"
        return CocoFile(self._archive.open(name), self._info, split, self.categories())

    def add(self, record: Record) -> None:
        """Write one item."""
        file, item = self._files[record.split], record.item
        if item.modality is Modality.DOCUMENT:
            self._add_pages(file, record)
            return
        image = {"file_name": record.name, "width": item.width, "height": item.height}
        if not (item.width and item.height):
            self._archive.warn("The size of {n images} is not known yet")
        image |= {_LISTS[question]: [] for question in self._lists}
        for label in record.labels:
            if label.class_id in self._lists and label.kind == Kind.ANSWER:
                numbers = self._lists[label.class_id]
                image[_LISTS[label.class_id]] = [numbers[v] for v in label.data["value"]]
        file.add_image(image | ({"canary": record.canary} if record.canary else {}))
        others = [label for label in record.labels if label.class_id not in self._lists]
        self.add_labels(file, item, others)

    def _add_pages(self, file: CocoFile, record: Record) -> None:
        item = record.item
        order = order_of(record.labels, self._info.schema)
        ordered = {r.id for r in self._info.schema.relations if r.means == "order"}
        on_page: dict[int, list[ExportLabel]] = {}
        for label in record.labels:
            if label.kind == Kind.RELATION and label.class_id in ordered:
                continue  # it is in the order of the blocks
            on_page.setdefault(label.data.get("page") or 0, []).append(label)
        count = max([item.page_count or 1, *(n + 1 for n in on_page)])
        for page in range(count):
            image = {
                "file_name": stem(record.name) + (f"-page-{page}" if count > 1 else "") + ".png",
                "width": item.width,
                "height": item.height,
                "document": record.name,
                "page": page,
            }
            if not (item.width and item.height):
                self._archive.warn("The size of {n images} is not known yet")
            elif page:
                self._archive.warn("The size of {n pages} is that of the first in their document")
            file.add_image(image | ({"canary": record.canary} if record.canary else {}))
            self.add_labels(file, item, on_page.get(page, []), order)

    def add_labels(
        self,
        file: CocoFile,
        item: ExportItem,
        labels: Sequence[ExportLabel],
        order: Mapping[str, int] | None = None,
    ) -> None:
        """Write the labels of the picture that was added last."""
        for label in labels:
            shape = self._shape(label, item.width, item.height)
            if shape is None:
                continue
            if label.class_id in self._skeletons and "keypoints" not in shape:
                # The COCO evaluation needs these of everybody, also where no joint is labeled.
                none = [0] * 3 * len(self._skeletons[label.class_id])
                shape |= {"keypoints": none, "num_keypoints": 0}
            annotation = {
                "category_id": self._category[label.class_id],
                **shape,
                "iscrowd": int(is_crowd(label.attributes)),
            }
            if label.attributes:
                annotation["attributes"] = self._attributes.of(label.class_id, label.attributes)
            if label.confidence is not None:
                annotation["score"] = label.confidence
            if place := (order or {}).get(str(label.id)):
                annotation["order"] = place
            file.add_annotation(annotation)

    def _shape(
        self, label: ExportLabel, width: int | None, height: int | None
    ) -> dict[str, Any] | None:
        kind, data = label.kind, label.data
        if kind == Kind.BBOX:
            return _box(data)
        if kind == Kind.POLYGON:
            outlines, has_holes, area = outlines_of(data)
            if not outlines:
                self._archive.leave_out("Left out {n polygons} that enclose nothing")
                return None
            # COCO wants groups as run lengths, and has no other way to write a hole.
            if (has_holes or is_crowd(label.attributes)) and width and height:
                return self._mask(geometry.to_mask(kind, data, (height, width)))
            if is_crowd(label.attributes):
                self._archive.warn("Wrote {n groups} of images without a size as outlines")
            if has_holes:
                self._archive.warn("Holes were filled in {n polygons} of images without a size")
            rings = [[short(v) for point in ring for v in point] for ring in outlines]
            return {"segmentation": rings, "area": short(area), "bbox": _bounds(kind, data)}
        if kind == Kind.MASK:
            return self._mask(data)
        if kind == Kind.KEYPOINTS:
            return self._keypoints(label)
        if kind == Kind.TABLE:
            self._archive.warn(
                "Kept only the box around {n tables}. COCO for the parts of tables has their rows, "
                "columns and cells"
            )
            return _box(data)
        leave_out(self._archive, kind)
        return None

    def _mask(self, mask: dict[str, Any]) -> dict[str, Any] | None:
        area = geometry.area("mask", mask)
        if area == 0:
            self._archive.leave_out("Left out {n masks} without a single pixel")
            return None
        rle = {"size": list(mask["size"]), "counts": mask["counts"]}
        return {"segmentation": rle, "area": area, "bbox": _bounds("mask", mask)}

    def _keypoints(self, label: ExportLabel) -> dict[str, Any]:
        points = label.data["points"]
        flat: list[float] = []
        for name in self._skeletons.get(label.class_id, []):
            x, y, visibility = points.get(name, (0, 0, 0))
            flat += [short(x), short(y), int(visibility)]
        self._archive.warn("Worked out the box and the area of {n skeletons} from their points")
        box = _bounds(Kind.KEYPOINTS, label.data)
        return {
            "keypoints": flat,
            "num_keypoints": len(points),
            "segmentation": [],
            "area": short(box[2] * box[3]),
            "bbox": box,
        }

    def finish(self) -> None:
        """Write the ends of the files."""
        for file in self._files.values():
            file.finish()


def _bounds(kind: str, data: dict[str, Any]) -> list[float]:
    x0, y0, x1, y1 = geometry.bounds_of(kind, data)
    return [short(x0), short(y0), short(x1 - x0), short(y1 - y0)]


def _box(data: dict[str, Any]) -> dict[str, Any]:
    """Return a box. One that is rotated is also given as its corners and as five numbers."""
    shape = {
        "bbox": _bounds(Kind.BBOX, data),
        "area": short(data["w"] * data["h"]),
        "segmentation": [],
    }
    if not data.get("r"):
        return shape
    middle = [data["x"] + data["w"] / 2, data["y"] + data["h"] / 2]
    corners = [short(v) for corner in geometry.corners(data) for v in corner]
    return shape | {
        "segmentation": [corners],
        "rotated_bbox": [short(v) for v in (*middle, data["w"], data["h"], data["r"])],
    }


# --- Reading -----------------------------------------------------------------------------

_CHUNK = 1 << 20
_PREVIEW = 5000  # annotations a preview looks at
_TAIL = 4 << 20  # where a preview looks for categories, which most programs write last


class Scanner:
    """Walks through a JSON object that may be too large for memory, keeping a copy on disk.

    The text is read as Latin-1, where one character is one byte, so positions are offsets.
    """

    def __init__(self, file: IO[bytes], copy: IO[bytes]) -> None:
        self._file, self._copy = file, copy
        self._text, self._at, self._start = "", 0, 0
        self._decoder = json.JSONDecoder()

    def _read_more(self) -> None:
        # Reads double while one value does not fit, so a huge one is not parsed over and over.
        chunk = self._file.read(max(_CHUNK, len(self._text) - self._at))
        if not chunk:
            raise ValueError("the file ends too early or is not valid JSON")
        self._copy.write(chunk)
        self._text = self._text[self._at :] + bytes(chunk).decode("latin-1")
        self._start, self._at = self._start + self._at, 0

    def _next(self) -> str:
        """Return the next character that is not a space, without moving past it."""
        while True:
            while self._at < len(self._text):
                if self._text[self._at] not in " \t\r\n":
                    return self._text[self._at]
                self._at += 1
            self._read_more()

    def _expect(self, wanted: str) -> str:
        found = self._next()
        if found not in wanted:
            raise ValueError(f"expected {' or '.join(wanted)} but found {found!r}")
        self._at += 1
        return found

    def _value(self) -> tuple[Any, int, int]:
        """Return the next value and where it starts and ends in the file."""
        self._next()
        while True:
            try:
                value, end = self._decoder.raw_decode(self._text, self._at)
                if end < len(self._text):  # otherwise a number may go on
                    break
            except json.JSONDecodeError:
                pass
            self._read_more()
        piece = self._text[self._at : end]
        if not piece.isascii():
            value = json.loads(piece.encode("latin-1"))
        begin, self._at = self._start + self._at, end
        return value, begin, begin + len(piece)

    def elements(self) -> Iterator[tuple[str, Any, int, int]]:
        """Yield the values of the object by key, and of arrays every element."""
        if self._next() == "\xef":  # a byte order mark
            self._at += 3
        self._expect("{")
        while self._next() == '"':
            key = self._value()[0]
            self._expect(":")
            if self._next() == "[":
                self._at += 1
                while self._next() != "]":
                    yield key, *self._value()
                    if self._next() == ",":
                        self._at += 1
                self._at += 1
            else:
                yield key, *self._value()
            if self._expect(",}") == "}":
                return


def _categories_at_the_end(file: IO[bytes]) -> list[dict[str, Any]]:
    size = file.seek(0, 2)
    file.seek(max(0, size - _TAIL))
    tail = file.read().decode("latin-1")
    _, found, rest = tail.rpartition('"categories"')
    start = rest.find("[")
    if not found or start < 0:
        return []
    try:
        _, end = json.JSONDecoder().raw_decode(rest, start)
        return json.loads(rest[start:end].encode("latin-1"))
    except ValueError:
        return []


@dataclass
class _Known:
    """What the files so far say, for those that are read after them."""

    images: dict[Any, dict[str, Any]] = field(default_factory=dict)  # by number, for results
    categories: dict[Any, dict[str, Any]] = field(default_factory=dict)
    # COCO has everybody in two files, with and without keypoints. These came with theirs.
    people: set[int] = field(default_factory=set)


def _read_file(
    source: Source, name: str, known: _Known, *, has_results: bool
) -> Iterator[ImportItem]:
    """Read one file. Beside results, one without annotations only says what their numbers mean."""
    with tempfile.TemporaryFile() as copy:
        images: dict[tuple[str, bool], list[dict[str, Any]]] = {}  # the pages of each document
        categories: dict[Any, dict[str, Any]] = {}
        # Where the annotations of each image are, as pairs of offsets.
        places: dict[Any, array[int]] = {}
        seen, has_captions = 0, False
        with source.open(name) as file:
            for key, value, start, end in Scanner(file, copy).elements():
                if key == "images":
                    about = {k: value[k] for k in _ABOUT if k in value}
                    images.setdefault(_name_of(value), []).append(about)
                    if has_results:
                        known.images[value["id"]] = {k: value[k] for k in _NAMED if k in value}
                elif key == "categories":
                    categories[value["id"]] = value
                elif key == "annotations":
                    places.setdefault(value["image_id"], array("Q")).extend((start, end))
                    has_captions |= "caption" in value
                    seen += 1
                    if source.is_preview and seen == _PREVIEW:
                        break
            if source.is_preview and seen == _PREVIEW and not categories:
                categories = {c["id"]: c for c in _categories_at_the_end(file)}
        for category in categories.values():
            source.classes.setdefault(str(category["name"]), None)
            source.categories[str(category["id"])] = str(category["name"])
            source.categories_from = PurePosixPath(name).name
            source.parents |= parent_of(category)
            names = [str(p) for p in category.get("keypoints") or []]
            if names or category["name"] not in source.skeletons:
                source.skeletons[str(category["name"])] = names, _edges(category, names)
        known.categories |= categories
        if has_results and not places:
            return
        has_captions &= not categories  # beside objects, captions are left out
        # Without annotations, a file only lists the images there are.
        is_checked = bool(places) and not has_captions
        for (item_name, _), group in images.items():
            labels, is_unread = [], False
            captions: dict[str, None] = {}  # each once, as two people can write the same
            for image in group:
                labels += _lists_of(image, categories)
                for start, end in groups_of(2, places.pop(image["id"], ())):
                    copy.seek(start)
                    annotation = json.loads(copy.read(end - start))
                    if has_captions and "caption" in annotation:
                        if caption := str(annotation["caption"] or "").strip():
                            captions[caption] = None
                        continue
                    same = [annotation.get(k) for k in ("id", "category_id", "bbox")]
                    person = hash((item_name, str(same)))
                    if "keypoints" in annotation:
                        known.people.add(person)
                    elif person in known.people:
                        continue
                    if label := _label(source, annotation, categories, image.get("page")):
                        labels.append(label)
                    else:
                        is_unread = True
            if captions:
                said = {"value": [*captions]}
                labels.append(ImportLabel("Caption", Kind.ANSWER, said, is_typed=True))
            is_unread = is_unread and not labels
            size = _size_of(group[0])
            yield ImportItem(
                item_name, labels, size=size, is_unread=is_unread, is_checked=is_checked
            )
        for lost in places.values():
            for _ in range(len(lost) // 2):
                source.warn("Left out {n annotations} of images that the file does not list")


def _edges(category: dict[str, Any], names: list[str]) -> list[tuple[str, str]]:
    """Return the lines between keypoints. COCO counts these from 1, but some programs from 0."""
    edges = category.get("skeleton") or []
    first = 0 if any(0 in edge for edge in edges) else 1
    known = (edge for edge in edges if max(edge) - first < len(names))
    return [(names[a - first], names[b - first]) for a, b in known]


def parent_of(category: dict[str, Any]) -> dict[str, str]:
    """Return what a category belongs to, when the file says something about that."""
    name, parent = str(category["name"]), str(category.get("supercategory") or "none")
    return {} if parent in ("none", name) else {name: parent}


def _name_of(image: dict[str, Any]) -> tuple[str, bool]:
    """Return what an item is called, and whether it is a document with this image as a page.

    LVIS has only the address of an image.
    """
    if image.get("document") and isinstance(image.get("page"), int):
        return str(image["document"]), True
    if "file_name" not in image and "coco_url" in image:
        return str(image["coco_url"]).rpartition("/")[2], False
    return str(image["file_name"]), False


def _lists_of(
    image: dict[str, Any], categories: dict[Any, dict[str, Any]]
) -> Iterator[ImportLabel]:
    """Yield what LVIS says about the classes of an image as answers, see _LISTS."""
    for question, key in _LISTS.items():
        if key in image:
            names = [str(categories[c]["name"]) for c in image[key] if c in categories]
            yield ImportLabel(question, Kind.ANSWER, {"value": names})


def _size_of(image: dict[str, Any]) -> tuple[int, int] | None:
    width, height = image.get("width"), image.get("height")
    return (int(width), int(height)) if width and height else None


def _is_results(source: Source, name: str) -> bool:
    """Return whether a file has what models write: a list of annotations and nothing else."""
    with source.open(name) as file:
        if not file.read(64).lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"["):
            return False
    try:
        first = next(json_objects(source, name), {})
    except ValueError:
        return False  # reading it says what is wrong
    return "image_id" in first and "category_id" in first


def _read_results(source: Source, name: str, known: _Known) -> Iterator[ImportItem]:
    """Read predictions. The images and categories are in the file they were made for."""
    images, categories = known.images, known.categories
    found: dict[Any, list[ImportLabel]] = {}
    names: dict[Any, str] = {}
    for n, annotation in enumerate(json_objects(source, name)):
        if source.is_preview and n == _PREVIEW:
            break
        image_id = annotation["image_id"]
        image = images.get(image_id, annotation)
        has_name = "file_name" in image or "coco_url" in image
        names.setdefault(image_id, _name_of(image)[0] if has_name else str(image_id))
        if given := annotation.get("category_name"):
            categories.setdefault(annotation["category_id"], {"name": given})
        elif annotation.get("category_id") not in categories:
            source.unnamed.add(str(annotation.get("category_id")))
        if label := _label(source, annotation, categories, image.get("page")):
            found.setdefault(image_id, []).append(label)
    for image_id, labels in found.items():
        size = _size_of(images.get(image_id, {}))
        yield ImportItem(names[image_id], labels, size=size, is_suggested=True)


def _label(
    source: Source,
    annotation: dict[str, Any],
    categories: dict[Any, dict[str, Any]],
    page: int | None = None,
) -> ImportLabel | None:
    if "category_id" not in annotation:  # such as captions beside objects
        source.warn("Left out {n annotations} without a category")
        return None
    category = categories.get(annotation["category_id"], {})
    shapes = [*_keypoints_in(annotation, category), *_region_in(annotation), *_box_in(annotation)]
    if not shapes:
        source.warn("Left out {n annotations} with neither a box nor a shape")
        return None
    if isinstance(page, int):
        shapes = [(kind, data | {"page": page}) for kind, data in shapes]
    (kind, data), *also = shapes
    attributes = dict(annotation.get("attributes") or {})
    attributes.pop("rotation", None)
    if annotation.get("iscrowd"):
        attributes["crowd"] = source.has_crowds = True
    return ImportLabel(
        class_name=str(category.get("name", annotation["category_id"])),
        kind=kind,
        data=data,
        attributes=attributes,
        confidence=annotation.get("score"),
        also=also,
    )


def _keypoints_in(
    annotation: dict[str, Any], category: dict[str, Any]
) -> Iterator[tuple[Kind, dict[str, Any]]]:
    flat, names = annotation.get("keypoints") or [], category.get("keypoints") or []
    points = {}
    for n, (x, y, visibility) in enumerate(groups_of(3, flat)):
        if visibility:
            points[str(names[n]) if n < len(names) else str(n)] = (x, y, int(visibility))
    if points:
        yield Kind.KEYPOINTS, {"points": points}


def _region_in(annotation: dict[str, Any]) -> Iterator[tuple[Kind, dict[str, Any]]]:
    region = annotation.get("segmentation")
    if annotation.get("rotated_bbox"):
        return  # the corners of the box, which _box_in reads
    if isinstance(region, dict):
        counts = region["counts"]
        text = counts if isinstance(counts, str) else geometry.text_of(counts)
        yield Kind.MASK, {"size": list(region["size"]), "counts": text}
    elif region:
        rings = [[list(p) for p in groups_of(2, ring)] for ring in region]
        if rings := [r for r in rings if len(r) >= 3]:
            yield Kind.POLYGON, {"rings": united(rings)}


def _box_in(annotation: dict[str, Any]) -> Iterator[tuple[Kind, dict[str, Any]]]:
    if turned := annotation.get("rotated_bbox"):
        cx, cy, w, h, r = turned
        yield Kind.BBOX, {"x": cx - w / 2, "y": cy - h / 2, "w": w, "h": h, "r": r}
    elif box := annotation.get("bbox"):
        x, y, w, h = box
        # CVAT writes the box before it was turned, and the angle as an attribute.
        angle = (annotation.get("attributes") or {}).get("rotation")
        turn = {"r": angle} if isinstance(angle, int | float) and math.fmod(angle, 360) else {}
        yield Kind.BBOX, {"x": x, "y": y, "w": w, "h": h} | turn


def _read(source: Source) -> Iterator[ImportItem]:
    names = source.files(".json")
    if not names:
        raise ValueError("there is no .json file in it")
    results = [n for n in names if _is_results(source, n)]
    others = sorted((n for n in names if n not in results), key=lambda n: "keypoints" not in n)
    known = _Known()
    is_empty = True
    for name in [*others, *results]:
        try:
            read = (
                _read_results(source, name, known)
                if name in results
                else _read_file(source, name, known, has_results=bool(results))
            )
            for item in read:
                is_empty = False
                yield item
        except (KeyError, TypeError, AttributeError, ValueError) as exc:
            what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
            raise ValueError(f"{name}: {what}") from exc
    if is_empty:  # one split without images is fine, but not all of them
        raise ValueError(f"{names[0]}: there are no images in it")


register(
    Format(
        id="coco",
        name="COCO JSON",
        description="Boxes, polygons, masks and keypoints of images and of the pages of documents, "
        "for most training libraries.",
        modalities=frozenset({Modality.IMAGE, Modality.DOCUMENT}),
        kinds=frozenset({Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.KEYPOINTS, Kind.TABLE}),
        writer=CocoWriter,
        reader=_read,
        media_path=lambda r: "/".join(filter(None, ["images", r.split, r.name])),
        how_to_load=(
            "annotations/ has one JSON file per split in the COCO instances format. file_name is\n"
            "relative to the folder with the images of that split.\n\n"
            "    from pycocotools.coco import COCO\n"
            '    coco = COCO("annotations/instances.json")  # or instances_train.json\n\n'
            "iscrowd is 1 for labels with the attribute crowd (or iscrowd), which COCO does not\n"
            "count as missed or wrong. Their outlines, masks, and polygons with holes are\n"
            "compressed run-length encoding.\n"
            "A rotated box has the upright box around it in bbox, its corners in segmentation and\n"
            "[center x, center y, width, height, degrees clockwise] in rotated_bbox.\n"
            "The box of a skeleton is the smallest one around its points.\n\n"
            "Each page of a document is an image, in points of 1/72 inch. document is the file\n"
            "and page its number from 0. This makes the pictures, with one pixel per point:\n\n"
            "    import pypdfium2\n"
            "    for image in coco.loadImgs(coco.getImgIds()):\n"
            '        page = pypdfium2.PdfDocument("images/" + image["document"])[image["page"]]\n'
            '        page.render().to_pil().save("images/" + image["file_name"])\n\n'
            "order is the place of a block in the order of reading, from 1 through the document."
        ),
    )
)
