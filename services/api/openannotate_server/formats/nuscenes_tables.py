"""The tables of nuScenes, and of T4 by TIER IV, which has the same with more columns.

A data set is a folder with a folder of tables, v1.0-... or annotation, and the files of the
sensors beside it. Everything has a token and names others by theirs:

    scene > sample (a moment that people labeled) > sample_data (a file of one sensor)
    sample_data > ego_pose (where the vehicle was) and calibrated_sensor (where the sensor is on it)
    sample > sample_annotation (a box in the world) > instance (the object) > category

A scene becomes a drive whose scans are the samples. What the scanner saw in between becomes the
scans that nobody labels. The tables of the whole data set have millions of rows, so the large ones
are read row by row, and only what is needed of them stays.
"""

import json
from array import array
from bisect import bisect_right
from collections import Counter, defaultdict
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from typing import IO, Any, Protocol, cast

import numpy as np

from openannotate_server.formats.base import Source
from openannotate_server.formats.language import json_objects
from openannotate_server.poses import Poses, pose_of

TABLES = ("sample_data", "ego_pose", "calibrated_sensor", "sensor", "sample", "scene")
_SCANNERS = ("LIDAR_TOP", "LIDAR_CONCAT")  # nuScenes, and all scanners of a vehicle of TIER IV


class Opens(Protocol):
    """What holds the files: an archive, a bucket, or a source of labels."""

    def open(self, name: str) -> IO[bytes]:
        """Open a file to read."""


def folders_in(names: Iterable[str]) -> list[str]:
    """Return the folders that hold the tables of a data set."""
    found: dict[str, set[str]] = defaultdict(set)
    for name in names:
        folder, _, file = name.rpartition("/")
        if file.removesuffix(".json") in TABLES and file.endswith(".json"):
            found[folder].add(file)
    return sorted(f for f, files in found.items() if len(files) == len(TABLES))


@dataclass(slots=True)
class Taken:
    """A file of a sensor."""

    file: str
    time: int  # in microseconds
    ego: str
    sensor: str  # the token in calibrated_sensor
    about: str | None = None  # a file of T4 that says what its points have


@dataclass(slots=True)
class Sample:
    """A moment that people labeled."""

    token: str
    time: int
    scan: Taken | None = None
    pictures: dict[str, Taken] = field(default_factory=dict)  # by camera


@dataclass(slots=True)
class Scene:
    """A drive."""

    token: str
    name: str
    samples: list[Sample] = field(default_factory=list)
    sweeps: list[Taken] = field(default_factory=list)


@dataclass(slots=True)
class _Sensor:
    channel: str
    is_camera: bool
    pose: Poses  # from the sensor to the vehicle
    matrix: list[list[float]]
    distortion: list[float]


class Tables:
    """The scenes of a data set, with where its sensors were."""

    def __init__(self, files: Opens, folder: str) -> None:
        self._files, self._folder = files, f"{folder}/" if folder else ""
        # The files of the sensors are named from the folder that has the folder of the tables.
        self.root = self._folder[:-1].rpartition("/")[0] + "/" if "/" in folder else ""
        sensors = {s["token"]: s for s in self.rows("sensor")}
        self._sensors: dict[str, _Sensor] = {}
        scanners = Counter[str]()
        for row in self.rows("calibrated_sensor"):
            about = sensors[row["sensor_token"]]
            if about["modality"] == "lidar":
                scanners[about["channel"]] += 1
            self._sensors[row["token"]] = _Sensor(
                about["channel"],
                about["modality"] == "camera",
                pose_of(row["rotation"], row["translation"]),
                row.get("camera_intrinsic") or [],
                row.get("camera_distortion") or [],
            )
        if not scanners:
            raise ValueError("these tables of nuScenes have no lidar")
        self.scanner = next((c for c in _SCANNERS if c in scanners), min(scanners))
        self.other_scanners = sorted(scanners.keys() - {self.scanner})
        self._poses: dict[str, Poses] = {}
        self.scenes = self._read_scenes()

    def rows(self, table: str) -> Iterator[dict[str, Any]]:
        """Yield the rows of a table."""
        # Only its method "open" is used.
        return json_objects(cast(Source, self._files), f"{self._folder}{table}.json")

    def _read_scenes(self) -> list[Scene]:
        rows = list(self.rows("scene"))
        names = Counter(r["name"] for r in rows)
        scenes = {
            r["token"]: Scene(r["token"], r["name"] if names[r["name"]] == 1 else r["token"])
            for r in rows
        }
        samples: dict[str, tuple[Sample, Scene]] = {}
        for row in self.rows("sample"):
            if scene := scenes.get(row["scene_token"]):
                sample = Sample(row["token"], row["timestamp"])
                scene.samples.append(sample)
                samples[row["token"]] = sample, scene
        only = next(iter(scenes.values())) if len(scenes) == 1 else None
        used = set()
        for row in self.rows("sample_data"):
            sensor = self._sensors.get(row["calibrated_sensor_token"])
            if sensor is None or row.get("is_valid") is False:
                continue
            is_scan, is_key = sensor.channel == self.scanner, row["is_key_frame"]
            if not is_scan and not (sensor.is_camera and is_key):
                continue
            taken = Taken(
                row["filename"],
                row["timestamp"],
                row["ego_pose_token"],
                row["calibrated_sensor_token"],
                row.get("info_filename"),
            )
            found = samples.get(row["sample_token"])
            if is_key and found and is_scan:
                found[0].scan = taken
            elif is_key and found:
                found[0].pictures[sensor.channel] = taken
            elif scene := found[1] if found else only:  # T4 names no sample for what is between
                scene.sweeps.append(taken)
            else:
                continue
            used.add(taken.ego)
        for row in self.rows("ego_pose"):
            if row["token"] in used:
                self._poses[row["token"]] = pose_of(row["rotation"], row["translation"])
        for scene in scenes.values():
            scene.samples = sorted((s for s in scene.samples if s.scan), key=lambda s: s.time)
            scene.sweeps.sort(key=lambda s: s.time)
        return [s for s in scenes.values() if s.samples]

    def pose_of(self, taken: Taken) -> Poses:
        """Return where a sensor was when it took a file, as the way from it to the world."""
        return self._poses[taken.ego] @ self._sensors[taken.sensor].pose

    def drive(
        self, scene: Scene, has: Callable[[str], bool], name: Callable[[str], str]
    ) -> tuple[dict[str, Any], int]:
        """Return the drive.json of a scene, and how many of its files are missing.

        Args:
            scene: One of these tables.
            has: Whether a file is there.
            name: What drive.json calls it.

        Raises:
            ValueError: If a scan that people labeled is missing, or what says how to read it.
        """
        first = scene.samples[0].scan
        assert first
        mount = self._sensors[first.sensor].pose
        cameras: dict[str, _Sensor] = {}
        gone = 0
        scans: list[dict[str, Any]] = []
        for sample in scene.samples:
            scan = sample.scan
            assert scan
            if not has(scan.file):
                raise ValueError(f"its scan {scan.file} is missing")
            images = {}
            for channel, taken in sorted(sample.pictures.items()):
                if not has(taken.file):
                    gone += 1
                    continue
                # A sensor that was calibrated again is a little elsewhere, which its pose tells.
                camera = cameras.setdefault(channel, self._sensors[taken.sensor])
                there = self.pose_of(taken) @ np.linalg.inv(camera.pose) @ mount
                images[channel] = _said(name(taken.file), taken.time, there)
            about = _said(name(scan.file), scan.time, self.pose_of(scan))
            scans.append(about | {"id": sample.token, "images": images, "between": []})
        times = [s.scan.time for s in scene.samples if s.scan]
        for sweep in scene.sweeps:
            after = bisect_right(times, sweep.time) - 1
            if after < 0:
                continue
            if not has(sweep.file):
                gone += 1
                continue
            about = _said(name(sweep.file), sweep.time, self.pose_of(sweep))
            scans[after]["between"].append(about)
        lens = {
            channel: {
                "matrix": camera.matrix,
                "pose": _rows(np.linalg.inv(mount) @ camera.pose),
                "distortion": camera.distortion,
            }
            for channel, camera in cameras.items()
        }
        made = {"mount": _rows(mount), "scans": scans, "cameras": lens}
        if first.about:
            with self._files.open(self.root + first.about) as file:
                made["columns"] = json.load(file)["num_pts_feats"]
        return made, gone


def _rows(pose: Poses) -> list[list[float]]:
    return [[float(v) for v in row] for row in pose[:3]]


def _said(file: str, time: int, pose: Poses) -> dict[str, Any]:
    return {"file": file, "time": time / 1e6, "pose": _rows(pose)}


# --- Boxes -------------------------------------------------------------------------------


class Followed:
    """An object through a scene. Full tables have a million boxes, so they are kept as numbers."""

    __slots__ = ("attributes", "numbers", "samples", "visibility")

    def __init__(self) -> None:
        self.samples = array("l")  # the number of each in its scene
        self.numbers = array("d")  # ten of each: place, size and turn
        self.attributes: list[tuple[str, ...]] = []  # tokens
        self.visibility: list[str] = []


def boxes_in(tables: Tables) -> dict[str, dict[str, Followed]]:
    """Return the objects of each scene by their tokens."""
    place = {s.token: (c.token, n) for c in tables.scenes for n, s in enumerate(c.samples)}
    found: dict[str, dict[str, Followed]] = defaultdict(dict)
    known: dict[Any, Any] = {}  # the same few lists of attributes, over and over
    for row in tables.rows("sample_annotation"):
        if (at := place.get(row["sample_token"])) is None:
            continue
        scene, number = at
        followed = found[scene].setdefault(row["instance_token"], Followed())
        followed.samples.append(number)
        followed.numbers.extend((*row["translation"], *row["size"], *row["rotation"]))
        attributes = tuple(row.get("attribute_tokens") or ())
        followed.attributes.append(known.setdefault(attributes, attributes))
        visibility = row.get("visibility_token") or ""
        followed.visibility.append(known.setdefault(visibility, visibility))
    return found


def key_of(tables: Tables, scene: Scene, folder: str = "") -> str:
    """Return the key of the item that a scene becomes, and by which its labels find it."""
    name = f"{tables.root}{scene.name}.zip".lstrip("/")
    return name if not folder or name.startswith(f"{folder}/") else f"{folder}/{name}"
