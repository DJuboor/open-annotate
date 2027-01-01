"""What a function of your own gets of recordings over time, point clouds and medical images.

OpenAnnotate keeps a copy of these files, which its editors show. Labels refer to that copy sample
by sample, point by point and slice by slice, so models get the same one. Here it becomes arrays of
numpy. How the copies are laid out is described in the server, in openannotate_server.media.
"""

import json
import struct
import zlib
from dataclasses import dataclass, field
from typing import TYPE_CHECKING, Any

if TYPE_CHECKING:
    import numpy as np


@dataclass(frozen=True)
class Channel:
    """One line of a recording over time.

    Attributes:
        name: Its name, as labels carry it in channels.
        unit: What the values are in, such as "uV", when the file says so.
        times: When each value was measured, in milliseconds from the start, as in labels.
        values: What was measured. NaN where nothing was.
        rate: How many values there are in a second. None when they are not evenly apart.
    """

    name: str
    unit: str | None
    times: "np.ndarray"
    values: "np.ndarray"
    rate: float | None


@dataclass(frozen=True)
class Series:
    """A recording over time: its channels by name, and how many milliseconds it lasts."""

    channels: dict[str, Channel]
    duration_ms: float


@dataclass(frozen=True)
class Points:
    """A point cloud.

    Attributes:
        xyz: Where the points are, in meters, in the coordinates that labels have: count x 3.
        intensity: How much light came back from each, from 0 to 255, when the file says so.
        color: Red, green and blue of each, count x 3, when the file says so.
        total: How many the original has. Of a very large cloud, every tenth point or so is here.
    """

    xyz: "np.ndarray"
    intensity: "np.ndarray | None"
    color: "np.ndarray | None"
    total: int


@dataclass(frozen=True)
class DriveScan:
    """One scan of a drive.

    Attributes:
        points: The points, seen from the sensor.
        pose: The 4 x 4 matrix from this scan to the world, when it is known.
        pictures: What the cameras saw, as JPEG, by the name of the camera.
        ms: When it was scanned, in milliseconds after the first scan, when that is known.
        places: The 4 x 4 matrix from the scanner to the world at the moment of each picture, by
            the name of the camera, where the cameras did not fire with the scanner.
    """

    points: Points
    pose: "np.ndarray | None"
    pictures: dict[str, bytes]
    ms: float | None = None
    places: dict[str, "np.ndarray"] = field(default_factory=dict)


@dataclass(frozen=True)
class Lens:
    """How a camera sees, with the numbers of OpenCV.

    Attributes:
        kind: "pinhole", or "fisheye" for cv2.fisheye.
        matrix: The 3 x 3 matrix from across, down and ahead of the camera to pixels.
        distortion: How it bends lines. Empty where it does not.
        pose: The 4 x 4 matrix from the camera to the scan.
    """

    kind: str
    matrix: "np.ndarray"
    distortion: list[float]
    pose: "np.ndarray"


@dataclass(frozen=True)
class Camera:
    """A camera of a drive. The 3 x 4 matrix leads from a scan to pixels of its pictures.

    It knows nothing of how the lens bends lines. Where that is known, lens says it.
    """

    width: int
    height: int
    matrix: "np.ndarray"
    lens: Lens | None = None


@dataclass(frozen=True)
class Drive:
    """Scans that follow each other. Labels name them by number, from 0."""

    scans: list[DriveScan]
    fps: float
    cameras: dict[str, Camera]


@dataclass(frozen=True)
class Volume:
    """A medical image, slice by slice as people see it.

    Attributes:
        values: slices x height x width. Labels name a slice by its number, from 0. A fourth axis
            has red, green and blue, where the image has colors.
        unit: What the values are in, such as "HU", when it is known.
        kind: CT, MR and so on.
        spacing: Millimeters between columns, rows and slices, when they are known.
        matrix: The 4 x 4 matrix from column, row and slice to millimeters in the patient, when it
            is known. There x goes to the left, y to the back and z to the head, as in DICOM.
            NIfTI turns x and y around.
    """

    values: "np.ndarray"
    unit: str | None
    kind: str | None
    spacing: list[float] | None
    matrix: "np.ndarray | None"


def read(copy: bytes) -> Series | Points | Drive | Volume | None:
    """Return what is in a file that a model got. None when it is a file of another kind."""
    readers = {b"OATS": _series, b"OAPC": _points, b"OADR": _drive, b"OAVL": _volume}
    reader = readers.get(copy[:4])
    if reader is None:
        return None
    (length,) = struct.unpack("<I", copy[4:8])
    return reader(json.loads(copy[8 : 8 + length]), memoryview(copy)[8 + length :])


def _series(header: dict[str, Any], data: memoryview) -> Series:
    import numpy as np

    channels: dict[str, Channel] = {}
    for n, clock in enumerate(header["clocks"]):
        here = [c for c in header["channels"] if c["clock"] == n]
        samples, step = clock["levels"][0], clock["step"]
        count, block, at = samples["count"], samples["block"], samples["at"]
        times = np.arange(count) * step if step is not None else np.empty(count)
        values = [np.empty(count, np.float64 if c["offset"] else np.float32) for c in here]
        for start in range(0, count, block):
            some = slice(start, min(start + block, count))
            size = some.stop - start
            if step is None:
                times[some] = np.frombuffer(data, "<f8", size, at)
                at += 8 * size
            for channel, one in zip(here, values, strict=True):
                one[some] = np.frombuffer(data, "<f4", size, at)
                one[some] += channel["offset"]
                at += 4 * size
        rate = 1000 / step if step else None
        for channel, one in zip(here, values, strict=True):
            name = channel["name"]
            channels[name] = Channel(name, channel["unit"], times, one, rate)
    in_order = {c["name"]: channels[c["name"]] for c in header["channels"]}
    return Series(in_order, header["length"])


def _points(header: dict[str, Any], data: memoryview) -> Points:
    import numpy as np

    count = header["count"]
    xyz = np.frombuffer(data, "<f4", 3 * count).reshape(-1, 3) + np.array(header["offset"])
    at = 12 * count
    intensity = np.frombuffer(data, np.uint8, count, at) if header["intensity"] else None
    at += count if header["intensity"] else 0
    color = np.frombuffer(data, np.uint8, 3 * count, at) if header["color"] else None
    return Points(xyz, intensity, color if color is None else color.reshape(-1, 3), header["total"])


def _drive(header: dict[str, Any], data: memoryview) -> Drive:
    import numpy as np

    def square(rows: list[float]) -> "np.ndarray":
        return np.array([*rows, 0, 0, 0, 1]).reshape(4, 4)

    def lens(said: dict[str, Any]) -> Lens:
        inner = np.array(said["matrix"]).reshape(3, 3)
        return Lens(said["kind"], inner, said["distortion"], square(said["pose"]))

    scans = []
    for scan in header["scans"]:
        points = read(bytes(data[scan["at"] : scan["at"] + scan["bytes"]]))
        assert isinstance(points, Points)
        pose = square(scan["pose"]) if "pose" in scan else None
        pictures = {
            name: bytes(data[at : at + size]) for name, (at, size) in scan["pictures"].items()
        }
        shots = scan.get("shots", {}).items()
        places = {name: square(shot["pose"]) for name, shot in shots if "pose" in shot}
        scans.append(DriveScan(points, pose, pictures, scan.get("ms"), places))
    cameras = {
        name: Camera(
            c["width"],
            c["height"],
            np.array(c["matrix"]).reshape(3, 4),
            lens(c["lens"]) if "lens" in c else None,
        )
        for name, c in header["cameras"].items()
    }
    return Drive(scans, header["fps"], cameras)


def _volume(header: dict[str, Any], data: memoryview) -> Volume:
    import numpy as np

    height, width, in_color = header["height"], header["width"], header["color"]
    shape = (len(header["at"]), height, width, *([3] if in_color else []))
    values = np.empty(shape, np.uint8 if in_color else np.float32)
    for n, (at, size) in enumerate(header["at"]):
        raw = np.frombuffer(zlib.decompress(data[at : at + size]), np.uint8)
        if in_color:  # each pixel is the difference to the one on its left
            planes = np.cumsum(raw.reshape(3, height, width), axis=-1, dtype=np.uint8)
            values[n] = np.moveaxis(planes, 0, -1)
        else:
            low, high = raw.reshape(2, height, width).astype(np.uint16)
            stored = np.cumsum(low | (high << 8), axis=1, dtype=np.uint16).view(np.int16)
            values[n] = stored * header["slope"] + header["intercept"]
    matrix = header["matrix"]
    return Volume(
        values,
        header.get("unit"),
        header["kind"],
        header["spacing"],
        np.array([*matrix, 0, 0, 0, 1]).reshape(4, 4) if matrix else None,
    )
