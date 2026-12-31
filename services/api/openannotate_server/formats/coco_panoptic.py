"""COCO panoptic: every pixel of an image belongs to one object or to one region such as sky.

A PNG per image holds the number of the segment that each pixel is in, spread over red, green and
blue, and one JSON file says what the segments are.
"""

import io
import json
import os
import shutil
import tempfile
from collections.abc import Iterator
from dataclasses import replace
from pathlib import Path, PurePosixPath
from typing import Any

import numpy as np
from PIL import Image

from openannotate_server import geometry
from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    Format,
    ImportItem,
    ImportLabel,
    JsonList,
    Record,
    Source,
    register,
)
from openannotate_server.formats.coco import Scanner, parent_of
from openannotate_server.formats.common import (
    drop_attributes,
    fits_in_one_picture,
    leave_out,
    size_of,
    stem,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import CROWD, Kind, Modality, is_crowd

_KINDS = frozenset({Kind.POLYGON, Kind.MASK})
_SHARES = np.array([1, 256, 256**2])  # of red, green and blue in the number of a segment


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._category = {c.id: n for n, c in enumerate(info.schema.markable, 1)}
        names = unique_names(info.schema.classes)
        categories = [
            {
                "id": self._category[c.id],
                "name": names[c.id],
                "supercategory": names[c.parent] if c.parent else "",
                "isthing": 1,
                "color": list(bytes.fromhex(c.color[1:])),
            }
            for c in info.schema.markable
        ]
        about = {"description": f"{info.project}: {info.name}", "date_created": info.created_at}
        if info.canary:
            about["canary"] = info.canary
        self._head = {"info": about, "licenses": [], "categories": categories}
        self._files = {split: self._open(split) for split in info.splits or [None]}
        self._image_count = 0

    def _open(self, split: str | None) -> tuple[Any, JsonList, Any, JsonList]:
        """Return the JSON file of a split. Its annotations wait in another until the end."""
        name = f"annotations/panoptic_{split}.json" if split else "annotations/panoptic.json"
        target, waiting = self._archive.open(name), tempfile.TemporaryFile()  # noqa: SIM115
        target.write(json.dumps(self._head, ensure_ascii=False)[:-1].encode() + b',\n"images": ')
        return target, JsonList(target), waiting, JsonList(waiting)

    def add(self, record: Record) -> None:
        size = size_of(self._archive, record)
        if size is None or not fits_in_one_picture(self._archive, record):
            return
        width, height = size
        numbers = np.zeros((height, width), np.int64)
        kept = []
        for label in record.labels:
            if label.kind not in _KINDS:
                leave_out(self._archive, label.kind)
                continue
            kept.append(label)
            numbers[geometry.rasterize(label.kind, label.data, (height, width))] = len(kept)
        segments = []
        for number, label in enumerate(kept, 1):
            region = geometry.encode(numbers == number)
            area = int(geometry.area(Kind.MASK, region))
            if not area:
                self._archive.leave_out("Left out {n labels} that others cover completely")
                continue
            x0, y0, x1, y1 = (int(v) for v in geometry.bounds_of(Kind.MASK, region))
            segments.append(
                {
                    "id": number,
                    "category_id": self._category[label.class_id],
                    "area": area,
                    "bbox": [x0, y0, x1 - x0, y1 - y0],
                    "iscrowd": int(is_crowd(label.attributes)),
                }
            )
            others = {k: v for k, v in label.attributes.items() if k not in CROWD}
            drop_attributes(self._archive, replace(label, attributes=others))
        name = f"{stem(record.name)}.png"
        out = io.BytesIO()
        colors = numbers[:, :, None] // _SHARES % 256
        Image.fromarray(colors.astype(np.uint8)).save(out, "PNG")
        folder = f"panoptic_{record.split}" if record.split else "panoptic"
        self._archive.write(f"annotations/{folder}/{name}", out.getvalue())
        _, images, _, annotations = self._files[record.split]
        self._image_count += 1  # readers want ids that are whole numbers
        images.add(
            {
                "id": self._image_count,
                "file_name": record.name,
                "width": width,
                "height": height,
            }
        )
        about = {"image_id": self._image_count, "file_name": name, "segments_info": segments}
        annotations.add(about)

    def finish(self) -> None:
        for target, images, waiting, annotations in self._files.values():
            images.finish()
            target.write(b',\n"annotations": ')
            annotations.finish()
            waiting.seek(0)
            shutil.copyfileobj(waiting, target, 1 << 20)
            waiting.close()
            target.write(b"}\n")


def _content(source: Source, name: str) -> dict[str, list[dict[str, Any]]] | None:
    """Return the lists of a panoptic file, or None as soon as it turns out to be another one."""
    found: dict[str, list[dict[str, Any]]] = {"images": [], "categories": [], "annotations": []}
    with source.open(name) as file, Path(os.devnull).open("wb") as nowhere:
        for key, value, _, _ in Scanner(file, nowhere).elements():
            if key == "annotations" and "segments_info" not in value:
                return None
            if key in found:
                found[key].append(value)
    return found if found["annotations"] else None


def _read(source: Source) -> Iterator[ImportItem]:
    pictures = source.files(".png")
    if not pictures:
        raise ValueError(
            "there are no .png files in it. Put them into one ZIP file with the .json file, as "
            "they are and not in a ZIP of their own"
        )
    is_panoptic = False
    for name in source.files(".json"):
        content = _content(source, name)
        if content is None:
            continue
        is_panoptic = True
        names = {c["id"]: str(c["name"]) for c in content["categories"]}
        source.classes |= dict.fromkeys(names.values())
        for category in content["categories"]:
            source.parents |= parent_of(category)
        images = {i["id"]: str(i["file_name"]) for i in content["images"]}
        # The folder is called like the JSON file.
        folder = str(PurePosixPath(name).with_suffix(""))
        inside = [p for p in pictures if p.startswith(f"{folder}/")] or pictures
        for annotation in content["annotations"]:
            wanted = f"/{annotation['file_name']}"
            picture = next((p for p in inside if f"/{p}".endswith(wanted)), None)
            if picture is None:
                source.warn("Left out {n images} whose .png file is missing")
                continue
            source.drawn.add(picture)
            with source.open(picture) as file, Image.open(file) as opened:
                numbers = np.asarray(opened.convert("RGB"), np.int64) @ _SHARES
            source.has_crowds |= any(s.get("iscrowd") for s in annotation["segments_info"])
            labels = [
                ImportLabel(
                    names[segment["category_id"]],
                    Kind.MASK,
                    geometry.encode(numbers == segment["id"]),
                    attributes={"crowd": True} if segment.get("iscrowd") else {},
                )
                for segment in annotation["segments_info"]
            ]
            size = (numbers.shape[1], numbers.shape[0])
            yield ImportItem(images[annotation["image_id"]], labels, size=size)
    if not is_panoptic:
        raise ValueError("there is no .json file with segments_info in it")


register(
    Format(
        id="coco_panoptic",
        name="COCO panoptic",
        description="A picture per image that says which object or region every pixel is in.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: "/".join(filter(None, ["images", r.split, r.name])),
        how_to_load=(
            "annotations/panoptic.json lists the segments of every image, and the PNG files in\n"
            "annotations/panoptic/ say which one each pixel is in: red + 256 green + 65536 blue\n"
            "is the id of a segment, and 0 belongs to none. With splits there is a file and a\n"
            "folder for each. Where labels overlap, the one that was labeled last is on top.\n\n"
            "isthing is 1 for every class. Set it to 0 for regions such as sky or road, of which\n"
            "an image has at most one segment. The evaluation of COCO, panopticapi, stops with an\n"
            "error when no class has isthing 0."
        ),
    )
)
