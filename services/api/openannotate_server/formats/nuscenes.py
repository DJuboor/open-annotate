"""nuScenes: boxes in the world, in tables that name each other by tokens.

nuscenes_tables.py explains the tables. A drive becomes a scene, its scans the samples, and every
object an instance with a box in each sample that shows it. Width comes before length there, and
turns are quaternions that start with w.

nuScenes has 23 categories and 8 attributes of its own, which its detection benchmark makes ten
classes of. Those ten are the classes here. Where a category says more, such as vehicle.bus.bendy,
it becomes the attribute "category", which stays when the class has one.
"""

import base64
import math
import re
import uuid
from collections.abc import Iterator
from pathlib import PurePosixPath
from typing import Any

import numpy as np
import obstore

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
    drop_attributes,
    every_frame,
    leave_out,
    warn_about_canary,
)
from openannotate_server.formats.driving import as_pose, followed, lens_of, scans_of
from openannotate_server.formats.names import slug, unique_names
from openannotate_server.formats.nuscenes_tables import (
    TABLES,
    Followed,
    Tables,
    boxes_in,
    folders_in,
    key_of,
)
from openannotate_server.labels import Kind, Modality
from openannotate_server.media.pointclouds import cloud_of
from openannotate_server.poses import (
    Poses,
    in_first_scan,
    place_of,
    placed,
    pose_of,
    quaternion_of,
)
from openannotate_server.storage import own

# What the benchmark for detection calls the categories. The first of each is the usual one.
_CLASSES = {
    "car": ["vehicle.car"],
    "truck": ["vehicle.truck"],
    "bus": ["vehicle.bus.rigid", "vehicle.bus.bendy"],
    "trailer": ["vehicle.trailer"],
    "construction_vehicle": ["vehicle.construction"],
    "pedestrian": [
        "human.pedestrian.adult",
        "human.pedestrian.child",
        "human.pedestrian.construction_worker",
        "human.pedestrian.police_officer",
    ],
    "motorcycle": ["vehicle.motorcycle"],
    "bicycle": ["vehicle.bicycle"],
    "bicycle_rack": ["static_object.bicycle_rack"],
    "traffic_cone": ["movable_object.trafficcone"],
    "barrier": ["movable_object.barrier"],
}
_CLASS_OF = {category: name for name, all_of in _CLASSES.items() for category in all_of}
_ATTRIBUTES: dict[str, tuple[str, Any]] = {
    "vehicle.moving": ("activity", "moving"),
    "vehicle.stopped": ("activity", "stopped"),
    "vehicle.parked": ("activity", "parked"),
    "pedestrian.moving": ("activity", "moving"),
    "pedestrian.standing": ("activity", "standing"),
    "pedestrian.sitting_lying_down": ("activity", "sitting"),
    "cycle.with_rider": ("with_rider", True),
    "cycle.without_rider": ("with_rider", False),
}
_VISIBILITY = ("v0-40", "v40-60", "v60-80", "v80-100")
# T4 has words for them now, and had these numbers with a hyphen before.
_SEEN = dict(zip(("none", "partial", "most", "full"), _VISIBILITY, strict=True))
_ITS_SPLITS = {"train", "val", "test", "mini_train", "mini_val", "train_detect", "train_track"}
_SCANNER = "LIDAR_TOP"  # the devkit asks for one of this name
_VERSION = "v1.0-trainval"
_ITS_FILE = re.compile(r"(?:^|/)((?:samples|sweeps)/[^/]+/[^/]+)$")
_EMPTY_MAP = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR42mNgAAAAAgAB5Sfe/AAAAABJRU5ErkJggg=="
)


# --- Reading -----------------------------------------------------------------------------


def _read(source: Source) -> Iterator[ImportItem]:
    folders = folders_in(source.files(".json"))
    if not folders:
        raise ValueError(f"nuScenes has a folder with {', '.join(f'{t}.json' for t in TABLES)}")
    for folder in folders:
        tables = Tables(source, folder)
        names = {
            table: {row["token"]: str(row["name"]) for row in tables.rows(table)}
            for table in ("category", "attribute")
        }
        levels = {r["token"]: str(r["level"]) for r in tables.rows("visibility")}
        levels = {t: _SEEN.get(v, v.replace("_", "-")) for t, v in levels.items()}
        category_of = {r["token"]: r["category_token"] for r in tables.rows("instance")}
        boxes = boxes_in(tables)
        for scene in tables.scenes:
            places = [np.linalg.inv(tables.pose_of(s.scan)) for s in scene.samples if s.scan]
            labels = [
                _label(token, names["category"][category_of[token]], box, places, names, levels)
                for token, box in boxes.get(scene.token, {}).items()
            ]
            # Without any boxes it is a data set that waits for them, as the test set is.
            yield ImportItem(key_of(tables, scene), labels, is_checked=bool(boxes))


def _label(
    token: str,
    category: str,
    boxes: Followed,
    places: list[Poses],
    names: dict[str, dict[str, str]],
    levels: dict[str, str],
) -> ImportLabel:
    """Return an object of a scene, with its boxes where the scanner of each sample sees them."""
    name = _CLASS_OF.get(category, category)
    usual = category in (name, _CLASSES.get(name, [name])[0])  # T4 says only "car"
    always = {} if usual else {"category": category}
    seen: dict[int, ImportLabel] = {}
    for n, frame in enumerate(boxes.samples):
        numbers = boxes.numbers[10 * n : 10 * n + 10]
        width, length, height = numbers[3:6]
        pose = places[frame] @ pose_of(numbers[6:], numbers[:3])
        data = placed(pose, [length, width, height])
        attributes = dict(always)
        for attribute in boxes.attributes[n]:
            said = names["attribute"][attribute]
            group, _, value = said.rpartition(".")
            # T4 has more of them, such as occlusion_state.partial.
            id_, value = _ATTRIBUTES.get(said) or (slug(group or "attribute"), value)
            attributes[id_] = value
        if level := levels.get(boxes.visibility[n]):
            attributes["visibility"] = level
        seen[frame] = ImportLabel(name, Kind.CUBOID, data, attributes)
    label = followed(seen)
    try:
        label.id = uuid.UUID(hex=token)
    except ValueError:
        label.id = uuid.uuid5(uuid.NAMESPACE_OID, token)
    # The size is the same in every scan. Where a file has several, the largest holds all points.
    sizes = np.array([k["shape"]["size"] for k in label.data["keyframes"]])
    for keyframe in label.data["keyframes"]:
        keyframe["shape"] = keyframe["shape"] | {"size": sizes.max(axis=0).tolist()}
    return label


# --- Writing -----------------------------------------------------------------------------


def _token(*parts: object) -> str:
    """Return a token that is the same in every export of the same thing."""
    return uuid.uuid5(uuid.NAMESPACE_OID, "/".join(map(str, parts))).hex


def _microseconds(drive: dict[str, Any], ms: float) -> int:
    return round(drive.get("start", 0) * 1e6) + round(ms * 1000)


def _channel(camera: str) -> str:
    """Return the name of a camera as nuScenes has them: front -> CAM_FRONT."""
    name = slug(camera).upper()
    if name.startswith("CAM"):
        name = name.removeprefix("CAMERA").removeprefix("CAM").strip("_") or "FRONT"
    return f"CAM_{name}"


def _files(record: Record) -> dict[str, str]:
    """Return where nuScenes has the scans and pictures of a drive, see drives.names_in."""
    drive = record.item.drive or {}
    base = _token(record.item.id)

    def name(channel: str, file: str, ms: float, folder: str = "samples") -> str:
        if its := _ITS_FILE.search(file):
            return its[1]
        end = ".pcd.bin" if channel == _SCANNER else PurePosixPath(file).suffix or ".jpg"
        when = _microseconds(drive, ms)
        return f"{folder}/{channel}/{base}__{channel}__{when:016d}{end}"

    found = {}
    for n, scan in enumerate(scans_of(record.item)):
        found[str(n)] = name(_SCANNER, scan.get("file", ""), scan["ms"])
        for camera in scan.get("pictures", {}):
            shot = scan.get("shots", {}).get(camera, {})
            when = shot.get("ms", scan["ms"])
            found[f"{n}/{camera}"] = name(_channel(camera), shot.get("file", ""), when)
        for m, sweep in enumerate(scan.get("between", ())):
            when = sweep.get("ms", scan["ms"])
            found[f"{n}+{m}"] = name(_SCANNER, sweep["file"], when, "sweeps")
    return found


def _points(drive: dict[str, Any], scan: dict[str, Any]) -> Poses | None:
    """Return the points of a scan from the copy that the editor shows, or None without one."""
    if not (key := drive.get("key")):
        return None
    store = own().store
    if "at" not in scan:
        return cloud_of(bytes(obstore.get(store, key).bytes())).positions
    at = drive["parts"] + scan["at"]
    return cloud_of(bytes(obstore.get_range(store, key, start=at, length=scan["bytes"]))).positions


def _inside(points: Poses | None, place: Poses, size: list[float]) -> int:
    """Return how many points a box holds."""
    if points is None:
        return 0
    away = points @ place[:3, :3] - place[:3, 3] @ place[:3, :3]
    return int((np.abs(away) <= np.array(size) / 2).all(axis=1).sum())


class _Writer:
    def __init__(self, archive: Archive, info: ExportInfo) -> None:
        warn_about_canary(archive, info)
        self._archive = archive
        self._lists = {
            name: JsonList(archive.open(f"{_VERSION}/{name}.json"))
            for name in (*TABLES, "log", "instance", "sample_annotation")
        }
        self._classes = {
            i: self._category(i, name) for i, name in unique_names(info.schema.classes).items()
        }
        self._categories: dict[str, None] = dict.fromkeys(_CLASS_OF)
        self._date = info.created_at[:10]
        self._splits: dict[str, list[str]] = {self._split(s): [] for s in info.splits}
        self._names: set[str] = set()
        self._logs: list[str] = []
        self._channels: set[str] = set()

    @staticmethod
    def _category(id_: str, name: str) -> str:
        for known in (id_, name):
            if usual := _CLASSES.get(slug(known.lower())):
                return usual[0]
        return name

    @staticmethod
    def _split(name: str) -> str:
        """Return the name of a split. The devkit has scenes of its own for train and val."""
        return f"own_{name}" if name in _ITS_SPLITS else name

    def add(self, record: Record) -> None:
        item, drive = record.item, record.item.drive or {}
        scans = scans_of(item)
        if item.poses is None and len(scans) > 1:
            message = "Wrote {n drives} as if the scanner never moved, as nobody knows how it did"
            self._archive.warn(message)
        name = PurePosixPath(record.name).name.partition(".")[0]
        if name in self._names:
            name = slug(record.name.partition(".")[0].replace("/", "_"))
        self._names.add(name)
        split = self._split(record.split) if record.split else "all"
        self._splits.setdefault(split, []).append(name)
        samples = [self._sample_token(item, n, scan) for n, scan in enumerate(scans)]
        times = [_microseconds(drive, scan["ms"]) for scan in scans]
        scene, log = _token(item.id, "scene"), _token(item.id, "log")
        self._logs.append(log)
        self._lists["log"].add(
            {
                "token": log,
                "logfile": name,
                "vehicle": "",
                "date_captured": self._date,
                "location": "",
            }
        )
        self._lists["scene"].add(
            {
                "token": scene,
                "log_token": log,
                "nbr_samples": len(samples),
                "first_sample_token": samples[0],
                "last_sample_token": samples[-1],
                "name": name,
                "description": "",
            }
        )
        for (before, token, after), time in zip(_linked(samples), times, strict=True):
            self._lists["sample"].add(
                {
                    "token": token,
                    "timestamp": time,
                    "prev": before,
                    "next": after,
                    "scene_token": scene,
                }
            )
        self._add_files(record, scans, samples)
        self._add_boxes(record, scans, samples)

    @staticmethod
    def _sample_token(item: ExportItem, n: int, scan: dict[str, Any]) -> str:
        its = scan.get("id", "")
        return its if re.fullmatch("[0-9a-f]{32}", its) else _token(item.id, "sample", n)

    def _add_files(self, record: Record, scans: list[dict[str, Any]], samples: list[str]) -> None:
        """Write where every sensor was for each of its files."""
        item, drive = record.item, record.item.drive or {}
        mount, origin = as_pose(drive.get("mount")), as_pose(drive.get("origin"))
        files = _files(record)
        # By sensor: the sample, the time, where the scanner was, the file, and whether it is a key.
        taken: dict[str, list[tuple[str, float, Poses, str, bool]]] = {_SCANNER: []}
        sizes, sensors = {_SCANNER: (0, 0)}, {_SCANNER: ([], mount, [])}
        for name, camera in drive.get("cameras", {}).items():
            inner, pose = lens_of(camera)
            lens = camera.get("lens", {})
            distortion = lens.get("distortion", [])
            if distortion and lens["kind"] == "fisheye":
                message = "Left out how {n cameras} bend lines, as nuScenes knows no fisheye"
                self._archive.warn(message)
                distortion = []
            sensors[name] = (inner.tolist(), mount @ pose, distortion)
            sizes[name] = (camera["width"], camera["height"])
            taken[name] = []
        for n, scan in enumerate(scans):
            there = as_pose(scan.get("pose"))
            taken[_SCANNER].append((samples[n], scan["ms"], there, files[str(n)], True))
            for camera in scan.get("pictures", {}):
                shot = scan.get("shots", {}).get(camera, {})
                pose = as_pose(shot["pose"]) if "pose" in shot else there
                when, file = shot.get("ms", scan["ms"]), files[f"{n}/{camera}"]
                taken[camera].append((samples[n], when, pose, file, True))
            for m, sweep in enumerate(scan.get("between", ())):
                follows = scans[n + 1]["ms"] if n + 1 < len(scans) else math.inf
                is_later = follows - sweep["ms"] < sweep["ms"] - scan["ms"]
                file = files[f"{n}+{m}"]
                taken[_SCANNER].append(
                    (samples[n + is_later], sweep["ms"], as_pose(sweep["pose"]), file, False)
                )
        for name, rows in taken.items():
            channel = _SCANNER if name == _SCANNER else _channel(name)
            sensor, calibrated = _token("sensor", channel), _token(item.id, name, "calibrated")
            if channel not in self._channels:
                self._channels.add(channel)
                modality = "lidar" if name == _SCANNER else "camera"
                row = {"token": sensor, "channel": channel, "modality": modality}
                self._lists["sensor"].add(row)
            matrix, pose, distortion = sensors[name]
            about = {
                "token": calibrated,
                "sensor_token": sensor,
                "translation": pose[:3, 3].tolist(),
                "rotation": quaternion_of(pose),
                "camera_intrinsic": matrix,
            }
            self._lists["calibrated_sensor"].add(
                about | ({"camera_distortion": distortion} if distortion else {})
            )
            tokens = [_token(item.id, name, n) for n in range(len(rows))]
            width, height = sizes[name]
            for (before, token, after), row in zip(_linked(tokens), rows, strict=True):
                sample, ms, there, file, is_key = row
                ego, time = origin @ there @ np.linalg.inv(mount), _microseconds(drive, ms)
                self._lists["ego_pose"].add(
                    {
                        "token": token,
                        "timestamp": time,
                        "rotation": quaternion_of(ego),
                        "translation": ego[:3, 3].tolist(),
                    }
                )
                self._lists["sample_data"].add(
                    {
                        "token": token,
                        "sample_token": sample,
                        "ego_pose_token": token,
                        "calibrated_sensor_token": calibrated,
                        "timestamp": time,
                        "fileformat": "pcd" if name == _SCANNER else file.rpartition(".")[2],
                        "is_key_frame": is_key,
                        "height": height,
                        "width": width,
                        "filename": file,
                        "prev": before,
                        "next": after,
                    }
                )

    def _add_boxes(self, record: Record, scans: list[dict[str, Any]], samples: list[str]) -> None:
        """Write the boxes of every object in the world, scan by scan."""
        item, drive = record.item, record.item.drive or {}
        origin = as_pose(drive.get("origin"))
        poses = [as_pose(scan.get("pose")) for scan in scans]
        known = np.array(poses)
        seen: list[list[tuple[int, Poses, list[float], dict[str, Any]]]] = []
        objects, in_scan = [], [list[tuple[int, int]]() for _ in scans]
        for label in record.labels:
            if label.kind != Kind.CUBOID or (len(scans) > 1 and "keyframes" not in label.data):
                leave_out(self._archive, label.kind)
                continue
            rows = []
            if "keyframes" in label.data:
                track = in_first_scan(label.data, known)
                for moment in every_frame(track, len(scans)):
                    if not moment.is_hidden and moment.frame < len(scans):
                        attributes = label.attributes | moment.attributes
                        shape = moment.shape
                        rows.append((moment.frame, place_of(shape), shape["size"], attributes))
            else:
                shape = label.data
                rows.append((0, place_of(shape), shape["size"], label.attributes))
            if not rows:
                continue
            drop_attributes(
                self._archive, label, ("activity", "with_rider", "visibility", "category")
            )
            for m, row in enumerate(rows):
                in_scan[row[0]].append((len(objects), m))
            objects.append(label)
            seen.append(rows)
        counts = [[0] * len(rows) for rows in seen]
        for frame, boxes in enumerate(in_scan):
            points = _points(drive, scans[frame]) if boxes else None
            away = np.linalg.inv(poses[frame])
            for n, m in boxes:
                _, place, size, _ = seen[n][m]
                counts[n][m] = _inside(points, away @ place, size)
        for label, rows, count in zip(objects, seen, counts, strict=True):
            self._add_object(item, label, rows, count, samples, origin)

    def _add_object(
        self,
        item: ExportItem,
        label: ExportLabel,
        rows: list[tuple[int, Poses, list[float], dict[str, Any]]],
        counts: list[int],
        samples: list[str],
        origin: Poses,
    ) -> None:
        # Somebody else's labels of the same object would have the same id.
        instance = label.id.hex
        tokens = [_token(item.id, label.id, frame) for frame, *_ in rows]
        category = str(label.attributes.get("category") or self._classes[label.class_id])
        self._categories[category] = None
        self._lists["instance"].add(
            {
                "token": instance,
                "category_token": _token("category", category),
                "nbr_annotations": len(tokens),
                "first_annotation_token": tokens[0],
                "last_annotation_token": tokens[-1],
            }
        )
        for (before, token, after), row, points in zip(_linked(tokens), rows, counts, strict=True):
            frame, place, (length, width, height), attributes = row
            there = origin @ place
            level = attributes.get("visibility")
            self._lists["sample_annotation"].add(
                {
                    "token": token,
                    "sample_token": samples[frame],
                    "instance_token": instance,
                    "visibility_token": str(_VISIBILITY.index(level) + 1)
                    if level in _VISIBILITY
                    else "",
                    "attribute_tokens": [
                        _token("attribute", name) for name in _attributes_of(category, attributes)
                    ],
                    "translation": there[:3, 3].tolist(),
                    "size": [width, length, height],
                    "rotation": quaternion_of(there),
                    "prev": before,
                    "next": after,
                    "num_lidar_pts": points,
                    "num_radar_pts": 0,
                }
            )

    def finish(self) -> None:
        """Write the tables that are the same for all scenes, and the splits."""
        for rows in self._lists.values():
            rows.finish()
        tables = {
            "category": [
                {"token": _token("category", name), "name": name, "description": ""}
                for name in self._categories
            ],
            "attribute": [
                {"token": _token("attribute", name), "name": name, "description": ""}
                for name in _ATTRIBUTES
            ],
            "visibility": [
                {"token": str(n), "level": level, "description": ""}
                for n, level in enumerate(_VISIBILITY, 1)
            ],
            # The devkit does not open a data set without a map, so there is an empty one.
            "map": [
                {
                    "token": _token("map"),
                    "log_tokens": self._logs,
                    "category": "semantic_prior",
                    "filename": "maps/empty.png",
                }
            ],
            "splits": self._splits,
        }
        for name, rows in tables.items():
            self._archive.write(f"{_VERSION}/{name}.json", rows)
        self._archive.write("maps/empty.png", _EMPTY_MAP)


def _attributes_of(category: str, attributes: dict[str, Any]) -> list[str]:
    """Return what nuScenes calls the attribute of a box. Its evaluation takes one at most."""
    group = category.split(".")[1 if category.startswith("human.") else 0]
    name = "with_rider" if category in ("vehicle.bicycle", "vehicle.motorcycle") else "activity"
    groups = {"pedestrian"} if group == "pedestrian" else {"vehicle", "cycle"}
    return [
        said
        for said, (id_, value) in _ATTRIBUTES.items()
        if said.partition(".")[0] in groups
        and id_ == name
        and id_ in attributes
        and attributes[id_] == value
    ]


def _linked(tokens: list[str]) -> Iterator[tuple[str, str, str]]:
    """Yield each token with the one before and the one after it."""
    yield from zip(["", *tokens[:-1]], tokens, [*tokens[1:], ""], strict=True)


def _media_path(record: Record) -> str:
    return "" if record.item.drive is None else next(iter(_files(record).values()))


register(
    Format(
        id="nuscenes",
        name="nuScenes",
        description="The tables of nuScenes, with boxes in the world that nuscenes-devkit reads.",
        modalities=frozenset({Modality.POINTCLOUD}),
        kinds=frozenset({Kind.CUBOID}),
        writer=_Writer,
        reader=_read,
        needs_drives=True,
        media_path=_media_path,
        drive_files=_files,
        how_to_load=(
            "    from nuscenes.nuscenes import NuScenes\n"
            f"    data = NuScenes(version={_VERSION!r}, dataroot='.')\n\n"
            "Each drive is a scene, each scan a sample of LIDAR_TOP, and each object an instance\n"
            "with a box in every scan that shows it. Scans and pictures are there when the export\n"
            "includes the files. Scans and objects that came from nuScenes have their tokens, and\n"
            "the files their names, so the tables can also take the place of those of nuScenes.\n\n"
            "splits.json has the scenes of each split, which the evaluation of detections takes\n"
            'as eval_set. Without splits it is "all". Splits called train, val or test begin with\n'
            "own_, because the devkit has scenes of its own under those names.\n\n"
            "Classes called like the ten of the detection benchmark get its categories. All\n"
            "others keep their name, and the benchmark leaves them out. An attribute called\n"
            "category goes before the class. Attributes come from those with the ids activity and\n"
            "with_rider, and the visibility from visibility, as in the template for driving.\n"
            "Everything is in meters, and num_lidar_pts counts the points that the editor has.\n\n"
            "maps/empty.png is there because the devkit does not open a data set without a map."
        ),
    )
)
