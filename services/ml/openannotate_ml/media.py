"""Reading videos, recordings and PDF pages.

Videos and sound are decoded by the ffmpeg program. As a separate process, a damaged file cannot
take the server down with it.
"""

import ctypes
import json
import subprocess
import threading
from collections.abc import Iterator, Sequence
from contextlib import contextmanager
from functools import lru_cache
from pathlib import Path
from typing import BinaryIO

import numpy as np
import pypdfium2
import pypdfium2.raw as pdfium
from fastapi import HTTPException
from numpy.typing import NDArray
from PIL import Image

from openannotate_ml.tables import Placed

SAMPLE_RATE = 16_000
LOUD_MS = 20  # how long the moments of loudness are
_ALIKE = 0.8  # how much alike the loudness of channels is that hold the same
_SILENT = 0.001  # a channel whose loudness changes less has nothing on it
_MOST_CHANNELS = 8
_PIXELS_PER_POINT = 200 / 72  # 200 dots per inch, where small print is still readable
_pdfium = threading.Lock()  # PDFium crashes when two threads use it
_BACKWARDS = 32  # frames held in memory at a time while reading backwards
# Playlists are missing on purpose: they can point ffmpeg at other files and hosts.
_FORMATS = "mov,matroska,avi,mpegts,mpeg,mpegvideo,flv,asf,ogg,wav,w64,mp3,flac,aac,aiff,amr,caf"
_INPUT = ["-protocol_whitelist", "file", "-format_whitelist", _FORMATS]


@contextmanager
def _ffmpeg(before: Sequence[str], path: Path, after: Sequence[str]) -> Iterator[BinaryIO]:
    """Run ffmpeg on a file and give its output, however much of it is read."""
    quiet = ["ffmpeg", "-nostdin", "-loglevel", "error"]
    command = [*quiet, *before, *_INPUT, "-i", f"file:{path}", *after, "-"]
    process = subprocess.Popen(  # noqa: S603
        command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL
    )
    assert process.stdout
    try:
        yield process.stdout
    finally:
        process.kill()
        process.stdout.close()
        process.wait()


def _probe(path: Path, stream: str, entries: str) -> dict:
    command = ["ffprobe", "-loglevel", "error", *_INPUT, "-select_streams", stream]
    command += ["-show_entries", entries, "-of", "json", f"file:{path}"]
    done = subprocess.run(command, capture_output=True, check=False)  # noqa: S603
    return json.loads(done.stdout or b"{}")


@lru_cache(maxsize=16)
def _timing(path: Path, _written: int) -> tuple[list[float], dict]:
    """Return when each frame is shown, and what the file says about itself.

    A run asks about many frames of one video, each by itself. Of an hour, this takes seconds.
    """
    found = _probe(path, "v:0", "packet=pts_time,flags:format=start_time,format_name")
    # D marks what is decoded but never shown, such as what an editor cut from the start.
    times = sorted(
        float(p["pts_time"])
        for p in found.get("packets", [])
        if "pts_time" in p and "D" not in p["flags"]
    )
    return times, found.get("format", {})


class Video:
    """Frames of a video by number, the way a browser counts and shows them.

    Reading the time of every frame first, without decoding, makes the numbers right in files
    whose frame rate changes, and makes it possible to start in the middle.
    """

    def __init__(self, path: Path) -> None:
        self._path = path
        self._times, about = _timing(path, path.stat().st_mtime_ns)
        self._start = float(about.get("start_time", 0))  # ffmpeg looks for times counted from it
        # Only these know where each frame is. In others, ffmpeg guesses and may land too late.
        self._has_index = about.get("format_name", "").startswith(("mov", "matroska"))
        self.frame_count = len(self._times)
        if not self._times:
            raise HTTPException(422, "This is not a video the model can open.")

    def frame(self, number: int) -> Image.Image:
        """Return one frame."""
        return next(self.frames(number, number))

    def frames(self, first: int, last: int) -> Iterator[Image.Image]:
        """Yield the frames from first to last, both included, backwards when last is earlier."""
        for number in (first, last):
            if not 0 <= number < self.frame_count:
                raise HTTPException(
                    422, f"Frame {number} does not exist: the video has {self.frame_count} frames."
                )
        if first <= last:
            yield from self._forwards(first, last)
            return
        for end in range(first, last - 1, -_BACKWARDS):
            yield from reversed(list(self._forwards(max(end - _BACKWARDS + 1, last), end)))

    def _forwards(self, first: int, last: int) -> Iterator[Image.Image]:
        seek, options = [], ["-map", "0:v:0"]
        if first:
            # Halfway between two frames, so that rounding does not matter.
            start = (self._times[first] + self._times[first - 1]) / 2
            early = start - self._start - (0 if self._has_index else 10)
            seek = ["-copyts", "-ss", f"{max(early, 0):.6f}"]
            options += ["-vf", f"select=gte(t\\,{start:.6f})"]
        count = last - first + 1
        options += ["-frames:v", str(count), "-fps_mode", "passthrough"]
        latest = None
        with _ffmpeg(seek, self._path, [*options, "-f", "image2pipe", "-c:v", "ppm"]) as output:
            for _ in range(count):
                # A damaged frame at the end is missing. The one before it stands in for it.
                latest = _read_ppm(output) or latest
                if latest is None:
                    raise HTTPException(422, "The video could not be read at this frame.")
                yield latest


def _read_ppm(file: BinaryIO) -> Image.Image | None:
    """Read one picture: "P6", width and height, 255, each on a line, then the pixels."""
    if not file.readline():
        return None
    width, height = map(int, file.readline().split())
    file.readline()
    pixels = file.read(width * height * 3)
    if len(pixels) < width * height * 3:
        return None
    return Image.frombytes("RGB", (width, height), pixels)


def sound(
    path: Path,
    start_ms: int = 0,
    end_ms: int | None = None,
    channel: int | None = None,
    rate: int = SAMPLE_RATE,
) -> Iterator[NDArray]:
    """Yield the sound of a recording or video in pieces of a second, as one channel.

    The first sample is the one at start_ms. Without a channel, it is all of them together. rate
    is how many samples a second has. What is higher than half of it is lost.
    """
    if not _channels(path):
        raise HTTPException(422, "This file has no sound the model can open.")
    only = "" if channel is None else f"pan=mono|c0=c{channel},"
    options = ["-af", f"{only}aresample=async=1:first_pts=0", "-ac", "1"]
    for piece in _samples(path, start_ms, end_ms, options, rate=rate):
        yield np.frombuffer(piece, np.float32)


def loudness(path: Path, start_ms: int = 0, end_ms: int | None = None) -> NDArray | None:
    """Return how loud every 20 ms of each channel is, if channels hold different things.

    That is so when everybody has a microphone, or each side of a call a channel. In music and
    films, all channels are loud at the same time, and then this returns None. OpenAnnotate decides
    the same way whether it shows a waveform for each channel.
    """
    channels = _channels(path)
    if not 2 <= channels <= _MOST_CHANNELS:
        return None
    each = SAMPLE_RATE * LOUD_MS // 1000
    options = ["-af", "aresample=async=1:first_pts=0"]
    parts = []
    rest = np.empty((0, channels), np.float32)
    for piece in _samples(path, start_ms, end_ms, options, channels):
        new = np.concatenate([rest, np.frombuffer(piece, np.float32).reshape(-1, channels)])
        whole = len(new) // each * each
        parts.append(np.abs(new[:whole]).reshape(-1, each, channels).max(1))
        rest = new[whole:]
    loud = np.concatenate(parts).T if parts else np.empty((channels, 0))
    heard = [one for one in loud if len(one) and one.std() > _SILENT]
    if len(heard) < 2 or np.corrcoef(heard).min() >= _ALIKE:
        return None
    return loud


def _channels(path: Path) -> int:
    """Return how many channels the sound of a file has. 0 when it has no sound."""
    [stream] = _probe(path, "a:0", "stream=channels").get("streams") or [{}]
    return stream.get("channels", 0)


def _samples(
    path: Path,
    start_ms: int,
    end_ms: int | None,
    options: list[str],
    channels: int = 1,
    rate: int = SAMPLE_RATE,
) -> Iterator[bytes]:
    """Yield a second after the other, as ffmpeg decodes it with these options."""
    part = ["-ss", str(start_ms / 1000)] if start_ms else []
    if end_ms is not None:
        part += ["-t", str((end_ms - start_ms) / 1000)]
    # The filter fills gaps with silence, so that sound which starts late keeps its time.
    options = ["-map", "0:a:0", *options, "-ar", str(rate), "-f", "f32le"]
    each = 4 * channels
    with _ffmpeg(part, path, options) as output:
        while piece := output.read(each * rate):
            yield piece[: len(piece) // each * each]


@contextmanager
def _pdf(path: Path) -> Iterator[pypdfium2.PdfDocument]:
    """Open a PDF, and keep others from using PDFium until the end."""
    with _pdfium:
        try:
            document = pypdfium2.PdfDocument(path)
        except pypdfium2.PdfiumError as error:
            raise HTTPException(422, "This is not a PDF the model can open.") from error
        with document:
            yield document


def pages(path: Path, only: int | None = None) -> Iterator[tuple[int, Image.Image, float]]:
    """Yield the pages of a PDF: the number, the picture, and its pixels per point."""
    with _pdf(path) as document:
        count = len(document)
    if only is not None and not 0 <= only < count:
        raise HTTPException(422, f"Page {only} does not exist: there are {count}.")
    for number in range(count) if only is None else [only]:
        with _pdf(path) as document:
            page = document[number]
            # Posters and plans are drawn smaller, to stay within what the model reads.
            scale = min(_PIXELS_PER_POINT, 6000 / max(page.get_size()))
            picture = page.render(scale=scale).to_pil().convert("RGB")
        yield number, picture, scale


def text_in(
    path: Path, number: int, boxes: Sequence[tuple[float, float, float, float]]
) -> list[str]:
    """Return what a PDF itself says is written in some boxes of a page, line by line.

    Args:
        path: The PDF.
        number: Of the page, from 0.
        boxes: x, y, width and height in points, from the top left of the page as it is shown.
    """
    with _pdf(path) as document:
        page = document[number]
        text = page.get_textpage()
        if not text.count_chars():
            return [""] * len(boxes)
        found = []
        for x, y, w, h in boxes:
            corners = [_in_the_file(page, *corner) for corner in ((x, y), (x + w, y + h))]
            (x0, x1), (y0, y1) = map(sorted, zip(*corners, strict=True))
            said = text.get_text_bounded(left=x0, bottom=y0, right=x1, top=y1)
            # PDFium puts a 2 where a word goes on in the next line.
            lines = said.replace("\x02", "-\n").replace("\0", "").splitlines()
            found.append("\n".join(line for line in map(str.strip, lines) if line))
        return found


def words_in(path: Path, number: int) -> list[Placed]:
    """Return the words that a PDF itself has on a page, with their places in points."""
    found: list[tuple[str, list[tuple[float, float, float, float]]]] = [("", [])]
    with _pdf(path) as document:
        page = document[number]
        text = page.get_textpage()
        box = pdfium.FS_RECTF()
        for n in range(text.count_chars()):
            letter = chr(pdfium.FPDFText_GetUnicode(text, n))
            if letter.isspace() or not letter.isprintable():
                found.append(("", []))
                continue
            pdfium.FPDFText_GetLooseCharBox(text, n, ctypes.byref(box))
            said, boxes = found[-1]
            found[-1] = said + letter, [*boxes, (box.left, box.top, box.right, box.bottom)]
        words = []
        for said, boxes in found:
            if said:
                x0, x1 = min(b[0] for b in boxes), max(b[2] for b in boxes)
                y0, y1 = min(b[3] for b in boxes), max(b[1] for b in boxes)
                corners = [_as_shown(page, *corner) for corner in ((x0, y0), (x1, y1))]
                (left, right), (top, bottom) = map(sorted, zip(*corners, strict=True))
                words.append(Placed(said, left, top, right, bottom))
        return words


def _as_shown(page: pypdfium2.PdfPage, x: float, y: float) -> tuple[float, float]:
    """Turn a place of the file into one on the page as it is shown, the other way around."""
    across, down = ctypes.c_int(), ctypes.c_int()
    width, height = page.get_size()
    fine = 100
    pdfium.FPDF_PageToDevice(
        page,
        *(0, 0, round(width * fine), round(height * fine), 0),
        *(x, y),
        *(ctypes.byref(across), ctypes.byref(down)),
    )
    return across.value / fine, down.value / fine


def _in_the_file(page: pypdfium2.PdfPage, x: float, y: float) -> tuple[float, float]:
    """Turn a place on a page as it is shown into one of the file, which can lie on its side."""
    across, down = ctypes.c_double(), ctypes.c_double()
    width, height = page.get_size()
    fine = 100  # it takes whole numbers
    pdfium.FPDF_DeviceToPage(
        page,
        *(0, 0, round(width * fine), round(height * fine), 0),
        *(round(x * fine), round(y * fine)),
        *(ctypes.byref(across), ctypes.byref(down)),
    )
    return across.value, down.value
