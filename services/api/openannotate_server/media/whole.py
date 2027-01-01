"""All scans of a drive added up in the world, so that curbs, poles and parked cars show whole.

The cloud is thinned evenly: of the points in each small cube, the one that was scanned from the
closest place stays. Cubes grow until there are few enough points for a browser. For each point it
is known which scan it is from, so points of something that moved can be left out, and which scans
were the first and the last to see its place, so a parked car is labeled in the scans that show it.

The layout is described in the docstring of openannotate_server.media.
"""

from collections.abc import Iterator, Sequence
from typing import IO, Any, NamedTuple

import numpy as np
from numpy.typing import NDArray

from openannotate_server.media.files import Unreadable
from openannotate_server.media.pointclouds import Cloud, cloud_of, pieces_of

_MOST = 2_000_000  # points, 38 MB
_SMALLEST = 0.05  # meters a side of a cube at first
_GROWS = 1.15
_AT_ONCE = 4_000_000  # points that wait to be thinned
_FAR = 80.0  # meters from the scanner, beyond which scans say little
# The vehicle itself is at the same place in every scan, and would be a tube along the road.
_BESIDE = 4.0  # meters around the scanner in which it can be
_CELL = 0.2
_MOSTLY = 0.5  # share of the scans with a point there
_MOVED = 10.0  # meters the scanner has to move, or the street looks the same as the vehicle

Ints = NDArray[np.int64]


class _Points(NamedTuple):
    at: NDArray[np.float32]  # count x 3, in the world
    away: NDArray[np.float32]  # meters from the scanner
    seen: NDArray[np.uint16]  # count x 3: the scan it is from, and the first and last one there
    intensity: NDArray[np.uint8]
    color: NDArray[np.uint8]

    def only(self, which: Any) -> "_Points":
        return _Points(*(column[which] for column in self))


def _together(parts: Sequence[_Points]) -> _Points:
    return _Points(*(np.concatenate(columns) for columns in zip(*parts, strict=True)))


def _thinned(points: _Points, side: float) -> _Points:
    """Keep the point of each cube that was scanned from the closest place."""
    cubes = np.floor(points.at / side).astype(np.int64)
    cubes -= cubes.min(axis=0)
    _, wide, tall = cubes.max(axis=0) + 1
    place = (cubes[:, 0] * wide + cubes[:, 1]) * tall + cubes[:, 2]
    order = np.lexsort((points.away, place))
    place = place[order]
    starts = np.flatnonzero(np.r_[True, place[1:] != place[:-1]])
    kept = points.only(order[starts])
    kept.seen[:, 1] = np.minimum.reduceat(points.seen[order, 1], starts)
    kept.seen[:, 2] = np.maximum.reduceat(points.seen[order, 2], starts)
    return kept


def _cells(at: NDArray[np.float32]) -> Ints:
    """Return a number for the place of each point, counted in cells around the scanner."""
    cells = np.floor(at / _CELL).astype(np.int64) + 512
    return (cells[:, 0] << 20) | (cells[:, 1] << 10) | cells[:, 2]


def _near(at: NDArray[np.float32]) -> NDArray[np.bool_]:
    return (np.abs(at) < _BESIDE).all(axis=1)


def _of_vehicle(clouds: Iterator[Cloud], poses: NDArray[np.float64]) -> Ints:
    """Return the cells around the scanner that most scans have a point in."""
    if np.ptp(poses[:, :3, 3], axis=0).max() < _MOVED:
        return np.array([], np.int64)
    found = [np.unique(_cells(c.positions[_near(c.positions)])) for c in clouds]
    cells, counts = np.unique(np.concatenate(found), return_counts=True)
    return cells[counts > _MOSTLY * len(poses)]


def whole_drive(copy: IO[bytes], scans: Sequence[dict[str, Any]]) -> Iterator[bytes]:
    """Return all scans of a drive as one cloud, piece by piece.

    Args:
        copy: The copies of the scans, one after the other.
        scans: Where each of them is, and its pose.
    """
    poses = np.array([scan["pose"] for scan in scans]).reshape(-1, 3, 4)

    def clouds() -> Iterator[Cloud]:
        for scan in scans:
            copy.seek(scan["at"])
            yield cloud_of(copy.read(scan["bytes"]))

    vehicle = _of_vehicle(clouds(), poses)
    side, held, waiting, total = _SMALLEST, list[_Points](), 0, 0
    has_intensity = has_color = True
    for number, (cloud, pose) in enumerate(zip(clouds(), poses, strict=True)):
        total += cloud.total
        at = cloud.positions.astype(np.float32)
        away = np.hypot(at[:, 0], at[:, 1])
        kept = away < _FAR
        if vehicle.size:
            near = np.flatnonzero(_near(at))
            kept[near[np.isin(_cells(at[near]), vehicle)]] = False
        count = int(kept.sum())
        if not count:
            continue
        has_intensity &= cloud.intensity is not None
        has_color &= cloud.color is not None
        none = np.zeros((count, 3), np.uint8)
        held.append(
            _Points(
                (cloud.positions[kept] @ pose[:, :3].T + pose[:, 3]).astype(np.float32),
                away[kept],
                np.full((count, 3), number, np.uint16),
                none[:, 0] if cloud.intensity is None else cloud.intensity[kept],
                none if cloud.color is None else cloud.color[kept],
            )
        )
        waiting += count
        if waiting > _AT_ONCE:
            points, side = _few(_together(held), side)
            held, waiting = [points], 0
    if not held:
        raise Unreadable("No scan of this drive has a point near the scanner")
    points, _ = _few(_together(held), side)
    cloud = Cloud(
        total,
        points.at.astype(np.float64),
        points.intensity if has_intensity else None,
        points.color if has_color else None,
    )
    yield from pieces_of(cloud, points.seen)


def _few(points: _Points, side: float) -> tuple[_Points, float]:
    """Thin points until there are few enough, and return how large the cubes are then."""
    points = _thinned(points, side)
    while len(points.at) > _MOST:
        side *= _GROWS
        points = _thinned(points, side)
    return points, side
