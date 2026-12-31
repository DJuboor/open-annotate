"""YOLO: one text file per image, with coordinates as shares of the width and height.

The same layout holds four kinds of data sets: upright boxes, outlines, poses and rotated boxes.
All files of a data set must be of one kind, so an export becomes the one that loses least.
"""

import math
import pickle
import re
import tempfile
from collections import Counter
from collections.abc import Iterator, Sequence
from pathlib import PurePosixPath
from typing import Any

import yaml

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
    NOUNS,
    Box,
    box_of,
    drop_attributes,
    groups_of,
    leave_out,
    size_of,
    stem,
    warn_about_canary,
    warn_about_edges,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, LabelSchema, Modality

_KINDS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.KEYPOINTS})
Size = tuple[int, int]
Shape = tuple[int, Kind, dict[str, Any]]  # class index, kind, payload


def _path(record: Record, folder: str) -> str:
    """Return the place of an image or its labels.

    Trainers find the labels of an image by replacing the last "images" in its path, so no
    folder of the item itself may have that name.
    """
    parts = ["images_" if p == "images" else p for p in record.name.split("/")]
    return "/".join([folder, record.split or "train", *parts])


# --- Writing -----------------------------------------------------------------------------


def _share(value: float, whole: int) -> str:
    return f"{min(max(value / whole, 0), 1):.6f}"


def _points(ring: Sequence[Sequence[float]], size: Size) -> list[str]:
    return [_share(v, size[i]) for point in ring for i, v in enumerate(point[:2])]


def _join(rings: Sequence[Sequence[Any]]) -> list[Any]:
    """Join outlines into one by walking to the next and back, which encloses nothing extra."""
    path = list(rings[0])
    for ring in rings[1:]:
        _, here, there = min(
            (math.dist(a, b), i, j) for i, a in enumerate(path) for j, b in enumerate(ring)
        )
        path[here + 1 : here + 1] = [*ring[there:], *ring[: there + 1], path[here]]
    return path


def _flips(names: list[str]) -> list[int] | None:
    """Return where each keypoint goes when the image is mirrored, from left and right in names."""
    turned = [
        re.sub("left|right", lambda m: "right" if m[0] == "left" else "left", n) for n in names
    ]
    if turned == names or not set(turned) <= set(names):
        return None
    return [names.index(t) for t in turned]


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive, self._info = archive, info
        self._index = {c.id: n for n, c in enumerate(info.schema.markable)}
        self._skeletons = {
            n: [p.id for p in c.skeleton.points]
            for n, c in enumerate(info.schema.markable)
            if c.skeleton
        }
        self._used: Counter[str] = Counter()
        # The kind of data set is known once every label was seen, so they wait on disk.
        self._waiting = tempfile.TemporaryFile()  # noqa: SIM115  # closed in finish()

    def add(self, record: Record) -> None:
        shapes: list[Shape] = []
        size = size_of(self._archive, record)
        for label in record.labels if size else ():
            if label.kind not in _KINDS:
                leave_out(self._archive, label.kind)
                continue
            drop_attributes(self._archive, label)
            self._used["rotated" if label.data.get("r") else label.kind] += 1
            shapes.append((self._index[label.class_id], label.kind, label.data))
        pickle.dump((stem(_path(record, "labels")), size, shapes), self._waiting)

    def finish(self) -> None:
        write, options = self._variant()
        self._waiting.seek(0)
        while True:
            try:
                # The file is this object's own, so nobody else can have put anything in it.
                name, size, shapes = pickle.load(self._waiting)  # noqa: S301
            except EOFError:
                break
            rows = [(index, write(index, kind, data, size)) for index, kind, data in shapes]
            lines = [" ".join([str(index), *row]) for index, row in rows if row]
            self._archive.write(f"{name}.txt", "".join(f"{line}\n" for line in lines))
        self._waiting.close()
        self._write_settings(options)

    def _variant(self) -> tuple[Any, dict[str, Any]]:
        if self._used[Kind.KEYPOINTS]:
            return self._pose, _pose_options(self._skeletons, self._info.schema)
        if self._used[Kind.POLYGON] or self._used[Kind.MASK]:
            return self._outline, {}
        return (self._corners if self._used["rotated"] else self._box), {}

    def _box(self, _: int, kind: Kind, data: dict[str, Any], size: Size) -> list[str] | None:
        box = box_of(self._archive, kind, data)
        if box is None:
            return None
        left, top = max(box.x, 0), max(box.y, 0)
        right, bottom = min(box.x + box.w, size[0]), min(box.y + box.h, size[1])
        if left >= size[0] or top >= size[1] or right <= 0 or bottom <= 0:
            self._archive.leave_out(f"Left out {{n {NOUNS[kind]}}} outside the image")
            return None
        warn_about_edges(self._archive, box, size)
        middle = _points([((left + right) / 2, (top + bottom) / 2)], size)
        return [*middle, _share(right - left, size[0]), _share(bottom - top, size[1])]

    def _corners(self, _: int, kind: Kind, data: dict[str, Any], size: Size) -> list[str]:
        corners = geometry.corners(data)
        if any(not (0 <= x <= size[0] and 0 <= y <= size[1]) for x, y in corners):
            self._archive.warn("Moved the corners of {n boxes} from outside the image to its edge")
        return _points(corners, size)

    def _outline(self, _: int, kind: Kind, data: dict[str, Any], size: Size) -> list[str] | None:
        if kind == Kind.BBOX:
            self._archive.warn("Wrote {n boxes} as outlines, because other labels are outlines")
            return _points(geometry.corners(data), size)
        if kind == Kind.MASK:
            self._archive.warn("Traced the outline of {n masks}, accurate to a pixel")
        rings = geometry.to_polygon(kind, data, tolerance=1)["rings"]
        if rings and kind == Kind.POLYGON:
            x0, y0, x1, y1 = geometry.bounds_of(kind, data)
            warn_about_edges(self._archive, Box(x0, y0, x1 - x0, y1 - y0), size)
        return _points(_join(rings), size) if rings else None

    def _pose(self, index: int, kind: Kind, data: dict[str, Any], size: Size) -> list[str] | None:
        count = max(len(names) for names in self._skeletons.values())
        row = ["0.000000", "0.000000", "0"] * count
        if kind != Kind.KEYPOINTS:
            if kind == Kind.BBOX:
                self._archive.warn("Wrote {n boxes} without keypoints among the poses")
            box = self._box(index, kind, data, size)
            return [*box, *row] if box else None
        for n, name in enumerate(self._skeletons[index]):
            if point := data["points"].get(name):
                row[3 * n : 3 * n + 3] = [*_points([point], size), str(int(point[2]))]
        x0, y0, x1, y1 = geometry.bounds_of(kind, data)
        box = self._box(index, Kind.BBOX, {"x": x0, "y": y0, "w": x1 - x0, "h": y1 - y0}, size)
        return [*box, *row] if box else None

    def _write_settings(self, options: dict[str, Any]) -> None:
        """Write data.yaml. Paths in it start at its own folder."""
        splits = list(self._info.splits) or ["train"]
        named = {
            "train": ("train", "training"),
            "val": ("val", "valid", "validation", "dev"),
            "test": ("test", "testing"),
        }
        places = {
            key: next((f"images/{s}" for s in splits if s.lower() in names), None)
            for key, names in named.items()
        }
        places["train"] = places["train"] or f"images/{splits[0]}"
        if places["val"] is None:
            places["val"] = places["train"]
            self._archive.warn(
                "No split is called val, so data.yaml validates on the training images"
            )
        names = list(unique_names(self._info.schema.markable).values())
        settings = {
            **{k: v for k, v in places.items() if v},
            "nc": len(names),
            "names": dict(enumerate(names)),
            **options,
        }
        text = yaml.safe_dump(settings, sort_keys=False, allow_unicode=True)
        self._archive.write("data.yaml", text)


def _pose_options(skeletons: dict[int, list[str]], schema: LabelSchema) -> dict[str, Any]:
    options: dict[str, Any] = {"kpt_shape": [max(map(len, skeletons.values())), 3]}
    flips = {tuple(f) for names in skeletons.values() if (f := _flips(names))}
    if len(skeletons) == 1 and flips:
        options["flip_idx"] = list(flips.pop())
    return options | {"kpt_names": skeletons}


# --- Reading -----------------------------------------------------------------------------

_NOT_LABELS = {"readme.txt", "classes.txt", "train.txt", "val.txt", "test.txt", "valid.txt"}


def _settings(source: Source) -> dict[str, Any]:
    """Return data.yaml, or what older programs wrote instead."""
    for name in source.files(".yaml", ".yml"):
        try:
            found = yaml.safe_load(source.text(name))
        except yaml.YAMLError as exc:
            raise ValueError(f"{name} is not valid YAML: {exc}") from exc
        if isinstance(found, dict) and found.get("names"):
            return found
    for name in source.files("classes.txt", ".names"):
        return {"names": [line.strip() for line in source.lines(name)]}
    return {}


def _label_files(source: Source) -> list[str]:
    names = [n for n in source.files(".txt") if PurePosixPath(n).name.lower() not in _NOT_LABELS]
    inside = [n for n in names if "labels" in PurePosixPath(n).parts[:-1]]
    darknet = [n for n in names if PurePosixPath(n).parent.name.startswith("obj_")]
    return inside or darknet or names


def _rows(source: Source, name: str) -> Iterator[list[float]]:
    for n, line in enumerate(source.lines(name), 1):
        try:
            row = [float(v) for v in line.split()]
        except ValueError as exc:
            raise ValueError(f"{name}, line {n}: expected numbers but found {line!r:.80}") from exc
        if len(row) < 5:
            raise ValueError(f"{name}, line {n}: expected at least 5 numbers")
        yield row


def _are_rotated_boxes(source: Source, files: list[str]) -> bool:
    """Decide whether four points are a rotated box: when no line of the data set has more."""
    lengths = {len(row) for name in files for row in _rows(source, name)}
    return bool(lengths) and lengths <= {9, 10}


def _read(source: Source) -> Iterator[ImportItem]:
    files = _label_files(source)
    if not files:
        raise ValueError("there are no .txt files with labels in it")
    settings = _settings(source)
    names = settings.get("names") or {}
    names = dict(enumerate(names)) if isinstance(names, list) else names
    source.classes = {str(name): None for name in names.values()}
    source.first_number = 0
    pose = settings.get("kpt_shape")
    points = settings.get("kpt_names") or {}
    if pose:
        for index, name in names.items():
            known = [str(p) for p in points.get(index) or []]
            source.skeletons[str(name)] = known or [str(n) for n in range(pose[0])], []
    rotated = not pose and _are_rotated_boxes(source, files[:200] if source.is_preview else files)
    for name in files:
        labels = []
        for row in _rows(source, name):
            index = int(row[0])
            if pose:
                label = _pose_of(row, pose, points.get(index) or [])
            else:
                label = _shape_of(row, rotated=rotated)
            label.class_name = str(names.get(index, index))
            if index not in names:
                source.unnamed.add(str(index))
            labels.append(label)
        parts = PurePosixPath(name).with_suffix("").parts
        if "labels" in parts[:-1]:
            parts = parts[len(parts) - parts[::-1].index("labels") :]
        # Only models write how sure they are.
        is_suggested = any(label.confidence is not None for label in labels)
        yield ImportItem(
            "/".join(parts), labels, relative=True, is_suggested=is_suggested, is_checked=True
        )


def _box(x: float, y: float, w: float, h: float) -> dict[str, float]:
    return {"x": x - w / 2, "y": y - h / 2, "w": w, "h": h}


def _shape_of(row: list[float], *, rotated: bool) -> ImportLabel:
    """Read a box or an outline. Predictions have the confidence at the end."""
    if len(row) <= 6:
        confidence = row[5] if len(row) == 6 else None
        return ImportLabel("", Kind.BBOX, _box(*row[1:5]), confidence=confidence)
    confidence = row.pop() if len(row) % 2 == 0 else None
    rings = [[list(p) for p in groups_of(2, row[1:])]]
    kind = Kind.BBOX if rotated else Kind.POLYGON
    return ImportLabel("", kind, {"rings": rings}, confidence=confidence)


def _pose_of(row: list[float], shape: Sequence[int], names: Sequence[str]) -> ImportLabel:
    count, numbers = shape
    values = row[5 : 5 + count * numbers]
    if len(values) < count * numbers:
        raise ValueError(f"a pose needs {5 + count * numbers} numbers, one has {len(row)}")
    points = {}
    for n, (x, y, *visibility) in enumerate(groups_of(numbers, values)):
        seen = int(visibility[0]) if visibility else int(x > 0 or y > 0) * 2
        if seen:
            points[names[n] if n < len(names) else str(n)] = (x, y, min(seen, 2))
    confidence = row[-1] if len(row) == 6 + count * numbers else None
    box = _box(*row[1:5])
    if not points:
        return ImportLabel("", Kind.BBOX, box, confidence=confidence)
    data = {"points": points}
    return ImportLabel("", Kind.KEYPOINTS, data, confidence=confidence, also=[(Kind.BBOX, box)])


register(
    Format(
        id="yolo",
        name="YOLO",
        description=(
            "Text files and data.yaml, for boxes, outlines, poses or rotated boxes of images. "
            "The labels in the export decide which."
        ),
        modalities=frozenset({Modality.IMAGE}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: _path(r, "images"),
        how_to_load=(
            "labels/ has one .txt file per image, in a folder per split, and data.yaml names the\n"
            "classes. Give data.yaml to your trainer. When the images are not in this archive,\n"
            "put them in images/ with the same folders and names: images/train/a.jpg belongs to\n"
            "labels/train/a.txt. An empty file means that nothing in the image has a label.\n\n"
            "Every line is a class and then, as shares of the width and height of the image:\n"
            "  boxes          center x, center y, width, height\n"
            "  outlines       x and y of every point\n"
            "  poses          the box, then x, y and visibility of every keypoint\n"
            "  rotated boxes  x and y of the four corners\n"
            "All files are of the same kind. Parts and holes of an outline are joined by a line\n"
            "there and back, which adds no area."
        ),
    )
)
