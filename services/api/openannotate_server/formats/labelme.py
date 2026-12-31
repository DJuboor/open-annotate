"""LabelMe: one JSON file per image, next to the image."""

import base64
import io
import math
from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import Any

import numpy as np
from PIL import Image

from openannotate_server import geometry
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportLabel,
    Format,
    ImportItem,
    ImportLabel,
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    box_from_corners,
    ellipse,
    leave_out,
    outlines_of,
    short,
    stem,
)
from openannotate_server.formats.names import AttributeNames, unique_names
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.MASK})


def _path(record: Record) -> str:
    return f"{record.split}/{record.name}" if record.split else record.name


def _png(bitmap: np.ndarray) -> str:
    out = io.BytesIO()
    Image.fromarray(bitmap.astype(np.uint8)).save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._attributes = AttributeNames(info.schema)

    def add(self, record: Record) -> None:
        shapes: list[dict[str, Any]] = []
        for n, label in enumerate(record.labels, 1):
            shapes += self._shapes(label, n, record)
        content = {
            "version": "5.5.0",
            "flags": {},
            "shapes": shapes,
            "imagePath": PurePosixPath(record.name).name,
            "imageData": None,
            "imageHeight": record.item.height,
            "imageWidth": record.item.width,
        }
        if record.canary:
            content["canary"] = record.canary
        self._archive.write(
            "/".join(filter(None, [record.split, f"{stem(record.name)}.json"])), content
        )

    def _shapes(self, label: ExportLabel, n: int, record: Record) -> list[dict[str, Any]]:
        if label.kind not in _KINDS:
            leave_out(self._archive, label.kind)
            return []
        flags = {k: v for k, v in label.attributes.items() if isinstance(v, bool)}
        if any(k not in flags and v not in (None, "", []) for k, v in label.attributes.items()):
            self._archive.warn("Attributes other than yes or no were dropped from {n labels}")
        shape = {
            "label": self._names[label.class_id],
            "points": [],
            "group_id": None,
            "description": "",
            "shape_type": "polygon",
            "flags": self._attributes.of(label.class_id, flags),
            "mask": None,
        }
        return [shape | part for part in self._parts(label, n, record)]

    def _parts(self, label: ExportLabel, n: int, record: Record) -> list[dict[str, Any]]:
        """Return what differs between the shapes a label becomes."""
        data = label.data
        if label.kind == Kind.POLYLINE:
            return [{"shape_type": "linestrip", "points": _rounded(data["points"])}]
        if label.kind == Kind.BBOX:
            corners = _rounded(geometry.corners(data))
            if data.get("r"):
                self._archive.warn("Wrote {n boxes} as polygons, because they are rotated")
                return [{"points": corners}]
            return [{"shape_type": "rectangle", "points": [corners[0], corners[2]]}]
        if label.kind == Kind.POLYGON:
            outlines, has_holes, _ = outlines_of(data)
            width, height = record.item.width, record.item.height
            if not has_holes or not (width and height):
                if has_holes:
                    self._archive.warn("Holes were filled in {n polygons} of images without a size")
                group = {"group_id": n} if len(outlines) > 1 else {}
                return [{"points": _rounded(ring)} | group for ring in outlines]
            self._archive.warn("Wrote {n polygons} as masks, because they have holes")
            data = geometry.to_mask(label.kind, data, (height, width))
        return self._mask(data)

    def _mask(self, mask: dict[str, Any]) -> list[dict[str, Any]]:
        """Return a mask as a picture of the part of the image it is in."""
        bitmap, left, top = geometry.cropped(mask)
        if not bitmap.size:
            self._archive.leave_out("Left out {n masks} without a single pixel")
            return []
        picture = _png(bitmap)
        # LabelMe includes the last row and column.
        points = [[left, top], [left + bitmap.shape[1] - 1, top + bitmap.shape[0] - 1]]
        return [{"shape_type": "mask", "points": points, "mask": picture}]

    def finish(self) -> None:
        """Everything is written already."""


def _rounded(points: Any) -> list[list[float]]:
    return [[short(x), short(y)] for x, y in points]


# --- Reading -----------------------------------------------------------------------------


def _shape(
    source: Source, shape: dict[str, Any], size: tuple[int, int] | None
) -> tuple[Kind, dict[str, Any]] | None:
    points, kind = shape["points"], shape.get("shape_type") or "polygon"
    if kind == "rectangle":
        xs, ys = [p[0] for p in points], [p[1] for p in points]
        x, y = min(xs), min(ys)
        return Kind.BBOX, {"x": x, "y": y, "w": max(xs) - x, "h": max(ys) - y}
    if kind in ("oriented_rectangle", "rotation"):  # LabelMe, X-AnyLabeling
        return Kind.BBOX, box_from_corners(points)
    if kind == "polygon":
        return Kind.POLYGON, {"rings": [points]}
    if kind in ("linestrip", "line"):
        return Kind.POLYLINE, {"points": points}
    if kind == "circle":
        (cx, cy), edge = points
        radius = math.dist((cx, cy), edge)
        return Kind.POLYGON, ellipse(cx, cy, radius, radius)
    if kind == "mask" and size:
        picture = np.asarray(Image.open(io.BytesIO(base64.b64decode(shape["mask"])))) > 0
        # Masks can be moved to a place between pixels, or partly out of the image.
        left, top = (math.floor(v + 0.5) for v in points[0])
        inside = picture[max(-top, 0) :, max(-left, 0) :]
        left, top = min(max(left, 0), size[0]), min(max(top, 0), size[1])
        inside = inside[: size[1] - top, : size[0] - left]
        return Kind.MASK, geometry.placed(inside, left, top, (size[1], size[0]))
    source.warn(f"Left out shapes of the type {kind}")
    return None


def _labels(
    source: Source, shapes: list[dict[str, Any]], size: tuple[int, int] | None
) -> list[ImportLabel]:
    """Return the labels of an image. Polygons of one class in one group are one object."""
    labels: list[ImportLabel] = []
    groups: dict[tuple[str, Any], ImportLabel] = {}
    for shape in shapes:
        found = _shape(source, shape, size)
        if found is None:
            continue
        kind, data = found
        name, group = str(shape["label"]), shape.get("group_id")
        if kind == Kind.POLYGON and group is not None and (name, group) in groups:
            groups[name, group].data["rings"] += data["rings"]
            continue
        flags = {k: bool(v) for k, v in (shape.get("flags") or {}).items()}
        label = ImportLabel(name, kind, data, flags)
        if kind == Kind.POLYGON and group is not None:
            groups[name, group] = label
        labels.append(label)
    return labels


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".json")
    if not files:
        raise ValueError("there are no .json files in it")
    for name in files:
        content = source.json(name)
        try:
            width, height = content.get("imageWidth"), content.get("imageHeight")
            size = (int(width), int(height)) if width and height else None
            image = PurePosixPath(str(content.get("imagePath") or "").replace("\\", "/")).name
            key = str(PurePosixPath(name).with_name(image)) if image else name[: -len(".json")]
            labels = _labels(source, content["shapes"], size)
        except (KeyError, TypeError, AttributeError, ValueError, OSError) as exc:
            what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
            raise ValueError(f"{name}: {what}") from exc
        is_unread = bool(content["shapes"]) and not labels
        yield ImportItem(key, labels, size=size, is_unread=is_unread, is_checked=True)


register(
    Format(
        id="labelme",
        name="LabelMe JSON",
        description="One JSON file per image, to open in LabelMe: boxes, polygons, paths, masks.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=_path,
        how_to_load=(
            "Every image has a .json file with the same name. LabelMe needs both in the same\n"
            "folder, so put the images there when they are not in this archive. Then open the\n"
            "folder in LabelMe.\n\n"
            "The parts of one polygon share a group_id."
        ),
    )
)
