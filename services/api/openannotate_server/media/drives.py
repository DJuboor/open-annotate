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

The layout of the copy for the editor is described in the docstring of openannotate_server.media.
"""

import json
import re
import shutil
import struct
import zipfile
from collections import defaultdict
from collections.abc import Callable, Sequence
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path, PurePosixPath
from typing import IO, Annotated, Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image
from pydantic import BaseModel, ConfigDict, Field, ValidationError

from openannotate_server.labels import Number, reason
from openannotate_server.media.files import Measured, Unreadable
from openannotate_server.media.images import save_thumbnail
from openannotate_server.media.pointclouds import (
    draw_cloud,
    pieces_of,
    read_pointcloud,
)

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


class _ScanAbout(_About):
    file: str
    pose: _Rows | None = None
    images: dict[str, str] = {}


class _DriveAbout(_About):
    """What a drive.json says."""

    fps: float = Field(_USUAL_FPS, gt=0, le=1000)
    scans: list[_ScanAbout] = Field(min_length=1)
    cameras: dict[str, _Rows] = {}


@dataclass
class _Found:
    """What a ZIP says about a drive, by the names of its files."""

    scans: list[str]
    fps: float = _USUAL_FPS
    poses: list[Matrix] | None = None  # 4 x 4, from each scan to the world
    cameras: dict[str, Matrix] = field(default_factory=dict)  # 3 x 4, from the scan to pixels
    pictures: list[dict[str, str]] = field(default_factory=list)  # by camera, for each scan
    columns: int = 4  # numbers for each point in files without a header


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
    try:
        about = _DriveAbout.model_validate_json(files.text(name))
    except ValidationError as exc:
        raise Unreadable(f"The drive.json in this ZIP is not right: {reason(exc)}") from exc
    root = name.removesuffix("drive.json")
    wanted = [s.file for s in about.scans] + [i for s in about.scans for i in s.images.values()]
    known = set(files.names)
    if gone := [w for w in wanted if root + w not in known]:
        raise Unreadable(f"The drive.json names {gone[0]}, which is not in this ZIP")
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
    return _Found(
        [root + s.file for s in about.scans],
        about.fps,
        poses or None,
        {c: square(rows)[:3] for c, rows in about.cameras.items()},
        [{c: root + image for c, image in s.images.items()} for s in about.scans],
    )


def _speed(seconds: Sequence[float]) -> float:
    """Return how many scans there are in a second."""
    passed = seconds[-1] - seconds[0] if len(seconds) > 1 else 0
    return round(float((len(seconds) - 1) / passed), 3) if passed > 0 else _USUAL_FPS


def _paired(scans: Sequence[str], pictures: Sequence[str], camera: str) -> list[dict[str, str]]:
    """Give each scan its picture: with the same name, of the closest time, or in order."""
    by_name = {PurePosixPath(p).stem: p for p in pictures}
    stems = [PurePosixPath(s).name.split(".")[0] for s in scans]
    if any(s in by_name for s in stems):
        return [{camera: by_name[s]} if s in by_name else {} for s in stems]
    if all(re.fullmatch(r"\d{10,}", s) for s in (*stems, *by_name)) and by_name:
        times = np.array([int(s) for s in by_name], np.int64)
        return [{camera: pictures[int(np.abs(times - int(s)).argmin())]} for s in stems]
    if len(pictures) == len(scans):
        return [{camera: p} for p in pictures]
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
        found.cameras["Camera"] = lens @ place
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
    found.fps = _speed([t / 1e6 for t in times])
    place, lens = files.one("T_camera_lidar.txt"), files.one("P_camera.txt")
    if place and lens:
        found.cameras["Camera"] = files.table(lens)[:3] @ square(files.table(place))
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


def measure_with_picture(path: Path, picture: Path, calibration: str, folder: Path) -> Measured:
    """Write the copy of a scan together with what a camera saw at the same time.

    Raises:
        Unreadable: If the calibration does not say where the camera is, or a file is damaged.
    """
    rows = _rows_of(calibration)
    found = _Found([path.name], pictures=[{"Camera": picture.name}])
    try:
        lens, place = _kitti_camera(rows)
    except ValueError:
        lens = place = None
    if lens is None or place is None:
        raise Unreadable(
            "The metadata “calib” of this scan needs P2, R0_rect and Tr_velo_to_cam, as in KITTI"
        )
    found.cameras["Camera"] = lens @ place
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
    first = np.linalg.inv(found.poses[0]) if found.poses else None
    with parts.open("wb") as out:
        for i, name in enumerate(found.scans):
            scan = folder / f"scan{''.join(PurePosixPath(name).suffixes[-2:])[-20:]}"
            with unpack(name) as packed, scan.open("wb") as file:
                shutil.copyfileobj(packed, file)
            try:
                cloud = read_pointcloud(scan, columns=found.columns)
            except (Unreadable, MemoryError):
                raise
            except Exception as exc:
                raise Unreadable(f"{name} is not a readable scan") from exc
            scan.unlink()
            if not len(cloud.positions):
                raise Unreadable(f"{name} has no points")
            points += cloud.total
            row: dict[str, Any] = {"at": out.tell()}
            out.writelines(pieces_of(cloud))
            row["bytes"] = out.tell() - row["at"]
            if first is not None and found.poses:
                row["pose"] = _numbers(first @ found.poses[i])
            row["pictures"] = {}
            for camera, image in (found.pictures[i] if found.pictures else {}).items():
                copy = folder / "picture.jpg"
                sizes[camera] = _picture_of(unpack(image), image, copy)
                row["pictures"][camera] = [out.tell(), copy.stat().st_size]
                out.write(copy.read_bytes())
            out.write(b" " * (-out.tell() % 4))
            scans.append(row)
            if i == len(found.scans) // 2:
                thumb = save_thumbnail(draw_cloud(cloud), folder)
    header = {
        "version": 1,
        "fps": found.fps,
        "scans": scans,
        "cameras": {
            c: {"width": w, "height": h, "matrix": _numbers(found.cameras[c])}
            for c, (w, h) in sizes.items()
        },
    }
    text = json.dumps(header, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    view = folder / "view.bin"
    with view.open("wb") as file, parts.open("rb") as made:
        file.write(b"OADR" + struct.pack("<I", len(text)) + text)
        shutil.copyfileobj(made, file)
    parts.unlink()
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
