"""Video and sound, measured and converted by ffprobe and ffmpeg.

Labels on video are frame numbers, and every editor finds frame n at the time n / fps. That only
holds when the frames lie on such a grid, starting at zero, so the time of each frame is read.
Videos that do not fit the grid are copied onto one, and so are those that browsers cannot play.
"""

import asyncio
import io
import json
import logging
import os
import re
import shutil
from collections.abc import AsyncGenerator, AsyncIterator, Sequence
from contextlib import asynccontextmanager
from dataclasses import dataclass
from fractions import Fraction
from itertools import pairwise
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray
from PIL import Image

from openannotate_server.media.files import Measured, Unreachable, Unreadable, name_of, unreadable
from openannotate_server.media.images import THUMB_SIDE, save_thumbnail

log = logging.getLogger(__name__)

# Playlists are left out on purpose: they make ffmpeg open other files of the server.
_FORMATS = (
    "mov,matroska,avi,mpegts,mpeg,mpegvideo,m4v,h264,hevc,asf,flv,mxf,ivf,dv,ogg,"
    "wav,w64,mp3,aac,flac,aiff,amr,ac3,eac3,caf,au,wv,ape,dts,gsm"
)
# AV1 is missing here because most Macs and iPhones cannot decode it.
_VIDEO_CODECS = {"mov": {"h264"}, "matroska": {"vp8", "vp9"}}
_AUDIO_CODECS = {
    "wav": {"pcm_u8", "pcm_s16le", "pcm_s24le", "pcm_f32le"},
    "mp3": {"mp3"},
    "flac": {"flac"},
    "ogg": {"vorbis", "opus"},
    "mov": {"aac", "mp3"},
    "matroska": {"vorbis", "opus"},
}
_COMMON_RATES = [
    *(Fraction(n * 1000, 1001) for n in (24, 30, 60, 120)),
    *(Fraction(n) for n in (5, 10, 12, 15, 20, 24, 25, 30, 48, 50, 60, 90, 100, 120)),
]
# How far a frame may lie from its place on the grid, in frames. At a half it would be mistaken
# for its neighbor, and containers round times to a millisecond.
_OFF_GRID = 0.25
_LONGEST_COPY_SIDE = 3840  # more than browsers decode smoothly

_PEAKS_RATE = 16_000  # and what has more than music keeps all: nothing else is heard of a bat
_MUSIC_RATE = 48_000
_PLAYED_RATES = (8_000, 384_000)  # samples a second of what browsers play. Whales have 100
# Channels are shown apart when the loudness of two of them has less than this in common, as a
# correlation: 0.2 for the headsets of four people in one room, 0.9 and more for music in stereo.
_ALIKE = 0.8
_SILENT = 33  # of 32,768: a channel that changes less than this has nothing on it
_QUIET = 32_768 // 8  # the loudest part is below this, so 8 bits would leave little of it
_MOST_CHANNELS = 16
_BARS = 160  # in the picture of a recording
_SOUND = "#00929e"  # seen on light and on dark

# Each conversion already uses several processors.
_converting = asyncio.Semaphore(max((os.cpu_count() or 1) // 4, 1))
# Recordings that are measured at once. Each starts two or three programs, which holds up the
# requests that this process answers: by 80 to 110 ms with 32 at once, and by 8 ms with 6, which
# are nearly as fast.
_measuring = asyncio.Semaphore(max((os.cpu_count() or 1) // 2, 1))
# Parts of recordings that are read at once for people who look at a spectrogram.
_listening = asyncio.Semaphore(4)


def _input(address: str) -> list[str]:
    """Return the options that open a file, and nothing but that file."""
    limits = ["-format_whitelist", _FORMATS]
    if address.startswith("file:"):
        return [*limits, "-protocol_whitelist", "file", "-i", address]
    waiting = ["-rw_timeout", "30000000"]  # microseconds without any data
    return [*limits, "-protocol_whitelist", "http,tcp", *waiting, "-i", address]


def _error(stderr: bytes, media_type: str) -> Exception:
    """Return what the output of ffmpeg means. It is not shown: it names files of the server."""
    said = stderr.decode(errors="replace")
    if "Unknown encoder" in said:
        return Unreadable(
            "The ffmpeg on the server cannot write H.264 and AAC. Install one with libx264"
        )
    if "No space left" in said:
        return Unreachable("The server has no disk space left to convert this file")
    if re.search(r"HTTP error 5|Server returned 5|timed out|Connection re|Network is", said):
        return Unreachable("The connection to the storage of this file broke off")
    return unreadable(media_type)


@asynccontextmanager
async def _running(program: str, *arguments: str) -> AsyncIterator[asyncio.subprocess.Process]:
    """Run a program for as long as the context lasts, and never longer."""
    path = shutil.which(program)
    if path is None:
        raise Unreadable(
            f"Video and sound need {program}, which is not installed on the server. Install "
            "ffmpeg (apt install ffmpeg, or brew install ffmpeg), then process this file again"
        )
    direct = ",".join(filter(None, [os.environ.get("no_proxy"), "127.0.0.1"]))
    process = await asyncio.create_subprocess_exec(
        path,
        *("-v", "error"),
        *arguments,
        stdin=asyncio.subprocess.DEVNULL,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        env=os.environ | {"no_proxy": direct},
    )
    try:
        yield process
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()


async def _run(program: str, *arguments: str, media_type: str) -> bytes:
    """Run a program to its end and return what it printed."""
    async with _running(program, *arguments) as process:
        stdout, stderr = await process.communicate()
    if process.returncode:
        raise _error(stderr, media_type)
    return stdout


@dataclass
class _Probe:
    """What a file says about itself."""

    format: str
    brand: str
    duration: float
    video: dict[str, Any] | None
    audio: dict[str, Any] | None


async def _probe(address: str, media_type: str) -> _Probe:
    arguments = ("-of", "json", "-show_format", "-show_streams", *_input(address))
    found = json.loads(await _run("ffprobe", *arguments, media_type=media_type))
    streams = found.get("streams", [])
    pictures = [
        s
        for s in streams
        if s.get("codec_type") == "video"
        and s.get("width")
        and not s.get("disposition", {}).get("attached_pic")  # the cover of an album
    ]
    sounds = [s for s in streams if s.get("codec_type") == "audio" and s.get("sample_rate")]
    return _Probe(
        format=found["format"]["format_name"].split(",")[0],
        brand=found["format"].get("tags", {}).get("major_brand", "").strip(),
        duration=float(found["format"].get("duration") or 0),
        video=pictures[0] if pictures else None,
        audio=sounds[0] if sounds else None,
    )


# --- Video -------------------------------------------------------------------------------


@dataclass
class _Frames:
    """When the frames of a video are shown, in seconds."""

    times: np.ndarray
    trimmed: bool  # the container hides some frames, which not every browser respects


async def _frames(address: str, video: dict[str, Any], media_type: str) -> _Frames:
    """Read the time of every frame. This reads the file once, but decodes nothing."""
    entries = ("-of", "csv=p=0", "-show_entries", "packet=pts_time,dts_time,flags")
    stream = ("-select_streams", str(video["index"]))
    printed = await _run("ffprobe", *stream, *entries, *_input(address), media_type=media_type)
    return await asyncio.to_thread(_parse_frames, printed.decode(), video, media_type)


def _parse_frames(printed: str, video: dict[str, Any], media_type: str) -> _Frames:
    rows = [line.split(",")[:3] for line in printed.splitlines() if line.count(",") >= 2]
    shown = [row for row in rows if "D" not in row[2]]
    promised = int(video.get("nb_frames") or 0)
    if not shown:
        raise unreadable(media_type)
    if promised > len(rows) + 1:
        raise Unreadable(
            f"This {name_of(media_type)} is cut off: only {len(rows):,} of its {promised:,} "
            "frames are in the file"
        )
    column = 0 if all(row[0] != "N/A" for row in shown) else 1
    times = sorted(float(row[column]) for row in shown if row[column] != "N/A")
    return _Frames(np.array(times), trimmed=len(shown) < len(rows))


def _steady_rate(times: np.ndarray, video: dict[str, Any]) -> Fraction | None:
    """Return the frame rate whose grid the frames follow, or None when the rate varies."""
    candidates = []
    for name in ("r_frame_rate", "avg_frame_rate"):
        above, _, below = str(video.get(name, "0/0")).partition("/")
        if int(above) and int(below):
            candidates.append(Fraction(int(above), int(below)))
    if len(times) > 1 and times[-1] > times[0]:
        measured = (len(times) - 1) / (times[-1] - times[0])
        candidates.append(Fraction(float(measured)).limit_denominator(1001))
    for rate in candidates:
        off = (times - times[0]) * float(rate) - np.arange(len(times))
        if np.abs(off).max() < _OFF_GRID:
            return rate
    return None


def _rate_for_copy(times: np.ndarray) -> Fraction:
    """Return the usual frame rate that is closest to that of a video whose rate varies."""
    steps = np.diff(times)
    steps = steps[steps > 0]
    usual = 1 / float(np.median(steps)) if len(steps) else 30
    return min(_COMMON_RATES, key=lambda rate: abs(float(rate) - usual))


def _upright_size(video: dict[str, Any]) -> tuple[int, int]:
    """Return width and height as players show the video, after its rotation."""
    width, height = int(video["width"]), int(video["height"])
    rotation = next((s["rotation"] for s in video.get("side_data_list", []) if "rotation" in s), 0)
    return (height, width) if round(float(rotation)) % 180 == 90 else (width, height)


def _browsers_play(probe: _Probe, media_type: str) -> bool:
    """Return whether every current browser plays the picture and the sound of a video."""
    video, audio = probe.video, probe.audio
    assert video is not None
    if video["codec_name"] not in _VIDEO_CODECS.get(probe.format, ()):
        return False
    if video.get("pix_fmt") not in ("yuv420p", "yuvj420p"):
        return False
    if video.get("sample_aspect_ratio", "1:1") not in ("1:1", "0:1"):
        return False  # players would stretch it, and labels are in pixels
    # Firefox plays neither QuickTime nor Matroska files, even with the same content.
    if probe.brand == "qt" or (probe.format == "matroska" and media_type != "video/webm"):
        return False
    return audio is None or audio["codec_name"] in _AUDIO_CODECS[probe.format]


async def _convert_video(
    address: str,
    probe: _Probe,
    size: tuple[int, int],
    rate: Fraction,
    path: Path,
    media_type: str,
    part: Sequence[str] = (),
) -> None:
    """Write a copy that every browser plays, with the frames on the grid of the rate.

    part holds the options of ffmpeg that choose a part of the video.
    """
    assert probe.video is not None
    scale = min(_LONGEST_COPY_SIDE / max(size), 1)
    width, height = (max(round(side * scale / 2), 1) * 2 for side in size)  # H.264 needs even sizes
    # start_time repeats the first picture when the sound starts earlier.
    grid = f"fps={rate}:start_time=0"
    picture = f"{grid},scale={width}:{height},setsar=1,format=yuv420p"
    sound = ["-map", f"0:{probe.audio['index']}"] if probe.audio else []
    async with _converting:
        await _run(
            "ffmpeg",
            *("-nostdin", "-y", *part, *_input(address)),
            *("-map", f"0:{probe.video['index']}", *sound, "-vf", picture),
            *("-c:v", "libx264", "-preset", "veryfast", "-crf", "20"),
            # A keyframe every second makes seeking quick. Without B-frames the first frame is at
            # zero in every player.
            *("-g", str(max(int(rate), 1)), "-bf", "0"),
            *("-c:a", "aac", "-b:a", "128k", "-ac", "2"),
            *("-map_metadata", "-1", "-movflags", "+faststart", str(path)),
            media_type=media_type,
        )


async def _video_thumbnail(
    address: str, stream: int, seconds: float, folder: Path, media_type: str
) -> Path:
    most = f"'min({THUMB_SIDE},iw)':'min({THUMB_SIDE},ih)'"
    smaller = f"scale={most}:force_original_aspect_ratio=decrease"
    path = folder / "frame.png"
    for start in (seconds, 0):  # a damaged index can make the first one miss
        await _run(
            "ffmpeg",
            *("-nostdin", "-y", "-ss", f"{start:.3f}", *_input(address)),
            *("-map", f"0:{stream}", "-frames:v", "1", "-vf", smaller, str(path)),
            media_type=media_type,
        )
        if path.exists():
            with Image.open(path) as image:
                return save_thumbnail(image.convert("RGB"), folder)
    raise unreadable(media_type)


async def measure_video(address: str, media_type: str, folder: Path) -> Measured:
    """Measure a video, and make its thumbnail, its waveform and, when needed, a copy.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        media_type: The type that the item says it has.
        folder: Where the files that are made go.

    Raises:
        Unreadable: If the file is not a video, is damaged, or ffmpeg is missing.
    """
    probe = await _probe(address, media_type)
    if probe.video is None:
        if probe.audio:
            raise Unreadable("This file has sound but no picture. Add it as audio")
        raise unreadable(media_type)
    width, height = _upright_size(probe.video)
    frames = await _frames(address, probe.video, media_type)
    rate = _steady_rate(frames.times, probe.video)
    on_grid = rate is not None and abs(frames.times[0]) * rate < _OFF_GRID and not frames.trimmed
    count = len(frames.times)
    files: dict[str, Path] = {}
    if not on_grid or not _browsers_play(probe, media_type):
        copy = files["view_key"] = folder / "view.mp4"
        rate = rate or _rate_for_copy(frames.times)
        await _convert_video(address, probe, (width, height), rate, copy, media_type)
        address = f"file:{copy}"
        probe = await _probe(address, media_type)
        if probe.video is None:
            raise unreadable(media_type)
        count = len((await _frames(address, probe.video, media_type)).times)
    assert rate is not None
    seconds = count / float(rate)
    files["thumb_key"] = await _video_thumbnail(
        address, probe.video["index"], seconds / 10, folder, media_type
    )
    if probe.audio:
        try:
            files["peaks_key"], *_ = await _waveform(address, probe.audio, folder, media_type)
        except Unreadable:
            log.info("the sound of a video could not be decoded")  # its picture still can
    values = {
        "width": width,
        "height": height,
        "fps": float(rate),
        "frame_count": count,
        "duration_ms": round(seconds * 1000),
        "signals": {
            "aspect_ratio": round(width / height, 4),
            "megapixels": round(width * height / 1e6, 3),
        },
    }
    return Measured(values, files)


async def cut_video(
    address: str, media_type: str, folder: Path, start: float, seconds: float
) -> Measured:
    """Copy the part of a video that lies beside a recording over time.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        media_type: The type of the video.
        folder: Where the files that are made go.
        start: When in the video the recording begins. Below zero, the video begins later.
        seconds: How long the recording is.

    Raises:
        Unreadable: If it is not a video, or none of it lies beside the recording.
    """
    probe = await _probe(address, media_type)
    if probe.video is None:
        raise unreadable(media_type)
    above, _, below = str(probe.video.get("avg_frame_rate", "0/0")).partition("/")
    rate = Fraction(int(above), int(below)) if int(above) and int(below) else Fraction(30)
    rate = rate.limit_denominator(1001)
    near = _OFF_GRID / float(rate)  # so a time that was rounded still finds its frame
    first, last = max(start - near, 0), start + seconds - near
    if last <= 0 or first >= probe.duration:
        raise Unreadable("This video ends before the recording begins, or begins after its end")
    size = _upright_size(probe.video)
    part = ("-ss", f"{first:.6f}", "-t", f"{last - first:.6f}")
    copy = folder / "view.mp4"
    await _convert_video(address, probe, size, rate, copy, media_type, part)
    address = f"file:{copy}"
    probe = await _probe(address, media_type)
    if probe.video is None:
        raise unreadable(media_type)
    count = len((await _frames(address, probe.video, media_type)).times)
    thumbnail = await _video_thumbnail(
        address, probe.video["index"], count / float(rate) / 10, folder, media_type
    )
    values = {
        "width": size[0],
        "height": size[1],
        "fps": float(rate),
        "frame_count": count,
        "duration_ms": round(count / float(rate) * 1000),
        "at_ms": round(max(-start, 0) * 1000, 3),
    }
    return Measured(values, {"view_key": copy, "thumb_key": thumbnail})


# --- Sound -------------------------------------------------------------------------------


async def _waveform(
    address: str, audio: dict[str, Any], folder: Path, media_type: str, *, channels: int = 1
) -> tuple[Path, int, int]:
    """Decode the sound and write its peaks.

    Args:
        address: What ffmpeg opens.
        audio: The stream, as ffprobe describes it.
        folder: Where the file goes.
        media_type: The type that the item says it has.
        channels: How many to look at. One stands for all of them together.

    Returns:
        The file, the exact length in milliseconds, and the number of channels in the file, which
        is one when they all sound alike.
    """
    path = folder / "peaks.bin"
    samples, rest, frame = 0, b"", channels * 2
    own_rate = int(audio["sample_rate"])
    rate = own_rate // 50 * 50 if own_rate > _MUSIC_RATE else _PEAKS_RATE
    size = rate // 50  # each gives two values, so 100 a second
    piece = size * frame
    found: list[NDArray[np.int16]] = []
    arguments = (
        *("-nostdin", *_input(address), "-map", f"0:{audio['index']}"),
        # Without a number of channels they stay as they are, whatever each is meant for.
        *(("-ac", "1") if channels == 1 else ()),
        # Silence fills what is missing, so that a peak is at its time.
        *("-af", f"aresample={rate}:async=1:first_pts=0", "-f", "s16le", "-"),
    )
    async with _running("ffmpeg", *arguments) as process:
        assert process.stdout is not None and process.stderr is not None
        errors = asyncio.create_task(process.stderr.read())
        while chunk := await process.stdout.read(1024 * 1024):
            samples += len(chunk)
            data = rest + chunk
            whole = len(data) - len(data) % piece
            found.append(await asyncio.to_thread(_peaks, data[:whole], size, channels))
            rest = data[whole:]
        if rest:
            found.append(_peaks(rest.ljust(piece, b"\0"), size, channels))
        stderr = await errors
        await process.wait()
    if process.returncode or not samples:
        raise _error(stderr, media_type)
    apart = await asyncio.to_thread(_write_peaks, found, path)
    return path, round(samples / frame / rate * 1000), apart


def _peaks(data: bytes, size: int, channels: int) -> NDArray[np.int16]:
    """Return the lowest and highest value of every 20 milliseconds: together, then by channel."""
    values = np.frombuffer(data, "<i2").reshape(-1, size, channels)
    if channels > 1:
        mixed = values.mean(axis=2, keepdims=True).astype(np.int16)
        values = np.concatenate([mixed, values], axis=2)
    return np.stack([values.min(axis=1), values.max(axis=1)], axis=2).swapaxes(0, 1)


def _write_peaks(found: list[NDArray[np.int16]], path: Path) -> int:
    """Write the peaks of a recording, and return how many channels sound different."""
    all_together, *each = np.concatenate(found, axis=1)
    loudest = int(np.abs(all_together.astype(int)).max())
    is_quiet = loudest < _QUIET
    written = [_stretched(all_together, 256) if is_quiet else (all_together >> 8).astype(np.int8)]
    if each and _are_apart(each):
        written += [_stretched(one, 8) for one in each]
    path.write_bytes(b"".join(one.tobytes() for one in written))
    return max(1, len(written) - 1)


def _are_apart(channels: Sequence[NDArray[np.int16]]) -> bool:
    """Return whether channels hold different things, such as a microphone for each person.

    In music and films both are loud at the same time. What is silent all the time says nothing.
    """
    loud = [np.abs(one.astype(float)).max(axis=1) for one in channels]
    loud = [one for one in loud if one.std() > _SILENT]
    return len(loud) > 1 and float(np.corrcoef(loud).min()) < _ALIKE


def _stretched(peaks: NDArray[np.int16], most: int) -> NDArray[np.int8]:
    """Make the loud parts fill the range, by so many times at most, so that noise stays quiet."""
    loud = float(np.quantile(np.abs(peaks.astype(float)).max(axis=1), 0.997))
    return np.clip(peaks * (127 / max(loud, 32767 / most)), -127, 127).astype(np.int8)


def _picture(peaks: Path, channels: int, folder: Path) -> Path:
    """Draw how loud each part of a recording is, as bars on nothing, for light and dark pages.

    An SVG, as it is a wide strip that pages show in any size, whole or a piece of it.
    """
    values = np.fromfile(peaks, np.int8).astype(np.float32)
    values = np.abs(values[: len(values) // (channels + 1 if channels > 1 else 1)])
    edges = np.linspace(0, len(values), _BARS + 1).astype(int)
    parts = (values[start : max(end, start + 1)] for start, end in pairwise(edges))
    loud = np.array([np.sqrt((part**2).mean()) if len(part) else 0 for part in parts])
    loud = np.maximum(loud - np.quantile(loud, 0.1) * 0.8, 0)  # a hum below everything
    step, height = 6, 120
    longest = (height - 12) / max(loud.max(), 4)
    bars = [max(value * longest, 0.1) for value in loud]  # silence is a dot
    lines = "".join(
        f"M{(n + 0.5) * step:g} {(height - bar) / 2:.1f}v{bar:.1f}" for n, bar in enumerate(bars)
    )
    width = _BARS * step
    path = folder / "thumb.svg"
    path.write_text(
        f'<svg xmlns="http://www.w3.org/2000/svg" width="{width}" height="{height}" '
        f'viewBox="0 0 {width} {height}" preserveAspectRatio="none">'
        f'<path d="{lines}" stroke="{_SOUND}" stroke-width="3" stroke-linecap="round"/></svg>'
    )
    return path


async def _seeks_exactly(address: str, probe: _Probe, duration_ms: int, media_type: str) -> bool:
    """Return whether browsers land where they are told to in this file.

    They guess the position in MP3 files whose bit rate varies, and in files that state a wrong
    length, and are seconds off in long recordings. Labels made there would be wrong.
    """
    if abs(probe.duration * 1000 - duration_ms) > 100:
        return False
    if probe.format != "mp3":
        return True
    entries = ("-of", "csv=p=0", "-show_entries", "packet=size", "-select_streams", "a:0")
    printed = await _run("ffprobe", *entries, *_input(address), media_type=media_type)
    sizes = np.array([int(size) for size in printed.replace(b",", b" ").split()][1:-1])
    return len(sizes) == 0 or int(sizes.max() - sizes.min()) <= 1  # one byte of padding


async def measure_audio(address: str, media_type: str, folder: Path) -> Measured:
    """Measure a recording, and make its waveform, a picture of it and, if needed, a copy.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        media_type: The type that the item says it has.
        folder: Where the files that are made go.

    Raises:
        Unreadable: If the file has no sound, is damaged, or ffmpeg is missing.
    """
    async with _measuring:
        probe = await _probe(address, media_type)
        if probe.audio is None:
            raise Unreadable("There is no sound in this file")
        channels = int(probe.audio["channels"])
        peaks, duration_ms, apart = await _waveform(
            *(address, probe.audio, folder, media_type),
            channels=channels if channels <= _MOST_CHANNELS else 1,
        )
        picture = await asyncio.to_thread(_picture, peaks, apart, folder)
        files = {"peaks_key": peaks, "thumb_key": picture}
        rate = int(probe.audio["sample_rate"])
        is_known = probe.audio["codec_name"] in _AUDIO_CODECS.get(probe.format, ())
        is_known = is_known and _PLAYED_RATES[0] <= rate <= _PLAYED_RATES[1]
        plays = is_known and await _seeks_exactly(address, probe, duration_ms, media_type)
    if not plays:
        copy = files["view_key"] = folder / "view.m4a"
        rate = max(min(rate, _MUSIC_RATE), _PLAYED_RATES[0])
        channels = min(channels, max(2, min(apart, 8)))
        async with _converting:
            await _run(
                "ffmpeg",
                *("-nostdin", "-y", *_input(address), "-map", f"0:{probe.audio['index']}"),
                *("-c:a", "aac", "-b:a", "160k", "-ac", str(channels), "-ar", str(rate)),
                *("-map_metadata", "-1", "-movflags", "+faststart", str(copy)),
                media_type=media_type,
            )
    return Measured({"duration_ms": duration_ms, "signals": {}}, files)


# --- Parts of a file -----------------------------------------------------------------------


async def rate_of(address: str, media_type: str) -> int:
    """Return how many samples a second a recording has.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    probe = await _probe(address, media_type)
    if probe.audio is None:
        raise Unreadable("There is no sound in this file")
    return int(probe.audio["sample_rate"])


async def pieces_of(
    address: str,
    media_type: str,
    rate: int,
    *,
    start: int,
    length: int,
    count: int = 1,
    every: int = 0,
    channel: int | None = None,
) -> NDArray[np.float32]:
    """Return pieces of a recording, one after the other. After its end there is silence.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        media_type: The type that the item says it has.
        rate: How many samples a second the file has.
        start: The first sample.
        length: How many samples each piece has.
        count: How many pieces.
        every: How many samples lie between the starts of two pieces, at least length.
        channel: One of them. Without it, all together.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    found = np.zeros((count, length), np.float32)
    total = (count - 1) * every + length
    mixed = ("-ac", "1") if channel is None else ("-af", f"pan=mono|c0=c{channel}")
    arguments = (
        *("-nostdin", "-threads", "1", "-ss", f"{start / rate:.6f}", *_input(address)),
        *("-t", f"{total / rate:.6f}", "-map", "0:a:0", *mixed),
        *("-ar", str(rate), "-f", "f32le", "-"),
    )
    async with _listening, _running("ffmpeg", *arguments) as process:
        assert process.stdout is not None and process.stderr is not None
        errors = asyncio.create_task(process.stderr.read())
        at, rest = 0, b""
        while chunk := await process.stdout.read(1024 * 1024):
            data = rest + chunk
            values = np.frombuffer(data[: len(data) // 4 * 4], "<f4")
            rest = data[len(values) * 4 :]
            first = max(0, (at - length) // every + 1) if every else 0
            for n in range(first, count):
                piece = n * every - at  # where it begins in these values
                if piece >= len(values):
                    break
                part = values[max(piece, 0) : piece + length]
                begins = max(-piece, 0)
                found[n, begins : begins + len(part)] = part
            at += len(values)
        stderr = await errors
        await process.wait()
    if process.returncode:
        raise _error(stderr, media_type)
    return found.ravel()


async def sound_of(
    address: str, rate: int, media_type: str, *, start: float = 0, seconds: float | None = None
) -> NDArray[np.float32]:
    """Return the sound of a file, or of a part of it, as one channel from -1 to 1.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        rate: Samples a second that are wanted.
        media_type: The type that the item says it has.
        start: Where the part begins, in seconds.
        seconds: How long it is. Without it, everything from there on.

    Raises:
        Unreadable: If there is no sound in the file, or ffmpeg is missing.
    """
    # Jumping to a place reads only that part, also from a bucket. In an MP3 file the place is
    # guessed from the size (fastseek), as everything before it would be read otherwise.
    part = ["-fflags", "+fastseek", "-ss", f"{start:.3f}"] if start else []
    part += ["-t", f"{seconds:.3f}"] if seconds else []
    printed = await _run(
        "ffmpeg",
        *("-nostdin", "-threads", "1", *part, *_input(address), "-map", "0:a:0"),
        *("-ac", "1", "-ar", str(rate), "-f", "f32le", "-"),
        media_type=media_type,
    )
    return np.frombuffer(printed, "<f4")


async def frames_of(
    address: str,
    places: Sequence[float],
    size: tuple[int, int],
    media_type: str,
    *,
    only_key_frames: bool = False,
) -> list[Image.Image]:
    """Return the frames at some places of a video, without those that are the same.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        places: In seconds.
        size: Width and height that every frame is squeezed into.
        media_type: The type that the item says it has.
        only_key_frames: Take the key frame before each place. It needs no other frame, so this
            takes as long for an hour as for a minute.

    Raises:
        Unreadable: If the file is not a video, is damaged, or ffmpeg is missing.
    """
    quick = ("-skip_frame", "nokey", "-noaccurate_seek") if only_key_frames else ()
    found = [
        await _run(
            "ffmpeg",
            *("-nostdin", "-threads", "1", *quick, "-ss", f"{place:.3f}", *_input(address)),
            # V leaves out the cover picture that some files have.
            *("-map", "0:V:0", "-frames:v", "1"),
            *("-vf", f"scale={size[0]}:{size[1]}:flags=bicubic"),
            *("-c:v", "bmp", "-f", "image2pipe", "-"),
            media_type=media_type,
        )
        for place in places
    ]
    return [
        Image.open(io.BytesIO(one)).convert("RGB") for one in dict.fromkeys(filter(None, found))
    ]


async def every_few_frames(
    address: str, step: int, side: int, media_type: str
) -> AsyncGenerator[NDArray[np.uint8]]:
    """Yield one in every few frames of a video as RGB, squeezed into a square.

    ffmpeg waits while nobody takes the next one, so a long video needs no more memory than a short
    one. Close this when you stop early.

    Args:
        address: What ffmpeg opens: a link, or a path after "file:".
        step: 3 yields the frames 0, 3, 6 and so on.
        side: Of the square, in pixels.
        media_type: The type that the item says it has.

    Raises:
        Unreadable: If the file is not a video, is damaged, or ffmpeg is missing.
        Unreachable: If the connection to its storage broke off.
    """
    size = side * side * 3
    arguments = (
        *("-nostdin", "-threads", "2", *_input(address), "-map", "0:V:0"),
        *("-vf", f"select=not(mod(n\\,{step})),scale={side}:{side}:flags=bilinear"),
        *("-fps_mode", "passthrough", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"),
    )
    async with _running("ffmpeg", *arguments) as process:
        assert process.stdout is not None and process.stderr is not None
        errors = asyncio.create_task(process.stderr.read())
        while True:
            try:
                raw = await process.stdout.readexactly(size)
            except asyncio.IncompleteReadError:
                break
            yield np.frombuffer(raw, np.uint8).reshape(side, side, 3)
        stderr = await errors
        await process.wait()
    if process.returncode:
        raise _error(stderr, media_type)
