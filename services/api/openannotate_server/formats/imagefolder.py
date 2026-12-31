"""A folder of images with metadata.jsonl, as the datasets library of Hugging Face loads it."""

import json
from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import Any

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
    box_of,
    drop_attributes,
    leave_out,
    short,
)
from openannotate_server.formats.language import json_objects
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import CROWD, Kind, Modality
from openannotate_server.messages import parsed
from openannotate_server.rows import BadFile, Report, read_csv, read_parquet

_BOXES = frozenset({Kind.BBOX, Kind.POLYGON, Kind.MASK, Kind.KEYPOINTS})
_TAKEN = {"file_name", "image", "objects", "canary"}


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._has_classes = bool(info.schema.classes)
        # Every line has every column, because the library takes the columns from the first ones.
        self._columns = {
            q.id: f"{q.id}_answer" if q.id in _TAKEN else q.id
            for q in info.schema.questions
            if q.scope == "item"
        }
        self._said_where = False

    def add(self, record: Record) -> None:
        if not record.media_path and not self._said_where:
            self._said_where = True
            self._archive.warn(
                "The images are not in this archive. Put them next to metadata.jsonl"
            )
        line: dict[str, Any] = {"file_name": record.name}
        line |= dict.fromkeys(self._columns.values())
        boxes, categories, areas = [], [], []
        for label in record.labels:
            if label.kind == Kind.ANSWER and label.class_id in self._columns:
                line[self._columns[label.class_id]] = label.data["value"]
                continue
            if label.kind not in _BOXES:
                leave_out(self._archive, label.kind)
                continue
            box = box_of(self._archive, label.kind, label.data)
            if box is not None:
                drop_attributes(self._archive, label)
                boxes.append([short(v) for v in box])
                categories.append(self._names[label.class_id])
                areas.append(short(box.w * box.h))
        if self._has_classes:
            line["objects"] = {"bbox": boxes, "categories": categories, "area": areas}
        if record.canary:
            line["canary"] = record.canary
        target = self._archive.open(f"{record.split or 'train'}/metadata.jsonl")
        target.write(json.dumps(line, ensure_ascii=False).encode() + b"\n")

    def finish(self) -> None:
        """Everything is written already."""


# --- Reading -----------------------------------------------------------------------------

_BOX = ("bbox", "bboxes", "boxes", "box")
_CLASS = ("categories", "category", "label", "labels")
_LABEL = ("label", "labels")
_OBJECT = {*_BOX, *_CLASS, *CROWD, "id", "area", "image_id"}
_ABOUT = {"file_name", "image", "objects", "canary", "width", "height", *_LABEL}


def _rows(source: Source, name: str) -> Iterator[tuple[int, dict[str, Any]]]:
    """Yield the rows of a table with their numbers.

    Raises:
        ValueError: If it cannot be read.
    """
    if name.lower().endswith(".jsonl"):
        yield from enumerate(json_objects(source, name), 1)
        return
    report = Report()
    with source.open(name) as file:
        try:
            is_csv = name.lower().endswith(".csv")
            yield from read_csv(file, report) if is_csv else read_parquet(file)  # type: ignore[arg-type]
        except BadFile as exc:
            raise ValueError(f"{name}: {exc}") from exc
    for _ in range(report.failed):
        source.warn("Left out {n rows} with more cells than there are columns")


def _read(source: Source) -> Iterator[ImportItem]:
    tables = source.files(".jsonl", ".csv", ".parquet")
    named = [n for n in tables if PurePosixPath(n).stem.lower() == "metadata"]
    readme = next((n for n in source.files("readme.txt")), None)
    # In ours, every question is a column.
    is_ours = readme is not None and "exported from OpenAnnotate" in source.text(readme)
    first = {n: next(_rows(source, n), (0, {}))[1] for n in named or tables}
    first = {n: row for n, row in first.items() if "file_name" in row}
    if not any(is_ours or "objects" in r or (named and r.keys() & _LABEL) for r in first.values()):
        raise ValueError("there is no metadata.jsonl with file_name, and objects or a label, in it")
    told: set[str] = set()
    for name in first:
        folder = PurePosixPath(name).parent
        for number, row in _rows(source, name):
            try:
                item = _item(source, folder, row, is_ours=is_ours)
            except (ValueError, TypeError) as exc:
                raise ValueError(f"{name}, row {number}: {exc}") from exc
            for column in sorted(item.metadata.keys() - told):
                source.warn(f"The column {column!r} is no label. New items get it as metadata")
            told |= item.metadata.keys()
            yield item


def _item(
    source: Source, folder: PurePosixPath, row: dict[str, Any], *, is_ours: bool
) -> ImportItem:
    name = row.get("file_name")
    if not isinstance(name, str) or not name:
        raise ValueError("file_name is missing")
    path = str(folder / name.replace("\\", "/"))
    objects = parsed(row.get("objects"))
    labels = list(_boxes(source, objects)) if objects else []
    width, height = row.get("width"), row.get("height")
    metadata = {}
    if is_ours:
        renamed = {f"{column}_answer": column for column in _TAKEN}
        for column in row:
            if column not in _TAKEN and row[column] is not None:
                question = renamed.get(column, column)
                labels.append(ImportLabel(question, Kind.ANSWER, {"value": row[column]}))
    else:
        metadata = {k: v for k, v in row.items() if k not in _ABOUT and v not in (None, "")}
        if (column := next((c for c in _LABEL if c in row), None)) and _is_label(row[column]):
            given = parsed(row[column])
            value = [str(v) for v in given] if isinstance(given, list) else str(given)
            labels.append(ImportLabel(column, Kind.ANSWER, {"value": value}))
    return ImportItem(
        path,
        labels,
        size=(int(width), int(height)) if width and height else None,
        file=path,
        metadata=metadata,
        is_checked="objects" in row,
    )


def _is_label(value: Any) -> bool:
    """Return whether a cell has a label. The numbers of classes are -1 where nobody said one."""
    return value not in (None, "", []) and str(value) != "-1"


def _boxes(source: Source, objects: Any) -> Iterator[ImportLabel]:
    """Yield the objects of an image, which are an object of lists or a list of objects."""
    if isinstance(objects, dict):
        boxes = next((objects[n] for n in _BOX if n in objects), None)
        names = next((objects[n] for n in _CLASS if n in objects), boxes)
        if not isinstance(boxes, list) or not isinstance(names, list):
            raise ValueError("objects has no list called bbox")
        if len(boxes) != len(names):
            message = f"{len(boxes)} for bbox and {len(names)} for categories"
            raise ValueError(f"the lists in objects have different lengths: {message}")
        lists = {k: v for k, v in objects.items() if isinstance(v, list) and len(v) == len(boxes)}
        objects = [
            dict(zip(lists, values, strict=True)) for values in zip(*lists.values(), strict=True)
        ]
    if not isinstance(objects, list) or not all(isinstance(o, dict) for o in objects):
        raise ValueError("objects is neither a list of objects nor an object of lists")
    for each in objects:
        box = next((each[n] for n in _BOX if n in each), None)
        if not isinstance(box, list) or len(box) != 4:
            raise ValueError("a bbox is not a list of x, y, width and height")
        x, y, w, h = map(float, box)
        name = next((each[n] for n in _CLASS if n in each), "Object")
        is_crowd = any(each.get(n) for n in CROWD)
        source.has_crowds |= is_crowd
        for lost in sorted(each.keys() - _OBJECT):
            source.warn(f"Left out {lost!r} of {{n boxes}}")
        data = {"x": x, "y": y, "w": w, "h": h}
        yield ImportLabel(str(name), Kind.BBOX, data, {"crowd": True} if is_crowd else {})


register(
    Format(
        id="imagefolder",
        name="Hugging Face image folder",
        description="Images with metadata.jsonl: boxes, and answers such as a class or a caption.",
        modalities=frozenset({Modality.IMAGE}),
        kinds=frozenset({Kind.BBOX, Kind.ANSWER}),
        writer=_Writer,
        reader=_read,
        media_path=lambda r: f"{r.split or 'train'}/{r.name}",
        uses_ids=True,
        how_to_load=(
            "There is one folder per split with the images and metadata.jsonl, which has a line\n"
            "per image. objects holds the boxes as [x, y, width, height] in pixels, and every\n"
            "question of the label schema is a column.\n\n"
            "    from datasets import load_dataset\n"
            '    data = load_dataset("imagefolder", data_dir=".")'
        ),
    )
)
