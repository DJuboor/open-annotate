"""Point clouds: reads PCD, PLY, LAS, LAZ and KITTI files, and writes the copy for the editor.

The layout of the copy is described in the docstring of openannotate_server.media.
"""

import json
import struct
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from itertools import islice
from pathlib import Path
from typing import Any, BinaryIO

import laspy
import numpy as np
from PIL import Image

from openannotate_server.media.files import Measured, Unreadable, unreadable
from openannotate_server.media.images import THUMB_SIDE, save_thumbnail

_MOST_POINTS = 3_000_000  # about 48 MB, which graphics cards of laptops draw smoothly
# Above this, float32 is less precise than a millimetre, so positions are stored with an offset.
_FAR = 10_000
_LINES_AT_ONCE = 5000
_BACKGROUND = (17, 24, 39)

_PCD_TYPES = {"F": "f", "I": "i", "U": "u"}
_PLY_TYPES = {
    **{"char": "i1", "uchar": "u1", "short": "i2", "ushort": "u2", "int": "i4", "uint": "u4"},
    **{"float": "f4", "double": "f8", "int8": "i1", "uint8": "u1", "int16": "i2", "uint16": "u2"},
    **{"int32": "i4", "uint32": "u4", "float32": "f4", "float64": "f8"},
}
_INTENSITY = ("intensity", "i", "reflectivity", "reflectance", "scalar_intensity")

Columns = Mapping[str, np.ndarray]


@dataclass
class Cloud:
    """The points that are kept of a file."""

    total: int  # in the file
    positions: np.ndarray  # count x 3 float64
    intensity: np.ndarray | None  # count x uint8
    color: np.ndarray | None  # count x 3 uint8


def _chosen(total: int) -> np.ndarray:
    """Return which points to keep: one at random from each stretch of the file.

    Taking every second point instead would drop half of the beams of some scanners.
    """
    if total == 0:
        raise Unreadable("This point cloud has no points")
    if total <= _MOST_POINTS:
        return np.arange(total)
    places = np.arange(_MOST_POINTS) + np.random.default_rng(0).random(_MOST_POINTS)
    return np.minimum((places * (total / _MOST_POINTS)).astype(np.int64), total - 1)


def _to_bytes(values: np.ndarray, low: float, high: float) -> np.ndarray:
    """Return values between low and high as 0 to 255."""
    scaled = (values.astype(np.float32) - low) * (255 / max(high - low, 1e-9))
    return np.clip(np.nan_to_num(scaled), 0, 255).astype(np.uint8)


def _color_of(columns: Columns) -> np.ndarray | None:
    for names in (("red", "green", "blue"), ("r", "g", "b")):
        if all(name in columns for name in names):
            color = np.stack([columns[name] for name in names], axis=1)
            if color.dtype == np.uint8:
                return color
            most = float(color.max(initial=0))
            # Fractions, bytes in a wider type, or 16 bits, which is what LAS prescribes.
            return _to_bytes(color, 0, 1 if most <= 1 else 255 if most <= 255 else 65535)
    packed = columns.get("rgb", columns.get("rgba"))
    if packed is None or packed.dtype.itemsize != 4:
        return None
    # PCL keeps the bytes blue, green, red in one number, which files often call a float.
    return packed.copy().view(np.uint8).reshape(-1, 4)[:, 2::-1]


def _cloud(columns: Columns, total: int) -> Cloud:
    """Build a cloud from the kept values of each column."""
    if not all(axis in columns for axis in "xyz"):
        raise Unreadable("This point cloud has no x, y and z")
    positions = np.stack([columns[axis] for axis in "xyz"], axis=1).astype(np.float64)
    real = np.isfinite(positions).all(axis=1)  # scanners write NaN where nothing came back
    intensity = next((columns[name] for name in _INTENSITY if name in columns), None)
    if intensity is not None:
        intensity = intensity[real]
        known = intensity[np.isfinite(intensity)]
        low, high = np.percentile(known, (1, 99)) if known.size else (0, 0)
        intensity = _to_bytes(intensity, low, high) if high > low else None
    color = _color_of(columns)
    return Cloud(total, positions[real], intensity, None if color is None else color[real])


# --- Readers -----------------------------------------------------------------------------


def _header(file: BinaryIO, last: bytes) -> list[list[str]]:
    """Read the words of each header line, up to the line that begins with last."""
    lines = []
    for line in islice(file, 1000):
        lines.append(line.decode("latin-1").split())
        if line.startswith(last):
            return lines
    raise ValueError("the header does not end")


def _from_records(path: Path, start: int, dtype: np.dtype, total: int) -> Cloud:
    """Read points that lie one after the other as binary records."""
    records = np.memmap(path, dtype, "r", offset=start, shape=(total,))
    kept = records[_chosen(total)]
    native = {name: kept[name].astype(kept[name].dtype.newbyteorder("=")) for name in dtype.names}
    return _cloud(native, total)


def _from_lines(file: BinaryIO, dtype: np.dtype, total: int) -> Cloud:
    """Read points that are written as text, one in each line."""
    chosen = _chosen(total)
    parts = []
    names = dtype.names or ()
    widths = [int(np.prod(dtype[name].shape, dtype=int)) for name in names]
    # In pieces, because other threads wait while numpy parses text.
    for start in range(0, total, _LINES_AT_ONCE):
        lines = min(_LINES_AT_ONCE, total - start)
        values = np.fromstring(b"".join(islice(file, lines)).decode("ascii"), sep=" ")
        first, last = np.searchsorted(chosen, (start, start + lines))
        parts.append(values.reshape(lines, sum(widths))[chosen[first:last] - start])
    table = np.concatenate(parts)
    places = np.cumsum([0, *widths[:-1]])
    columns = {
        name: table[:, place].astype(dtype[name].base)
        for name, place in zip(names, places, strict=True)
    }
    return _cloud(columns, total)


def _unpack_lzf(data: bytes, size: int) -> bytes:
    """Decompress LZF, the compression inside PCD files."""
    result = bytearray()
    place = 0
    while place < len(data):
        control = data[place]
        place += 1
        if control < 32:  # the next bytes as they are
            result += data[place : place + control + 1]
            place += control + 1
            continue
        length = control >> 5  # repeat bytes that came before
        if length == 7:
            length += data[place]
            place += 1
        back = ((control & 31) << 8 | data[place]) + 1
        place += 1
        length += 2
        start = len(result) - back
        if start < 0:
            raise ValueError("damaged compression")
        if back >= length:
            result += result[start : start + length]
        else:
            result += (result[start:] * (length // back + 1))[:length]
    if len(result) != size:
        raise ValueError("damaged compression")
    return bytes(result)


def _read_pcd(path: Path) -> Cloud:
    with path.open("rb") as file:
        lines = {words[0].upper(): words[1:] for words in _header(file, b"DATA") if words}
        names = [n.lower() if n != "_" else f"_{i}" for i, n in enumerate(lines["FIELDS"])]
        counts = [int(count) for count in lines.get("COUNT", ["1"] * len(names))]
        kinds = zip(lines["TYPE"], lines["SIZE"], strict=True)
        types = [f"<{_PCD_TYPES[kind]}{size}" for kind, size in kinds]
        fields = [
            (name, kind) if count == 1 else (name, kind, (count,))
            for name, kind, count in zip(names, types, counts, strict=True)
        ]
        dtype = np.dtype(fields)
        total = int(lines["POINTS"][0]) if "POINTS" in lines else int(lines["WIDTH"][0])
        encoding = lines["DATA"][0].lower()
        if encoding == "ascii":
            return _from_lines(file, dtype, total)
        if encoding == "binary":
            return _from_records(path, file.tell(), dtype, total)
        if encoding != "binary_compressed":
            raise ValueError(f"unknown encoding {encoding}")
        packed, size = struct.unpack("<II", file.read(8))
        if size != dtype.itemsize * total:
            raise ValueError("the header does not fit the data")
        data = _unpack_lzf(file.read(packed), size)
    # Compressed files hold all values of the first field, then all of the second, and so on.
    chosen, columns, place = _chosen(total), {}, 0
    for name in names:
        kind = dtype[name]
        values = np.frombuffer(data, kind.base, total * kind.itemsize // kind.base.itemsize, place)
        columns[name] = values.reshape(total, -1)[chosen, 0]
        place += total * kind.itemsize
    return _cloud(columns, total)


def _read_ply(path: Path) -> Cloud:
    with path.open("rb") as file:
        encoding, start = "", 0
        elements: list[tuple[str, int, list[tuple[str, str]]]] = []
        for words in _header(file, b"end_header"):
            if words[:1] == ["format"]:
                encoding = words[1]
            elif words[:1] == ["element"]:
                elements.append((words[1], int(words[2]), []))
            elif words[:1] == ["property"]:
                kind = "list" if words[1] == "list" else _PLY_TYPES[words[1]]
                elements[-1][2].append((words[-1].lower(), kind))
        order = ">" if encoding == "binary_big_endian" else "<"
        for name, count, properties in elements:
            if any(kind == "list" for _, kind in properties):
                raise Unreadable("This PLY file lists other things before its points")
            dtype = np.dtype([(field, order + kind) for field, kind in properties])
            if name == "vertex":
                break
            if encoding == "ascii":
                next(islice(file, count - 1, count), None)
            start += count * dtype.itemsize
        else:
            raise Unreadable("This PLY file has no points")
        if encoding == "ascii":
            return _from_lines(file, dtype, count)
        return _from_records(path, file.tell() + start, dtype, count)


def _check_las_header(path: Path) -> None:
    """Refuse counts that cannot fit in the file: laspy would read past its end for hours."""
    size = path.stat().st_size
    with path.open("rb") as file:
        header = file.read(375).ljust(375, b"\0")
    header_size, points_at, records = struct.unpack_from("<HII", header, 94)
    fits = header_size + 54 * records <= points_at <= size
    if header[25] >= 4:  # the minor version; 1.4 can have more records after the points
        after_points, more_records = struct.unpack_from("<QI", header, 235)
        fits = fits and (more_records == 0 or after_points + 60 * more_records <= size)
    if not fits:
        raise ValueError("the header does not fit the file")


def _read_las(path: Path) -> Cloud:
    _check_las_header(path)
    with laspy.open(path) as reader:
        total = reader.header.point_count
        chosen, start = _chosen(total), 0
        names = ["x", "y", "z", "intensity"]
        if "red" in reader.header.point_format.dimension_names:
            names += ["red", "green", "blue"]
        parts = []
        for points in reader.chunk_iterator(500_000):
            first, last = np.searchsorted(chosen, (start, start + len(points)))
            some = points[chosen[first:last] - start]
            parts.append([np.asarray(some[name]) for name in names])
            start += len(points)
    if start < total:
        raise ValueError("points are missing")
    columns = {
        name: np.concatenate(values)
        for name, values in zip(names, zip(*parts, strict=True), strict=True)
    }
    if "red" in columns and not any(columns[name].any() for name in names[4:]):
        names, columns = names[:4], {name: columns[name] for name in names[:4]}
    return _cloud(columns, total)


def _read_kitti(path: Path, *, columns: int) -> Cloud:
    """Read 32-bit floats: x, y, z and intensity, then the laser in nuScenes, and time in Boreas.

    Files of nuScenes end in .pcd.bin. The size decides when it only fits the other layout.
    """
    size = path.stat().st_size
    if size % (columns * 4) and columns in (4, 5):
        columns = 9 - columns
    if size % (columns * 4):
        raise ValueError("not whole points")
    names = ["x", "y", "z", "intensity", *(f"more{n}" for n in range(columns - 4))]
    fields = [(name, "<f4") for name in names[:columns]]
    cloud = _from_records(path, 0, np.dtype(fields), size // (columns * 4))
    near = (np.abs(cloud.positions) < 1e6).all(axis=1).sum()
    if near < 0.99 * min(cloud.total, _MOST_POINTS):  # other binary files read as wild numbers
        raise ValueError("not positions")
    return cloud


def read_pointcloud(path: Path, columns: int | None = None) -> Cloud:
    """Read a point cloud of any supported format, recognized by its content.

    Args:
        path: The file.
        columns: How many numbers there are for each point, in files that do not say so. Without
            it there are four, as in KITTI, or five when the name ends as in nuScenes.
    """
    with path.open("rb") as file:
        start = file.read(256)
    if start.startswith(b"LASF"):
        return _read_las(path)
    if start.startswith(b"ply"):
        return _read_ply(path)
    if b"VERSION" in start or b"FIELDS" in start or start.startswith(b"# .PCD"):
        return _read_pcd(path)
    return _read_kitti(path, columns=columns or (5 if path.name.endswith(".pcd.bin") else 4))


# --- Writing -----------------------------------------------------------------------------


def pieces_of(cloud: Cloud, seen: np.ndarray | None = None) -> Iterator[bytes]:
    """Return the copy for the editor, piece by piece.

    Args:
        cloud: The points.
        seen: For the scans of a drive added up, which scan each point is from, and the first and
            the last that see its place, as count x 3 uint16.
    """
    low, high = cloud.positions.min(axis=0), cloud.positions.max(axis=0)
    far = max(np.abs(low).max(), np.abs(high).max()) > _FAR
    offset = np.round((low + high) / 2) if far else np.zeros(3)
    header: dict[str, Any] = {
        "version": 1,
        "count": len(cloud.positions),
        "total": cloud.total,
        "offset": offset.tolist(),
        "min": (low - offset).tolist(),
        "max": (high - offset).tolist(),
        "intensity": cloud.intensity is not None,
        "color": cloud.color is not None,
    }
    if seen is not None:
        header["scans"] = True
    text = json.dumps(header).encode()
    text += b" " * (-len(text) % 4)
    yield b"OAPC" + struct.pack("<I", len(text)) + text
    yield (cloud.positions - offset).astype("<f4").tobytes()
    if seen is not None:
        yield seen.astype("<u2").tobytes()
    if cloud.intensity is not None:
        yield cloud.intensity.tobytes()
    if cloud.color is not None:
        yield cloud.color.tobytes()


def cloud_of(copy: bytes) -> Cloud:
    """Return what a copy holds, with positions as in the original file."""
    (length,) = struct.unpack("<I", copy[4:8])
    header, at = json.loads(copy[8 : 8 + length]), 8 + length
    count = header["count"]
    positions = np.frombuffer(copy, "<f4", 3 * count, at).reshape(-1, 3).astype(np.float64)
    at += 12 * count
    intensity = np.frombuffer(copy, np.uint8, count, at) if header["intensity"] else None
    at += count if header["intensity"] else 0
    color = np.frombuffer(copy, np.uint8, 3 * count, at) if header["color"] else None
    return Cloud(
        header["total"],
        positions + header["offset"],
        intensity,
        None if color is None else color.reshape(-1, 3),
    )


def positions_of(copy: bytes) -> np.ndarray:
    """Return the points in a copy as float32 [count, 3], relative to its offset."""
    (length,) = struct.unpack("<I", copy[4:8])
    count = json.loads(copy[8 : 8 + length])["count"]
    return np.frombuffer(copy, "<f4", 3 * count, 8 + length).reshape(-1, 3)


def draw_cloud(cloud: Cloud) -> Image.Image:
    """Draw a cloud as from a drone behind its middle, x ahead, y to the left and z up.

    From straight above, all scans of a drive look like the same rings. Points have their own
    color, or one from blue for the lowest to orange for the highest.
    """
    width, height = THUMB_SIDE, THUMB_SIDE * 3 // 4
    x, y, z = (cloud.positions - np.median(cloud.positions, axis=0)).T
    away = np.hypot(x, y)
    # What is near fills the picture. A few stray points far away must not shrink it to a dot.
    reach = max(float(np.percentile(away, 70)), 1e-6)
    sin, cos = np.sin(np.radians(32)), np.cos(np.radians(32))
    behind, above = x + 1.5 * reach * cos, z - np.percentile(z, 5) - 1.5 * reach * sin
    ahead, up = behind * cos - above * sin, behind * sin + above * cos
    seen = np.flatnonzero(ahead > reach / 20)
    zoom = 0.95 * width / ahead[seen]
    column, row = width / 2 - y[seen] * zoom, height / 2 - up[seen] * zoom
    inside = (column >= 0) & (column < width - 1) & (row >= 0) & (row < height - 1)
    seen, column, row = seen[inside], column[inside].astype(int), row[inside].astype(int)
    order = np.argsort(-ahead[seen], kind="stable")  # the nearest point is drawn last
    seen, column, row = seen[order], column[order], row[order]
    if cloud.color is not None:
        colors = cloud.color[seen].astype(np.float64)
    else:
        lift = _to_bytes(z[seen], *np.percentile(z[away < 1.5 * reach], (2, 97))) / 255
        ramp = np.array([(70, 96, 210), (40, 160, 190), (90, 210, 130), (250, 220, 70)])
        ramp = np.vstack([ramp, (255, 140, 70)])
        colors = np.stack(
            [np.interp(lift, np.linspace(0, 1, len(ramp)), ramp[:, i]) for i in range(3)], axis=1
        )
    canvas = np.full((height, width, 3), _BACKGROUND, np.uint8)
    near = slice(len(order) * 2 // 5, None)  # these are larger dots, as they are closer
    for down, right in ((0, 1), (1, 0), (1, 1)):
        canvas[row[near] + down, column[near] + right] = colors[near]
    canvas[row, column] = colors
    return Image.fromarray(canvas)


def measure_pointcloud(path: Path, media_type: str, folder: Path) -> Measured:
    """Write the copy of a point cloud for the editor, and draw its thumbnail.

    Raises:
        Unreadable: If the file is in no format this reads, is damaged, or has no points.
    """
    try:
        cloud = read_pointcloud(path)
    except (Unreadable, MemoryError):
        raise
    except Exception as exc:
        raise unreadable(media_type) from exc
    if not len(cloud.positions):
        raise Unreadable("This point cloud has no points")
    view = folder / "view.bin"
    with view.open("wb") as file:
        file.writelines(pieces_of(cloud))
    files = {"view_key": view, "thumb_key": save_thumbnail(draw_cloud(cloud), folder)}
    return Measured({"signals": {"points": cloud.total}}, files)
