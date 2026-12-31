"""NIfTI files, version 1 and 2: their header, where their voxels lie, and writing them.

The world of a NIfTI file has x to the right of the patient, y to the front and z to the head
(RAS). Everywhere else in the product it is as in DICOM: to the left, to the back, to the head
(LPS), in millimeters. The matrices here lead to the latter.
"""

import contextlib
import gzip
import html
import itertools
import re
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import IO, Any

import numpy as np
from numpy.typing import NDArray

from openannotate_server.media.files import Unreadable

Matrix = NDArray[np.float64]

_ONE = np.dtype(
    [
        ("sizeof_hdr", "i4"),
        ("data_type", "S10"),
        ("db_name", "S18"),
        ("extents", "i4"),
        ("session_error", "i2"),
        ("regular", "S1"),
        ("dim_info", "u1"),
        ("dim", "i2", 8),
        ("intent_p", "f4", 3),
        ("intent_code", "i2"),
        ("datatype", "i2"),
        ("bitpix", "i2"),
        ("slice_start", "i2"),
        ("pixdim", "f4", 8),
        ("vox_offset", "f4"),
        ("scl_slope", "f4"),
        ("scl_inter", "f4"),
        ("slice_end", "i2"),
        ("slice_code", "u1"),
        ("xyzt_units", "u1"),
        ("cal_max", "f4"),
        ("cal_min", "f4"),
        ("slice_duration", "f4"),
        ("toffset", "f4"),
        ("glmax", "i4"),
        ("glmin", "i4"),
        ("descrip", "S80"),
        ("aux_file", "S24"),
        ("qform_code", "i2"),
        ("sform_code", "i2"),
        ("quatern", "f4", 3),
        ("qoffset", "f4", 3),
        ("srow", "f4", (3, 4)),
        ("intent_name", "S16"),
        ("magic", "S4"),
    ]
)
_TWO = np.dtype(
    [
        ("sizeof_hdr", "i4"),
        ("magic", "S8"),
        ("datatype", "i2"),
        ("bitpix", "i2"),
        ("dim", "i8", 8),
        ("intent_p", "f8", 3),
        ("pixdim", "f8", 8),
        ("vox_offset", "i8"),
        ("scl_slope", "f8"),
        ("scl_inter", "f8"),
        ("cal_max", "f8"),
        ("cal_min", "f8"),
        ("slice_duration", "f8"),
        ("toffset", "f8"),
        ("slice_start", "i8"),
        ("slice_end", "i8"),
        ("descrip", "S80"),
        ("aux_file", "S24"),
        ("qform_code", "i4"),
        ("sform_code", "i4"),
        ("quatern", "f8", 3),
        ("qoffset", "f8", 3),
        ("srow", "f8", (3, 4)),
        ("slice_code", "i4"),
        ("xyzt_units", "i4"),
        ("intent_code", "i4"),
        ("intent_name", "S16"),
        ("dim_info", "u1"),
        ("unused", "S15"),
    ]
)
_NUMBERS = {
    **{2: "u1", 4: "i2", 8: "i4", 16: "f4", 64: "f8", 256: "i1", 512: "u2", 768: "u4"},
    **{1024: "i8", 1280: "u8"},
}
_COLORS = {128: 3, 2304: 4}  # bytes for each voxel
_WRITTEN = {np.dtype("u1"): (2, 8), np.dtype("u2"): (512, 16), np.dtype("i2"): (4, 16)}
# Free text, where some programs write the name of the patient or when the scan was made.
_TEXTS = ("db_name", "descrip", "aux_file", "intent_name", "data_type")
_IN_MILLIMETERS = {1: 1000.0, 2: 1.0, 3: 0.001}
_MOST_BYTES = 16 * 1024**3
_TO_LPS = np.diag([-1.0, -1.0, 1.0, 1.0])


@dataclass(frozen=True)
class Header:
    """The header of a file."""

    fields: Any  # a numpy record in the byte order of the file
    raw: bytes

    @property
    def shape(self) -> tuple[int, int, int]:
        """How many voxels there are along each axis of the file."""
        dim = [int(n) for n in self.fields["dim"]]
        sizes = [max(n, 1) if i < dim[0] else 1 for i, n in enumerate(dim[1:4])]
        return sizes[0], sizes[1], sizes[2]

    @property
    def measurements(self) -> int:
        """How many values there are at each place, over time or for other reasons."""
        dim = [int(n) for n in self.fields["dim"]]
        return int(np.prod([max(n, 1) for n in dim[4 : dim[0] + 1]]))

    @property
    def offset(self) -> int:
        """Where the voxels begin."""
        return max(int(self.fields["vox_offset"]), len(self.raw))

    @property
    def is_color(self) -> bool:
        """Whether each voxel is a color and not a number."""
        return int(self.fields["datatype"]) in _COLORS

    @property
    def dtype(self) -> np.dtype[Any]:
        """How one voxel is stored.

        Raises:
            Unreadable: For complex numbers and the like.
        """
        kind = int(self.fields["datatype"])
        if kind in _COLORS:
            return np.dtype(("u1", (_COLORS[kind],)))
        if kind not in _NUMBERS:
            raise Unreadable("This file holds numbers that are no gray values. Convert it first")
        return np.dtype(_NUMBERS[kind]).newbyteorder(self.fields.dtype["dim"].base.byteorder)

    @property
    def scale(self) -> tuple[float, float]:
        """What to multiply a stored number with, and what to add then."""
        slope, inter = float(self.fields["scl_slope"]), float(self.fields["scl_inter"])
        if slope == 0 or not np.isfinite([slope, inter]).all():
            return 1.0, 0.0
        return slope, inter

    @property
    def knows_place(self) -> bool:
        """Whether the file says how the patient lies."""
        return bool(self.fields["sform_code"] > 0 or self.fields["qform_code"] > 0)

    @property
    def matrix(self) -> Matrix:
        """The 4 x 4 matrix from the middle of a voxel to the patient, in millimeters (LPS)."""
        f = self.fields
        spacing = np.abs(f["pixdim"][1:4].astype(np.float64))
        spacing[(spacing == 0) | ~np.isfinite(spacing)] = 1
        found = np.eye(4)
        if f["sform_code"] > 0:
            found[:3] = f["srow"]
        elif f["qform_code"] > 0:
            b, c, d = (float(v) for v in f["quatern"])
            found[:3, :3] = _turned(b, c, d) * spacing
            if f["pixdim"][0] < 0:
                found[:3, 2] *= -1
            found[:3, 3] = f["qoffset"]
        else:
            found[:3, :3] = np.diag(spacing)
        unit = _IN_MILLIMETERS.get(int(f["xyzt_units"]) & 7, 1.0)
        found[:3] *= unit
        if not np.isfinite(found).all() or abs(np.linalg.det(found[:3, :3])) < 1e-12:
            raise Unreadable("The directions in the header of this file are damaged")
        return _TO_LPS @ found


def _turned(b: float, c: float, d: float) -> Matrix:
    """Return the rotation of a unit quaternion of which three numbers are stored."""
    a = np.sqrt(max(1 - b * b - c * c - d * d, 0))
    return np.array(
        [
            [a * a + b * b - c * c - d * d, 2 * (b * c - a * d), 2 * (b * d + a * c)],
            [2 * (b * c + a * d), a * a + c * c - b * b - d * d, 2 * (c * d - a * b)],
            [2 * (b * d - a * c), 2 * (c * d + a * b), a * a + d * d - b * b - c * c],
        ]
    )


def is_nifti(start: bytes) -> bool:
    """Return whether these are the first bytes of a NIfTI file, packed with gzip or not."""
    if start[:2] == b"\x1f\x8b":
        try:
            start = zlib.decompressobj(31).decompress(start, 600)
        except zlib.error:
            return False
    return start[344:348] in (b"n+1\0", b"ni1\0") or start[4:8] in (b"n+2\0", b"ni2\0")


def open_file(path: Path) -> IO[bytes]:
    """Open a file for reading, unpacking it on the way when it is packed."""
    with path.open("rb") as file:
        is_packed = file.read(2) == b"\x1f\x8b"
    return gzip.open(path) if is_packed else path.open("rb")


def parse(raw: bytes) -> Header:
    """Read a header from the first bytes of a file.

    Raises:
        Unreadable: If they are none.
    """
    for order in "<>":
        for layout in (_ONE, _TWO):
            kind = layout.newbyteorder(order)
            if len(raw) >= kind.itemsize:
                fields = np.frombuffer(raw, kind, 1)[0]
                if fields["sizeof_hdr"] == kind.itemsize and 1 <= fields["dim"][0] <= 7:
                    if bytes(fields["magic"])[:2] == b"ni":
                        raise Unreadable(
                            "The voxels of this file are in another one that ends in .img. "
                            "Save both as one .nii file"
                        )
                    return Header(fields, raw[: kind.itemsize])
    raise Unreadable("This is not a readable NIfTI file")


def read(path: Path, folder: Path) -> tuple[Header, NDArray[Any]]:
    """Return the header and the voxels [i, j, k], or [i, j, k, color], in the order of the file.

    They are read from disk as they are needed, so that a large scan does not fill the memory.

    Raises:
        Unreadable: If the file is damaged, or holds something else than one scan.
    """
    try:
        with open_file(path) as file:
            header = parse(file.read(_TWO.itemsize))
            if header.measurements > 1:
                raise Unreadable(
                    f"This file holds {header.measurements:,} scans of the same place, such as "
                    "moments or contrasts. Save each as a file of its own, for example with "
                    "fslsplit or nibabel.four_to_three, and add those"
                )
            size = int(np.prod(header.shape)) * header.dtype.itemsize
            if min(header.shape) < 1 or size > _MOST_BYTES:
                raise Unreadable("This file says that it has more voxels than the server opens")
            if not isinstance(file, gzip.GzipFile):
                place, offset = path, header.offset
            else:
                place, offset = folder / "voxels.bin", 0
                file.seek(header.offset)
                left = size
                with place.open("wb") as unpacked:
                    while left and (chunk := file.read(min(left, 1 << 22))):
                        unpacked.write(chunk)
                        left -= len(chunk)
        if place.stat().st_size < offset + size:
            raise Unreadable("This file is cut off: the end of it is missing")
    except (OSError, EOFError, zlib.error) as exc:
        raise Unreadable("This is not a readable NIfTI file") from exc
    voxels = np.memmap(
        place, header.dtype.base, "r", offset, (*header.dtype.shape, *header.shape), "F"
    )
    return header, np.moveaxis(voxels, 0, -1) if header.is_color else voxels


# --- Who and when ------------------------------------------------------------------------


def label_map(file: IO[bytes]) -> tuple[Header, NDArray[np.uint16], dict[int, str]]:
    """Read a file whose voxels are the numbers of classes.

    Args:
        file: The content, packed or not.

    Returns:
        The header, the voxels [i, j, k], and the names of the numbers for programs that write them
        into the header, such as TotalSegmentator.

    Raises:
        Unreadable: If it holds something else, such as the scan itself.
    """
    start = file.read(2)
    file.seek(0)
    try:
        with gzip.open(file) if start == b"\x1f\x8b" else contextlib.nullcontext(file) as plain:
            header = parse(plain.read(_TWO.itemsize))
            if header.measurements > 1 or header.is_color:
                raise Unreadable("holds several values for each voxel, so it is no label map")
            width, height, depth = header.shape
            if width * height * depth * header.dtype.itemsize > _MOST_BYTES:
                raise Unreadable("says that it has more voxels than the server opens")
            plain.seek(0)
            names = _names_in(plain.read(header.offset)[len(header.raw) :])
            found = np.empty((depth, height, width), np.uint16)
            slope, inter = header.scale
            for k in range(depth):
                raw = plain.read(width * height * header.dtype.itemsize)
                numbers = np.frombuffer(raw, header.dtype).reshape(height, width)
                if (slope, inter) != (1, 0):
                    numbers = numbers * slope + inter
                with np.errstate(invalid="ignore"):
                    found[k] = numbers
                if not np.array_equal(found[k], numbers):
                    raise Unreadable("holds measured values and not the numbers of classes")
    except (OSError, EOFError, zlib.error, ValueError) as exc:
        raise Unreadable("is damaged") from exc
    return header, found.transpose(2, 1, 0), names


def _names_in(extension: bytes) -> dict[int, str]:
    """Return the names that a header gives to numbers, in the XML of Connectome Workbench."""
    text = extension.decode("utf-8", "ignore")
    found = re.findall(r"<Label\b[^>]*\bKey=\"(\d+)\"[^>]*>([^<]+)</Label>", text)
    return {int(number): html.unescape(name).strip() for number, name in found}


def says_more(start: bytes) -> bool:
    """Return whether a header has texts, or something after it, that may name somebody."""
    header = parse(start)
    if any(bytes(header.fields[t]) for t in _TEXTS if t in header.fields.dtype.names):
        return True
    return header.offset > len(header.raw) + 4


def without_texts(raw: Header) -> bytes:
    """Return a header without its free texts, and with nothing between it and the voxels."""
    fields = raw.fields.copy()
    for name in _TEXTS:
        if name in fields.dtype.names:
            fields[name] = b""
    fields["vox_offset"] = len(raw.raw) + 4
    return fields.tobytes() + bytes(4)


def clean(source: Path, target: Path) -> None:
    """Copy a file without the texts in its header. The voxels stay as they are.

    Raises:
        Unreadable: If it is not a NIfTI file.
    """
    try:
        with open_file(source) as file:
            is_packed = isinstance(file, gzip.GzipFile)
            header = parse(file.read(_TWO.itemsize))
            file.seek(header.offset)
            with target.open("wb") as plain:
                # The name of the file and the time stay out of it.
                into = gzip.GzipFile("", "wb", 4, plain, mtime=0) if is_packed else plain
                into.write(without_texts(header))
                while chunk := file.read(1 << 22):
                    into.write(chunk)
                if is_packed:
                    into.close()
    except (OSError, EOFError, zlib.error) as exc:
        raise Unreadable("This is not a readable NIfTI file") from exc


# --- Writing -----------------------------------------------------------------------------


def new_header(shape: tuple[int, int, int], matrix: Matrix | None) -> bytes:
    """Return a header for voxels that came from another kind of file.

    Args:
        shape: How many there are along each axis.
        matrix: 4 x 4, from a voxel to the patient in millimeters (LPS), if that is known.
    """
    fields = np.zeros(1, _ONE.newbyteorder("<"))[0]
    fields["sizeof_hdr"], fields["regular"], fields["magic"] = 348, b"r", b"n+1"
    fields["dim"], fields["xyzt_units"] = [3, *shape, 1, 1, 1, 1], 2
    fields["pixdim"], fields["vox_offset"] = 1, 352
    if matrix is not None:
        ras = _TO_LPS @ matrix
        spacing = np.linalg.norm(ras[:3, :3], axis=0)
        fields["pixdim"][1:4], fields["srow"], fields["sform_code"] = spacing, ras[:3], 1
        turn = ras[:3, :3] / spacing
        if np.allclose(turn.T @ turn, np.eye(3), atol=1e-4):  # not for slices that are sheared
            fields["qform_code"], fields["qoffset"] = 1, ras[:3, 3]
            if np.linalg.det(turn) < 0:
                fields["pixdim"][0] = -1
                turn = turn * (1, 1, -1)
            fields["quatern"] = _quaternion(turn)
    return fields.tobytes()


def _quaternion(turn: Matrix) -> tuple[float, float, float]:
    """Return b, c and d of a rotation, for an a that is not negative."""
    r = turn
    squares = np.array(
        [
            1 + r[0, 0] + r[1, 1] + r[2, 2],
            1 + r[0, 0] - r[1, 1] - r[2, 2],
            1 - r[0, 0] + r[1, 1] - r[2, 2],
            1 - r[0, 0] - r[1, 1] + r[2, 2],
        ]
    )
    largest = int(squares.argmax())
    s = 2 * np.sqrt(squares[largest])
    x, y, z = r[2, 1] - r[1, 2], r[0, 2] - r[2, 0], r[1, 0] - r[0, 1]
    xy, xz, yz = r[0, 1] + r[1, 0], r[0, 2] + r[2, 0], r[1, 2] + r[2, 1]
    a, b, c, d = (
        (s / 4, x / s, y / s, z / s),
        (x / s, s / 4, xy / s, xz / s),
        (y / s, xy / s, s / 4, yz / s),
        (z / s, xz / s, yz / s, s / 4),
    )[largest]
    sign = -1.0 if a < 0 else 1.0
    return float(b * sign), float(c * sign), float(d * sign)


def packed(header: bytes, voxels: NDArray[Any], scale: tuple[float, float] = (1.0, 0.0)) -> bytes:
    """Return a .nii.gz of whole numbers [i, j, k] that lies where another file does.

    Args:
        header: The header of that file, or one of new_header.
        voxels: As uint8, uint16 or int16.
        scale: What to multiply them with, and what to add then, to get their values.
    """
    old = parse(header)
    fields = old.fields.copy()
    order = fields.dtype["dim"].base.byteorder
    for name in _TEXTS:
        if name in fields.dtype.names:
            fields[name] = b""
    fields["datatype"], fields["bitpix"] = _WRITTEN[voxels.dtype.newbyteorder("=")]
    fields["dim"] = [3, *voxels.shape, 1, 1, 1, 1]
    fields["scl_slope"], fields["scl_inter"] = scale
    fields["cal_min"], fields["cal_max"] = 0, 0
    fields["intent_code"], fields["intent_p"] = 0, 0
    fields["vox_offset"] = len(old.raw) + 4
    data = voxels.astype(voxels.dtype.newbyteorder(order)).tobytes(order="F")
    return gzip.compress(fields.tobytes() + bytes(4) + data, 4, mtime=0)


# --- How it is shown ---------------------------------------------------------------------

# For slices across each axis of the patient (left, back, head): where the columns, the rows and
# the slices lead, as the axis and its sign. The third follows from the first two as in DICOM.
_SHOWN = {
    2: ((0, 1), (1, 1), (2, 1)),  # axial: to the left, to the back, to the head
    1: ((0, 1), (2, -1), (1, 1)),  # coronal: to the left, to the feet, to the back
    0: ((1, 1), (2, -1), (0, -1)),  # sagittal: to the back, to the feet, to the right
}
_THICK = 1.5  # slices this much thicker than their pixels are looked at as they were taken


def as_shown(matrix: Matrix, shape: tuple[int, int, int]) -> tuple[list[int], list[bool]]:
    """Return which axis of a file runs along the columns, the rows and the slices.

    And for each of them, whether it is shown backwards. Slices are those that were taken, where
    they are thicker than their pixels, and axial otherwise. They look as in DICOM.
    """
    spacing = np.linalg.norm(matrix[:3, :3], axis=0)
    turn = np.abs(matrix[:3, :3] / spacing)
    # Which axis of the patient each axis of the file is closest to.
    ways = itertools.permutations(range(3))
    along = max(ways, key=lambda way: sum(turn[axis, i] for i, axis in enumerate(way)))
    thickest = int(spacing.argmax())
    others = max(s for i, s in enumerate(spacing) if i != thickest)
    if 1 in shape:
        across = shape.index(1) if shape[2] != 1 else 2
    elif spacing[thickest] > _THICK * others:
        across = thickest
    else:
        across = along.index(2)
    wanted = _SHOWN[along[across]]
    order = [along.index(axis) for axis, _ in wanted]
    flipped = [bool(matrix[axis, along.index(axis)] * sign < 0) for axis, sign in wanted]
    return order, flipped
