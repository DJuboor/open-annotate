"""Medical images: the copy that browsers load, the picture for lists, and what is known of a scan.

The layout of the copy is described in the docstring of openannotate_server.media. How files are
read is in dicom.py and nifti.py.
"""

import io
import json
import struct
import zipfile
import zlib
from collections.abc import Callable, Iterable, Sequence
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from pathlib import Path, PurePosixPath
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from openannotate_server.media import dicom, nifti
from openannotate_server.media.files import Measured, Unreadable
from openannotate_server.media.images import look_alike_hash, look_of, save_thumbnail
from openannotate_server.voxels import DicomOrigin, Origin

_TOGETHER = 4  # slices of one scan that are unpacked and packed at the same time
_SAMPLE = 128  # pixels along each side that are enough to judge a slice
_LEVELS = 65_535
_MOST_PIXELS = 100_000_000  # in one slice
# The usual windows for CT, as center and width in Hounsfield units.
_CT = [
    ("Soft tissue", 40, 400),
    ("Lung", -600, 1500),
    ("Bone", 500, 2000),
    ("Brain", 40, 80),
    ("Liver", 60, 160),
]
_SUV = (5, 10, 20)

Window = tuple[str, float, float]  # name, center, width


@dataclass
class Stack:
    """A scan that is ready to be copied."""

    width: int
    height: int
    count: int
    # Returns the numbers of a slice [row, column], or its colors [row, column, 3].
    load: Callable[[int], NDArray[Any]]
    values: list[dicom.Values]  # how the numbers of each slice become values
    origin: Origin
    kind: str
    is_color: bool = False
    unit: str | None = None
    suv: float | None = None  # what values are multiplied with for SUV by body weight
    is_inverted: bool = False
    windows: list[Window] = field(default_factory=list)
    fps: float | None = None
    is_at_detector: bool = False
    positions: list[float] | None = None  # of the slices, when they are not evenly apart
    meta: dict[str, Any] = field(default_factory=dict)
    notes: list[str] = field(default_factory=list)


def measure_volume(files: Path | Sequence[Path], folder: Path) -> Measured:
    """Measure a scan, and make its copy, its picture and the file that says where it came from.

    Args:
        files: A file, a ZIP with the files of one series, or those files.
        folder: Where the files that are made go.

    Raises:
        Unreadable: If nothing here can read it.
    """
    with dicom.errors_without_values():
        return _measure_volume(files, folder)


def _measure_volume(files: Path | Sequence[Path], folder: Path) -> Measured:
    if isinstance(files, Path):
        with files.open("rb") as file:
            start = file.read(1024)
        if start[:4] == b"PK\x03\x04":
            try:
                with zipfile.ZipFile(files) as archive:
                    inside = [n for n in archive.namelist() if not n.endswith("/")]
                    if any(nifti.is_nifti(_start(archive, n)) for n in inside[:1]):
                        raise Unreadable("Add this ZIP under Add data. It can hold several scans")
                    return _measured(_series([_member(archive, n) for n in inside]), folder)
            except (zipfile.BadZipFile, NotImplementedError, EOFError) as exc:
                raise Unreadable("This is not a readable ZIP") from exc
        if nifti.is_nifti(start):
            return _measured(_nifti(files, folder), folder)
        files = [files]
    return _measured(_series([dicom.File(p.name, p.read_bytes) for p in files]), folder)


def _start(archive: zipfile.ZipFile, name: str) -> bytes:
    with archive.open(name) as file:
        return file.read(1024)


def _member(archive: zipfile.ZipFile, name: str) -> dicom.File:
    return dicom.File(PurePosixPath(name).name, lambda: archive.read(name))


# --- Reading -----------------------------------------------------------------------------


def _series(files: Sequence[dicom.File]) -> Stack:
    """Read the files of one series."""
    with ThreadPoolExecutor(_TOGETHER) as pool:
        heads = list(pool.map(lambda f: dicom.read(f.load(), pixels=False), files))
    shown = [(n, ds) for n, ds in enumerate(heads) if dicom.has_pictures(ds)]
    if not shown:
        raise Unreadable(dicom.why_without(heads[0]) if heads else "This ZIP is empty")
    pictures = [p for n, ds in shown for p in dicom.pictures_in(ds, n)]
    kinds = {str(ds.get("SeriesInstanceUID") or ""): str(ds.get("Modality")) for _, ds in shown}
    scans = dicom.sort_out(pictures, kinds)
    scan = max(scans, key=lambda s: len(s.pictures))
    if len(scans) > 1:
        scan.notes.append("Shows only the largest of the scans in this file")
    at = scan.pictures[0]
    first = heads[at.file]
    middle = scan.pictures[len(scan.pictures) // 2]
    who = dicom.identity_of(first)
    place = dicom.place_of(scan, first)
    opened: dict[int, Any] = {}

    def load(n: int) -> NDArray[Any]:
        picture = scan.pictures[n]
        if picture.frame is None:
            return dicom.pixels_of(dicom.read(files[picture.file].load()), None)
        if picture.file not in opened:  # one file with all slices is read once
            opened[picture.file] = dicom.read(files[picture.file].load())
        return dicom.pixels_of(opened[picture.file], picture.frame)

    origin = Origin(
        width=at.size[1],
        height=at.size[0],
        slices=len(scan.pictures),
        matrix=None if place.matrix is None else place.matrix[:3].ravel().tolist(),
        spacing=list(place.spacing) if place.spacing else None,
        dicom=DicomOrigin(
            study=str(first.get("StudyInstanceUID") or ""),
            series=str(first.get("SeriesInstanceUID") or ""),
            frame_of_reference=str(first.get("FrameOfReferenceUID") or "") or None,
            patient=who.patient,
            files=[
                (str(ds.get("SOPClassUID") or ""), str(ds.get("SOPInstanceUID") or ""))
                for ds in heads
            ],
            slices=[(p.file, None if p.frame is None else p.frame + 1) for p in scan.pictures],
            orientation=list(at.orientation) if at.orientation else None,
            positions=[list(p.position) for p in scan.pictures if p.position],
            day=dicom.day_of(first),
        ),
    )
    own_windows = dicom.windows_of(heads[middle.file], middle.frame)
    ends = (scan.pictures[0], scan.pictures[-1])
    if any(dicom.windows_of(heads[p.file], p.frame) != own_windows for p in ends):
        # The scanner took the darkest and brightest value of each slice. Nobody chose these.
        own_windows = []
    return Stack(
        width=at.size[1],
        height=at.size[0],
        count=len(scan.pictures),
        load=load,
        values=[dicom.values_of(heads[p.file], p.frame) for p in scan.pictures],
        origin=origin,
        kind=dicom.kind_of(first),
        is_color=dicom.is_color(first),
        unit=dicom.unit_of(first),
        suv=dicom.suv_factor(first),
        is_inverted=first.get("PhotometricInterpretation") == "MONOCHROME1",
        windows=own_windows,
        fps=dicom.loop_rate(first) if scan.is_loop and len(scan.pictures) > 1 else None,
        is_at_detector=not at.spacing and "ImagerPixelSpacing" in first,
        positions=[round(p.along - at.along, 3) for p in scan.pictures] if place.notes else None,
        meta=dicom.about(first, who),
        notes=[*dicom.warnings_of(first), *scan.notes, *place.notes],
    )


def _nifti(path: Path, folder: Path) -> Stack:
    """Read a NIfTI file. It is turned and mirrored by whole axes, and never resampled."""
    header, voxels = nifti.read(path, folder)
    matrix = header.matrix
    order, flipped = nifti.as_shown(matrix, header.shape)
    origin = Origin.of_nifti(header.raw, header.shape, matrix, order, flipped)
    shown = origin.as_slices(voxels)
    slope, intercept = header.scale
    notes = [] if header.knows_place else ["This file does not say how the patient lies"]
    if header.is_color:
        shown = shown[..., :3]
        bounds = (0.0, 255.0)
    else:
        bounds = _bounds(shown)
    looks_like_ct = (
        not header.is_color
        and bounds[0] * slope + intercept <= -500
        and bounds[1] * slope + intercept >= 300
        and _is_whole(np.asarray(shown[origin.slices // 2]) * slope + intercept)
    )
    return Stack(
        width=origin.width,
        height=origin.height,
        count=origin.slices,
        load=lambda n: np.asarray(shown[n]),
        values=[dicom.Values(slope, intercept, *bounds)] * origin.slices,
        origin=origin,
        kind="CT" if looks_like_ct else "Scan",
        is_color=header.is_color,
        unit="HU" if looks_like_ct else None,
        meta={"scan": "CT"} if looks_like_ct else {},
        notes=notes,
    )


def _is_whole(numbers: NDArray[Any]) -> bool:
    return bool((numbers == np.rint(numbers)).all())


def _bounds(voxels: NDArray[Any]) -> tuple[float, float]:
    """Return the lowest and the highest number of a scan."""
    if voxels.dtype.kind == "f":
        lows, highs = [], []
        for one in voxels:
            seen = one[np.isfinite(one)]
            lows.append(seen.min(initial=np.inf))
            highs.append(seen.max(initial=-np.inf))
        low, high = float(min(lows)), float(max(highs))
        return (low, high) if low <= high else (0.0, 0.0)
    return float(voxels.min()), float(voxels.max())


# --- The numbers in the copy -------------------------------------------------------------


@dataclass(frozen=True)
class _Scale:
    """How values are written as 16-bit numbers: value = number * slope + intercept."""

    slope: float
    intercept: float
    is_exact: bool

    def pack(self, stored: NDArray[Any], values: dicom.Values) -> NDArray[np.int16]:
        """Return the numbers of a slice of the copy."""
        slope, intercept = values.slope, values.intercept
        if self.is_exact:
            shift = round((intercept - self.intercept) / self.slope)
            return np.clip(stored.astype(np.int64) + shift, -32768, 32767).astype(np.int16)
        real = np.nan_to_num(stored.astype(np.float64), nan=values.low) * slope + intercept
        numbers = np.rint((real - self.intercept) / self.slope)
        return np.clip(numbers, -32768, 32767).astype(np.int16)


def _scale_of(stack: Stack) -> _Scale:
    """Return one scale for all slices: that of the files, wherever it fits into 16 bits."""
    slopes = {v.slope for v in stack.values}
    lows = [min(v.low * v.slope, v.high * v.slope) + v.intercept for v in stack.values]
    highs = [max(v.low * v.slope, v.high * v.slope) + v.intercept for v in stack.values]
    low, high = min(lows), max(highs)
    slope = stack.values[0].slope
    is_whole = stack.load(stack.count // 2).dtype.kind in "iu" or _all_whole(stack)
    if len(slopes) == 1 and is_whole and (high - low) / abs(slope) <= _LEVELS:
        steps = [(v.intercept - stack.values[0].intercept) / slope for v in stack.values]
        if all(abs(s - round(s)) < 1e-6 for s in steps):
            first = stack.values[0]
            ends = sorted((low - first.intercept, high - first.intercept), key=lambda e: e / slope)
            lowest, highest = round(ends[0] / slope), round(ends[1] / slope)
            shift = 0 if lowest >= -32768 and highest <= 32767 else -32768 - lowest
            return _Scale(slope, first.intercept - shift * slope, is_exact=True)
    step = (high - low) / _LEVELS or 1.0
    return _Scale(step, low + 32768 * step, is_exact=False)


def _all_whole(stack: Stack) -> bool:
    """Return whether numbers stored as floats are whole ones, which many programs write."""
    values = stack.values[0]
    if (values.slope, values.intercept) != (1, 0) and values.slope == 0:
        return False
    return all(_is_whole(stack.load(n)) for n in range(stack.count))


def _squeezed(numbers: NDArray[Any]) -> bytes:
    """Pack a slice: the difference to the pixel on the left, low bytes first and then high ones."""
    if numbers.dtype == np.uint8:
        planes = np.moveaxis(numbers, -1, 0)
        planes[..., 1:] = np.diff(planes, axis=-1)
        return zlib.compress(planes.tobytes(), 6)
    whole = numbers.view(np.uint16)
    apart = whole.copy()
    apart[:, 1:] = whole[:, 1:] - whole[:, :-1]
    low, high = apart & 0xFF, apart >> 8
    return zlib.compress(np.stack([low, high]).astype(np.uint8).tobytes(), 6)


# --- Windows and pictures ----------------------------------------------------------------


def _windows(stack: Stack, sample: NDArray[Any]) -> list[Window]:
    """Return the windows people can choose: those of the file, the usual ones, and all values."""
    low, high = float(sample.min()), float(sample.max())

    def shows_something(window: Window) -> bool:
        _, center, width = window
        inside = np.abs(sample - center) < width / 2
        return bool(inside.mean() > 0.01)

    found = [w for w in stack.windows if shows_something(w)]
    if stack.suv:  # the usual ways to look at a PET, from nothing to so much
        usual = [(f"SUV 0 to {n}", n / 2 / stack.suv, n / stack.suv) for n in _SUV]
        found = usual + found
    if stack.unit == "HU":
        there = {(c, w) for _, c, w in found}
        found += [w for w in _CT if (w[1], w[2]) not in there]
    # What surrounds the patient is at the lowest value, and says nothing about the contrast.
    inside = sample[sample > low]
    if inside.size:
        a, b = (float(v) for v in np.percentile(inside, (1, 99.5)))
        found.append(("Contrast", (a + b) / 2, max(b - a, 1e-6)))
    found.append(("All values", (low + high) / 2, max(high - low, 1e-6)))
    return found


def shown_as(values: NDArray[Any], window: Window, *, is_inverted: bool) -> NDArray[np.uint8]:
    """Return values as gray, the way a window shows them."""
    _, center, width = window
    gray = np.clip((values - (center - width / 2)) * (255 / width), 0, 255)
    return (255 - gray if is_inverted else gray).astype(np.uint8)


def _says(gray: NDArray[np.uint8], place: float) -> float:
    """Return how much there is to see in a slice: how evenly its pixels use the shades of gray.

    Slices near the ends of a scan count less, as most of what matters is in its middle.
    """
    counts = np.bincount(gray.ravel() >> 3, minlength=32) / gray.size
    entropy = float(-(counts[counts > 0] * np.log2(counts[counts > 0])).sum())
    return entropy * (1 - 0.6 * abs(2 * place - 1))


def _picture(pixels: NDArray[np.uint8], spacing: Sequence[float] | None) -> Image.Image:
    """Return a slice in its true proportions, as pixels are not always square."""
    image = Image.fromarray(pixels)
    if spacing and abs(spacing[0] / spacing[1] - 1) > 0.01:
        width, height = image.size
        longer = max(spacing[0], spacing[1])
        size = round(width * spacing[0] / longer), round(height * spacing[1] / longer)
        image = image.resize((max(size[0], 1), max(size[1], 1)))
    return image


# --- Writing -----------------------------------------------------------------------------


def _letters(matrix: NDArray[np.float64]) -> dict[str, str]:
    """Return which side of the patient is where on the screen."""

    def towards(direction: NDArray[np.float64]) -> str:
        axis = int(np.abs(direction).argmax())
        return ("LR", "PA", "SI")[axis][int(direction[axis] < 0)]

    across, down, through = matrix[:3, 0], matrix[:3, 1], matrix[:3, 2]
    return {
        **{"left": towards(-across), "right": towards(across)},
        **{"top": towards(-down), "bottom": towards(down)},
        **{"first": towards(-through), "last": towards(through)},
    }


def _measured(stack: Stack, folder: Path) -> Measured:
    if stack.width * stack.height > _MOST_PIXELS:
        raise Unreadable("The slices of this scan are larger than the server opens")
    scale = None if stack.is_color else _scale_of(stack)
    step = max(stack.width // _SAMPLE, stack.height // _SAMPLE, 1)

    def pack(n: int) -> tuple[bytes, NDArray[Any], int, int]:
        stored = stack.load(n)
        if stored.shape[:2] != (stack.height, stack.width):
            raise Unreadable("The slices of this scan have different sizes")
        if scale is None:
            return _squeezed(np.array(stored)), stored[::step, ::step], 0, 255
        numbers = scale.pack(stored, stack.values[n])
        return _squeezed(numbers), numbers[::step, ::step], int(numbers.min()), int(numbers.max())

    parts, sizes, samples = folder / "slices.bin", [], []
    lowest, highest = 32767, -32768
    with parts.open("wb") as out, ThreadPoolExecutor(_TOGETHER) as pool:
        # A few at a time, so that a long scan does not wait in memory for the disk.
        for begin in range(0, stack.count, 32):
            for packed, sample, low, high in pool.map(
                pack, range(begin, min(begin + 32, stack.count))
            ):
                out.write(packed)
                sizes.append(len(packed))
                samples.append(sample)
                lowest, highest = min(lowest, low), max(highest, high)

    windows: list[Window] = []
    small = np.stack(samples)
    if scale is not None:
        real = small.astype(np.float32) * scale.slope + scale.intercept
        windows = _windows(stack, real)
        small = shown_as(real, windows[0], is_inverted=stack.is_inverted)
    start = 0
    if stack.fps is None and stack.count > 1:
        says = [_says(s, n / (stack.count - 1)) for n, s in enumerate(small)]
        start = int(np.argmax(says))
    chosen = stack.load(start)
    if scale is not None:
        values = scale.pack(chosen, stack.values[start]) * scale.slope + scale.intercept
        chosen = shown_as(values, windows[0], is_inverted=stack.is_inverted)
    origin = stack.origin
    picture = _picture(chosen, origin.spacing)

    header: dict[str, Any] = {
        "version": 1,
        "kind": stack.kind,
        "width": stack.width,
        "height": stack.height,
        "slices": stack.count,
        "color": stack.is_color,
        "start": start,
        "spacing": origin.spacing,
        "matrix": origin.matrix,
        "letters": _letters(origin.to_patient) if origin.matrix and not _unplaced(stack) else None,
    }
    if stack.positions:
        header["positions"] = stack.positions
    if stack.is_at_detector:
        header["at_detector"] = True
    if stack.fps:
        header["fps"] = stack.fps
    if scale is not None:
        ends = sorted(n * scale.slope + scale.intercept for n in (lowest, highest))
        header |= {
            "slope": scale.slope,
            "intercept": scale.intercept,
            "unit": stack.unit,
            "lowest": ends[0],
            "highest": ends[1],
            "inverted": stack.is_inverted,
            "windows": [
                {"name": name, "center": _short(center), "width": _short(width)}
                for name, center, width in windows
            ],
        }
        if stack.suv:
            header["suv"] = stack.suv
    files = {
        "view_key": _write(header, sizes, parts, folder),
        "thumb_key": save_thumbnail(picture, folder),
        "origin_key": folder / "origin.json",
    }
    files["origin_key"].write_text(origin.model_dump_json(exclude_none=True))
    values: dict[str, Any] = {
        "width": stack.width,
        "height": stack.height,
        "notes": stack.notes,
        "metadata": stack.meta | _sizes(origin, stack),
        "signals": {"slices": stack.count},
    }
    if stack.count > 1:
        values["frame_count"] = stack.count
    else:  # a stack looks like the next one of the same patient, and is no copy of it
        look = look_of(picture)
        values |= {"look": look, "phash": look_alike_hash(look)}
    if stack.fps:
        values |= {"fps": stack.fps, "duration_ms": round(stack.count * 1000 / stack.fps)}
    return Measured(values, files)


def _unplaced(stack: Stack) -> bool:
    return "This file does not say how the patient lies" in stack.notes


def _short(value: float) -> float:
    return float(f"{value:.6g}")


def _sizes(origin: Origin, stack: Stack) -> dict[str, float]:
    spacing = origin.spacing
    if not spacing:
        return {}
    found = {"pixel_mm": round(spacing[0], 3)}
    if stack.count > 1 and len(spacing) == 3:
        found["slice_mm"] = round(abs(spacing[2]), 3)
    return found


def _outward(start: int, count: int) -> Iterable[int]:
    """Return the slices from the first that people see outward."""
    return sorted(range(count), key=lambda n: (abs(n - start), n))


def _write(header: dict[str, Any], sizes: list[int], parts: Path, folder: Path) -> Path:
    """Put the slices behind the header, those that people see first in front."""
    begins = np.concatenate([[0], np.cumsum(sizes)])
    order = list(_outward(header["start"], len(sizes)))
    at, places = 0, [[0, 0]] * len(sizes)
    for n in order:
        places[n] = [at, sizes[n]]
        at += sizes[n]
    text = json.dumps(header | {"at": places}, separators=(",", ":")).encode()
    text += b" " * (-len(text) % 4)
    path = folder / "view.bin"
    with path.open("wb") as out, parts.open("rb") as made:
        out.write(b"OAVL" + struct.pack("<I", len(text)) + text)
        for n in order:
            made.seek(int(begins[n]))
            out.write(made.read(sizes[n]))
    parts.unlink()
    return path


def header_of(copy: bytes) -> tuple[dict[str, Any], int]:
    """Return the header of a copy, and where its slices begin."""
    (length,) = struct.unpack("<I", copy[4:8])
    return json.loads(copy[8 : 8 + length]), 8 + length


def _numbers(copy: bytes, header: dict[str, Any], start: int, n: int) -> NDArray[Any]:
    """Return a slice of a copy as it is stored: 16-bit numbers, or colors [row, column, 3]."""
    at, size = header["at"][n]
    raw = np.frombuffer(zlib.decompress(copy[start + at : start + at + size]), np.uint8)
    width, height = header["width"], header["height"]
    if header["color"]:
        planes = np.cumsum(raw.reshape(3, height, width), axis=-1, dtype=np.uint8)
        return np.moveaxis(planes, 0, -1)
    low, high = raw.reshape(2, height, width).astype(np.uint16)
    return np.cumsum(low | (high << 8), axis=1, dtype=np.uint16).view(np.int16)


def slice_of(copy: bytes, n: int) -> NDArray[Any]:
    """Return a slice of a copy as its values [row, column], or as colors [row, column, 3]."""
    header, start = header_of(copy)
    found = _numbers(copy, header, start, n)
    return found if header["color"] else found * header["slope"] + header["intercept"]


def png_of_copy(copy: bytes) -> bytes:
    """Return a scan of one picture as a PNG, in the window that it opens with."""
    header, _ = header_of(copy)
    pixels = slice_of(copy, 0)
    if not header["color"]:
        first = header["windows"][0]
        window = first["name"], first["center"], first["width"]
        pixels = shown_as(pixels, window, is_inverted=header["inverted"])
    out = io.BytesIO()
    Image.fromarray(pixels).save(out, "PNG")
    return out.getvalue()


def nifti_onto(copy: bytes, lead: NDArray[np.float64], onto: Origin) -> bytes:
    """Return a scan on the voxels of another one, as a .nii.gz that lies exactly on that.

    Values between voxels are mixed from the eight around them. What lies outside of the scan gets
    its lowest value.

    Args:
        copy: The copy of the scan.
        lead: The 4 x 4 matrix from (column, row, slice) of the other one to those of this one.
        onto: Where the voxels of the other one are.
    """
    header, start = header_of(copy)
    size = np.array([header["width"], header["height"], header["slices"]])
    voxels = np.empty((size[2], size[1], size[0]), np.int16)
    for n in range(size[2]):
        found = _numbers(copy, header, start, n)
        voxels[n] = found @ (0.299, 0.587, 0.114) if header["color"] else found
    slope, intercept = header.get("slope", 1.0), header.get("intercept", 0.0)
    outside = round((header.get("lowest", 0) - intercept) / slope)
    made = np.full((onto.slices, onto.height, onto.width), outside, np.int16)
    columns, rows = np.arange(onto.width), np.arange(onto.height)
    flat = lead[:3, 0, None, None] * columns + lead[:3, 1, None, None] * rows[:, None]
    for n in range(onto.slices):
        at = flat + (lead[:3, 2] * n + lead[:3, 3])[:, None, None]
        # Half a voxel beyond the middle of the last one is still a part of it.
        inside = ((at > -0.5 - 1e-6) & (at < (size - 0.5 + 1e-6)[:, None, None])).all(0)
        if inside.any():
            made[n][inside] = np.rint(_mixed(voxels, at[:, inside]))
    if onto.nifti:
        about = onto.nifti.header_bytes
    else:
        shape = onto.width, onto.height, onto.slices
        about = nifti.new_header(shape, onto.to_patient if onto.matrix else None)
    return nifti.packed(about, onto.as_in_file(made), (slope, intercept))


def values_at(copy: bytes, at: NDArray[np.float64]) -> NDArray[np.float64]:
    """Return the values of a scan at places, without those that lie outside of it.

    Args:
        copy: The copy of the scan.
        at: The places as [3, n]: column, row and slice, which can lie between voxels.
    """
    header, start = header_of(copy)
    size = np.array([header["width"], header["height"], header["slices"]])[:, None]
    at = at[:, ((at > -0.5) & (at < size - 0.5)).all(0)]
    if not at.size:
        return np.empty(0)
    first, last = np.clip([np.floor(at[2].min()), np.ceil(at[2].max())], 0, size[2] - 1).astype(int)
    voxels = np.stack([_numbers(copy, header, start, n) for n in range(first, last + 1)])
    return _mixed(voxels, at - [[0], [0], [first]]) * header["slope"] + header["intercept"]


def _mixed(voxels: NDArray[np.int16], at: NDArray[np.float64]) -> NDArray[np.float32]:
    """Return the values at some places (column, row, slice), between the voxels around each."""
    size = np.array(voxels.shape[::-1])[:, None]
    at = np.clip(at, 0, size - 1)
    low = np.minimum(np.floor(at + 1e-6).astype(np.intp), np.maximum(size - 2, 0))
    part = np.clip(at - low, 0, 1).astype(np.float32)
    high = np.minimum(low + 1, size - 1)
    found = np.zeros(at.shape[1], np.float32)
    for corner in range(8):
        ends = [(corner >> axis) & 1 for axis in range(3)]
        weight = np.prod([part[a] if ends[a] else 1 - part[a] for a in range(3)], axis=0)
        x, y, z = (high[a] if ends[a] else low[a] for a in range(3))
        found += weight * voxels[z, y, x]
    return found


def nifti_of_copy(copy: bytes, origin: Origin) -> bytes:
    """Return a scan that came as DICOM as a .nii.gz with its values. Colors become gray."""
    header, start = header_of(copy)
    shape = origin.slices, origin.height, origin.width
    voxels = np.empty(shape, np.uint8 if header["color"] else np.int16)
    for n in range(origin.slices):
        found = _numbers(copy, header, start, n)
        voxels[n] = found @ (0.299, 0.587, 0.114) if header["color"] else found
    size = origin.width, origin.height, origin.slices
    about = nifti.new_header(size, origin.to_patient if origin.matrix else None)
    scale = (1.0, 0.0) if header["color"] else (header["slope"], header["intercept"])
    return nifti.packed(about, origin.as_in_file(voxels), scale)
