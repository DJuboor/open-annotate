"""Where a picture lies on the earth, and how large what it shows is in reality.

Both are read from the file when it is added, and kept in the metadata of the item:

    crs                 the coordinate system, as "EPSG:32630", or as WKT when it has no number
    transform           six numbers a, b, c, d, e, f: the point at column x and row y of the
                        picture is at a * x + b * y + c, d * x + e * y + f in that system.
                        x = 0, y = 0 is the outer corner of the first pixel
    microns_per_pixel   for microscopes: one number, or two when pixels are not square

Somebody who knows them can also give them in the metadata of an item. Positions are longitude and
latitude in degrees (WGS 84), in this order.
"""

import contextlib
import io
import math
import re
from functools import lru_cache
from typing import Any

import numpy as np
import tifffile
from numpy.typing import NDArray
from pyproj import CRS, Transformer
from pyproj.enums import WktVersion
from pyproj.exceptions import CRSError, ProjError

Points = NDArray[np.float64]  # [n, 2]

DEGREES = "OGC:CRS84"
_GRID = 17  # points on each side of the grid that browsers get
_USER_DEFINED = 32767
# Coordinate systems without a number: what PROJ calls them, and which of its parameters is in
# which key of a GeoTIFF. Programs do not agree on the key, so the first that is there counts.
_ORIGIN = {"lon_0": (3080, 3084, 3088, 3095), "lat_0": (3081, 3085, 3089)}
_SHIFT = {"x_0": (3082, 3086, 3090), "y_0": (3083, 3087, 3091)}
_PARALLELS = {"lat_1": (3078,), "lat_2": (3079,)}
_SCALE = {"k_0": (3092, 3093)}
_PROJECTIONS = {
    1: ("tmerc", _ORIGIN | _SHIFT | _SCALE),
    7: ("merc", _ORIGIN | _SHIFT | _SCALE),
    8: ("lcc", _ORIGIN | _SHIFT | _PARALLELS),
    10: ("laea", _ORIGIN | _SHIFT),
    11: ("aea", _ORIGIN | _SHIFT | _PARALLELS),
    24: ("sinu", _ORIGIN | _SHIFT),
}
_WKT = re.compile(r"(PROJCS|GEOGCS|PROJCRS|GEOGCRS|COMPD_CS)\[.*\]", re.DOTALL)
# Pictures from cameras say 72 or 300 dots an inch without meaning it. Microscopes mean it.
_MOST_MICRONS = 20


class Ground:
    """The place of a picture on the earth."""

    def __init__(self, crs: str, transform: tuple[float, ...]) -> None:
        a, b, c, d, e, f = transform
        self._forward = np.array([[a, b], [d, e]])
        self._back = np.linalg.inv(self._forward)
        self._start = np.array([c, f])
        self.crs = crs

    def to_degrees(self, pixels: Points) -> Points:
        """Return longitude and latitude of points of the picture."""
        return converted(pixels @ self._forward.T + self._start, self.crs, DEGREES)

    def to_pixels(self, places: Points, crs: str = DEGREES) -> Points:
        """Return points of the picture for places in degrees, or in another system.

        Raises:
            ValueError: If the system is not known.
        """
        return (converted(places, crs, self.crs) - self._start) @ self._back.T

    def grid(self, width: int, height: int) -> list[list[float]] | None:
        """Return the places of 17 x 17 points of the picture, row after row.

        They are evenly apart, the first and the last at its corners. A browser that goes
        straight between them is right to a fraction of a pixel in any picture of a drone.
        """
        x, y = np.meshgrid(np.linspace(0, width, _GRID), np.linspace(0, height, _GRID))
        places = self.to_degrees(np.stack([x.ravel(), y.ravel()], 1))
        return np.round(places, 10).tolist() if np.isfinite(places).all() else None


@lru_cache(maxsize=64)
def _transformer(source: str, target: str) -> Transformer:
    return Transformer.from_crs(source, target, always_xy=True)


def converted(points: Points, source: str, target: str) -> Points:
    """Return points in another coordinate system. x comes first in all of them.

    Raises:
        ValueError: If one of the systems is not known.
    """
    if source == target:
        return points
    try:
        x, y = _transformer(source, target).transform(points[:, 0], points[:, 1])
    except (CRSError, ProjError) as exc:
        raise ValueError(f"The coordinate system {source[:80]} is not known") from exc
    return np.stack([x, y], 1)


def ground_of(metadata: dict[str, Any]) -> Ground | None:
    """Return the place that the metadata of an item gives, or None."""
    crs, transform = metadata.get("crs"), metadata.get("transform")
    if not isinstance(crs, str) or not isinstance(transform, list) or len(transform) != 6:
        return None
    with contextlib.suppress(TypeError, ValueError, np.linalg.LinAlgError):
        ground = Ground(crs, tuple(float(n) for n in transform))
        if np.isfinite(ground.to_degrees(np.zeros((1, 2)))).all():
            return ground
    return None


def microns_of(metadata: dict[str, Any]) -> tuple[float, float] | None:
    """Return the width and the height of a pixel in micrometers, or None."""
    found = metadata.get("microns_per_pixel")
    pair = found if isinstance(found, list) and len(found) == 2 else [found, found]
    if all(isinstance(n, int | float) and not isinstance(n, bool) and n > 0 for n in pair):
        return float(pair[0]), float(pair[1])
    return None


# --- What files say ----------------------------------------------------------------------


def ground_in_tiff(page: Any) -> dict[str, Any]:
    """Return what a page of a TIFF says about its place or its size, as metadata.

    Args:
        page: A tifffile.TiffPage.
    """
    place = _place_in(page)
    return place or _microns_in(page)


def ground_in_jp2(data: bytes) -> dict[str, Any]:
    """Return the place that a JPEG 2000 file has in it, which is a small TIFF.

    Args:
        data: The beginning of the file, up to the pixels.
    """
    mark = bytes.fromhex("b14bf8bd083d4b43a5ae8cd7d5a6ce03")
    at = data.find(mark)
    if at < 0:
        return {}
    with contextlib.suppress(Exception), tifffile.TiffFile(io.BytesIO(data[at + 16 :])) as tiff:
        return _place_in(tiff.pages[0])
    return {}


def _place_in(page: Any) -> dict[str, Any]:
    transform = _transform_in(page)
    if transform is None:
        return {}
    keys = _keys_in(page)
    crs = _system_in(keys)
    if crs is None:
        return {}
    if keys.get(1025) == 2:  # the numbers are those of the middle of the first pixel
        a, b, c, d, e, f = transform
        transform = [a, b, c - (a + b) / 2, d, e, f - (d + e) / 2]
    found = {"crs": crs, "transform": transform}
    return found if ground_of(found) else {}


def _transform_in(page: Any) -> list[float] | None:
    matrix = page.tags.valueof(34264)
    if matrix is not None and len(matrix) == 16:
        m = [float(n) for n in matrix]
        return [m[0], m[1], m[3], m[4], m[5], m[7]]
    scale, tie = page.tags.valueof(33550), page.tags.valueof(33922)
    if scale is None or tie is None or len(tie) < 6 or not scale[0] or not scale[1]:
        return None
    column, row, _, x, y = (float(n) for n in tie[:5])
    wide, high = float(scale[0]), float(scale[1])
    return [wide, 0.0, x - column * wide, 0.0, -high, y + row * high]


def _keys_in(page: Any) -> dict[int, Any]:
    directory = page.tags.valueof(34735)
    if directory is None:
        return {}
    entries = [int(n) for n in directory]
    keys: dict[int, Any] = {}
    for n in range(4, len(entries) - 3, 4):
        key, place, count, value = entries[n : n + 4]
        if place == 0:
            keys[key] = value
            continue
        values = page.tags.valueof(place)
        if place == 34737 and isinstance(values, str):
            keys[key] = values[value : value + count].rstrip("|\0")
        elif values is not None:
            numbers = np.atleast_1d(values)[value : value + count]
            keys[key] = float(numbers[0]) if len(numbers) else None
    return keys


def _system_in(keys: dict[int, Any]) -> str | None:
    """Return the coordinate system that the keys of a GeoTIFF describe."""
    for key in (3072, 2048):
        number = keys.get(key)
        if number and number != _USER_DEFINED and (key == 3072 or 3072 not in keys):
            for name in (f"EPSG:{number}", f"ESRI:{number}"):
                with contextlib.suppress(CRSError):
                    CRS.from_user_input(name)
                    return name
    for key in (3073, 1026, 2049):  # some programs write the whole definition as a name
        if found := _WKT.search(str(keys.get(key) or "")):
            with contextlib.suppress(CRSError):
                return CRS.from_wkt(found[0]).to_wkt(WktVersion.WKT1_GDAL)
    if projection := _PROJECTIONS.get(int(keys.get(3075) or 0)):
        return _described(projection, keys)
    return None


def _described(projection: tuple[str, dict[str, tuple[int, ...]]], keys: dict[int, Any]) -> Any:
    name, parameters = projection
    parts: dict[str, Any] = {"proj": name, "no_defs": True, "type": "crs"}
    for parameter, places in parameters.items():
        value = next((keys[p] for p in places if keys.get(p) is not None), None)
        if value is not None:
            parts[parameter] = value
    if (unit := keys.get(3076)) in (9002, 9003):
        parts["units"] = "ft" if unit == 9002 else "us-ft"
    geographic = keys.get(2048)
    with contextlib.suppress(CRSError):
        if geographic and geographic != _USER_DEFINED:
            datum = CRS.from_epsg(geographic).ellipsoid
            if geographic == 4269:
                parts["datum"] = "NAD83"
            elif geographic == 4326 or datum is None:
                parts["datum"] = "WGS84"
            else:
                parts |= {"a": datum.semi_major_metre, "b": datum.semi_minor_metre}
        elif keys.get(2057):
            parts["a"] = keys[2057]
            parts |= {"rf": keys[2059]} if keys.get(2059) else {"b": keys.get(2058, keys[2057])}
        else:
            parts["datum"] = "WGS84"
        return CRS.from_dict(parts).to_wkt()
    return None


def _microns_in(page: Any) -> dict[str, Any]:
    description = str(page.description or "")[:100_000]
    pair: list[float] = []
    if found := re.search(r"\bMPP\s*=\s*([\d.]+)", description):  # Aperio
        pair = [float(found[1])] * 2
    elif found := re.search(r'PIXEL_SPACING"[^>]*>(?:"|&quot;)([\d.eE-]+)\W', description):
        pair = [float(found[1]) * 1000] * 2  # Philips
    elif "PhysicalSizeX=" in description:  # OME
        sizes = [re.search(rf'PhysicalSize{a}="([\d.eE+-]+)"', description) for a in "XY"]
        unit = re.search(r'PhysicalSizeXUnit="([^"]+)"', description)
        times = {"nm": 0.001, "mm": 1000.0}.get(unit[1] if unit else "", 1.0)
        pair = [float(size[1]) * times for size in sizes if size]
    elif (unit := int(page.tags.valueof(296) or 2)) in (2, 3):
        length = 25_400 if unit == 2 else 10_000
        for tag in (282, 283):
            value = page.tags.valueof(tag)
            many, of = value if isinstance(value, tuple) else (value or 0, 1)
            if many and of:
                pair.append(length * of / many)
    if len(pair) != 2 or not all(math.isfinite(n) and 0 < n < _MOST_MICRONS for n in pair):
        return {}
    x, y = (float(f"{n:.6g}") for n in pair)
    return {"microns_per_pixel": x if math.isclose(x, y, rel_tol=0.001) else [x, y]}
