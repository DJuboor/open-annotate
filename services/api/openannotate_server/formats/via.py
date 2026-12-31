"""VIA, the VGG Image Annotator: exported annotations as JSON or CSV, and saved projects."""

import csv
import io
import json
import math
from collections.abc import Iterator
from dataclasses import dataclass, field
from pathlib import PurePosixPath
from typing import Any

from openannotate_server.formats.base import (
    Format,
    ImportItem,
    ImportLabel,
    Source,
    register,
)
from openannotate_server.formats.common import ellipse
from openannotate_server.labels import Kind, Modality

_LOOK = 64 * 1024  # bytes that show whether a file is one of VIA
_SIGNS = (b'"_via_', b'"regions"', b'"region_attributes"', b'"fileref"', b"region_shape_attributes")
_CLASS = ("class", "label", "name", "type", "category", "object")
_CHOICES = ("dropdown", "radio", "checkbox", "image")


@dataclass
class _Image:
    """What a file says about an image."""

    key: str
    regions: list[dict[str, Any]]
    about: dict[str, Any]  # its own attributes


@dataclass
class _Setup:
    """The attributes that a saved project defines, by name."""

    region: dict[str, Any] = field(default_factory=dict)
    file: dict[str, Any] = field(default_factory=dict)


def _read(source: Source) -> Iterator[ImportItem]:
    images: list[_Image] = []
    setup = _Setup()
    others = []
    for name in source.files(".json", ".csv"):
        with source.open(name) as file:
            start = file.read(_LOOK)
        if any(sign in start for sign in _SIGNS):
            try:
                read = _of_table if name.lower().endswith(".csv") else _of_json
                found = list(read(source, name, setup))
            except (KeyError, TypeError, AttributeError, ValueError, csv.Error) as exc:
                what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
                raise ValueError(f"{name}: {what}") from exc
            images += found
        else:
            others.append(name)
    if not images:
        raise ValueError("there is no file of VIA with images in it")
    for name in others:
        source.warn(f"Left out {name}, which is not a file of VIA")
    class_ = _class_in(images, setup)
    options = setup.region.get(class_ or "", {}).get("options")
    source.classes |= dict.fromkeys(options if isinstance(options, dict) else ())
    seen = set()  # people save a project and export it, too
    for image in images:
        same = json.dumps([image.key, image.regions, image.about], sort_keys=True)
        if same in seen:
            continue
        seen.add(same)
        labels = [*_answers(image, setup), *_shapes(source, image, class_)]
        is_unread = bool(image.regions) and not labels
        yield ImportItem(image.key, labels, is_unread=is_unread)


def _key(name: str, filename: Any) -> str:
    """Return what an image is called, seen from the folder of the file that is about it."""
    if not isinstance(filename, str) or not filename:
        raise ValueError("an image has no filename")
    if "://" in filename:
        return filename
    return str(PurePosixPath(name).parent / filename.replace("\\", "/"))


def _of_json(source: Source, name: str, setup: _Setup) -> Iterator[_Image]:
    """Yield the images of a project or of exported annotations. Version 1 numbers the regions."""
    content = source.json(name)
    for part, attributes in (content.get("_via_attributes") or {}).items():
        if part in ("region", "file"):
            getattr(setup, part).update(attributes)
    for image in content.get("_via_img_metadata", content).values():
        regions = image["regions"]
        regions = list(regions.values()) if isinstance(regions, dict) else regions
        yield _Image(_key(name, image["filename"]), regions, image.get("file_attributes") or {})


def _of_table(source: Source, name: str, setup: _Setup) -> Iterator[_Image]:
    """Yield the images of a table with a row for each region. Some begin with a #."""
    image: _Image | None = None
    with source.open(name) as file:
        rows = csv.DictReader(io.TextIOWrapper(file, "utf-8-sig", newline=""))
        rows.fieldnames = [title.strip().lstrip("#") for title in rows.fieldnames or []]
        for row in rows:
            key = _key(name, row["filename"])
            if image is None or key != image.key:
                if image:
                    yield image
                image = _Image(key, [], json.loads(row["file_attributes"] or "{}"))
            region = {
                part: json.loads(row[f"region_{part}"] or "{}")
                for part in ("shape_attributes", "attributes")
            }
            if region["shape_attributes"]:  # an image without any has a row too
                region["region_attributes"] = region.pop("attributes")
                image.regions.append(region)
    if image:
        yield image


def _said(value: Any) -> list[str]:
    """Return the values of an attribute. Checkboxes are an object with those that are ticked."""
    if isinstance(value, dict):
        return [str(k) for k, is_on in value.items() if is_on in (True, "true")]
    text = "" if value is None else str(value).strip()
    return [text] if text else []


def _class_in(images: list[_Image], setup: _Setup) -> str | None:
    """Return the attribute of regions that says what they are."""
    values: dict[str, list[str]] = {name: [] for name in setup.region}
    for image in images:
        for region in image.regions:
            for name, value in (region.get("region_attributes") or {}).items():
                values.setdefault(name, []).extend(_said(value))
    by_name = {name.strip().casefold(): name for name in reversed(values)}
    if found := next((by_name[name] for name in _CLASS if name in by_name), None):
        return found
    choices = [n for n, about in setup.region.items() if about.get("type") in _CHOICES]
    # Exported annotations do not say it, but what people choose comes again.
    choices = choices or [n for n, said in values.items() if len(set(said)) < len(said)]
    return next(iter([*choices, *values]), None)


def _answers(image: _Image, setup: _Setup) -> Iterator[ImportLabel]:
    for name, value in image.about.items():
        if said := _said(value):
            is_typed = setup.file.get(name, {}).get("type") == "text"
            data = {"value": said if isinstance(value, dict) else said[0]}
            yield ImportLabel(name, Kind.ANSWER, data, is_typed=is_typed)


def _shapes(source: Source, image: _Image, class_: str | None) -> Iterator[ImportLabel]:
    for n, region in enumerate(image.regions, 1):
        shape = region["shape_attributes"]
        try:
            found = _shape(shape)
        except (KeyError, TypeError, ValueError) as exc:
            what = f"{exc} is missing" if isinstance(exc, KeyError) else str(exc)
            raise ValueError(f"region {n} of {image.key}: {what}") from exc
        if found is None:
            source.warn(f"Left out shapes of the type {shape['name']}")
            continue
        attributes = {k: _said(v) for k, v in (region.get("region_attributes") or {}).items()}
        names = attributes.pop(class_ or "", None) or ["Object"]
        if len(names) > 1:
            source.warn("Kept only the first class of {n shapes} that have several")
        kept = {k: ",".join(said) for k, said in attributes.items() if said}
        yield ImportLabel(names[0], *found, attributes=kept)


def _shape(shape: dict[str, Any]) -> tuple[Kind, dict[str, Any]] | None:
    kind = shape["name"]

    def numbers(*names: str) -> list[float]:
        return [float(shape[name]) for name in names]

    if kind == "rect":
        x, y, w, h = numbers("x", "y", "width", "height")
        return Kind.BBOX, {"x": x, "y": y, "w": w, "h": h}
    if kind in ("polygon", "polyline"):
        xs, ys = shape["all_points_x"], shape["all_points_y"]
        points = [[float(x), float(y)] for x, y in zip(xs, ys, strict=True)]
        if kind == "polyline":
            return Kind.POLYLINE, {"points": points}
        # Version 1 writes the first point again at the end.
        is_closed = len(points) > 1 and points[0] == points[-1]
        return Kind.POLYGON, {"rings": [points[:-1] if is_closed else points]}
    if kind == "circle":
        cx, cy, r = numbers("cx", "cy", "r")
        return Kind.POLYGON, ellipse(cx, cy, r, r)
    if kind == "ellipse":
        cx, cy, rx, ry = numbers("cx", "cy", "rx", "ry")
        return Kind.POLYGON, ellipse(cx, cy, rx, ry, math.degrees(float(shape.get("theta") or 0)))
    if kind == "point":
        cx, cy = numbers("cx", "cy")
        return Kind.KEYPOINTS, {"points": {"0": (cx, cy, 2)}}
    return None


register(
    Format(
        id="via",
        name="VIA",
        description="Annotations and projects of the VGG Image Annotator: boxes, outlines, lines, "
        "points, and answers about the image.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=frozenset({Kind.BBOX, Kind.POLYGON, Kind.POLYLINE, Kind.KEYPOINTS, Kind.ANSWER}),
        reader=_read,
    )
)
