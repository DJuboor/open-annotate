"""Several pictures of one item, for what a single thumbnail does not show.

A video, a scan, a point cloud and a very large picture are looked at in several places. Each
picture goes through the model that looks at photos, and one vector stands for all of them, in the
same space. So nothing else changes: a description finds a video like it finds a photo. This brings
the share of neighbors of the same kind from 66 to 74 % for videos of actions, from 38 to 44 % for
CT scans, from 46 to 72 % for 3D objects and from 19 to 78 % for mosaics of aerial photos.

Pictures are squares of SIDE pixels, which is what the model gets. Frames are squeezed into them,
like photos. Slices keep their proportions, as these tell a leg from a head.
"""

import numpy as np
from PIL import Image

from openannotate_server.media.ffmpeg import frames_of
from openannotate_server.media.pointclouds import positions_of
from openannotate_server.media.volumes import header_of, shown_as, slice_of

SIDE = 224
_FRAMES = 8
_SHORT = 10  # seconds
_ENOUGH = 4  # different frames, after which more of them change little
_SLICES = 3  # in each of the three directions
_SIDES = 4
_PARTS = 4  # of a large picture, in each direction
_ACROSS = 192  # slices that are read for the views from the front and the side
_MOST_POINTS = 200_000  # more are not seen in so small a picture


# --- Videos ------------------------------------------------------------------------------


async def frames(address: str, seconds: float, media_type: str) -> list[Image.Image]:
    """Return up to 8 different frames, spread evenly over a video.

    Key frames are used where there are enough of them, so an hour takes as long as a minute.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        seconds: How long the video is.
        media_type: The type that the item says it has.

    Raises:
        Unreadable: If the file is not a video, is damaged, or ffmpeg is missing.
    """
    places = [seconds * (n + 0.5) / _FRAMES for n in range(_FRAMES)]
    size = (SIDE, SIDE)
    found = []
    if seconds > _SHORT:  # short ones rarely have enough key frames
        found = await frames_of(address, places, size, media_type, only_key_frames=True)
    if len(found) < _ENOUGH:
        found = await frames_of(address, places, size, media_type) or found
    return found


# --- Scans -------------------------------------------------------------------------------


def _in_proportion(pixels: np.ndarray, high: float, wide: float) -> Image.Image:
    """Return a slice of this height and width in millimeters, in the middle of a black square."""
    scale = SIDE / max(high, wide)
    size = max(round(wide * scale), 1), max(round(high * scale), 1)
    small = Image.fromarray(pixels).convert("RGB").resize(size, Image.Resampling.BICUBIC)
    square = Image.new("RGB", (SIDE, SIDE))
    square.paste(small, ((SIDE - size[0]) // 2, (SIDE - size[1]) // 2))
    return square


def _places(count: int, wanted: int) -> list[int]:
    """Return the places of a few slices that are spread evenly over all of them."""
    return sorted({int(count * (n + 0.5) / wanted) for n in range(wanted)})


def slices(copy: bytes) -> list[Image.Image]:
    """Return slices of a scan in three directions, in the window that it opens with.

    Args:
        copy: The copy that the server stores of a scan (view_key).

    Returns:
        Three slices as they were taken, three from the front and three from the side. Loops and
        scans of a few slices have no other directions: for them, up to 8 of their pictures.
    """
    header, _ = header_of(copy)
    count, height, width = header["slices"], header["height"], header["width"]

    def shown(n: int) -> np.ndarray:
        pixels = slice_of(copy, n)
        if header["color"]:
            return pixels
        first = header["windows"][0]
        window = first["name"], first["center"], first["width"]
        return shown_as(pixels, window, is_inverted=header["inverted"])

    apart = [abs(s) for s in header["spacing"] or ()]
    right, down = apart[:2] or (1, 1)
    has_directions = len(apart) == 3 and count >= 16 and not header.get("fps")
    across = _places(count, _SLICES if has_directions else _FRAMES)
    found = [_in_proportion(shown(n), height * down, width * right) for n in across]
    if has_directions:
        rows, columns = _places(height, _SLICES), _places(width, _SLICES)
        read = [shown(n) for n in _places(count, _ACROSS)]
        front = np.stack([one[rows] for one in read], axis=1)
        side = np.stack([one[:, columns] for one in read], axis=2)
        deep = count * apart[2]
        found += [_in_proportion(one, deep, width * right) for one in front]
        found += [_in_proportion(one, deep, height * down) for one in np.moveaxis(side, 1, 0)]
    return found


# --- Very large pictures -----------------------------------------------------------------


def parts(picture: Image.Image) -> list[Image.Image]:
    """Return the 16 parts of a very large picture, four in each direction.

    Only for pictures of which an editor shows a part at a time, such as maps and slides. Cutting
    up a photo takes apart what it shows.
    """
    picture = picture.convert("RGB")
    width, height = picture.width / _PARTS, picture.height / _PARTS
    return [
        picture.resize(
            (SIDE, SIDE),
            Image.Resampling.BICUBIC,
            box=(x * width, y * height, (x + 1) * width, (y + 1) * height),
        )
        for y in range(_PARTS)
        for x in range(_PARTS)
    ]


# --- Point clouds ------------------------------------------------------------------------


def sides(copy: bytes) -> list[Image.Image]:
    """Return a cloud from four sides and a little from above, whole, brighter where it is nearer.

    Its own colors are left out: most clouds have none, and the shape should decide.

    Args:
        copy: The copy that the server stores of a point cloud, or of one scan of a drive.
    """
    points = positions_of(copy)
    points = points[:: max(len(points) // _MOST_POINTS, 1)]
    away = np.linalg.norm(points - np.median(points, axis=0), axis=1)
    # An object is seen whole. A street is seen without the few points far down the road.
    reach = min(np.percentile(away, 99), 2 * np.percentile(away, 70))
    points = points[away <= reach * 1.1]
    points = points - (points.min(axis=0) + points.max(axis=0)) / 2
    size = max(float(np.percentile(np.linalg.norm(points, axis=1), 99)), 1e-9)
    return [_side(points / size, np.radians(30 + 360 * n / _SIDES)) for n in range(_SIDES)]


def _side(points: np.ndarray, turned: float) -> Image.Image:
    """Draw points that lie within one of the middle, as seen from one direction."""
    x, y, z = points.T
    sin, cos = np.sin(np.radians(25)), np.cos(np.radians(25))
    ahead = x * np.cos(turned) + y * np.sin(turned)
    right, up = x * np.sin(turned) - y * np.cos(turned), z * cos + ahead * sin
    ahead = ahead * cos - z * sin
    nearest, farthest = np.percentile(ahead, (1, 99))
    near = np.clip((farthest - ahead) / max(farthest - nearest, 1e-9), 0, 1)
    gray = (70 + 185 * near).astype(np.uint8)
    column = (SIDE * (0.5 + 0.46 * right)).astype(int)
    row = (SIDE * (0.5 - 0.46 * up)).astype(int)
    canvas = np.zeros((SIDE, SIDE), np.uint8)
    dot = range(-2, 3)  # five pixels wide, so that surfaces close
    for down in dot:
        for across in dot:
            r, c = row + down, column + across
            inside = (r >= 0) & (r < SIDE) & (c >= 0) & (c < SIDE)
            np.maximum.at(canvas, (r[inside], c[inside]), gray[inside])  # the nearest is brightest
    return Image.fromarray(canvas).convert("RGB")
