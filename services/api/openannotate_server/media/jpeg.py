"""The two kinds of JPEG in scans that no library with a permissive license decodes.

Lossless JPEG is what many hospitals store. Its pixels are the difference to a neighbor, written
as Huffman codes one after the other. Python would be far too slow to read those one by one, so the
length of the code that would begin at every bit is looked up at once with numpy, and only the walk
from code to code is a loop. A slice of 512 x 512 takes about 50 ms.

JPEG with 12 bits, which some older scanners write, is read by ffmpeg.
"""

import itertools
import shutil
import subprocess
from dataclasses import dataclass, field

import numpy as np
from numpy.typing import NDArray
from pydicom import uid
from pydicom.pixels.decoders import (
    JPEGExtended12BitDecoder,
    JPEGLosslessDecoder,
    JPEGLosslessSV1Decoder,
)
from pydicom.pixels.decoders.base import DecodeRunner

_LOSSLESS = (uid.JPEGLossless, uid.JPEGLosslessSV1)
_SECONDS = 60

# pydicom asks for these two names.
DECODER_DEPENDENCIES = {uid.JPEGExtended12Bit: ("ffmpeg",), **dict.fromkeys(_LOSSLESS, ("numpy",))}


def is_available(syntax: str) -> bool:
    """Return whether this module decodes a transfer syntax."""
    return syntax in _LOSSLESS or shutil.which("ffmpeg") is not None


def register() -> None:
    """Have pydicom use these decoders."""
    for decoder, function in (
        (JPEGLosslessDecoder, "decode_lossless"),
        (JPEGLosslessSV1Decoder, "decode_lossless"),
        (JPEGExtended12BitDecoder, "decode_12_bits"),
    ):
        decoder.add_plugin("openannotate", (__name__, function))


def decode_12_bits(data: bytes, runner: DecodeRunner) -> bytes:
    """Decode a gray JPEG of 12 bits a pixel with ffmpeg.

    Raises:
        ValueError: If ffmpeg cannot read it.
    """
    if runner.samples_per_pixel != 1 or runner.bits_stored <= 8:
        raise ValueError("only gray pictures of 12 bits come here")
    options = ("-v", "error", "-f", "mjpeg", "-i", "-", "-f", "rawvideo", "-pix_fmt", "gray16le")
    done = subprocess.run(  # noqa: S603  # nothing in the command comes from the file
        [shutil.which("ffmpeg") or "ffmpeg", *options, "-"],
        input=data,
        capture_output=True,
        timeout=_SECONDS,
    )
    pixels = np.frombuffer(done.stdout, "<u2")
    if pixels.size != runner.rows * runner.columns:
        raise ValueError("this JPEG is damaged")
    return (pixels >> 4).tobytes()  # ffmpeg fills all 16 bits


def decode_lossless(data: bytes, runner: DecodeRunner) -> bytes:
    """Decode a lossless JPEG, see lossless_pixels."""
    pixels = lossless_pixels(data)
    runner.set_option("planar_configuration", 0)
    small = runner.bits_allocated == 8
    return pixels.astype(np.uint8 if small else np.dtype("<u2")).tobytes()


@dataclass
class _Codes:
    """A Huffman table: for the next 16 bits, how long the code is and the size it stands for."""

    lengths: NDArray[np.uint8]
    sizes: NDArray[np.uint8]


@dataclass
class _Frame:
    precision: int = 0
    rows: int = 0
    columns: int = 0
    parts: list[int] = field(default_factory=list)  # the ids of the colors
    interval: int = 0  # pixels until the prediction begins again
    tables: dict[int, _Codes] = field(default_factory=dict)


def lossless_pixels(data: bytes) -> NDArray[np.uint16]:
    """Return the pixels of a lossless JPEG as [row, column, color].

    Raises:
        ValueError: If it is damaged, or is not a lossless JPEG.
    """
    frame = _Frame()
    pixels: NDArray[np.uint16] | None = None
    at = 2
    while at + 4 <= len(data):
        if data[at] != 0xFF:
            raise ValueError("this JPEG is damaged")
        marker = data[at + 1]
        if marker == 0xFF:  # filling
            at += 1
            continue
        if marker == 0xD9:
            break
        length = int.from_bytes(data[at + 2 : at + 4])
        body, at = data[at + 4 : at + 2 + length], at + 2 + length
        if marker == 0xC3:
            frame.precision, frame.rows, frame.columns = (
                body[0],
                int.from_bytes(body[1:3]),
                int.from_bytes(body[3:5]),
            )
            frame.parts = [body[6 + 3 * i] for i in range(body[5])]
            if any(body[7 + 3 * i] != 0x11 for i in range(body[5])):
                raise ValueError("this JPEG has colors of different sizes")
            pixels = np.zeros((frame.rows, frame.columns, len(frame.parts)), np.uint16)
        elif marker == 0xC4:
            _read_tables(body, frame)
        elif marker == 0xDD:
            frame.interval = int.from_bytes(body[:2])
        elif marker == 0xDA:
            if pixels is None:
                raise ValueError("this is not a lossless JPEG")
            at = _read_scan(data, at, body, frame, pixels)
    if pixels is None:
        raise ValueError("this is not a lossless JPEG")
    return pixels


def _read_tables(body: bytes, frame: _Frame) -> None:
    at = 0
    while at + 17 <= len(body):
        number, counts = body[at] & 15, body[at + 1 : at + 17]
        sizes = body[at + 17 : at + 17 + sum(counts)]
        at += 17 + sum(counts)
        lengths_of, sizes_of = np.zeros(1 << 16, np.uint8), np.zeros(1 << 16, np.uint8)
        code, n = 0, 0
        for length, count in enumerate(counts, 1):
            for _ in range(count):
                start, end = code << (16 - length), (code + 1) << (16 - length)
                lengths_of[start:end], sizes_of[start:end] = length, sizes[n]
                code, n = code + 1, n + 1
            code <<= 1
        frame.tables[number] = _Codes(lengths_of, sizes_of)


def _read_scan(
    data: bytes, at: int, header: bytes, frame: _Frame, pixels: NDArray[np.uint16]
) -> int:
    """Read the pixels of one scan, and return where the next marker is."""
    count = header[0]
    places = [frame.parts.index(header[1 + 2 * i]) for i in range(count)]
    tables = [frame.tables[header[2 + 2 * i] >> 4] for i in range(count)]
    predictor, shift = header[1 + 2 * count], header[3 + 2 * count] & 15
    pieces, end = _pieces(data, at)
    rows = frame.interval // frame.columns if frame.interval else frame.rows
    if rows < 1 or rows * frame.columns != (frame.interval or frame.rows * frame.columns):
        raise ValueError("this JPEG begins again in the middle of a row")
    for n, top in enumerate(range(0, frame.rows, rows)):
        strip = pixels[top : top + rows]
        found = _differences(pieces[n], strip.shape[0] * strip.shape[1], tables)
        for i, place in enumerate(places):
            differences = found[:, i].reshape(strip.shape[:2])
            differences[:1, :1] += np.uint16(1 << (frame.precision - shift - 1))
            strip[..., place] = _summed(differences, predictor) << shift
    return end


def _pieces(data: bytes, at: int) -> tuple[list[bytes], int]:
    """Split the pixels at the places where the prediction begins again, and find their end."""
    pieces, start = [], at
    while (at := data.find(b"\xff", at)) >= 0 and at + 1 < len(data):
        following = data[at + 1]
        if following == 0 or following == 0xFF:
            at += 2 if following == 0 else 1
            continue
        pieces.append(data[start:at].replace(b"\xff\x00", b"\xff"))
        if not 0xD0 <= following <= 0xD7:
            return pieces, at
        at = start = at + 2
    return [*pieces, data[start:].replace(b"\xff\x00", b"\xff")], len(data)


def _differences(data: bytes, count: int, tables: list[_Codes]) -> NDArray[np.uint16]:
    """Return the numbers in some bits, for each pixel and color."""
    raw = np.frombuffer(data + b"\xff\xff\xff\xff\xff\xff", np.uint8).astype(np.uint32)
    words = (raw[:-2] << 16) | (raw[1:-1] << 8) | raw[2:]  # 24 bits from each byte on
    following = np.empty((len(words), 8), np.uint16)  # 16 bits from each bit on
    for bit in range(8):
        following[:, bit] = (words >> (8 - bit)) & 0xFFFF
    following = following.ravel()
    # A difference of 32,768 has no bits after its code.
    steps = [
        np.where(t.lengths > 0, t.lengths + np.where(t.sizes == 16, 0, t.sizes), 0)
        .astype(np.uint8)[following]
        .tobytes()
        for t in tables
    ]
    places = _walk(steps, count)
    found = np.empty((count, len(tables)), np.uint16)
    for i, table in enumerate(tables):
        code = following[places[i]]
        size = table.sizes[code].astype(np.int64)
        if not table.lengths[code].all():
            raise ValueError("this JPEG is damaged")
        begin = places[i] + table.lengths[code]
        value = following[np.minimum(begin, following.size - 1)].astype(np.int64) >> (16 - size)
        # Numbers whose first bit is 0 are negative.
        value -= np.where((size > 0) & (value < (1 << np.maximum(size - 1, 0))), (1 << size) - 1, 0)
        found[:, i] = np.where(size == 16, 1 << 15, value) & 0xFFFF
    return found


def _walk(steps: list[bytes], count: int) -> list[NDArray[np.int64]]:
    """Return at which bit each code begins, for each color."""
    at, places = 0, [[0] * count for _ in steps]
    try:
        if len(steps) == 1:
            (step,), (place,) = steps, places
            for n in range(count):
                place[n] = at
                at += step[at]
        else:
            for n in range(count):
                for step, place in zip(steps, places, strict=True):
                    place[n] = at
                    at += step[at]
    except IndexError as exc:
        raise ValueError("this JPEG is cut off") from exc
    return [np.array(place, np.int64) for place in places]


def _summed(d: NDArray[np.uint16], predictor: int) -> NDArray[np.uint16]:
    """Turn differences into pixels. All sums are modulo 65,536, as the standard wants."""
    if predictor == 1:
        d[:, 0] = np.cumsum(d[:, 0], dtype=np.uint16)
        return np.cumsum(d, axis=1, dtype=np.uint16)
    d[0] = np.cumsum(d[0], dtype=np.uint16)
    if predictor == 2:
        return np.cumsum(d, axis=0, dtype=np.uint16)
    d[:, 0] = np.cumsum(d[:, 0], dtype=np.uint16)
    for above, row in itertools.pairwise(d):
        if predictor == 3:
            row[1:] += above[:-1]
        elif predictor == 4:
            row[1:] += above[1:] - above[:-1]
            row[:] = np.cumsum(row, dtype=np.uint16)
        elif predictor == 5:
            half = (above[1:].astype(np.int32) - above[:-1]) >> 1
            row[1:] += half.astype(np.uint16)
            row[:] = np.cumsum(row, dtype=np.uint16)
        else:
            _one_by_one(above.tolist(), row, is_mean=predictor == 7)
    return d


def _one_by_one(above: list[int], row: NDArray[np.uint16], *, is_mean: bool) -> None:
    """Sum a row whose predictors round what depends on the pixel before."""
    values = row.tolist()
    left = values[0]
    for x in range(1, len(values)):
        up, corner = above[x], above[x - 1]
        guess = (left + up) >> 1 if is_mean else up + ((left - corner) >> 1)
        left = values[x] = (values[x] + guess) & 0xFFFF
    row[:] = values
