"""MOT Challenge: a folder per video with the box of every object in every frame."""

import configparser
import csv
import math
from collections.abc import Iterator, Sequence
from dataclasses import dataclass
from itertools import pairwise
from operator import itemgetter
from pathlib import PurePosixPath
from typing import Any

import numpy as np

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
    Once,
    box_of,
    drop_attributes,
    every_frame,
    leave_out,
    short,
    stem,
    track_of,
    warn_about_canary,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Attribute, Kind, LabelSchema, Modality

# What the numbers of classes mean in MOT16, MOT17 and MOT20. Scorers go by the numbers.
_OFFICIAL = [
    "Pedestrian",
    "Person on vehicle",
    "Car",
    "Bicycle",
    "Motorbike",
    "Non motorized vehicle",
    "Static person",
    "Distractor",
    "Occluder",
    "Occluder on the ground",
    "Occluder full",
    "Reflection",
    "Crowd",
]
_IGNORE, _VISIBILITY = "ignore", "visibility"
# The choices of the template for tracking as shares: "more than half" is the middle of that half.
_SHARES = {"full": 1.0, "partly": 0.75, "barely": 0.25}


def _folder(record: Record) -> str:
    return f"{record.split or 'train'}/{stem(record.name)}"


def _number(value: float) -> str:
    return f"{value:.3f}".rstrip("0").rstrip(".")


def _numbered(schema: LabelSchema) -> tuple[dict[str, int], list[str]]:
    """Return the number of each class by id, and the names in the order of the numbers."""
    names = unique_names(schema.markable)
    official = {name.casefold(): n for n, name in enumerate(_OFFICIAL, 1)}
    if "pedestrian" not in {name.casefold() for name in names.values()}:
        return {id_: n for n, id_ in enumerate(names, 1)}, list(names.values())
    others = [name for name in names.values() if name.casefold() not in official]
    numbers = official | {name.casefold(): n for n, name in enumerate(others, len(_OFFICIAL) + 1)}
    return {id_: numbers[name.casefold()] for id_, name in names.items()}, [*_OFFICIAL, *others]


def _has_place(attribute: Attribute) -> bool:
    """Return whether the file has a column for the values of an attribute."""
    if attribute.id == _VISIBILITY and attribute.options:
        return {option.id for option in attribute.options} <= _SHARES.keys()
    return (attribute.id, attribute.type) in {(_IGNORE, "boolean"), (_VISIBILITY, "number")}


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        self._index, self._names = _numbered(info.schema)
        self._held = {
            c.id: {a.id for a in c.attributes if _has_place(a)} for c in info.schema.markable
        }

    def add(self, record: Record) -> None:
        item, rows = record.item, list[_Row]()
        for n, label in enumerate(record.labels, 1):
            if "keyframes" not in label.data:
                leave_out(self._archive, label.kind)
                continue
            rows += self._rows(n, label, item.frame_count)
        _look(rows, item.width, item.height)
        last_frame = max((row.frame for row in rows), default=0)
        lines = []
        for row in rows:
            # Frames and pixels count from 1.
            place = ",".join(map(_number, (row.x + 1, row.y + 1, row.w, row.h)))
            lines.append(f"{row.frame},{row.number},{place},{row.marks},{row.visible:.6g}\n")
        folder = _folder(record)
        self._archive.write(f"{folder}/gt/gt.txt", "".join(lines))
        self._archive.write(f"{folder}/gt/labels.txt", "\n".join(self._names) + "\n")
        about = {
            "name": stem(record.name).rpartition("/")[2],
            "imDir": "img1",
            "frameRate": _number(item.fps or 0),
            "seqLength": item.frame_count or last_frame,
            "imWidth": item.width or 0,
            "imHeight": item.height or 0,
            "imExt": ".jpg",
        }
        settings = "".join(f"{key}={value}\n" for key, value in about.items())
        self._archive.write(f"{folder}/seqinfo.ini", f"[Sequence]\n{settings}")

    def _rows(self, number: int, label: ExportLabel, frame_count: int | None) -> Iterator["_Row"]:
        """Yield a line for each frame that shows the object."""
        held = self._held[label.class_id]
        drop_attributes(self._archive, label, held)
        once = Once(self._archive)
        for moment in every_frame(label.data, frame_count):
            box = None if moment.is_hidden else box_of(once, label.kind, moment.shape)
            if box is None:
                continue
            values = label.attributes | moment.attributes
            is_scored = values.get(_IGNORE) is not True
            visibility = values.get(_VISIBILITY) if _VISIBILITY in held else None
            visibility = _SHARES.get(visibility, visibility)
            if visibility is not None and not 0 <= visibility <= 1:
                once.warn("Worked out the visibility of {n tracks}, which is not from 0 to 1")
                visibility = None
            marks = f"{int(is_scored)},{self._index[label.class_id]}"
            yield _Row(moment.frame + 1, number, box.x, box.y, box.w, box.h, marks, visibility)

    def finish(self) -> None:
        """Everything is written already."""


@dataclass(slots=True)
class _Row:
    """An object in one frame."""

    frame: int  # from 1
    number: int
    x: float
    y: float
    w: float
    h: float
    marks: str  # whether it is scored, and its class
    visible: float | None  # nobody said it when this is None


def _look(rows: list[_Row], width: int | None, height: int | None) -> None:
    """Work out how much of each box can be seen, where nobody has labeled it.

    What stands lower in the picture is in front of what stands higher, as the benchmark assumes
    for people on the ground. What lies outside of the picture cannot be seen either.
    """
    by_frame: dict[int, list[_Row]] = {}
    for row in rows:
        by_frame.setdefault(row.frame, []).append(row)
    right, bottom = width or math.inf, height or math.inf
    for some in by_frame.values():
        if all(row.visible is not None for row in some):
            continue
        x0, y0, w, h = np.array([(r.x, r.y, r.w, r.h) for r in some]).T
        x1, y1 = x0 + w, y0 + h
        meets = (x0[:, None] < x1) & (x0 < x1[:, None]) & (y0[:, None] < y1) & (y0 < y1[:, None])
        before = meets & (y1 > y1[:, None])  # [which one, what is in front of it]
        inside = np.clip(np.minimum(x1, right) - np.maximum(x0, 0), 0, None)
        inside *= np.clip(np.minimum(y1, bottom) - np.maximum(y0, 0), 0, None)
        areas, is_behind = inside.tolist(), before.any(axis=1).tolist()
        for n, row in enumerate(some):
            if row.visible is not None:
                continue
            if is_behind[n]:
                seen = (max(row.x, 0), max(row.y, 0), min(x1[n], right), min(y1[n], bottom))
                front = [(x0[i], y0[i], x1[i], y1[i]) for i in np.flatnonzero(before[n])]
                areas[n] = _uncovered(seen, front)
            row.visible = areas[n] / (row.w * row.h) if row.w * row.h else 0


_Corners = tuple[float, float, float, float]


def _uncovered(box: _Corners, others: list[_Corners]) -> float:
    """Return the area of a box that no other one covers."""
    left, top, right, bottom = box
    if right <= left or bottom <= top:
        return 0
    edges = {left, right, *(x for o in others for x in (o[0], o[2]) if left < x < right)}
    area = 0.0
    for a, b in pairwise(sorted(edges)):
        reached = top
        for _, y0, _, y1 in sorted(
            (o for o in others if o[0] <= a and o[2] >= b), key=itemgetter(1)
        ):
            area += (b - a) * max(0, min(y0, bottom) - reached)
            reached = max(reached, min(y1, bottom))
        area += (b - a) * (bottom - reached)
    return float(area)


# --- Reading -----------------------------------------------------------------------------

_NOT_LABELS = ("readme.txt", "labels.txt", "classes.txt")


def _read(source: Source) -> Iterator[ImportItem]:
    files = [n for n in source.files(".txt") if PurePosixPath(n).name.lower() not in _NOT_LABELS]
    # The folder of a video also has detections, which are not its labels.
    truth = [n for n in files if PurePosixPath(n).name.lower() == "gt.txt"]
    if not files:
        raise ValueError("there is no gt.txt in it")
    for name in truth or files:
        rows = list(_rows(source, name))
        if rows or truth:  # other programs have empty text files too
            yield _video(source, name, rows, is_truth=bool(truth))


def _video(source: Source, name: str, rows: list[list[float]], *, is_truth: bool) -> ImportItem:
    """Return the tracks of one video, in the order of their numbers."""
    path = PurePosixPath(name)
    folder = path.parent.parent if path.parent.name == "gt" else path.parent
    if path.parent.name == "gt" and not folder.name:  # the ZIP file is the folder of one video
        key = stem(source.name)
    else:
        key = str(folder) if is_truth and folder.name else str(path.with_suffix(""))
    first = min([1, *(row[0] for row in rows)])
    if first < 1:
        source.warn("Counted the frames of {n videos} from 0, as the file does")
    names = _names(source, str(path.with_name("labels.txt")))
    objects: dict[tuple[float, int], dict[int, list[float]]] = {}
    for n, row in enumerate(rows):
        frame, number, _, _, width, height = row[:6]
        if width <= 0 or height <= 0:
            source.warn("Left out {n boxes} without a size")
            continue
        # Detections are not tracked yet: all have the number -1.
        seen = objects.setdefault((number, n if number < 0 else 0), {})
        if int(frame) in seen:
            source.warn("Left out {n boxes} of an object that has another one in the same frame")
            continue
        seen[int(frame)] = row
    # In a file in which everything is visible, nobody has looked at that.
    says = any(len(row) == 9 and 0 <= row[8] < 1 for row in rows)
    labels = [
        _track(seen, int(first), names, is_truth=is_truth, says_visible=says)
        for _, seen in sorted(objects.items())
    ]
    size = _size(source, str(folder / "seqinfo.ini"))
    return ImportItem(key, labels, size=size, is_suggested=not is_truth)


def _rows(source: Source, name: str) -> Iterator[list[float]]:
    for n, row in enumerate(csv.reader(source.lines(name)), 1):
        try:
            values = [float(v) for v in row if v.strip()]
        except ValueError as exc:
            raise ValueError(f"{name}, line {n}: {exc}") from exc
        if len(values) < 6 or not (values[0].is_integer() and values[0] >= 0):
            raise ValueError(
                f"{name}, line {n}: expected frame, object, left, top, width and height, "
                "separated by commas"
            )
        yield values


def _names(source: Source, file: str) -> list[str]:
    """Return the names of the classes. The benchmark itself has no file with them."""
    if file not in source.all_files():
        return _OFFICIAL
    return [line.strip() for line in source.lines(file)]


def _size(source: Source, file: str) -> tuple[int, int] | None:
    if file not in source.all_files():
        return None
    settings = configparser.ConfigParser(interpolation=None)
    try:
        settings.read_string(source.text(file))
        width, height = (settings.getint("Sequence", k) for k in ("imWidth", "imHeight"))
    except (configparser.Error, ValueError) as exc:
        raise ValueError(f"{file}: {exc}") from exc
    return (width, height) if width > 0 and height > 0 else None


def _track(
    rows: dict[int, list[float]],
    first: int,
    names: Sequence[str],
    *,
    is_truth: bool,
    says_visible: bool,
) -> ImportLabel:
    """Return a track from its lines by frame.

    The seventh column says whether an object counts in a ground truth, and how sure the model is
    in results. Class and visibility follow, but files of ten columns have a place in 3D there.
    """
    one = next(iter(rows.values()))
    has_class = 8 <= len(one) < 10 and one[7] >= 1
    number = int(one[7]) if has_class else 1
    ignored = {f for f, row in rows.items() if is_truth and len(row) > 6 and row[6] == 0}
    visible = {f: row[8] for f, row in rows.items() if len(row) == 9 and 0 <= row[8] <= 1}
    visible = visible if says_visible else {}
    # What holds for the whole track is said once.
    whole: dict[str, Any] = {}
    if len(ignored) == len(rows):
        whole[_IGNORE], ignored = True, set()
    if len(visible) == len(rows) and len(set(visible.values())) == 1:
        [share] = set(visible.values())
        whole[_VISIBILITY] = share
        visible = {}
    seen: dict[int, tuple[dict[str, Any], dict[str, Any]]] = {}
    for frame, row in rows.items():
        # Rounded, as taking 1 away leaves traces such as 0.30000000000000004.
        box = {"x": short(row[2] - 1), "y": short(row[3] - 1), "w": row[4], "h": row[5]}
        values: dict[str, Any] = {_IGNORE: True} if frame in ignored else {}
        if frame in visible:
            values[_VISIBILITY] = visible[frame]
        seen[frame - first] = box, values
    label = ImportLabel(
        names[number - 1] if number <= len(names) else str(number),
        Kind.BBOX,
        track_of(seen),
        whole,
    )
    if not is_truth and len(one) > 6:
        sure = sum(row[6] for row in rows.values()) / len(rows)
        label.confidence = sure if 0 <= sure <= 1 else None
    return label


register(
    Format(
        id="mot",
        name="MOT Challenge",
        description="For tracking in video: the box of every object in every frame.",
        modalities=frozenset({Modality.VIDEO}),
        kinds=frozenset({Kind.BBOX}),
        writer=_Writer,
        reader=_read,
        media_path=lambda r: f"{_folder(r)}/{r.name.rpartition('/')[2]}",
        how_to_load=(
            "Every video is a folder with gt/gt.txt and seqinfo.ini. The columns of gt.txt are\n"
            "frame, object, left, top, width, height, whether it counts, class and visibility.\n"
            "Frames and pixels count from 1, as the benchmark defines them. An object with the\n"
            'yes-or-no attribute "ignore" gets 0 in place of 1 and is not scored.\n\n'
            'Visibility is the number attribute "visibility" from 0 to 1. The choices of the\n'
            "template for tracking are 1, 0.75 and 0.25. Where nobody labeled it, it is worked\n"
            "out: the share of the box inside the picture that no box covers\n"
            "whose lower edge is further down, because that object stands in front.\n\n"
            "gt/labels.txt lists the classes; the first line is class 1. With a class called\n"
            "Pedestrian, classes have the numbers of MOT17 and MOT20. Otherwise the first class\n"
            "of the label schema is 1, the only one that the official scorer looks at.\n\n"
            "Trackers read the frames from img1/, which this gives you:\n\n"
            "    mkdir img1 && ffmpeg -i video.mp4 -start_number 1 img1/%06d.jpg"
        ),
    )
)
