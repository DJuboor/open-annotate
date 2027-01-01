"""Drives: a ZIP with the scans of a laser scanner that follow each other, as one item.

Three layouts are taken as they are: KITTI raw, KITTI odometry (also SemanticKITTI) and Boreas. A
ZIP with nothing but scans works as well; they are in the order of their names. Whatever else is
known about the drive goes into a drive.json next to the scans:

    {"fps": 10,
     "scans": [{"file": "lidar/0001.pcd",
                "pose": [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]],
                "images": {"front": "camera/0001.jpg"}}],
     "cameras": {"front": [[700, 600, 0, 0], [0, 180, -700, 0], [0, 1, 0, 0]]}}

Files are named from where drive.json lies. Everything but "scans" and "file" can be left out. A
pose turns a position in the scan into one in the world. A camera turns a position in the scan into
a pixel of its picture: across, down and depth, of which the first two are divided by the depth.

Cameras rarely fire when the scanner does, and some have a lens that bends lines. Both can be said:

    {"scans": [{"file": "lidar/0001.pcd", "pose": ..., "time": 12.5,
                "images": {"front": {"file": "camera/0001.jpg", "time": 12.54, "pose": ...}},
                "between": [{"file": "sweeps/0001.pcd", "time": 12.55, "pose": ...}]}],
     "cameras": {"front": {"matrix": [[700, 0, 600], [0, 700, 180], [0, 0, 1]],
                           "pose": [[0, 0, 1, 1.5], [-1, 0, 0, 0], [0, -1, 0, -0.3]],
                           "lens": "pinhole", "distortion": [-0.3, 0.1, 0, 0, 0]}}}

Times are seconds from any start, the same for all. The pose of a picture is where the scanner was
at its moment; without one it is worked out from the poses and times of the scans. The matrix of
a camera leads from across, down and ahead to pixels, and its pose from there into the scan. A
"pinhole" has the four, five or eight numbers of OpenCV (k1, k2, p1, p2, k3, k4, k5, k6), and
"fisheye" the four of cv2.fisheye. "between" are scans after this one that nobody labels: they are
there to see more of an object. "id" of a scan is what other files call it, "mount" the place of the
scanner on the vehicle, and "columns" how many numbers BIN files have for each point.

The layout of the copy for the editor is described in the docstring of openannotate_server.media.
"""

import io
import json
import re
import shutil
import struct
import zipfile
from collections import defaultdict
from collections.abc import Callable, Iterator, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from itertools import pairwise
from pathlib import Path, PurePosixPath
from typing import IO, Annotated, Any, Literal, NamedTuple, Self

import numpy as np
from numpy.typing import NDArray
from PIL import Image
from pydantic import (
    BaseModel,
    BeforeValidator,
    ConfigDict,
    Field,
    ValidationError,
    model_validator,
)

from openannotate_server.labels import Number, reason
from openannotate_server.media.files import Measured, Unreadable
from openannotate_server.media.images import save_thumbnail
from openannotate_server.media.pointclouds import (
    Cloud,
    draw_cloud,
    pieces_of,
    read_pointcloud,
)
from openannotate_server.media.whole import whole_drive
from openannotate_server.poses import pose_at

Matrix = NDArray[np.float64]

_SCANS = (".bin", ".pcd", ".ply", ".las", ".laz")
_PICTURES = (".png", ".jpg", ".jpeg", ".webp")
_USUAL_FPS = 10.0  # how fast most laser scanners turn
_MOST_SCANS = 5000
_WIDEST = 1600  # pixels of the copy of a picture
_EARTH = 6378137.0  # radius in meters

_Row = Annotated[list[Number], Field(min_length=4, max_length=4)]
_Rows = Annotated[list[_Row], Field(min_length=3, max_length=4)]


class _About(BaseModel):
    model_config = ConfigDict(extra="forbid")


class Taken(_About):
    """A file of a sensor, with its moment and where the scanner was then."""

    file: str
    time: Number | None = None
    pose: _Rows | None = None


_Image = Annotated[Taken, BeforeValidator(lambda v: {"file": v} if isinstance(v, str) else v)]


class _ScanAbout(Taken):
    id: str | None = Field(None, max_length=200)
    images: dict[str, _Image] = {}
    between: list[Taken] = []


class _CameraAbout(_About):
    """A camera: 3 x 4 numbers from the scan to pixels, or 3 x 3 for its lens, and its pose."""

    matrix: Annotated[
        list[Annotated[list[Number], Field(min_length=3, max_length=4)]],
        Field(min_length=3, max_length=4),
    ]
    pose: _Rows | None = None
    lens: Literal["pinhole", "fisheye"] = "pinhole"
    distortion: list[Number] = []

    @model_validator(mode="before")
    @classmethod
    def _only_matrix(cls, value: Any) -> Any:
        return {"matrix": value} if isinstance(value, list) else value

    @model_validator(mode="after")
    def _numbers_fit(self) -> Self:
        rows = [len(row) for row in self.matrix]
        if rows == [3, 3, 3]:
            if not self.pose:
                raise ValueError("a camera with a matrix of 3 x 3 numbers needs a pose")
        elif set(rows) != {4}:
            raise ValueError("the matrix of a camera has 3 rows of 3 or of 4 numbers")
        elif self.pose or self.distortion or self.lens != "pinhole":
            raise ValueError("a camera with a lens or pose needs a matrix of 3 x 3 numbers")
        given = self.distortion
        usual = (0, 4) if self.lens == "fisheye" else (0, 4, 5, 8)
        if self.lens == "pinhole" and len(given) in (12, 14) and not any(given[8:]):
            self.distortion = given[:8]  # OpenCV fills up with zeros
        elif len(given) not in usual:
            most = "4" if self.lens == "fisheye" else "4, 5 or 8"
            raise ValueError(f"a {self.lens} camera has {most} numbers of distortion")
        return self


class DriveAbout(_About):
    """What a drive.json says."""

    fps: float = Field(_USUAL_FPS, gt=0, le=1000)
    columns: int | None = Field(None, ge=3, le=32)
    mount: _Rows | None = None
    scans: list[_ScanAbout] = Field(min_length=1)
    cameras: dict[str, _CameraAbout] = {}

    def files(self) -> list[str]:
        """Return the names of all files of the drive."""
        names = []
        for scan in self.scans:
            names += [scan.file, *(b.file for b in scan.between)]
            names += [i.file for i in scan.images.values()]
        return names


class _Picture(NamedTuple):
    file: str
    time: float | None = None  # in seconds
    pose: Matrix | None = None  # of the scanner at that time


@dataclass
class _Camera:
    """A camera, by the way from the scan to pixels, or by its lens and where it is."""

    matrix: Matrix  # 3 x 4, without what the lens bends
    pose: Matrix | None = None  # 4 x 4, from the camera to the scan
    lens: str = "pinhole"
    distortion: list[float] = field(default_factory=list)


@dataclass
class _Found:
    """What a ZIP says about a drive, by the names of its files."""

    scans: list[str]
    fps: float = _USUAL_FPS
    poses: list[Matrix] | None = None  # 4 x 4, from each scan to the world
    cameras: dict[str, _Camera] = field(default_factory=dict)
    pictures: list[dict[str, _Picture]] = field(default_factory=list)  # by camera, for each scan
    columns: int | None = None  # numbers for each point in files without a header
    times: list[float] | None = None  # of each scan, in seconds
    between: list[list[_Picture]] = field(default_factory=list)  # scans after each of them
    ids: list[str | None] = field(default_factory=list)
    mount: Matrix | None = None  # from the scanner to the vehicle


def square(rows: Any) -> Matrix:
    """Return a 4 x 4 matrix of the 12 or 16 numbers of its rows."""
    values = np.array(rows, float).reshape(-1, 4)
    return np.vstack([values[:3], (0, 0, 0, 1)])


def _rows_of(text: str) -> dict[str, list[float]]:
    found = {}
    for line in text.splitlines():
        key, *numbers = line.replace(":", " ", 1).split() or [""]
        try:
            found[key] = [float(v) for v in numbers]
        except ValueError:
            continue  # a date
    return found


def _natural(name: str) -> list[tuple[int, str]]:
    """Sort key that puts 2.bin before 10.bin."""
    return [(int(p), "") if p.isdigit() else (-1, p) for p in re.split(r"(\d+)", name) if p]


class _Files:
    """The files in a ZIP, found by the end of their path."""

    def __init__(self, archive: zipfile.ZipFile) -> None:
        self.archive = archive
        self.names = sorted(
            (
                n
                for n in archive.namelist()
                if not n.endswith("/") and "__MACOSX" not in n and PurePosixPath(n).name[0] != "."
            ),
            key=_natural,
        )

    def one(self, *ends: str) -> str | None:
        """Return the first file whose path ends like this."""
        return next((n for e in ends for n in self.names if f"/{n}".endswith(f"/{e}")), None)

    def folder(self, *ends: str, kinds: Sequence[str]) -> list[str]:
        """Return the files of these kinds in the first folder whose path ends like this."""
        for end in ends:
            found = [
                n
                for n in self.names
                if f"/{PurePosixPath(n).parent}".endswith(f"/{end}")
                and n.lower().endswith(tuple(kinds))
            ]
            if found:
                return found
        return []

    def text(self, name: str) -> str:
        """Return what a small text file says."""
        if self.archive.getinfo(name).file_size > 50_000_000:
            raise Unreadable(f"{name} in this ZIP is too large for a list of numbers")
        return self.archive.read(name).decode("utf-8-sig", "replace")

    def rows(self, name: str) -> dict[str, list[float]]:
        """Return the numbers of a calibration by the name at the start of each line."""
        return _rows_of(self.text(name))

    def table(self, name: str) -> Matrix:
        """Return a file of numbers in lines."""
        lines = [line.replace(",", " ").split() for line in self.text(name).splitlines()]
        rows = [r for r in lines if r and re.match(r"[-+.\d]", r[0])]
        return np.array(rows, float)


def _find(files: _Files) -> _Found:
    if about := files.one("drive.json"):
        return _as_described(files, about)
    folders: dict[str, list[str]] = defaultdict(list)
    for name in files.names:
        if name.lower().endswith(_SCANS):
            folders[str(PurePosixPath(name).parent)].append(name)
    if not folders:
        raise Unreadable(
            "This ZIP has no scans in it. A drive needs files in one of the formats "
            "PCD, PLY, LAS, LAZ or BIN"
        )
    if len(folders) > 1:
        names = " and ".join(sorted(folders)[:2])
        raise Unreadable(
            f"This ZIP has scans in {names}. One drive has its scans in one folder; "
            "make a ZIP of each, or add a drive.json that lists the scans"
        )
    [scans] = folders.values()
    found = _Found(scans)
    if files.one("T_camera_lidar.txt") or files.one("lidar_poses.csv"):
        _add_boreas(files, found)
    else:
        _add_kitti(files, found)
    return found


def _as_described(files: _Files, name: str) -> _Found:
    about = described(files.text(name))
    root = name.removesuffix("drive.json")
    known = set(files.names)
    if gone := [w for w in about.files() if root + w not in known]:
        raise Unreadable(f"The drive.json names {gone[0]}, which is not in this ZIP")
    return _as_said(about, root)


def described(text: str | bytes) -> DriveAbout:
    """Return what a drive.json says.

    Raises:
        Unreadable: If it says something that is not right.
    """
    try:
        return DriveAbout.model_validate_json(text)
    except ValidationError as exc:
        raise Unreadable(f"The drive.json in this ZIP is not right: {reason(exc)}") from exc


def _as_said(about: DriveAbout, root: str = "") -> _Found:
    if other := {c for s in about.scans for c in s.images} - about.cameras.keys():
        raise Unreadable(
            f"The drive.json has pictures of “{min(other)}”, but nothing about it in “cameras”"
        )
    poses = [square(s.pose) for s in about.scans if s.pose]
    if poses and len(poses) < len(about.scans):
        raise Unreadable(
            f"The drive.json has a pose for {len(poses)} of {len(about.scans)} scans. "
            "Give one for each, or none"
        )
    times = [s.time for s in about.scans if s.time is not None]
    if times and len(times) < len(about.scans):
        raise Unreadable(
            f"The drive.json has a time for {len(times)} of {len(about.scans)} scans. "
            "Give one for each, or none"
        )
    if any(b <= a for a, b in pairwise(times)):
        raise Unreadable("The times of the scans in the drive.json have to go up")
    if not poses and any(s.between for s in about.scans):
        raise Unreadable("The drive.json has scans “between” others, which need a pose for each")

    def taken(one: Taken) -> _Picture:
        return _Picture(root + one.file, one.time, square(one.pose) if one.pose else None)

    cameras = {}
    for name, camera in about.cameras.items():
        if camera.pose:
            pose = square(camera.pose)
            matrix = np.array(camera.matrix) @ np.linalg.inv(pose)[:3]
            cameras[name] = _Camera(matrix, pose, camera.lens, camera.distortion)
        else:
            cameras[name] = _Camera(square(camera.matrix)[:3])
    return _Found(
        [root + s.file for s in about.scans],
        _speed(times) if times and "fps" not in about.model_fields_set else about.fps,
        poses or None,
        cameras,
        [{c: taken(image) for c, image in s.images.items()} for s in about.scans],
        about.columns,
        times or None,
        [[taken(b) for b in s.between] for s in about.scans],
        [s.id for s in about.scans],
        square(about.mount) if about.mount else None,
    )


def _speed(seconds: Sequence[float]) -> float:
    """Return how many scans there are in a second."""
    passed = seconds[-1] - seconds[0] if len(seconds) > 1 else 0
    return round(float((len(seconds) - 1) / passed), 3) if passed > 0 else _USUAL_FPS


def _paired(
    scans: Sequence[str], pictures: Sequence[str], camera: str
) -> list[dict[str, _Picture]]:
    """Give each scan its picture: with the same name, of the closest time, or in order."""
    by_name = {PurePosixPath(p).stem: p for p in pictures}
    stems = [PurePosixPath(s).name.split(".")[0] for s in scans]
    if any(s in by_name for s in stems):
        return [{camera: _Picture(by_name[s])} if s in by_name else {} for s in stems]
    if all(re.fullmatch(r"\d{10,}", s) for s in (*stems, *by_name)) and by_name:
        times = np.array([int(s) for s in by_name], np.int64)
        nearest = [int(np.abs(times - int(s)).argmin()) for s in stems]
        # Names of sixteen digits are microseconds, as Boreas has them.
        return [
            {camera: _Picture(pictures[n], times[n] / 1e6 if times[n] > 1e15 else None)}
            for n in nearest
        ]
    if len(pictures) == len(scans):
        return [{camera: _Picture(p)} for p in pictures]
    return []


# --- KITTI -------------------------------------------------------------------------------


def _add_kitti(files: _Files, found: _Found) -> None:
    """Add what KITTI raw, odometry and object files say. None of it has to be there."""
    lens, place = None, None  # of the left color camera, and from the scan to camera 0
    if name := files.one("calib_velo_to_cam.txt"):
        place = _rigid(files.rows(name))
        if other := files.one("calib_cam_to_cam.txt"):
            rows = files.rows(other)
            place = _rotation(rows["R_rect_00"]) @ place
            lens = np.array(rows["P_rect_02"]).reshape(3, 4)
    elif name := files.one("calib.txt") or next(iter(files.folder("calib", kinds=[".txt"])), None):
        lens, place = _kitti_camera(files.rows(name))
    if lens is not None and place is not None:
        images = files.folder("image_02/data", "image_2", "image_02", kinds=_PICTURES)
        found.cameras["Camera"] = _Camera(lens @ place)
        found.pictures = _paired(found.scans, images, "Camera")
    sequence = next((p for p in reversed(PurePosixPath(found.scans[0]).parts) if p.isdigit()), "")
    if name := files.one("poses.txt", f"poses/{sequence}.txt"):
        poses = [square(row) for row in files.table(name)]
        if place is not None:  # KITTI says where its camera is
            poses = [p @ place for p in poses]
        found.poses = _one_each(poses, found.scans, name)
    elif packets := files.folder("oxts/data", kinds=[".txt"]):
        inertial = files.one("calib_imu_to_velo.txt")
        back = np.linalg.inv(_rigid(files.rows(inertial))) if inertial else np.eye(4)
        poses = [p @ back for p in _from_gps([files.table(n)[0] for n in packets])]
        found.poses = _one_each(poses, found.scans, "oxts/data")
    if name := files.one("times.txt"):
        found.fps = _speed(files.table(name)[:, 0].tolist())
    elif name := files.one("velodyne_points/timestamps.txt"):
        times = [line[:26] for line in files.text(name).splitlines() if line.strip()]
        found.fps = _speed([datetime.fromisoformat(t).timestamp() for t in times])


def _kitti_camera(rows: dict[str, list[float]]) -> tuple[Matrix | None, Matrix | None]:
    """Return the lens of the left color camera, and the way from the scan to camera 0."""
    place = None
    if there := rows.get("Tr") or rows.get("Tr_velo_to_cam") or rows.get("Tr_velo_cam"):
        place = square(there)
        if turn := rows.get("R0_rect") or rows.get("R_rect"):
            place = _rotation(turn) @ place
    return np.array(rows["P2"]).reshape(3, 4) if "P2" in rows else None, place


def _rotation(numbers: list[float]) -> Matrix:
    made = np.eye(4)
    made[:3, :3] = np.array(numbers).reshape(3, 3)
    return made


def _rigid(rows: dict[str, list[float]]) -> Matrix:
    made = _rotation(rows["R"])
    made[:3, 3] = rows["T"]
    return made


def _from_gps(packets: Sequence[Matrix]) -> list[Matrix]:
    """Return where the car was, from latitude, longitude, height, roll, pitch and heading."""
    scale = np.cos(np.radians(packets[0][0]))
    made = []
    for latitude, longitude, height, *angles in (p[:6] for p in packets):
        pose = turn_of(np.degrees(angles))
        pose[:3, 3] = (
            scale * _EARTH * np.radians(longitude),
            scale * _EARTH * np.log(np.tan(np.radians(90 + latitude) / 2)),
            height,
        )
        made.append(pose)
    return made


def _one_each(poses: list[Matrix], scans: Sequence[str], name: str) -> list[Matrix]:
    if len(poses) != len(scans):
        raise Unreadable(
            f"This ZIP has {len(scans)} scans, but {len(poses)} positions of the sensor in {name}"
        )
    return poses


# --- Boreas ------------------------------------------------------------------------------


def _add_boreas(files: _Files, found: _Found) -> None:
    """Add what a drive of Boreas says. Its files are named after the time in microseconds."""
    found.columns = 6  # with the number of the laser, and the time
    times = [int(PurePosixPath(s).stem) for s in found.scans]
    found.times = [t / 1e6 for t in times]
    found.fps = _speed(found.times)
    place, lens = files.one("T_camera_lidar.txt"), files.one("P_camera.txt")
    if place and lens:
        found.cameras["Camera"] = _Camera(files.table(lens)[:3] @ square(files.table(place)))
        images = files.folder("camera", kinds=_PICTURES)
        found.pictures = _paired(found.scans, images, "Camera")
    if name := files.one("lidar_poses.csv"):
        table = files.table(name)  # time, east, north, up, three speeds, roll, pitch, heading
        nearest = [table[np.abs(table[:, 0] - t).argmin()] for t in times]
        late = max(abs(row[0] - t) for row, t in zip(nearest, times, strict=True))
        if late > 50_000:
            raise Unreadable(f"{name} has no position of the sensor for some of the scans")
        found.poses = []
        for row in nearest:
            # Boreas writes down the rotation from the world to the sensor.
            pose = turn_of(-np.degrees(row[7:10]), backwards=True)
            pose[:3, 3] = row[1:4]
            found.poses.append(pose)


# --- Reading and writing -----------------------------------------------------------------


def turn_of(angles: Any, *, backwards: bool = False) -> Matrix:
    """Return the rotation by roll, pitch and yaw in degrees, in that order or the other way."""
    (sr, sp, sy), (cr, cp, cy) = np.sin(np.radians(angles)), np.cos(np.radians(angles))
    roll = np.array([[1, 0, 0], [0, cr, -sr], [0, sr, cr]])
    pitch = np.array([[cp, 0, sp], [0, 1, 0], [-sp, 0, cp]])
    yaw = np.array([[cy, -sy, 0], [sy, cy, 0], [0, 0, 1]])
    made = np.eye(4)
    made[:3, :3] = roll @ pitch @ yaw if backwards else yaw @ pitch @ roll
    return made


def _numbers(matrix: Matrix) -> list[float]:
    """Return the first three rows as they are written down."""
    return [float(f"{v:.9g}") for v in matrix[:3].ravel()]


def _picture_of(unpacked: IO[bytes], name: str, path: Path) -> tuple[int, int]:
    """Write a copy of a picture for the editor. Returns the size of the original."""
    try:
        with unpacked as file, Image.open(file) as image:
            size = image.size
            image.thumbnail((_WIDEST, _WIDEST))
            image.convert("RGB").save(path, "JPEG", quality=82)
    except (OSError, ValueError, Image.DecompressionBombError) as exc:
        raise Unreadable(f"{name} is not a readable picture") from exc
    return size


def is_drive(file: IO[bytes]) -> bool:
    """Return whether a ZIP has scans in it, by the names of its files. Others are no item."""
    try:
        names = zipfile.ZipFile(file).namelist()
    except (zipfile.BadZipFile, NotImplementedError):
        return False
    if any(name.endswith("/ego_pose.json") for name in names):
        return False  # a data set in the layout of nuScenes, which has many drives
    return any(name.lower().endswith(_SCANS) for name in names)


def measure_drive(path: Path, media_type: str, folder: Path) -> Measured:
    """Write the copy of a drive for the editor, and draw its thumbnail.

    Raises:
        Unreadable: If the ZIP is damaged, has no scans, or says something wrong about them.
    """
    try:
        with zipfile.ZipFile(path) as archive:
            _check(archive, path.stat().st_size)
            files = _Files(archive)
            try:
                found = _find(files)
            except (ValueError, KeyError, IndexError, np.linalg.LinAlgError) as exc:
                raise Unreadable(
                    "The calibration or the positions of the sensor in this ZIP cannot be read. "
                    "Leave them out, or write a drive.json"
                ) from exc
            return _write(archive.open, found, folder)
    except (zipfile.BadZipFile, NotImplementedError, EOFError) as exc:
        raise Unreadable("This is not a readable ZIP") from exc


def in_one_file(listed: bytes, files: Mapping[str, Path], folder: Path) -> Path:
    """Return the ZIP of a drive whose files stay in a bucket.

    Args:
        listed: A drive.json with their addresses in place of names.
        files: Where each of them was copied to.
        folder: An empty place.
    """
    about = described(listed)

    def name_of(address: str) -> str:
        return address.partition("://")[2].partition("/")[2]

    for scan in about.scans:
        for taken in (scan, *scan.between, *scan.images.values()):
            taken.file = name_of(taken.file)
    path = folder / "drive.zip"
    with zipfile.ZipFile(path, "w") as archive:
        archive.writestr("drive.json", about.model_dump_json(exclude_none=True))
        for address, file in files.items():
            archive.write(file, name_of(address))
    return path


def with_names(
    content: IO[bytes], name: str, files: Mapping[str, str], folder: Path
) -> Iterator[tuple[str, IO[bytes]]]:
    """Yield the scans and pictures of a drive under other names, for a folder of nuScenes.

    Scans become what these have: x, y, z, the intensity from 0 to 255 and the laser, which is 0
    where nobody knows it, as 32-bit floats.

    Args:
        content: The ZIP of a drive, or a single scan.
        name: What it is called.
        files: The new names. "3" is the scan of number 3, "3/front" its picture from the camera
            called front, and "3+0" the first of the scans between it and the next.
        folder: An empty place.
    """

    def scan(file: IO[bytes], name: str, columns: int | None) -> IO[bytes]:
        path = folder / f"scan{''.join(PurePosixPath(name).suffixes[-2:])[-20:]}"
        with path.open("wb") as copy:
            shutil.copyfileobj(file, copy)
        if name.endswith(".pcd.bin") and columns in (None, 5) and not path.stat().st_size % 20:
            return path.open("rb")
        cloud = read_pointcloud(path, columns)
        rows = np.zeros((len(cloud.positions), 5), "<f4")
        rows[:, :3] = cloud.positions
        if cloud.intensity is not None:
            rows[:, 3] = cloud.intensity
        return io.BytesIO(rows.tobytes())

    if not zipfile.is_zipfile(content):
        content.seek(0)
        yield files["0"], scan(content, name, None)
        return
    with zipfile.ZipFile(content) as archive:
        found = _find(_Files(archive))
        sweeps = [
            (f"{n}+{m}", s.file) for n, b in enumerate(found.between) for m, s in enumerate(b)
        ]
        for part, name in [*((str(n), s) for n, s in enumerate(found.scans)), *sweeps]:
            if part in files:
                with archive.open(name) as file, scan(file, name, found.columns) as read:
                    yield files[part], read
        for n, pictures in enumerate(found.pictures):
            for camera, taken in pictures.items():
                if (part := f"{n}/{camera}") in files:
                    with archive.open(taken.file) as file:
                        yield files[part], file


def measure_with_picture(path: Path, picture: Path, calibration: str, folder: Path) -> Measured:
    """Write the copy of a scan together with what a camera saw at the same time.

    Raises:
        Unreadable: If the calibration does not say where the camera is, or a file is damaged.
    """
    rows = _rows_of(calibration)
    found = _Found([path.name], pictures=[{"Camera": _Picture(picture.name)}])
    try:
        lens, place = _kitti_camera(rows)
    except ValueError:
        lens = place = None
    if lens is None or place is None:
        raise Unreadable(
            "The metadata “calib” of this scan needs P2, R0_rect and Tr_velo_to_cam, as in KITTI"
        )
    found.cameras["Camera"] = _Camera(lens @ place)
    return _write(lambda name: (path if name == path.name else picture).open("rb"), found, folder)


def _check(archive: zipfile.ZipFile, size: int) -> None:
    members = archive.infolist()
    if any(m.flag_bits & 1 for m in members):
        raise Unreadable("This ZIP has a password. Create it without one")
    if sum(m.file_size for m in members) > max(1024**3, 50 * size):
        raise Unreadable("This ZIP would unpack to far more than its size, so it was refused")


def middle_scan(copy: Path) -> bytes:
    """Return the copy of the scan in the middle of a drive."""
    with copy.open("rb") as file:
        (length,) = struct.unpack("<4xI", file.read(8))
        scans = json.loads(file.read(length))["scans"]
        middle = scans[len(scans) // 2]
        file.seek(8 + length + middle["at"])
        return file.read(middle["bytes"])


def _write(unpack: Callable[[str], IO[bytes]], found: _Found, folder: Path) -> Measured:
    if len(found.scans) > _MOST_SCANS:
        raise Unreadable(
            f"This drive has {len(found.scans):,} scans. Split it into parts of {_MOST_SCANS:,}"
        )
    parts = folder / "parts.bin"
    sizes: dict[str, tuple[int, int]] = {}
    scans, points, thumb = [], 0, None
    world = np.linalg.inv(found.poses[0]) if found.poses else np.eye(4)

    def read(name: str) -> Cloud:
        scan = folder / f"scan{''.join(PurePosixPath(name).suffixes[-2:])[-20:]}"
        with unpack(name) as packed, scan.open("wb") as file:
            shutil.copyfileobj(packed, file)
        try:
            return read_pointcloud(scan, columns=found.columns)
        except (Unreadable, MemoryError):
            raise
        except Exception as exc:
            raise Unreadable(f"{name} is not a readable scan") from exc
        finally:
            scan.unlink()

    def moment(i: int, taken: _Picture) -> dict[str, Any]:
        """Return when something was taken and where the scanner was, if both are known."""
        said: dict[str, Any] = {}
        when, pose = taken.time, taken.pose
        if when is not None and found.times:
            said["ms"] = round(1000 * (when - found.times[0]), 3)
            if pose is None and found.poses:
                pose = pose_at(found.poses, found.times, when)
        if pose is not None and found.poses:
            said["pose"] = _numbers(world @ pose)
        return said

    with parts.open("wb") as out:
        for i, name in enumerate(found.scans):
            cloud = read(name)
            if not len(cloud.positions):
                raise Unreadable(f"{name} has no points")
            points += cloud.total
            row: dict[str, Any] = {"at": out.tell()}
            out.writelines(pieces_of(cloud))
            row["bytes"] = out.tell() - row["at"]
            row |= {"file": name}
            if found.ids and found.ids[i]:
                row["id"] = found.ids[i]
            if found.times:
                row["ms"] = round(1000 * (found.times[i] - found.times[0]), 3)
            if found.poses:
                row["pose"] = _numbers(world @ found.poses[i])
            row["pictures"] = {}
            for camera, image in (found.pictures[i] if found.pictures else {}).items():
                copy = folder / "picture.jpg"
                sizes[camera] = _picture_of(unpack(image.file), image.file, copy)
                row["pictures"][camera] = [out.tell(), copy.stat().st_size]
                row.setdefault("shots", {})[camera] = {"file": image.file} | moment(i, image)
                out.write(copy.read_bytes())
            out.write(b" " * (-out.tell() % 4))
            for sweep in found.between[i] if found.between else ():
                more = read(sweep.file)
                if not len(more.positions):
                    continue
                at = out.tell()
                out.writelines(pieces_of(more))
                about = {"at": at, "bytes": out.tell() - at, "file": sweep.file}
                row.setdefault("between", []).append(about | moment(i, sweep))
                out.write(b" " * (-out.tell() % 4))
            scans.append(row)
            if i == len(found.scans) // 2:
                thumb = save_thumbnail(draw_cloud(cloud), folder)
    header: dict[str, Any] = {
        "version": 1,
        "fps": found.fps,
        "scans": scans,
        "cameras": {c: _about_camera(found.cameras[c], size) for c, size in sizes.items()},
    }
    if found.poses:
        header["origin"] = [float(v) for v in found.poses[0][:3].ravel()]
        if len(scans) > 1:
            with parts.open("rb") as made, (folder / "whole.bin").open("wb") as whole:
                whole.writelines(whole_drive(made, scans))
            header["whole"] = [parts.stat().st_size, (folder / "whole.bin").stat().st_size]
    if found.times:
        header["start"] = found.times[0]
    if found.mount is not None:
        header["mount"] = _numbers(found.mount)
    text = json.dumps(header, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    view = folder / "view.bin"
    with view.open("wb") as file:
        file.write(b"OADR" + struct.pack("<I", len(text)) + text)
        for made in (parts, folder / "whole.bin"):
            if made.exists():
                with made.open("rb") as part:
                    shutil.copyfileobj(part, file)
                made.unlink()
    count = len(scans)
    values: dict[str, Any] = {"signals": {"points": points, "scans": count}}
    if count > 1:
        values |= {
            "frame_count": count,
            "fps": found.fps,
            "duration_ms": round(count * 1000 / found.fps),
        }
    assert thumb is not None
    return Measured(values, {"view_key": view, "thumb_key": thumb})


def _about_camera(camera: _Camera, size: tuple[int, int]) -> dict[str, Any]:
    about = {"width": size[0], "height": size[1], "matrix": _numbers(camera.matrix)}
    if camera.pose is not None:
        inner = camera.matrix @ camera.pose
        about["lens"] = {
            "kind": camera.lens,
            "matrix": _numbers(inner[:, :3]),
            "distortion": camera.distortion,
            "pose": _numbers(camera.pose),
        }
    return about
