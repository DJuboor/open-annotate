"""Images: size, thumbnail, look, quality signals, and a copy when browsers need one."""

import contextlib
import hashlib
import io
import math
import re
import threading
from datetime import datetime
from functools import cache
from pathlib import Path
from typing import Any

import numpy as np
import pi_heif
from PIL import ExifTags, Image, ImageCms, ImageStat

from openannotate_server.ground import ground_in_jp2
from openannotate_server.media.files import Measured, Unreadable, unreadable
from openannotate_server.media.levels import write_levels
from openannotate_server.media.windows import AS_TILES, Whole, Windows, open_windows, size_of

THUMB_SIDE = 512
_TEXT_SIDE = 1600  # as large as anybody sees a picture that stands in a text
# Signals are measured at this size, so that they compare between cameras. 12-megapixel photos
# are exactly four times as large, and JPEG can be decoded at a quarter of its size for free.
_WORKING_SIDE = 1000

_MOST_MEGAPIXELS = 500
Image.MAX_IMAGE_PIXELS = _MOST_MEGAPIXELS * 1_000_000 // 2  # Pillow refuses twice this number
pi_heif.register_heif_opener()  # the photos of an iPhone

# What a canvas or a texture can hold in every browser. Larger ones are read in parts, unless they
# are of a kind that has none.
_CANVAS_PIXELS, _CANVAS_SIDE = 100_000_000, 16_384
# Pictures of which people see only a part get a copy in squares, see levels.py: from so many pixels
# on, and maps when one side is longer than two screens. A mosaic of 48 megapixels takes half a
# second longer with it and a fifth more room than with one picture for browsers.
_SQUARES_PIXELS, _SQUARES_SIDE_OF_MAP = 25_000_000, 4000
# A slide at the highest magnification has 15 gigapixels. A file that says much more is a trap.
_MOST_GIGAPIXELS, _LONGEST_SIDE = 40, 400_000
# Decoding a large image takes gigabytes, so only one is open at a time.
_LARGE_PIXELS = 50_000_000
_one_large_image = threading.Lock()

_JPEG = {"JPEG", "MPO"}
_LOSSY = _JPEG | {"HEIF", "AVIF"}
_BROWSERS_SHOW = _JPEG | {"PNG", "GIF", "WEBP", "AVIF", "BMP"}
_EIGHT_BIT_MODES = {"1", "L", "LA", "P", "RGB", "RGBA"}
_TURNS = {
    2: Image.Transpose.FLIP_LEFT_RIGHT,
    3: Image.Transpose.ROTATE_180,
    4: Image.Transpose.FLIP_TOP_BOTTOM,
    5: Image.Transpose.TRANSPOSE,
    6: Image.Transpose.ROTATE_270,
    7: Image.Transpose.TRANSVERSE,
    8: Image.Transpose.ROTATE_90,
}


def _open(path: Path, media_type: str) -> Image.Image:
    try:
        return Image.open(path)
    except Image.DecompressionBombError as exc:
        raise Unreadable(
            f"Images of this kind can have {_MOST_MEGAPIXELS} megapixels at most. {AS_TILES}"
        ) from exc
    except Exception as exc:  # decoders raise whatever the damage makes them stumble over
        if media_type == "image/svg+xml":
            raise Unreadable("SVG drawings have no pixels to label. Convert them to PNG") from exc
        raise unreadable(media_type) from exc


def _orientation(image: Image.Image) -> int:
    """Return the EXIF orientation. Browsers ignore EXIF they cannot read, and so does this."""
    with contextlib.suppress(Exception):
        return int(image.getexif().get(0x0112, 1))
    return 1


def _stretched(image: Image.Image) -> Image.Image:
    """Return an image of more than 8 bits as 8 bits, over the range of values it uses.

    Cameras and scanners often fill 12 of 16 bits, which would look black if it were only divided.
    A thousandth of the pixels at each end is ignored, so one hot pixel does not darken the rest.
    """
    pixels = np.asarray(image)
    step = max(1, int(math.sqrt(pixels.size / 1_000_000)))
    sample = pixels[::step, ::step]
    sample = sample[np.isfinite(sample)]
    low, high = np.percentile(sample, (0.1, 99.9)) if sample.size else (0, 1)
    if high <= low:
        low, high = low - 1, low + 1
    result = np.empty(pixels.shape, np.uint8)
    for top in range(0, len(pixels), 1024):  # in strips, because floats take much more memory
        strip = (pixels[top : top + 1024].astype(np.float32) - low) * (255 / (high - low))
        result[top : top + 1024] = np.clip(np.nan_to_num(strip), 0, 255)
    return Image.fromarray(result)


def _from_print_colors(image: Image.Image) -> Image.Image:
    """Return a CMYK image as RGB, with the help of its color profile if it has one."""
    if profile := image.info.get("icc_profile"):
        with contextlib.suppress(ImageCms.PyCMSError, OSError):
            converted = ImageCms.profileToProfile(
                image, io.BytesIO(profile), ImageCms.createProfile("sRGB"), outputMode="RGB"
            )
            if converted is not None:
                return converted
    return image.convert("RGB")


def _in_screen_colors(image: Image.Image) -> Image.Image:
    """Return an image without a profile, for copies that are cut out of it and do not keep it."""
    profile = image.info.pop("icc_profile", None)
    if profile and image.mode == "RGB":
        with contextlib.suppress(ImageCms.PyCMSError, OSError):
            found = ImageCms.getOpenProfile(io.BytesIO(profile))
            if "srgb" not in ImageCms.getProfileDescription(found).lower():
                screen = ImageCms.createProfile("sRGB")
                return ImageCms.profileToProfile(image, found, screen, outputMode="RGB") or image
    return image


def _simple(image: Image.Image) -> Image.Image:
    """Return an image as gray, RGB or RGBA with 8 bits."""
    if image.mode in ("L", "RGB", "RGBA"):
        return image
    if image.mode.startswith("I") or image.mode == "F":
        return _stretched(image)
    if image.mode == "CMYK":
        return _from_print_colors(image)
    if image.mode == "1":
        return image.convert("L")
    return image.convert("RGBA" if image.has_transparency_data else "RGB")


def _fits(size: tuple[int, int]) -> bool:
    """Say whether a canvas can hold a picture."""
    return size[0] * size[1] <= _CANVAS_PIXELS and max(size) <= _CANVAS_SIDE


def _needs_squares(size: tuple[int, int], ground: dict[str, Any]) -> bool:
    """Say whether people see only a part of a picture, and get it in squares."""
    is_map = "crs" in ground and max(size) >= _SQUARES_SIDE_OF_MAP
    return is_map or size[0] * size[1] >= _SQUARES_PIXELS or not _fits(size)


def _save_copy(image: Image.Image, folder: Path) -> Path:
    profile = image.info.get("icc_profile") if image.mode in ("RGB", "RGBA") else None
    if image.mode == "RGBA":
        path = folder / "view.png"
        image.save(path, compress_level=3, icc_profile=profile)
    else:
        path = folder / "view.jpg"
        image.save(path, quality=92, subsampling=0, icc_profile=profile)
    return path


# --- What a camera wrote into a photo ------------------------------------------------------

_LONGEST_NAME = 100


def photo_facts(path: Path) -> dict[str, Any]:
    """Return where, when and with what a photo was taken, as metadata. Broken EXIF says nothing.

    latitude and longitude are degrees (WGS 84), altitude_m is meters above the sea, taken_at is
    ISO 8601 with the time zone where the camera knew it. maker and model are those of the camera,
    called as those of a scanner are, see dicom.py.
    """
    with contextlib.suppress(Exception), Image.open(path) as image:
        exif = image.getexif()
        names = {"maker": exif.get(ExifTags.Base.Make), "model": exif.get(ExifTags.Base.Model)}
        cleaned = {k: str(v).split("\0")[0].strip()[:_LONGEST_NAME] for k, v in names.items() if v}
        found: dict[str, Any] = {k: v for k, v in cleaned.items() if v}
        for read in (_moment_in, _place_in):
            with contextlib.suppress(Exception):
                found |= read(exif)
        return found
    return {}


def _moment_in(exif: Image.Exif) -> dict[str, Any]:
    about = exif.get_ifd(ExifTags.IFD.Exif)
    written = about.get(ExifTags.Base.DateTimeOriginal)
    if not written and ExifTags.Base.Model in exif:  # programs write it too, for their changes
        written = exif[ExifTags.Base.DateTime]
    taken = datetime.strptime(str(written).strip("\0 "), "%Y:%m:%d %H:%M:%S")
    zone = str(about.get(ExifTags.Base.OffsetTimeOriginal, "")).strip("\0 ")
    is_zone = re.fullmatch(r"[+-]\d\d:\d\d", zone)
    return {"taken_at": taken.isoformat() + (zone if is_zone else "")}


def _place_in(exif: Image.Exif) -> dict[str, Any]:
    gps = exif.get_ifd(ExifTags.IFD.GPSInfo)

    def degrees(at: int, side: int, negative: str, most: int) -> float:
        parts = [float(n) for n in gps[at]]
        value = sum(n / 60**i for i, n in enumerate(parts))
        if not 0 <= value <= most:  # also when it is no number
            raise ValueError("this is no place")
        return round(-value if str(gps.get(side, "")).upper().startswith(negative) else value, 7)

    latitude = degrees(ExifTags.GPS.GPSLatitude, ExifTags.GPS.GPSLatitudeRef, "S", 90)
    longitude = degrees(ExifTags.GPS.GPSLongitude, ExifTags.GPS.GPSLongitudeRef, "W", 180)
    if latitude == longitude == 0:  # what cameras write before they know
        return {}
    found = {"latitude": latitude, "longitude": longitude}
    with contextlib.suppress(Exception):
        height = float(gps[ExifTags.GPS.GPSAltitude])
        is_below = gps.get(ExifTags.GPS.GPSAltitudeRef) in (1, b"\x01")
        if math.isfinite(height):
            found["altitude_m"] = round(-height if is_below else height, 2)
    return found


# --- What an image looks like ------------------------------------------------------------

_AREAS = 16  # a look has the brightness of 16 x 16 areas, and the color of 4 x 4
_LIGHT = _AREAS * _AREAS
LOOK_BYTES = _LIGHT + 2 * 4 * 4
_EDGES = 2 * _AREAS * (_AREAS - 1)
# Chosen on 3,500 aerial photos, everyday photos, scanned pages and galaxies. 98 of 100 copies that
# are a quarter as large, compressed again, or a little brighter or darker have more than this. The
# closest two different photos have 0.85, and the closest two of 1,868 galaxies 0.96.
_SAME_EDGES = 0.97
_SAME_COLOR = 8  # of 255; the same thing in another color is not a copy
_NO_DIFFERENCE = 1  # of 255; so that empty images are the same, although they have no edges


def look_of(image: Image.Image) -> bytes:
    """Return an image as so few numbers that those of a million fit into memory."""
    size = (_AREAS, _AREAS)
    areas = np.asarray(image.convert("RGB").convert("YCbCr").resize(size, Image.Resampling.BOX))
    color = areas[..., 1:].reshape(4, _AREAS // 4, 4, _AREAS // 4, 2).mean((1, 3))
    return areas[..., 0].tobytes() + color.round().astype(np.uint8).tobytes()


def _edges_of(light: np.ndarray) -> np.ndarray:
    """Return how brightness changes from area to area, as a vector of length one for each look."""
    areas = light.reshape(-1, _AREAS, _AREAS)
    edges = np.concatenate([np.diff(areas, axis=n).reshape(len(areas), -1) for n in (1, 2)], 1)
    return edges / np.maximum(np.linalg.norm(edges, axis=1, keepdims=True), 1e-6)


@cache
def _directions() -> np.ndarray:
    """Return 64 ways to add up edges. Hashes in the database depend on them, so they stay."""
    bits = np.frombuffer(hashlib.shake_256(b"looks").digest(64 * _EDGES // 8), np.uint8)
    return np.unpackbits(bits).reshape(_EDGES, 64) * np.float32(2) - 1


def look_alike_hash(look: bytes) -> int:
    """Return 64 bits of which nearly all agree when two looks have the same edges."""
    light = np.frombuffer(look, np.uint8)[None, :_LIGHT].astype(np.float32)
    bits = np.packbits(_edges_of(light) @ _directions() > 0).tobytes()
    return int.from_bytes(bits, signed=True)


def same_look(one: np.ndarray, other: np.ndarray) -> np.ndarray:
    """Return for each pair of looks whether they are copies of one image.

    A copy may be smaller, compressed again, or a little brighter or darker.

    Args:
        one: Looks as bytes [n, 288].
        other: The looks that they are compared with, one for each.
    """
    a, b = one.astype(np.float32), other.astype(np.float32)
    light_a, light_b = a[:, :_LIGHT], b[:, :_LIGHT]
    edges = (_edges_of(light_a) * _edges_of(light_b)).sum(1) >= _SAME_EDGES
    apart = np.sqrt(((light_a - light_b) ** 2).mean(1)) <= _NO_DIFFERENCE
    color = np.sqrt(((a[:, _LIGHT:] - b[:, _LIGHT:]) ** 2).mean(1)) <= _SAME_COLOR
    return (edges | apart) & color


# --- What an image is like ---------------------------------------------------------------


def signals_of(image: Image.Image) -> dict[str, float]:
    """Return what filters and quality checks use, measured on an image of the working size.

    Brightness, contrast (the spread of brightness) and saturation go from 0 to 1. Sharpness is
    the variance of the Laplacian: blurred photos stay below about 100.
    """
    rgb = image.convert("RGB")
    gray = rgb.convert("L")
    light = ImageStat.Stat(gray)
    saturation = ImageStat.Stat(rgb.convert("HSV").getchannel("S"))
    pixels = np.asarray(gray, np.int16)
    around = pixels[:-2, 1:-1] + pixels[2:, 1:-1] + pixels[1:-1, :-2] + pixels[1:-1, 2:]
    edges = around - 4 * pixels[1:-1, 1:-1]
    return {
        "brightness": round(light.mean[0] / 255, 4),
        "contrast": round(light.stddev[0] / 255, 4),
        "sharpness": round(float(edges.var(dtype=np.float64)), 2) if edges.size else 0.0,
        "saturation": round(saturation.mean[0] / 255, 4),
    }


def save_thumbnail(image: Image.Image, folder: Path) -> Path:
    """Save an image with its longest side at most THUMB_SIDE, and return the path."""
    small = image.copy()
    small.thumbnail((THUMB_SIDE, THUMB_SIDE))
    path = folder / "thumb.webp"
    profile = image.info.get("icc_profile") if image.mode in ("RGB", "RGBA") else None
    small.save(path, quality=80, method=2, icc_profile=profile)
    return path


def picture_for_text(path: Path, folder: Path) -> Path:
    """Save a picture the way it stands in a text: upright, and no larger than people see it.

    What the camera wrote into the file, such as the place, stays behind.

    Raises:
        Unreadable: If the file is not an image, is damaged, or is too large.
    """
    with _open(path, "image/*") as image:
        width, height = image.size
        with _one_large_image if width * height > _LARGE_PIXELS else contextlib.nullcontext():
            small = _decoded(image, (_TEXT_SIDE, _TEXT_SIDE), "image/*")
            turned = _TURNS.get(_orientation(image))
            small.thumbnail((_TEXT_SIDE, _TEXT_SIDE), reducing_gap=2)
    upright = small.transpose(turned) if turned is not None else small
    result = folder / "text.webp"
    upright.save(result, quality=85, icc_profile=image.info.get("icc_profile"))
    return result


def _decoded(image: Image.Image, enough: tuple[int, int], media_type: str) -> Image.Image:
    """Load an image as gray, RGB or RGBA, in full or at least as large as what is enough."""
    try:
        # JPEG is decoded at a half, quarter or eighth of its size when that is large enough.
        image.draft(None, enough)
        image.load()
        return _simple(image)
    except MemoryError:
        raise
    except Exception as exc:
        if "truncated" in str(exc).lower():
            raise Unreadable("This image is cut off: the end of the file is missing") from exc
        raise unreadable(media_type) from exc


def needs_parts(path: Path) -> bool:
    """Say whether an image is so large that it is read in parts, which takes a while.

    Raises:
        Unreadable: If it is too large for that.
    """
    size = size_of(path)
    if size is None or _fits(size):
        return False
    if size[0] * size[1] > _MOST_GIGAPIXELS * 1e9 or max(size) > _LONGEST_SIDE:
        raise Unreadable(
            f"This image has {size[0]:,} x {size[1]:,} pixels. The server opens images of up to "
            f"{_MOST_GIGAPIXELS} gigapixels, and {_LONGEST_SIDE:,} pixels a side"
        )
    return True


def measure_image(path: Path, media_type: str, folder: Path) -> Measured:
    """Measure an image, and make its thumbnail and, when browsers need them, copies.

    Raises:
        Unreadable: If the file is not an image, is damaged, or cannot be read in parts.
    """
    found = None if needs_parts(path) else _measure_small(path, media_type, folder)
    if found is None:
        with open_upright(path, media_type, folder) as picture:
            found = _measure_large(picture, folder)
    found.values["metadata"] = photo_facts(path) | found.values["metadata"]
    return found


def _measure_small(path: Path, media_type: str, folder: Path) -> Measured | None:
    """Measure an image that people get as one picture. None means that it needs squares."""
    if tiff := _small_tiff(path, folder):
        with tiff:
            if _needs_squares((tiff.width, tiff.height), tiff.ground):
                return None
            return _measure(tiff.whole(), media_type, folder, tiff.ground)
    with _open(path, media_type) as image:
        ground = _ground_beside(image, path)
        if _needs_squares(image.size, ground):
            return None
        return _measure(image, media_type, folder, ground)


def open_upright(path: Path, media_type: str, folder: Path) -> Windows:
    """Open an image as people see it, upright and in the colors of screens, to read its parts.

    Args:
        path: The file.
        media_type: What it is.
        folder: Where a large JPEG is unpacked.

    Raises:
        Unreadable: If the file is not an image, is damaged, or cannot be read in parts.
    """
    is_large = needs_parts(path)
    parts = open_windows(path, folder) if is_large else _small_tiff(path, folder)
    if parts and (is_large or parts.orientation == 1):
        return parts
    with parts.whole() if parts else _open(path, media_type) as image:
        ground = parts.ground if parts else _ground_beside(image, path)
        is_lossy = parts.is_lossy if parts else image.format in _LOSSY
        large = image.width * image.height > _LARGE_PIXELS
        with _one_large_image if large else contextlib.nullcontext():
            upright = _in_screen_colors(_decoded(image, image.size, media_type))
            if turned := _TURNS.get(_orientation(image)):
                upright = upright.transpose(turned)
    if parts:
        parts.close()
    return Whole(upright, ground, is_lossy=is_lossy)


def _small_tiff(path: Path, folder: Path) -> Windows | None:
    """Open a TIFF, or return None for another file. Pillow knows a few more kinds of them."""
    with path.open("rb") as file:
        is_tiff = file.read(2) in (b"II", b"MM")
    with contextlib.suppress(Unreadable):
        return open_windows(path, folder) if is_tiff else None
    return None


def _ground_beside(image: Image.Image, path: Path) -> dict[str, Any]:
    if image.format != "JPEG2000":
        return {}
    with path.open("rb") as file:
        return ground_in_jp2(file.read(1 << 20))


def _measure_large(picture: Windows, folder: Path) -> Measured:
    """Make the copy in squares, and a small one for whoever wants a single picture."""
    levels, small = write_levels(picture, folder)
    if small.mode == "RGBA":
        view = folder / "view.webp"
        small.save(view, quality=90, method=2)
    else:
        view = _save_copy(small, folder)
    return _described(
        small,
        (picture.width, picture.height),
        {"levels_key": levels, "view_key": view},
        folder,
        picture.ground,
    )


def _measure(image: Image.Image, media_type: str, folder: Path, ground: dict[str, Any]) -> Measured:
    width, height = image.size
    needs_copy = image.format not in _BROWSERS_SHOW or image.mode not in _EIGHT_BIT_MODES
    shrink = max(width, height) / _WORKING_SIDE
    working_size = max(int(width / shrink), 1), max(int(height / shrink), 1)
    upright = _decoded(image, image.size if needs_copy else working_size, media_type)
    # Only after loading: Pillow turns some formats itself, and hides errors when asked before.
    orientation = _orientation(image)
    turned = _TURNS.get(orientation)
    if turned is not None:
        # Every browser turns JPEG by its EXIF orientation; for other formats they disagree.
        needs_copy = needs_copy or image.format not in _JPEG
        if orientation >= 5:
            width, height = height, width
    files: dict[str, Path] = {}
    if needs_copy:
        upright = upright.transpose(turned) if turned is not None else upright
        files["view_key"] = _save_copy(upright, folder)
        turned = None
    working = upright
    working.thumbnail((_WORKING_SIDE, _WORKING_SIDE), reducing_gap=2)
    if turned is not None:
        working = working.transpose(turned)
    return _described(working, (width, height), files, folder, ground)


def _described(
    picture: Image.Image,
    size: tuple[int, int],
    files: dict[str, Path],
    folder: Path,
    ground: dict[str, Any],
) -> Measured:
    """Return what is known about an image, with its thumbnail, from a small picture of it."""
    width, height = size
    picture.thumbnail((_WORKING_SIDE, _WORKING_SIDE), reducing_gap=2)
    look = look_of(picture)
    values: dict[str, Any] = {
        "width": width,
        "height": height,
        "look": look,
        "phash": look_alike_hash(look),
        "signals": signals_of(picture)
        | {
            "aspect_ratio": round(width / height, 4),
            "megapixels": round(width * height / 1e6, 3),
        },
        "metadata": ground,
    }
    return Measured(values, files | {"thumb_key": save_thumbnail(picture, folder)})
