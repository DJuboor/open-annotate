"""Where the slices of a medical image came from, so that masks go back to the same voxels.

People label slices as they are shown. A file may keep its voxels in another order, and DICOM
calls every slice by an id. An Origin remembers both. It is stored next to the copy of an item
(origin_key) and read when labels are exported or imported.

Matrices lead from the middle of a pixel (column, row, slice) to the patient in millimeters, with x
to the left, y to the back and z to the head, as in DICOM. A label at x, y on slice s is therefore
at matrix * (x - 0.5, y - 0.5, s): the first pixel of a label reaches from 0 to 1.
"""

import base64
from collections.abc import Callable, Iterable, Sequence
from dataclasses import dataclass

import numpy as np
import obstore
from numpy.typing import NDArray
from pydantic import BaseModel

from openannotate_server.storage import own

Matrix = NDArray[np.float64]


class NiftiOrigin(BaseModel):
    """How the voxels of a NIfTI file became slices."""

    header: str  # in base64, for masks that are written with the same one
    shape: tuple[int, int, int]
    order: tuple[int, int, int]  # which axis of the file is columns, rows and slices
    flipped: tuple[bool, bool, bool]  # and whether that one runs backwards

    @property
    def header_bytes(self) -> bytes:
        """The header of the file."""
        return base64.b64decode(self.header)


class DicomOrigin(BaseModel):
    """What DICOM calls the slices, and where each of them lies."""

    study: str
    series: str
    frame_of_reference: str | None = None
    patient: str | None = None  # a code, never the number that the hospital gave
    files: list[tuple[str, str]]  # the class and the UID of each file
    slices: list[tuple[int, int | None]]  # the file of each slice, and its frame from 1 on
    orientation: list[float] | None = None
    positions: list[list[float]] = []
    day: int | None = None  # says only how many days lie between scans, see media/dicom.py


class Origin(BaseModel):
    """Where the slices of an item came from."""

    width: int
    height: int
    slices: int
    matrix: list[float] | None = None  # the first three rows
    spacing: list[float] | None = None  # in millimeters, between columns, rows and slices
    nifti: NiftiOrigin | None = None
    dicom: DicomOrigin | None = None

    @classmethod
    def of_nifti(
        cls,
        header: bytes,
        shape: tuple[int, int, int],
        matrix: Matrix,
        order: list[int],
        flipped: list[bool],
    ) -> "Origin":
        """Return the origin of a NIfTI file.

        Args:
            header: The header of the file.
            shape: How many voxels it has along each of its axes.
            matrix: 4 x 4, from its voxels to the patient.
            order: Which of its axes runs along the columns, the rows and the slices.
            flipped: Whether each of those is shown backwards.
        """
        shown = matrix[:, [*order, 3]].copy()
        for n, axis in enumerate(order):
            if flipped[n]:
                shown[:3, 3] += shown[:3, n] * (shape[axis] - 1)
                shown[:3, n] *= -1
        width, height, slices = (shape[axis] for axis in order)
        return cls(
            width=width,
            height=height,
            slices=slices,
            matrix=shown[:3].ravel().tolist(),
            spacing=np.linalg.norm(shown[:3, :3], axis=0).tolist(),
            nifti=NiftiOrigin(
                header=base64.b64encode(header).decode(),
                shape=shape,
                order=(order[0], order[1], order[2]),
                flipped=(flipped[0], flipped[1], flipped[2]),
            ),
        )

    @property
    def to_patient(self) -> Matrix:
        """The 4 x 4 matrix from (column, row, slice) to the patient. Only with a matrix."""
        found = np.eye(4)
        found[:3] = np.reshape(self.matrix, (3, 4))
        return found

    def lead_to(self, other: "Origin", shift: Sequence[float] = (0, 0, 0)) -> Matrix:
        """Return the 4 x 4 matrix from (column, row, slice) here to those of another scan.

        Args:
            other: The other scan.
            shift: How many millimeters further the same place is in the other one, where the
                files do not agree on it. A scan without a matrix counts from its first pixel.
        """
        here = self._grid.copy()
        here[:3, 3] += shift
        return np.linalg.solve(other._grid, here)

    @property
    def _grid(self) -> Matrix:
        if self.matrix:
            return self.to_patient
        across, down, *step = self.spacing or [1.0, 1.0]
        return np.diag([across, down, *(step or [1.0]), 1.0])

    def as_slices(self, voxels: NDArray) -> NDArray:
        """Return voxels in the order of the file as [slice, row, column], without copying them."""
        if self.nifti is None:
            return np.transpose(voxels, (2, 1, 0))
        column, row, slice_ = self.nifti.order
        rest = range(3, voxels.ndim)
        turned = np.transpose(voxels, (slice_, row, column, *rest))
        return turned[_backwards(self.nifti.flipped)]

    def as_in_file(self, slices: NDArray) -> NDArray:
        """Return [slice, row, column] in the order of the file, without copying them."""
        if self.nifti is None:
            return np.transpose(slices, (2, 1, 0))
        turned = slices[_backwards(self.nifti.flipped)]
        # The axes are now slice, row and column. Where does each axis of the file lie?
        place = {axis: 2 - n for n, axis in enumerate(self.nifti.order)}
        return np.transpose(turned, (place[0], place[1], place[2]))


def _backwards(flipped: tuple[bool, bool, bool]) -> tuple[slice, ...]:
    column, row, slice_ = flipped
    return tuple(slice(None, None, -1 if f else 1) for f in (slice_, row, column))


# --- Masks from files --------------------------------------------------------------------


@dataclass(frozen=True)
class Part:
    """Voxels that belong to something, as they lie in a file."""

    voxels: NDArray[np.bool_]  # [i, j, k]
    matrix: Matrix | None  # 4 x 4, from there to the patient
    # Of DICOM: the file that these are drawn on, and its frame from 1 on.
    instance: tuple[str, int | None] | None = None


@dataclass(frozen=True)
class Region:
    """A label of a medical image whose place in the slices is only known next to the item."""

    parts: Callable[[], Iterable[Part]]


class Placer:
    """Finds the pixels of slices that belong to regions of files.

    has_moved says that voxels were not those of the item, so that the nearest ones were taken, and
    has_guessed that a file does not say where its voxels are, so that they were taken in order.
    """

    def __init__(self, origin: Origin) -> None:
        self._origin = origin
        self.has_moved = self.has_guessed = False
        self._slices: dict[tuple[str, int | None], int] = {}
        if dicom := origin.dicom:
            for n, (file, frame) in enumerate(dicom.slices):
                self._slices[dicom.files[file][1], frame] = n

    def place(self, region: Region) -> dict[int, NDArray[np.bool_]]:
        """Return the pixels of a region [row, column] for each slice that has some."""
        found: dict[int, NDArray[np.bool_]] = {}
        for part in region.parts():
            for n, area in self._placed(part):
                found[n] = found[n] | area if n in found else area
        return found

    def _placed(self, part: Part) -> Iterable[tuple[int, NDArray[np.bool_]]]:
        o = self._origin
        if part.instance is not None:
            n = self._slices.get(part.instance, self._slices.get((part.instance[0], None)))
            if n is not None and part.voxels.shape == (o.width, o.height, 1):
                return [(n, part.voxels[:, :, 0].T)] if part.voxels.any() else []
        if part.matrix is None or o.matrix is None:
            return self._in_order(part.voxels)
        lead = np.linalg.solve(o.to_patient, part.matrix)
        exact = _whole(lead, part.voxels.shape)
        if exact is not None:
            order, signs, offset = exact
            turned = np.transpose(part.voxels, (order[2], order[1], order[0]))
            turned = turned[tuple(slice(None, None, signs[n]) for n in (2, 1, 0))]
            if offset == (0, 0, 0) and turned.shape == (o.slices, o.height, o.width):
                return self._pasted(turned, offset)
        if part.voxels.shape == self._shape:
            # Programs often write a mask without the header of the scan that they were given.
            return self._in_order(part.voxels)
        return self._near(part) if exact is None else self._pasted(turned, offset)

    @property
    def _shape(self) -> tuple[int, ...]:
        """How many voxels the file of the item has along each axis."""
        o = self._origin
        return o.nifti.shape if o.nifti else (o.width, o.height, o.slices)

    def _pasted(
        self, voxels: NDArray[np.bool_], offset: tuple[int, int, int]
    ) -> Iterable[tuple[int, NDArray[np.bool_]]]:
        """Yield slices of voxels [slice, row, column] whose first one is at this pixel."""
        o = self._origin
        x, y, first = offset
        for k in range(max(-first, 0), min(voxels.shape[0], o.slices - first)):
            area = voxels[k]
            if not area.any():
                continue
            if (x, y) != (0, 0) or area.shape != (o.height, o.width):
                whole = np.zeros((o.height, o.width), np.bool_)
                rows, columns = (
                    _shared(y, area.shape[0], o.height),
                    _shared(x, area.shape[1], o.width),
                )
                whole[rows[0], columns[0]] = area[rows[1], columns[1]]
                area = whole
                if not area.any():
                    continue
            yield k + first, area

    def _in_order(self, voxels: NDArray[np.bool_]) -> Iterable[tuple[int, NDArray[np.bool_]]]:
        """Take voxels in the order of the file of the item.

        Raises:
            ValueError: If there are more or fewer of them.
        """
        if voxels.shape != self._shape:
            theirs, ours = (" x ".join(map(str, s)) for s in (voxels.shape, self._shape))
            raise ValueError(
                f"the file does not say where its {theirs} voxels are, and the scan has {ours}"
            )
        self.has_guessed = True
        return self._pasted(self._origin.as_slices(voxels), (0, 0, 0))

    def _near(self, part: Part) -> Iterable[tuple[int, NDArray[np.bool_]]]:
        """Yield what is nearest to each pixel, for files with voxels of another size or angle."""
        o = self._origin
        used = np.argwhere(part.voxels)
        if not used.size:
            return
        assert part.matrix is not None
        low, high = used.min(0) - 0.5, used.max(0) + 0.5
        ends = np.array(
            [[x, y, z, 1] for x in (low[0], high[0]) for y in (low[1], high[1])
             for z in (low[2], high[2])]
        )  # fmt: skip
        there = np.linalg.solve(o.to_patient, part.matrix @ ends.T)[:3]
        back = np.linalg.solve(part.matrix, o.to_patient)
        first = np.maximum(np.floor(there.min(1)), 0).astype(int)
        last = np.minimum(np.ceil(there.max(1)), [o.width - 1, o.height - 1, o.slices - 1])
        columns, rows = np.arange(first[0], last[0] + 1), np.arange(first[1], last[1] + 1)
        if not (columns.size and rows.size):
            return
        flat = back[:3, 0, None, None] * columns + back[:3, 1, None, None] * rows[:, None]
        self.has_moved = True
        size = np.array(part.voxels.shape)[:, None, None]
        for n in range(first[2], int(last[2]) + 1):
            at = np.floor(flat + (back[:3, 2] * n + back[:3, 3])[:, None, None] + 0.5).astype(int)
            is_in = ((at >= 0) & (at < size)).all(0)
            hits = np.zeros(is_in.shape, np.bool_)
            hits[is_in] = part.voxels[tuple(a[is_in] for a in at)]
            if hits.any():
                whole = np.zeros((o.height, o.width), np.bool_)
                whole[np.ix_(rows.astype(int), columns.astype(int))] = hits
                yield n, whole


def _shared(offset: int, size: int, whole: int) -> tuple[slice, slice]:
    """Return which of some pixels there are in both of two pictures, for each of them."""
    start, end = max(offset, 0), min(offset + size, whole)
    end = max(end, start)
    return slice(start, end), slice(start - offset, end - offset)


def _whole(
    lead: Matrix, shape: tuple[int, ...]
) -> tuple[list[int], list[int], tuple[int, int, int]] | None:
    """Return how voxels turn into pixels of slices when each of them is exactly one, or None.

    Args:
        lead: The 4 x 4 matrix from a voxel to column, row and slice.
        shape: How many voxels there are along each axis.

    Returns:
        Which axis runs along the columns, the rows and the slices, in which direction each of
        them runs, and the pixel that comes first.
    """
    turn = lead[:3, :3].copy()
    lone = [n for n in range(3) if shape[n] == 1]
    if len(lone) == 1:  # how thick one slice is does not matter
        others = [n for n in range(3) if n != lone[0]]
        turn[:, lone[0]] = np.cross(turn[:, others[0]], turn[:, others[1]])
    whole = np.rint(turn)
    is_turned = (np.abs(whole).sum(0) == 1).all() and (np.abs(whole).sum(1) == 1).all()
    if not is_turned:
        return None
    start = lead[:3, 3]
    ends = lead[:3, 3] + turn @ (np.array(shape) - 1)
    straight = start + whole @ (np.array(shape) - 1)
    # A label belongs to a pixel when it is much nearer to that than to its neighbors.
    if np.abs(start - np.rint(start)).max() > 0.2 or np.abs(ends - straight).max() > 0.2:
        return None
    order = [int(np.abs(whole[row]).argmax()) for row in range(3)]
    signs = [int(whole[row, order[row]]) for row in range(3)]
    first = np.minimum(np.rint(start), np.rint(straight)).astype(int)
    return order, signs, (int(first[0]), int(first[1]), int(first[2]))


# --- Where they are kept -----------------------------------------------------------------


_known: dict[str, Origin] = {}  # by origin_key, whose file never changes


async def origin_in(origin_key: str) -> Origin:
    """Return the origin of an item."""
    if origin_key not in _known:
        found = await obstore.get_async(own().store, origin_key)
        if len(_known) > 500:
            _known.clear()
        _known[origin_key] = Origin.model_validate_json(bytes(await found.bytes_async()))
    return _known[origin_key]
