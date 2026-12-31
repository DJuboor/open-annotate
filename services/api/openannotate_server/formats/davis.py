"""DAVIS and YouTube-VOS: a PNG for every frame of a video, whose pixels number the objects."""

import json
from collections import defaultdict
from collections.abc import Iterator
from pathlib import PurePosixPath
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
    Record,
    Source,
    register,
)
from openannotate_server.formats.common import (
    COLORS,
    drop_attributes,
    every_frame,
    leave_out,
    size_of,
    stem,
    track_of,
    warn_about_canary,
)
from openannotate_server.formats.masks import png_of
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality

_KINDS = frozenset({Kind.POLYGON, Kind.MASK})
_VOID = 255  # pixels that scorers leave out
_PALETTE = bytes(3) + b"".join(bytes.fromhex(COLORS[n % len(COLORS)][1:]) for n in range(_VOID))


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        self._names = unique_names(info.schema.classes)
        self._meta = archive.open("meta.json")
        self._meta.write(b'{"videos": {')
        self._is_first = True

    def add(self, record: Record) -> None:
        size = size_of(self._archive, record)
        if size is None:
            return
        tracks = []
        for label in record.labels:
            if label.kind not in _KINDS or "keyframes" not in label.data:
                leave_out(self._archive, label.kind)
            elif len(tracks) + 1 == _VOID:
                self._archive.leave_out("Left out {n tracks} after the first 254 of a video")
            else:
                drop_attributes(self._archive, label)
                tracks.append(label)
        name, shape = stem(record.name), (size[1], size[0])
        frames: list[list[str]] = [[] for _ in tracks]
        moments = [every_frame(t.data, record.item.frame_count) for t in tracks]
        coming = [next(m, None) for m in moments]
        drawn: list[tuple[Any, Any]] = [(None, None) for _ in tracks]
        ends = [t.data.get("end_frame") or t.data["keyframes"][-1]["frame"] for t in tracks]
        for frame in range(record.item.frame_count or max(ends, default=-1) + 1):
            picture = np.zeros(shape, np.uint8)
            for n, moment in enumerate(coming):
                if moment is None or moment.frame != frame:
                    continue
                if not moment.is_hidden:
                    # A mask stays the same until the next keyframe.
                    if drawn[n][0] is not moment.shape:
                        area = geometry.rasterize(tracks[n].kind, moment.shape, shape)
                        drawn[n] = moment.shape, area
                    picture[drawn[n][1]] = n + 1
                    frames[n].append(f"{frame:05}")
                coming[n] = next(moments[n], None)
            self._archive.write(f"Annotations/{name}/{frame:05}.png", png_of(picture, _PALETTE))
        objects = {
            str(n): {"category": self._names[t.class_id], "frames": frames[n - 1]}
            for n, t in enumerate(tracks, 1)
        }
        line = f"{json.dumps(name)}: {json.dumps({'objects': objects}, ensure_ascii=False)}"
        self._meta.write(f"{'' if self._is_first else ','}\n{line}".encode())
        self._is_first = False

    def finish(self) -> None:
        self._meta.write(b"\n}}\n")


# --- Reading -----------------------------------------------------------------------------


def _read(source: Source) -> Iterator[ImportItem]:
    videos: dict[str, dict[int, str]] = defaultdict(dict)
    for name in source.files(".png"):
        path = PurePosixPath(name)
        if "Annotations" in path.parts[:-2] and path.stem.isdecimal():
            videos[str(path.parent)][int(path.stem)] = name
    if not videos:
        raise ValueError("there is no folder Annotations with a folder of PNG files per video")
    classes: dict[str, Any] = {}
    for name in source.files("meta.json"):
        classes |= source.json(name)["videos"]
    for folder, files in videos.items():
        key = folder.partition("Annotations/")[2]
        # DAVIS has a folder for each resolution in between.
        about = classes.get(key) or classes.get(PurePosixPath(key).name) or {}
        yield _video(source, key, files, about.get("objects") or {})


def _video(source: Source, key: str, files: dict[int, str], objects: dict[str, Any]) -> ImportItem:
    frames = sorted(files)
    size = None
    # By object and by the place of the frame in the list, as YouTube-VOS has every fifth only.
    seen: dict[int, dict[int, tuple[dict[str, Any], dict[str, Any]]]] = defaultdict(dict)
    for place, frame in enumerate(frames):
        numbers = _pixels(source, files[frame])
        size = (numbers.shape[1], numbers.shape[0])
        for number in np.unique(numbers):
            if number:
                seen[int(number)][place] = geometry.encode(numbers == number), {}
    if len(seen) > 1:  # alone it is the one object of a video, as in DAVIS 2016
        for _ in seen.pop(_VOID, {}):
            source.warn("Left out the areas in {n frames} that are not to be scored")
    labels = []
    for number, shapes in sorted(seen.items()):
        track = track_of(shapes)
        end = track["end_frame"] + 1
        track["end_frame"] = frames[end] - 1 if end < len(frames) else frames[-1]
        for keyframe in track["keyframes"]:
            keyframe["frame"] = frames[keyframe["frame"]]
        name = (objects.get(str(number)) or {}).get("category") or "Object"
        labels.append(ImportLabel(name, Kind.MASK, track))
    return ImportItem(key, labels, size=size)


def _pixels(source: Source, name: str) -> np.ndarray:
    """Return the number of the object at every pixel."""
    try:
        with source.open(name) as file, Image.open(file) as image:
            if image.mode not in ("P", "L"):
                raise ValueError(f"{name} has colors in place of the numbers of objects")
            return np.asarray(image)
    except (OSError, Image.DecompressionBombError) as exc:
        raise ValueError(f"{name} cannot be opened as a picture: {exc}") from exc


register(
    Format(
        id="davis",
        name="DAVIS and YouTube-VOS masks",
        description="For masks in video: a picture per frame in which every object has a number.",
        modalities=frozenset({Modality.VIDEO}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=lambda r: f"videos/{r.name}",
        how_to_load=(
            "Annotations/ has a folder per video with a PNG for every frame, counted from 0.\n"
            "Each pixel has the number of an object, or 0. An object keeps its number through the\n"
            "whole video. Where objects overlap, the one that was labeled last is on top.\n"
            "meta.json says what every object is and in which frames, as in YouTube-VOS.\n"
            "The evaluation of DAVIS wants every object to be in the first frame.\n\n"
            "Models read the frames from JPEGImages/, which this gives you:\n\n"
            "    ffmpeg -i video.mp4 -start_number 0 -q:v 2 JPEGImages/video/%05d.jpg"
        ),
    )
)
