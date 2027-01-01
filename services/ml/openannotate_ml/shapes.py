"""Turning the bitmaps of models into labels.

Labels follow the contract of OpenAnnotate: coordinates are pixels of the original image, masks
are COCO compressed run-length encoding, and the rings of a polygon are filled with the even-odd
rule, so a ring inside a ring is a hole.
"""

from collections import defaultdict
from collections.abc import Sequence
from typing import Any

import cv2
import numpy as np
from numpy.typing import NDArray
from shapely.geometry import Polygon

Data = dict[str, Any]
Bitmap = NDArray[np.bool_]
Ring = NDArray[np.float64]  # one point per row, x and y


def _extent(bitmap: Bitmap) -> tuple[int, int, int, int]:
    """Return the first row and column of an object, and the ones after its last."""
    rows, columns = np.flatnonzero(bitmap.any(1)), np.flatnonzero(bitmap.any(0))
    if not len(rows):
        return 0, 0, 0, 0
    return int(rows[0]), int(columns[0]), int(rows[-1]) + 1, int(columns[-1]) + 1


def clean(bitmap: Bitmap, share: float = 0.005) -> Bitmap:
    """Remove specks and fill pinholes smaller than a share of the object."""
    smallest = max(share * np.count_nonzero(bitmap), 4)
    top, left, bottom, right = _extent(bitmap)
    if top == bottom:
        return bitmap.copy()
    # Only the part around the object is looked at. It has so much room on each side that what is
    # outside of the object is never mistaken for a pinhole because it was cut off.
    above, beside = int(smallest / (right - left)) + 1, int(smallest / (bottom - top)) + 1
    part = (
        slice(max(top - above, 0), bottom + above),
        slice(max(left - beside, 0), right + beside),
    )
    result = bitmap[part].astype(np.uint8)
    for inside in (0, 1):
        _, parts, stats, _ = cv2.connectedComponentsWithStats(
            (result == inside).astype(np.uint8), connectivity=4 if inside else 8
        )
        small = stats[:, cv2.CC_STAT_AREA] < smallest
        small[0] = False  # everything else, not a part
        if small.any():
            result[small[parts]] = 1 - inside
    whole = np.zeros_like(bitmap, np.bool_)
    whole[part] = result
    return whole


def to_mask(bitmap: Bitmap) -> Data:
    """Encode a bitmap as a mask. Runs go down the columns and start with the outside."""
    height, width = bitmap.shape
    flat = np.asarray(bitmap, np.bool_).ravel(order="F")
    changes = np.flatnonzero(flat[1:] != flat[:-1]) + 1
    runs = np.diff(np.concatenate([[0], changes, [flat.size]])).tolist()
    if flat[0]:
        runs.insert(0, 0)
    text = bytearray()
    for i, run in enumerate(runs):
        number = run - runs[i - 2] if i > 2 else run
        more = True
        while more:  # groups of five bits, lowest first
            digit = number & 0x1F
            number >>= 5
            more = number != -1 if digit & 0x10 else number != 0
            text.append((digit | 0x20 if more else digit) + 48)
    return {"size": [height, width], "counts": text.decode("ascii")}


def from_mask(data: Data) -> NDArray[np.uint8]:
    """Return the bitmap of a mask, 1 where the object is."""
    height, width = data["size"]
    runs: list[int] = []
    number = place = 0
    for letter in data["counts"].encode("ascii"):
        digit = letter - 48
        number |= (digit & 0x1F) << place
        place += 5
        if digit & 0x20:
            continue
        if digit & 0x10:
            number -= 1 << place
        runs.append(number + (runs[-2] if len(runs) > 2 else 0))
        number = place = 0
    inside = np.arange(len(runs)) % 2
    return np.repeat(inside, runs).astype(np.uint8).reshape((height, width), order="F")


def to_box(bitmap: Bitmap) -> Data:
    """Return the smallest box around a bitmap that is not empty."""
    top, left, bottom, right = map(float, _extent(bitmap))
    return {"x": left, "y": top, "w": right - left, "h": bottom - top}


def to_turned_box(bitmap: Bitmap, like: Data) -> Data:
    """Return the smallest box around a bitmap, turned the way another box is.

    Its front is at the longer or shorter side as there, and it faces the same way where both ends
    look alike.
    """
    points = cv2.findNonZero(bitmap.astype(np.uint8))
    (x, y), (w, h), angle = cv2.minAreaRect(points)
    x, y, w, h = x + 0.5, y + 0.5, w + 1, h + 1  # from the middles of pixels to their edges
    if (w > h) != (like["w"] > like["h"]):
        w, h, angle = h, w, angle + 90

    def away(degrees: float) -> float:
        return abs((degrees - (like.get("r") or 0) + 180) % 360 - 180)

    angle = min(angle % 360, (angle + 180) % 360, key=away)
    box = {"x": x - w / 2, "y": y - h / 2, "w": w, "h": h, "r": angle}
    return {name: round(float(value), 2) for name, value in box.items()}


def around_turned(box: Data) -> tuple[float, float, float, float]:
    """Return the corners, first x and y and then the last, of what lies around a turned box."""
    angle = np.radians(box.get("r") or 0)
    cos, sin = abs(np.cos(angle)), abs(np.sin(angle))
    x, y = box["x"] + box["w"] / 2, box["y"] + box["h"] / 2
    w, h = box["w"] * cos + box["h"] * sin, box["w"] * sin + box["h"] * cos
    return x - w / 2, y - h / 2, x + w / 2, y + h / 2


def to_polygon(bitmap: Bitmap) -> Data:
    """Return the outlines of a bitmap, holes included, with the fewest points that fit it."""
    tolerance = 1.5 * detail_of(bitmap.shape)  # below that, points would trace the pixels
    rings = [simplify(ring, tolerance) for ring in outlines(bitmap)]
    return {"rings": [ring.round(2).tolist() for ring in rings]}


def detail_of(size: Sequence[int]) -> float:
    """Return how many pixels an outline may be off: one, or more in very large images.

    Models look at a copy of about 1,000 pixels, so they know no more than this.
    """
    return max(1.0, max(size) / 1000)


def simplify(ring: Ring, tolerance: float) -> Ring:
    """Return a ring with fewer points that stays within a tolerance of the original."""
    points = np.asarray(Polygon(ring).simplify(tolerance).exterior.coords)[:-1]
    return points if len(points) >= 3 else ring


def outlines(bitmap: Bitmap) -> list[Ring]:
    """Return the outlines of a bitmap along the edges of its pixels, the longest first.

    Filling them with the even-odd rule gives back exactly the same pixels.
    """
    top, left, bottom, right = _extent(bitmap)
    padded = np.pad(np.asarray(bitmap[top:bottom, left:right], np.int8), 1)
    across = np.diff(padded, axis=0)[:, 1:-1]  # edges above each pixel
    down = np.diff(padded, axis=1)[1:-1, :]  # edges to the left of each pixel
    # Walk every edge with the inside on the right, so outlines run clockwise and holes do not.
    following: dict[tuple[int, int], list[tuple[int, int]]] = defaultdict(list)
    for edges, start, end in (
        (across == 1, (0, 0), (1, 0)),
        (across == -1, (1, 0), (0, 0)),
        (down == 1, (0, 1), (0, 0)),
        (down == -1, (0, 0), (0, 1)),
    ):
        ys, xs = np.nonzero(edges)
        for x, y in zip(xs.tolist(), ys.tolist(), strict=True):
            following[x + start[0], y + start[1]].append((x + end[0], y + end[1]))

    rings = []
    while following:
        first = at = next(iter(following))
        heading = (0, 0)
        ring = []
        while True:
            ways = following[at]
            # Where two pixels touch at a corner, turn right, which keeps them apart.
            right = (at[0] - heading[1], at[1] + heading[0])
            to = right if len(ways) > 1 and right in ways else ways[0]
            ways.remove(to)
            if not ways:
                del following[at]
            step = (to[0] - at[0], to[1] - at[1])
            if step != heading:
                ring.append(at)
            at, heading = to, step
            if at == first:
                break
        rings.append(np.add(ring, (left, top), dtype=np.float64))
    return sorted(rings, key=len, reverse=True)


def box_of_text(corners: Sequence[tuple[float, float]]) -> Data | None:
    """Return the box around four corners, turned by the angle of the line of text.

    The corners run clockwise from the one where the text begins. Angles under a degree are
    noise, and such boxes stay upright.
    """
    points = np.array(corners)
    along = points[1] - points[0] + points[2] - points[3]
    angle = float(np.degrees(np.arctan2(along[1], along[0])))
    if abs(angle) < 1:
        (x, y), (right, bottom) = points.min(axis=0), points.max(axis=0)
        w, h, angle = right - x, bottom - y, 0.0
    else:
        direction = np.radians(angle)
        cos, sin = np.cos(direction), np.sin(direction)
        turned = points @ np.array([[cos, -sin], [sin, cos]])
        low, high = turned.min(axis=0), turned.max(axis=0)
        center = np.array([[cos, -sin], [sin, cos]]) @ ((low + high) / 2)
        w, h = high - low
        x, y = center[0] - w / 2, center[1] - h / 2
    if w <= 0 or h <= 0:
        return None
    box = {"x": x, "y": y, "w": w, "h": h} | ({"r": angle} if angle else {})
    return {name: round(float(value), 2) for name, value in box.items()}
