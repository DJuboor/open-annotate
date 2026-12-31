"""KITTI: one text file per frame with boxes in images, or cuboids in point clouds.

KITTI describes cuboids as the camera sees them: x is right, y is down and z is forward. Ours are
in the frame of the sensor: x is forward, y is left and z is up. The file calib/NAME.txt of a frame
says how to get from one to the other. Cuboids stand upright in both, so of a camera that is
tilted a little, only the place and the heading are carried over, as other programs do it.

An export uses the calibration that a scan has as metadata, the text of its file under "calib".
Without one it writes a calibration that turns the axes and nothing else, so programs that read
both files get back the cuboids that were labeled.

A drive becomes a file of the tracking benchmark: the number of the scan and of the object come
first in each line, and there is a line for every scan that shows the object.
"""

import math
import re
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import replace
from pathlib import PurePosixPath
from typing import Any

import numpy as np

from openannotate_server.formats.base import (
    Archive,
    ExportInfo,
    ExportItem,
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
    stem,
    warn_about_canary,
)
from openannotate_server.formats.names import unique_names
from openannotate_server.labels import Kind, Modality
from openannotate_server.poses import in_first_scan, moved

_KINDS = frozenset({Kind.BBOX, Kind.CUBOID})
_CAMERA = "1 0 0 0 0 1 0 0 0 0 1 0"
_CALIBRATION = "".join(
    f"{name}: {numbers}\n"
    for name, numbers in {
        "P0": _CAMERA,
        "P1": _CAMERA,
        "P2": _CAMERA,
        "P3": _CAMERA,
        "R0_rect": "1 0 0 0 1 0 0 0 1",
        "Tr_velo_to_cam": "0 -1 0 0 0 0 -1 0 1 0 0 0",
        "Tr_imu_to_velo": _CAMERA,
    }.items()
)
_KNOWN = ("truncated", "occluded")
_NOT_LABELED = "DontCare"  # an area of the image with objects that nobody marked one by one
_NO_BOX = (0.0, 0.0, 0.0, 0.0)
_NEAR = 0.1  # meters before the camera, where the image begins


def _half_turn(angle: float) -> float:
    """Return the same angle between -pi and pi."""
    return math.remainder(angle, 2 * math.pi)


class _Calibration:
    """Where the camera of a frame is, as its calibration file says."""

    def __init__(self, text: str) -> None:
        rows = {}
        for line in text.splitlines():
            name, *numbers = line.replace(":", " ").split() or [""]
            rows[name] = numbers
        try:
            # The files for tracking spell the names in another way.
            turn = np.array(rows.get("R0_rect") or rows["R_rect"], float).reshape(3, 3)
            place = np.array(rows.get("Tr_velo_to_cam") or rows["Tr_velo_cam"], float)
            self._lens = np.array(rows["P2"], float).reshape(3, 4)
        except (KeyError, ValueError) as exc:
            raise ValueError("a calibration needs P2, R0_rect and Tr_velo_to_cam") from exc
        place = turn @ place.reshape(3, 4)
        self._turn, self._shift = place[:, :3], place[:, 3]
        # What becomes of right and forward of the camera on the ground of the sensor.
        self._ground = np.linalg.inv(self._turn)[:2, [0, 2]]

    def cuboid(self, numbers: list[float]) -> dict[str, Any]:
        """Return height, width, length, the middle of the bottom, and the rotation as ours."""
        height, width, length, *bottom, turn = numbers
        x, y, z = np.linalg.solve(self._turn, np.array(bottom) - self._shift)
        ahead, left = self._ground @ (math.cos(turn), -math.sin(turn))
        return {
            "center": [float(x), float(y), float(z + height / 2)],
            "size": [length, width, height],
            "rotation": [0, 0, math.degrees(math.atan2(left, ahead))],
        }

    def numbers(self, data: dict[str, Any]) -> list[float]:
        """Do the opposite of cuboid."""
        (x, y, z), (length, width, height) = data["center"], data["size"]
        bottom = self._turn @ (x, y, z - height / 2) + self._shift
        yaw = math.radians((data.get("rotation") or (0, 0, 0))[2])
        right, forward = np.linalg.solve(self._ground, (math.cos(yaw), math.sin(yaw)))
        return [height, width, length, *map(float, bottom), math.atan2(-forward, right)]

    def box(self, numbers: list[float], size: tuple[float, float] | None) -> tuple[float, ...]:
        """Return where a cuboid is in the image, or zeros when it is not in it."""
        height, width, length, x, y, z, turn = numbers
        cos, sin = math.cos(turn), math.sin(turn)
        corners = [
            (x + cos * a + sin * b, y - c, z - sin * a + cos * b)
            for c in (0, height)
            for a, b in (
                (length / 2, width / 2),
                (length / 2, -width / 2),
                (-length / 2, -width / 2),
                (-length / 2, width / 2),
            )
        ]
        edges = [(i + n, (i + 1) % 4 + n) for n in (0, 4) for i in range(4)]
        edges += [(i, i + 4) for i in range(4)]
        seen = [c for c in corners if c[2] >= _NEAR]
        for i, j in edges:  # of one that reaches behind the camera, the part before it
            a, b = np.array(corners[i]), np.array(corners[j])
            if (a[2] < _NEAR) != (b[2] < _NEAR):
                seen.append(tuple(a + (b - a) * (_NEAR - a[2]) / (b[2] - a[2])))
        if not seen:
            return _NO_BOX
        across, down, depth = self._lens @ np.column_stack([np.array(seen), np.ones(len(seen))]).T
        across, down = across / depth, down / depth
        left, top, right, bottom = across.min(), down.min(), across.max(), down.max()
        if size:
            left, right = np.clip((left, right), 0, size[0] - 1)
            top, bottom = np.clip((top, bottom), 0, size[1] - 1)
        found = tuple(map(float, (left, top, right, bottom)))
        return found if right > left and bottom > top else _NO_BOX


# --- Writing -----------------------------------------------------------------------------


def _number(value: float) -> str:
    """Return a number with the two digits KITTI has, or more where they say something."""
    text = f"{value:.5f}".rstrip("0")
    return text + "0" * (2 - len(text.rpartition(".")[2]))


def _image_size(item: ExportItem) -> tuple[float, float] | None:
    match item.metadata.get("image_size"):
        case [int() | float() as width, int() | float() as height]:
            return width, height
    return None


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        # Columns are separated by spaces, so names cannot have any.
        self._names = {i: "_".join(n.split()) for i, n in unique_names(info.schema.classes).items()}
        self._options = {
            (c.id, a.id): unique_names(a.options) for c in info.schema.classes for a in c.attributes
        }
        for split in info.splits:
            archive.open(f"ImageSets/{split}.txt")

    def add(self, record: Record) -> None:
        name, item = stem(record.name), record.item
        given = self._calibration(item) if item.modality == Modality.POINTCLOUD else None
        camera = _Calibration(given or _CALIBRATION)
        size = _image_size(item)
        lines = []
        is_drive = item.modality == Modality.POINTCLOUD and bool(item.frame_count)
        for n, label in enumerate(record.labels):
            report = Once(self._archive) if is_drive else self._archive
            before = len(lines)
            for scan, seen in self._in_each_scan(label, item) if is_drive else [(0, label)]:
                place = self._place(seen, camera, size, report, has_camera=given is not None)
                if place:
                    line = self._line(seen, place, report)
                    lines.append((scan, f"{scan} {n} " * is_drive + line))
            if len(lines) > before:
                drop_attributes(self._archive, label, _KNOWN)
        lines.sort(key=lambda line: line[0])
        folder = "label_02" if is_drive else "label_2"
        self._archive.write(f"training/{folder}/{name}.txt", "".join(text for _, text in lines))
        if item.modality == Modality.POINTCLOUD:
            self._archive.write(f"training/calib/{name}.txt", given or _CALIBRATION)
        target = self._archive.open(f"ImageSets/{record.split or 'trainval'}.txt")
        target.write(f"{name}\n".encode())

    def _in_each_scan(
        self, label: ExportLabel, item: ExportItem
    ) -> Iterator[tuple[int, ExportLabel]]:
        """Yield the number of each scan that shows an object, and its label there."""
        if "keyframes" not in label.data:
            leave_out(self._archive, label.kind)
            return
        poses = item.poses
        track = in_first_scan(label.data, poses) if poses is not None else label.data
        placed = {k["frame"]: k["shape"] for k in label.data["keyframes"]}
        for moment in every_frame(track, item.frame_count):
            if moment.is_hidden:
                continue
            shape = placed.get(moment.frame) or moment.shape
            if poses is not None and moment.frame not in placed:
                shape = moved(shape, np.linalg.inv(poses[min(moment.frame, len(poses) - 1)]))
            values = label.attributes | moment.attributes
            yield moment.frame, replace(label, data=shape, attributes=values)

    def _calibration(self, item: ExportItem) -> str | None:
        """Return the calibration that came with a scan, if it is one."""
        text = item.metadata.get("calib")
        if not isinstance(text, str):
            return None
        try:
            _Calibration(text)
        except ValueError:
            self._archive.warn("Ignored the calibration of {n scans}, which is not one of KITTI")
            return None
        return text

    def _place(
        self,
        label: ExportLabel,
        camera: _Calibration,
        size: tuple[float, float] | None,
        report: Archive | Once,
        *,
        has_camera: bool,
    ) -> list[float] | None:
        """Return the columns from alpha to rotation_y."""
        if label.kind == Kind.CUBOID:
            roll, pitch, _ = label.data.get("rotation") or (0, 0, 0)
            # Hundredths come from a sensor that leans while it drives.
            if max(abs(roll), abs(pitch)) > 0.5:
                report.warn("Roll and pitch were dropped from {n cuboids}")
            numbers = camera.numbers(label.data)
            alpha = _half_turn(numbers[6] - math.atan2(numbers[3], numbers[5]))
            return [alpha, *(camera.box(numbers, size) if has_camera else _NO_BOX), *numbers]
        if label.kind in (Kind.BBOX, Kind.POLYGON, Kind.MASK):
            box = box_of(report, label.kind, label.data)
            # The values KITTI has for what is not known.
            unknown = [-1, -1, -1, -1000, -1000, -1000, -10]
            return box and [-10, box.x, box.y, box.x + box.w, box.y + box.h, *unknown]
        leave_out(self._archive, label.kind)
        return None

    def _line(self, label: ExportLabel, place: list[float], report: Archive | Once) -> str:
        name = self._names[label.class_id]
        truncated = self._level(label, "truncated", report)
        occluded = self._level(label, "occluded", report)
        if truncated is None or not 0 <= truncated <= 1:
            truncated = -1
        if occluded not in (0, 1, 2):
            occluded = -1 if name == _NOT_LABELED else 3
        columns = " ".join(map(_number, place))
        return f"{name} {_number(truncated)} {int(occluded)} {columns}\n"

    def _level(self, label: ExportLabel, name: str, report: Archive | Once) -> float | None:
        """Return an attribute as a number: yes is 1, and an option the number it is called."""
        value = label.attributes.get(name)
        if value in (None, ""):
            return None
        names = [value, self._options.get((label.class_id, name), {}).get(value)]  # type: ignore[arg-type]
        for each in names:
            try:
                return float(each)  # type: ignore[arg-type]
            except (TypeError, ValueError):
                continue
        report.warn(f"Left out {name!r} of {{n labels}}, which is no number")
        return None

    def finish(self) -> None:
        """Everything is written already."""


def _media_path(record: Record) -> str:
    is_scan = record.item.modality == Modality.POINTCLOUD
    return f"training/{'velodyne' if is_scan else 'image_2'}/{PurePosixPath(record.name)}"


# --- Reading -----------------------------------------------------------------------------

_LABELS = re.compile(r"(?:^|/)label_\d+/")
_OTHERS = {"calib", "ImageSets"}


def _read(source: Source) -> Iterator[ImportItem]:
    files = source.files(".txt")
    if any(_LABELS.search(f) for f in files):
        labels = [f for f in files if _LABELS.search(f)]
    else:
        parents = {f: PurePosixPath(f).parent.name for f in files}
        labels = [f for f in files if parents[f] not in _OTHERS and not f.endswith("README.txt")]
    first = next((line for f in labels for line in source.lines(f)), None)
    if first is None or len(first.split()) not in (15, 16, 17, 18):
        raise ValueError(
            "KITTI has 15 columns: type, truncated, occluded, alpha, the box and so on"
        )
    calibrations = {
        str(PurePosixPath(f).with_suffix("")).rpartition("calib/")[2]: f
        for f in files
        if "calib" in PurePosixPath(f).parts[:-1]
    }
    for file in labels:
        key = stem(_LABELS.split(file, maxsplit=1)[-1])
        found = calibrations.get(key)
        camera = _Calibration(source.text(found)) if found else None
        if len(next(source.lines(file), "").split()) > 16:  # drives lie beside single scans
            yield ImportItem(key=key, labels=_tracks(source, camera, file))
            continue
        rows = [_parsed(line, file) for line in source.lines(file)]
        if source.modality is Modality.IMAGE:
            made = [_box(source, *row) for row in rows]
        else:
            made = [_cuboid(source, camera, *row) for row in rows]
        kept = [label for label in made if label]
        is_unread = not kept and any(name != _NOT_LABELED for name, _ in rows)
        yield ImportItem(key=key, labels=kept, is_unread=is_unread)


def _parsed(line: str, file: str) -> tuple[str, list[float]]:
    name, *columns = line.split()
    try:
        numbers = [float(c) for c in columns]
    except ValueError as exc:
        raise ValueError(f"{file} has a line that is not in KITTI: {line.strip()[:80]}") from exc
    if len(numbers) not in (14, 15) or not all(map(math.isfinite, numbers)):
        raise ValueError(f"{file} has a line that is not in KITTI: {line.strip()[:80]}")
    return name, numbers


def _tracks(source: Source, camera: _Calibration | None, file: str) -> list[ImportLabel]:
    """Return the objects of a file for tracking, whose lines begin with a scan and an object."""
    objects: dict[str, dict[int, ImportLabel]] = defaultdict(dict)
    reports: dict[str, Once] = defaultdict(lambda: Once(source))
    for line in source.lines(file):
        try:
            scan, number, rest = line.split(maxsplit=2)
            frame = int(scan)
        except ValueError as exc:
            raise ValueError(f"{file} has a line without scan and object: {line[:80]}") from exc
        name, numbers = _parsed(rest, file)
        # All areas called DontCare have the same number, and are no objects.
        report = source if name == _NOT_LABELED else reports[number]
        if source.modality is Modality.POINTCLOUD:
            found = _cuboid(report, camera, name, numbers)
        else:
            found = None if name == _NOT_LABELED else _box(report, name, numbers)
        if found:
            objects[number][frame] = found
    return [_track(seen) for _, seen in sorted(objects.items(), key=lambda o: min(o[1]))]


def _track(seen: dict[int, ImportLabel]) -> ImportLabel:
    """Return one label with a keyframe in every scan that has the object.

    Nobody can leave some out here: how a box moves in between depends on how the sensor moved.
    """
    keyframes: list[dict[str, Any]] = []
    frames = sorted(seen)
    # What is the same in every scan is said once.
    is_same = all(x.attributes == seen[frames[0]].attributes for x in seen.values())
    whole = seen[frames[0]].attributes if is_same else {}
    for before, frame in zip([None, *frames], frames, strict=False):
        if before is not None and frame > before + 1:
            keyframes.append(keyframes[-1] | {"frame": before + 1, "hidden": True})
        values = {} if is_same else seen[frame].attributes
        keyframes.append({"frame": frame, "shape": seen[frame].data, "attributes": values})
    first = seen[frames[0]]
    sure = [x.confidence for x in seen.values() if x.confidence is not None]
    score = sum(sure) / len(sure) if sure else None
    data = {"keyframes": keyframes, "end_frame": frames[-1]}
    return ImportLabel(first.class_name, first.kind, data, whole, confidence=score)


def _label(name: str, numbers: list[float], kind: Kind, data: dict[str, Any]) -> ImportLabel:
    """Return a label with what KITTI says about how much of it is in sight."""
    truncated, occluded = numbers[:2]
    attributes: dict[str, Any] = {}
    if 0 <= truncated <= 1:
        attributes["truncated"] = truncated
    if occluded in (0, 1, 2):  # 3 is not known, and so is -1
        attributes["occluded"] = int(occluded)
    # Results of a model have a score as the last column.
    score = numbers[14] if len(numbers) == 15 else None
    return ImportLabel(name, kind, data, attributes, confidence=score)


def _box(source: Source | Once, name: str, numbers: list[float]) -> ImportLabel | None:
    left, top, right, bottom = numbers[3:7]
    if right <= left or bottom <= top:
        source.warn("Left out {n labels} without a box in the image")
        return None
    if numbers[7] > 0:
        source.warn("Kept only the box in the image of {n cuboids}")
    box = {"x": left, "y": top, "w": right - left, "h": bottom - top}
    return _label(name, numbers, Kind.BBOX, box)


def _cuboid(
    source: Source | Once, camera: _Calibration | None, name: str, numbers: list[float]
) -> ImportLabel | None:
    if name == _NOT_LABELED:
        source.warn("Left out {n areas} called DontCare, as a scan has no place for them")
        return None
    if min(numbers[7:10]) <= 0 or numbers[10] == -1000:
        source.warn("Left out {n labels} without a place in the scan")
        return None
    if camera is None:
        source.warn("Left out {n cuboids} without a calibration, which belongs into calib/")
        return None
    if numbers[5] > numbers[3]:
        source.warn("Left out the box in the image of {n cuboids}")
    return _label(name, numbers, Kind.CUBOID, camera.cuboid(numbers[7:14]))


register(
    Format(
        id="kitti",
        name="KITTI",
        description="A text file per scan or drive with cuboids, or per image with boxes.",
        modalities=frozenset({Modality.IMAGE, Modality.POINTCLOUD}),
        kinds=_KINDS,
        writer=_Writer,
        reader=_read,
        media_path=_media_path,
        how_to_load=(
            "training/label_2/ has one file per frame with the 15 columns of KITTI: type,\n"
            "truncated, occluded, alpha, the box in the image, height, width, length, x, y, z and\n"
            "rotation_y. ImageSets/ lists the frames of each split.\n\n"
            "A drive has one file in training/label_02/ for all of its scans, as the tracking\n"
            "benchmark has it. Its lines begin with the number of the scan, from 0, and that of\n"
            "the object. Cuboids are where the sensor of their scan sees them.\n\n"
            "Cuboids are in camera coordinates and start at the middle of the bottom, as KITTI\n"
            "has them. Scans with the text of their calibration file as metadata, under the name\n"
            "calib, have it in training/calib/, and the box in the image is the one around the\n"
            "cuboid as the camera sees it, cut at the edges when the metadata has image_size,\n"
            "such as [1242, 375]. For all others training/calib/ turns the axes and nothing else,\n"
            "and the box in the image is 0 0 0 0. Programs that sort objects by the height of\n"
            "that box take them for objects of unknown difficulty, so turn that filter off.\n"
            "Boxes in images have the values KITTI uses for what is not known in 3D.\n\n"
            "Truncated and occluded come from attributes with these ids: truncated is a number\n"
            "from 0 to 1 or yes, and occluded is 0, 1 or 2, as a number or an option, or yes for\n"
            "1. Without them they are -1 and 3, which stand for not known."
        ),
    )
)
