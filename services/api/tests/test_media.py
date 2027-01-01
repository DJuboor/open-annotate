"""Files become items that every editor can open, with the numbers that filters need."""

import asyncio
import contextlib
import hashlib
import io
import json
import os
import re
import struct
import subprocess
import sys
import time
from typing import Any
from urllib.parse import urlsplit

import numpy as np
import obstore
import pytest
import uvloop
from PIL import Image, ImageDraw, ImageEnhance, ImageFilter
from PIL.TiffImagePlugin import IFDRational
from sqlalchemy import select, update

from openannotate_server import media, queue
from openannotate_server.api.tasks import item_view
from openannotate_server.db import session
from openannotate_server.items import BesideIn, ItemIn, add_items, delete_items
from openannotate_server.media import files as media_files
from openannotate_server.media import images, pointclouds
from openannotate_server.models import Dataset, Item, ItemState, Job, StorageConnection
from openannotate_server.security import encrypt
from openannotate_server.storage import link, own
from tests import sample_files as sample
from tests.world import World


async def processed(world: World, files: dict[str, bytes | str]) -> dict[str, Item]:
    """Add files to a new dataset, process them, and return the items by key."""
    dataset = await world.dataset()
    await world.add_files(dataset, files)
    await world.run_jobs()
    return await world.items_of(dataset)


async def stored(key: str | None) -> bytes:
    """Return a file that processing made."""
    assert key is not None
    return bytes(await (await obstore.get_async(own().store, key)).bytes_async())


async def picture(key: str | None) -> Image.Image:
    """Return an image that processing made."""
    return Image.open(io.BytesIO(await stored(key)))


async def files_of(world: World) -> list[str]:
    """Return the keys of all files in the folder of the organization."""
    pages = obstore.list(own().store, f"{world.org.id}/")
    return [file["path"] async for page in pages for file in page]


def is_near(color, wanted, tolerance: int = 40) -> bool:
    return all(abs(a - b) <= tolerance for a, b in zip(color[:3], wanted, strict=True))


# --- Images ------------------------------------------------------------------------------


async def test_images_are_measured_upright(world: World):
    """Given a photo and the same photo stored sideways, both get the same numbers."""
    plain = sample.encoded(sample.photo(), "JPEG", quality=95)
    items = await processed(
        world,
        {"a.jpg": plain, "side.jpg": sample.turned_jpeg(6), "down.jpg": sample.turned_jpeg(3)},
    )
    for item in items.values():
        assert item.state == ItemState.READY, item.error
        assert (item.width, item.height) == (640, 480)
        assert item.view_key is None, "browsers show these themselves"
        thumb = await picture(item.thumb_key)
        assert thumb.format == "WEBP" and thumb.size == (512, 384)
        assert is_near(thumb.convert("RGB").getpixel((5, 5)), (255, 0, 0))
        assert is_near(thumb.convert("RGB").getpixel((506, 378)), (0, 0, 255))
        assert (item.phash ^ items["a.jpg"].phash).bit_count() <= 3
        assert item.thumb_key.startswith(f"{world.org.id}/{item.dataset_id}/")
    item = items["a.jpg"]
    assert item.size_bytes == len(plain)
    assert item.checksum == hashlib.sha256(plain).hexdigest()
    assert item.signals["megapixels"] == 0.307 and item.signals["aspect_ratio"] == 1.3333
    assert item.signals["file_mb"] == round(len(plain) / 1e6, 3)


async def test_photos_of_an_iphone_get_a_copy_that_browsers_show(world: World):
    """Given a HEIC file from a phone held upright, people see it upright, as a JPEG of its size."""
    item = (await processed(world, {"IMG_2053.HEIC": sample.IPHONE_PHOTO}))["IMG_2053.HEIC"]
    assert (item.state, item.width, item.height) == (ItemState.READY, 64, 96), item.error
    copy = await picture(item.view_key)
    assert (copy.format, copy.size) == ("JPEG", (64, 96))
    assert is_near(copy.getpixel((32, 4)), (220, 40, 40))
    assert is_near(copy.getpixel((32, 91)), (40, 90, 200))


async def test_a_photo_says_where_and_when_it_was_taken(world: World):
    """Given photos of a drone, the place, height, moment and camera are metadata to filter by.

    One south and west of 0, one from below the sea with a time that is none, one whose place is
    not a number, and one whose EXIF is cut off: what can be read is there, and all are added.
    """
    lena = await world.person()
    dataset = await world.dataset()
    camera = {271: "DJI\0", 272: "FC3411"}
    moment = {36867: "2026:12:10 09:30:00", 36881: "+00:00"}
    here = {1: "S", 2: (5.0, 34.0, 28.8), 3: "W", 4: (0.0, 11.0, 21.3), 5: b"\0", 6: 96.0}
    nowhere = here | {2: (IFDRational(1, 0), 0.0, 0.0)}

    def taken(exif: dict[int, object], place: dict[int, object], at: dict[int, object]) -> bytes:
        written = Image.Exif()
        written.update(exif)
        written.get_ifd(0x8825).update(place)
        written.get_ifd(0x8769).update(at)
        return sample.encoded(sample.photo(), "JPEG", exif=written)

    whole = taken(camera, here, moment)
    begins = whole.index(b"Exif")
    files = {
        "a.jpg": whole,
        "b.jpg": taken(camera, here | {1: "N", 3: "E", 5: b"\1"}, {36867: "    :  :  "}),
        "c.jpg": taken(camera, nowhere, moment),
        "d.jpg": whole[: begins + 14] + b"\xff" * 40 + whole[begins + 54 :],
    }
    await world.add_files(dataset, files)
    await world.run_jobs()
    items = await world.items_of(dataset)
    assert {item.state for item in items.values()} == {"ready"}
    dji = {"maker": "DJI", "model": "FC3411"}
    then = {"taken_at": "2026-12-10T09:30:00+00:00"}
    place = {"latitude": -5.5746667, "longitude": -0.18925, "altitude_m": 96.0}
    assert items["a.jpg"].meta == dji | then | place
    assert items["b.jpg"].meta == dji | {k: -v for k, v in place.items()}
    assert items["c.jpg"].meta == dji | then
    assert items["d.jpg"].meta == {}
    close = {"filter": {"numbers": {"latitude": [-6, -5]}}}
    found = await lena.post(f"/datasets/{dataset.id}/items/query", close)
    assert [item["key"] for item in found["items"]] == ["a.jpg"]


async def test_signals_tell_bad_photos_from_good_ones(world: World):
    """Given dark, blurred, flat and gray versions of a photo, each signal points at its own."""
    noise = np.random.default_rng(1).integers(-30, 30, (480, 640, 3))
    good = Image.fromarray(np.clip(np.asarray(sample.photo()) + noise, 0, 255).astype(np.uint8))
    versions = {
        "good.png": good,
        "dark.png": ImageEnhance.Brightness(good).enhance(0.2),
        "blurred.png": good.filter(ImageFilter.GaussianBlur(4)),
        "flat.png": ImageEnhance.Contrast(good).enhance(0.2),
        "gray.png": good.convert("L"),
    }
    items = await processed(world, {n: sample.encoded(i, "PNG") for n, i in versions.items()})
    signals = {name: item.signals for name, item in items.items()}
    good = signals["good.png"]
    assert signals["dark.png"]["brightness"] < good["brightness"] / 3
    assert signals["blurred.png"]["sharpness"] < good["sharpness"] / 100
    assert signals["flat.png"]["contrast"] < good["contrast"] / 3
    assert signals["gray.png"]["saturation"] == 0 < good["saturation"]
    look_alike = items["good.png"].phash ^ items["blurred.png"].phash
    assert look_alike.bit_count() <= 10


def test_the_same_thing_in_another_color_is_no_copy():
    """Given a red and a blue ball, only the red one that was compressed again looks the same."""

    def look(color: str, **options: Any) -> np.ndarray:
        ball = Image.new("RGB", (200, 200), "white")
        ImageDraw.Draw(ball).ellipse((40, 40, 160, 160), fill=color)
        file = io.BytesIO(sample.encoded(ball, "JPEG", **options))
        return np.frombuffer(images.look_of(Image.open(file)), np.uint8)[None]

    red = look("red")
    assert images.same_look(red, look("red", quality=30))
    assert not images.same_look(red, look("blue"))


async def test_images_that_browsers_cannot_show_get_a_copy(world: World):
    """Given formats and pixels browsers do not show, a copy of the same size looks the same."""
    photo = sample.photo()
    ramp = np.linspace(0, 4095, 640 * 480).reshape(480, 640).astype(np.uint16)  # 12 of 16 bits
    exif = Image.Exif()
    exif[0x0112] = 6
    sideways = photo.transpose(Image.Transpose.ROTATE_90)
    items = await processed(
        world,
        {
            "scan.tif": sample.encoded(photo, "TIFF"),
            "turned.tif": sample.encoded(sideways, "TIFF", exif=exif),
            "print.jpg": sample.encoded(photo.convert("CMYK"), "JPEG", quality=95),
            "satellite.jp2": sample.encoded(photo, "JPEG2000"),
            "turned.png": sample.encoded(sideways, "PNG", exif=exif),
            "depth.png": sample.encoded(Image.fromarray(ramp), "PNG"),
            "depth.tif": sample.encoded(Image.fromarray(ramp.astype(np.float32)), "TIFF"),
            "clear.tif": sample.encoded(photo.convert("RGBA"), "TIFF"),
            "palette.png": sample.encoded(photo.quantize(16), "PNG"),
        },
    )
    assert {n: i.error for n, i in items.items() if i.error} == {}
    assert items.pop("palette.png").view_key is None
    for name, item in items.items():
        assert (item.width, item.height) == (640, 480), name
        view = await picture(item.view_key)
        assert view.format in ("JPEG", "PNG") and view.size == (640, 480), name
        assert view.mode in ("RGB", "RGBA", "L"), name
        if name.startswith("depth"):
            values = np.asarray(view)
            assert values[0, 0] <= 2 and values[-1, -1] >= 253, "the range in use fills 8 bits"
            assert abs(int(values[240, 0]) - 127) <= 2, "and stays linear"
        else:
            assert is_near(view.convert("RGB").getpixel((5, 5)), (255, 0, 0)), name
            assert is_near(view.convert("RGB").getpixel((635, 475)), (0, 0, 255)), name


async def test_bad_files_fail_alone_and_say_why(world: World, tmp_path):
    """Given damaged files next to a good one, each says what is wrong and the good one is ready."""
    good = sample.encoded(sample.photo(), "JPEG")
    endless = bytearray(sample.las(tmp_path, "a.las"))
    struct.pack_into("<I", endless, 100, 2**32 - 1)  # as many records in the header
    items = await processed(
        world,
        {
            "good.jpg": good,
            "endless.las": bytes(endless),
            "text.jpg": b"<html>Please sign in</html>",
            "cut.jpg": good[: len(good) // 2],
            "cut.png": sample.encoded(sample.photo(), "PNG")[:1500],
            "bomb.png": sample.bomb(500_000),
            "empty.png": b"",
            "drawing.svg": b"<svg xmlns='http://www.w3.org/2000/svg'/>",
            "cut.heic": sample.IPHONE_PHOTO[:500],
            "broken.pdf": b"%PDF-1.7 and nothing else",
            "broken.mp4": b"\0\0\0\x18ftypmp42" + bytes(1000),
            "broken.mp3": b"not a sound",
            "broken.pcd": b"# .PCD v0.7\nVERSION 0.7\nFIELDS x y z\nDATA ascii\n1 2",
            "broken.laz": b"LASF" + bytes(500),
            "binary.txt": bytes(range(256)),
        },
    )
    good = items.pop("good.jpg")
    assert good.state == ItemState.READY and good.error is None
    assert [name for name, item in items.items() if item.state != ItemState.FAILED] == []
    errors = {name: item.error for name, item in items.items()}
    assert errors["text.jpg"] == "This is not a readable JPEG"
    assert errors["cut.jpg"] == "This image is cut off: the end of the file is missing"
    assert errors["cut.png"] == "This image is cut off: the end of the file is missing"
    assert "500,000 x 500,000 pixels" in errors["bomb.png"]
    assert errors["empty.png"] == "This file is empty"
    assert "Convert them to PNG" in errors["drawing.svg"]
    assert errors["cut.heic"] == "This is not a readable HEIC"
    assert errors["broken.pdf"] == "This is not a readable PDF"
    assert errors["broken.mp4"] == "This is not a readable MP4"
    assert errors["broken.mp3"] == "This is not a readable MP3"
    assert errors["broken.pcd"] == "This is not a readable PCD"
    assert errors["broken.laz"] == "This is not a readable LAS or LAZ file"
    assert errors["endless.las"] == "This is not a readable LAS or LAZ file"
    assert errors["binary.txt"] == "This is not a readable text file"


# --- Video -------------------------------------------------------------------------------


async def test_a_video_that_browsers_play_is_only_measured(world: World, tmp_path):
    """Given H.264 with a constant rate, its numbers are exact and no copy is made."""
    sound = ("-f", "lavfi", "-i", "sine=440:d=2", *sample.H264, "-c:a", "aac", "-shortest")
    item = (await processed(world, {"a.mp4": sample.numbered_video(tmp_path, "a.mp4", *sound)}))[
        "a.mp4"
    ]
    assert item.state == ItemState.READY, item.error
    assert (item.width, item.height, item.fps, item.frame_count) == (320, 180, 25, 50)
    assert item.duration_ms == 2000 and item.view_key is None
    thumb = (await picture(item.thumb_key)).convert("L")
    assert thumb.size == (320, 180)
    assert abs(thumb.getpixel((9, 9)) - (4 * 5) * 255 / 219) < 6, "the sixth frame, 10% in"
    peaks = np.frombuffer(await stored(item.peaks_key), np.int8)
    assert abs(len(peaks) - 200) <= 8 and peaks[50] < -5 and peaks[51] > 5


async def test_videos_with_a_varying_frame_rate_are_put_on_a_grid(world: World, tmp_path):
    """Given frames at uneven times, the copy shows at n / fps what the original shows then."""
    uneven = "select='lt(n,25)+not(mod(n,5))'"  # every frame for a second, then every fifth
    source = ("-vf", uneven, "-fps_mode", "vfr", *sample.H264)
    data = sample.numbered_video(tmp_path, "phone.mp4", *source)
    item = (await processed(world, {"phone.mp4": data}))["phone.mp4"]
    assert item.state == ItemState.READY, item.error
    assert item.fps == 25 and item.view_key.endswith("view.mp4")
    light = sample.brightness_of_frames(await stored(item.view_key), tmp_path)
    assert len(light) == item.frame_count and abs(item.frame_count - 46) <= 5
    expected = [16 + 4 * (n if n < 25 else n - n % 5) for n in range(45)]
    assert np.abs(light[:45] - expected).max() < 2


async def test_videos_that_browsers_cannot_play_get_a_copy(world: World, tmp_path):
    """Given other codecs, sizes and containers, the copy has the same frames, one for one."""
    # 10 bits, an odd height, and few keyframes
    odd = (
        "-vf",
        "format=yuv444p10le,crop=319:179",
        "-c:v",
        "libx264",
        "-pix_fmt",
        "yuv444p10le",
        "-g",
        "500",
    )
    items = await processed(
        world,
        {
            "odd.mp4": sample.numbered_video(tmp_path, "odd.mp4", *odd),
            "old.avi": sample.numbered_video(tmp_path, "old.avi", "-c:v", "mpeg4", "-q:v", "2"),
            "camera.mov": sample.numbered_video(tmp_path, "camera.mov", rate=30),
        },
    )
    sizes = {"odd.mp4": (319, 179), "old.avi": (320, 180), "camera.mov": (320, 180)}
    for name, item in items.items():
        assert item.state == ItemState.READY, item.error
        assert (item.width, item.height) == sizes[name]
        assert item.frame_count == item.fps * 2, name
        data = await stored(item.view_key)
        light = sample.brightness_of_frames(data, tmp_path)
        assert np.abs(light - (16 + 4 * np.arange(item.frame_count))).max() < 3, name
        assert data.index(b"moov") < data.index(b"mdat"), "it starts before it is loaded"
        keyframes = _keyframes(tmp_path / "decode.mp4")
        assert max(np.diff([*keyframes, 2])) <= 1.001, name


def _keyframes(path) -> list[float]:
    entries = ("-select_streams", "v", "-show_entries", "packet=pts_time,flags", "-of", "csv=p=0")
    found = subprocess.run(["ffprobe", *entries, str(path)], capture_output=True, text=True)
    return [float(line.split(",")[0]) for line in found.stdout.splitlines() if ",K" in line]


async def test_a_rotated_video_is_measured_as_players_show_it(world: World, tmp_path):
    """Given a phone video held upright, width and height are swapped, and so is its thumbnail."""
    (tmp_path / "flat.mp4").write_bytes(sample.numbered_video(tmp_path))
    source = ("-display_rotation", "90", "-i", str(tmp_path / "flat.mp4"), "-c", "copy")
    data = sample.ffmpeg(*source, folder=tmp_path, name="upright.mp4")
    item = (await processed(world, {"upright.mp4": data}))["upright.mp4"]
    assert (item.width, item.height, item.view_key) == (180, 320, None)
    assert (await picture(item.thumb_key)).size == (180, 320)


async def test_recordings_get_their_part_of_the_video_beside_them(world: World, tmp_path):
    """Given one video for several recordings of a second, each gets its own frames, from zero on.

    The video stays as long as a recording names it. The copies go with their recordings.
    """
    dataset = await world.dataset()
    video = await world.upload("camera.mp4", sample.numbered_video(tmp_path))
    table = await world.upload("a.csv", b"x\n" + b"".join(b"%d\n" % n for n in range(100)))

    async def frames_beside(**starts: int) -> dict[str, list[int]]:
        rows = [
            ItemIn(
                key=key,
                uri=table,
                modality="series",
                metadata={"rate": 100},
                beside=[BesideIn(name="Front", uri=video, start_ms=start)],
            )
            for key, start in starts.items()
        ]
        async with session() as db:
            added = await add_items(db, await db.get_one(Dataset, dataset.id), rows)
            await db.commit()
        assert added.errors == []
        await world.run_jobs()
        found = {}
        for key, item in (await world.items_of(dataset)).items():
            assert item.state == ItemState.READY, item.error
            [front] = item.videos
            light = sample.brightness_of_frames(await stored(front["view_key"]), tmp_path)
            assert (front["fps"], front["frame_count"]) == (25, len(light))
            found[key] = [round((value - 16) / 4) for value in light]
        return found

    found = await frames_beside(first=0, second=1000, late=-400)
    assert found == {
        "first": [*range(25)],
        "second": [*range(25, 50)],
        "late": [*range(15)],  # the video begins 0.4 seconds after the recording
    }
    found = await frames_beside(first=200)
    assert found["first"] == [*range(5, 30)], "another part of it, so it was cut again"
    items = await world.items_of(dataset)
    async with session() as db:
        [front] = (await item_view(db, items["late"].id, None)).beside
        assert (front.name, front.at_ms, front.duration_ms) == ("Front", 400, 600) and front.url
        there = await db.get_one(Dataset, dataset.id)
        await delete_items(db, there, [items["first"].id, items["second"].id])
        await db.commit()
    await world.run_jobs()
    left = {items["late"].view_key, items["late"].thumb_key, items["late"].videos[0]["view_key"]}
    left |= {video.removeprefix("upload://"), table.removeprefix("upload://")}
    assert set(await files_of(world)) == left
    async with session() as db:
        await delete_items(db, await db.get_one(Dataset, dataset.id), [items["late"].id])
        await db.commit()
    await world.run_jobs()
    assert await files_of(world) == []


async def test_videos_that_do_not_fit_a_recording_say_why(world: World, tmp_path):
    """Given a recording without times, or a video of another moment, its error says what to do."""
    dataset = await world.dataset()
    video = await world.upload("camera.mp4", sample.numbered_video(tmp_path))
    table = await world.upload("a.csv", b"x\n" + b"".join(b"%d\n" % n for n in range(100)))
    late = BesideIn(name="Front", uri=video, start_ms=5000)
    rows = [
        ItemIn(key="no time", uri=table, modality="series", beside=[late]),
        ItemIn(key="late", uri=table, modality="series", metadata={"rate": 1}, beside=[late]),
    ]
    async with session() as db:
        await add_items(db, await db.get_one(Dataset, dataset.id), rows)
        await db.commit()
    await world.run_jobs()
    items = await world.items_of(dataset)
    assert "how many samples a second" in items["no time"].error
    assert items["late"].error.startswith("“Front” beside it: This video ends before")


async def test_incomplete_videos_are_explained(world: World, tmp_path, monkeypatch):
    """Given half a video, only sound, or no ffmpeg, the error says so."""
    whole = sample.numbered_video(tmp_path, "a.mp4", *sample.H264, "-movflags", "+faststart")
    sound = sample.tone(tmp_path, "sound.mp4", "-c:a", "aac")
    items = await processed(world, {"cut.mp4": whole[: len(whole) * 2 // 3], "sound.mp4": sound})
    assert "This MP4 is cut off" in items["cut.mp4"].error
    assert items["sound.mp4"].error == "This file has sound but no picture. Add it as audio"
    monkeypatch.setenv("PATH", "")
    item = (await processed(world, {"a.mp4": whole}))["a.mp4"]
    assert "apt install ffmpeg" in item.error


def test_the_server_starts_without_ffmpeg():
    """Given a computer that has no ffmpeg, the server starts, with all its routes."""
    code = "from openannotate_server.app import create_app; create_app()"
    alone = {**os.environ, "PATH": ""}
    done = subprocess.run([sys.executable, "-c", code], env=alone, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr


async def test_a_playlist_cannot_make_ffmpeg_open_other_files(world: World, tmp_path):
    """Given an upload that is really a playlist, the file it names is not read."""
    secret = tmp_path / "secret.mp4"
    secret.write_bytes(sample.numbered_video(tmp_path))
    playlist = f"#EXTM3U\n#EXT-X-TARGETDURATION:2\n#EXTINF:2,\nfile://{secret}\n#EXT-X-ENDLIST\n"
    concat = f"ffconcat version 1.0\nfile '{secret}'\n"
    items = await processed(world, {"a.mp4": playlist.encode(), "b.mp4": concat.encode()})
    assert {i.error for i in items.values()} == {"This is not a readable MP4"}


# --- Sound -------------------------------------------------------------------------------


async def test_microphones_of_their_own_get_their_own_waveform(world: World, tmp_path):
    """Given two people on two channels, each has peaks. Stereo that sounds alike has one set."""
    two = "aevalsrc='0.4*sin(2764*t)*lt(t,1)|0.02*sin(2764*t)*gt(t,1.5)':d=2:s=16000"
    items = await processed(
        world,
        {
            "phones.wav": sample.tone(
                tmp_path, "phones.wav", "-f", "lavfi", "-i", two, "-map", "1"
            ),
            "music.wav": sample.tone(tmp_path, "music.wav", "-ac", "2"),
        },
    )
    assert all(item.duration_ms == 2000 for item in items.values())
    assert len(await stored(items["music.wav"].peaks_key)) == 200
    peaks = np.frombuffer(await stored(items["phones.wav"].peaks_key), np.int8)
    together, first, second = np.abs(peaks.reshape(3, 200)).astype(int)
    assert 20 < together[:90].max() < 30, "half of 0.4, as both are heard together"
    assert first[:90].max() >= 126 and first[110:].max() == 0
    assert second[:140].max() == 0 and 15 < second[160:].max() < 25, "a quiet one is made louder"


async def bars_of(item: Item) -> list[float]:
    """Return how high the bars are in the picture of a recording."""
    return [float(bar) for bar in re.findall(r"v([\d.]+)", (await stored(item.thumb_key)).decode())]


async def test_a_very_quiet_recording_still_has_a_shape(world: World, tmp_path):
    """Given speech at -50 dB over a hum, its waveform and its picture show when somebody speaks."""
    quiet = "aevalsrc='0.003*sin(2764*t)*lt(mod(t,1),0.4)+0.0003*sin(314*t)':d=4:s=16000"
    made = sample.tone(tmp_path, "far.wav", "-f", "lavfi", "-i", quiet, "-map", "1")
    item = (await processed(world, {"far.wav": made}))["far.wav"]
    peaks = np.abs(np.frombuffer(await stored(item.peaks_key), np.int8).astype(int))
    assert peaks[5:35].max() > 60 and peaks[50:95].max() < 15
    bars = await bars_of(item)
    assert min(bars[2:14]) > 50 and max(bars[18:38]) < 10


async def test_sound_is_measured_with_its_waveform(world: World, tmp_path):
    """Given recordings, length and waveform are exact, and only some need a copy."""
    cover = tmp_path / "cover.png"
    sample.photo(64, 64).save(cover)
    with_cover = ("-i", str(cover), "-map", "0", "-map", "1", "-c:v", "copy")
    items = await processed(
        world,
        {
            "a.wav": sample.tone(tmp_path, "a.wav"),
            "constant.mp3": sample.tone(tmp_path, "constant.mp3", *with_cover, "-b:a", "128k"),
            "varying.mp3": sample.tone(tmp_path, "varying.mp3", "-q:a", "4"),
            "studio.aiff": sample.tone(tmp_path, "studio.aiff"),
            "phone.wav": sample.tone(tmp_path, "phone.wav", "-c:a", "adpcm_ms", "-ar", "8000"),
            "a.flac": sample.tone(tmp_path, "a.flac"),
        },
    )
    for name, item in items.items():
        assert item.state == ItemState.READY, item.error
        assert abs(item.duration_ms - 2000) <= 70, name  # codecs pad to whole blocks
        peaks = np.frombuffer(await stored(item.peaks_key), np.int8)
        assert abs(len(peaks) - 200) <= 8, "100 bytes a second"
        assert np.abs(peaks[:90]).max() <= 2, "silence first"
        assert -112 < peaks[120:180:2].mean() < -95 and 95 < peaks[121:181:2].mean() < 112
    assert items["a.wav"].duration_ms == 2000
    bars = await bars_of(items["a.wav"])
    assert len(bars) == 160 and max(bars[:75]) < 1 and min(bars[85:]) > 90, "silence is dots"
    copies = {name for name, item in items.items() if item.view_key}
    assert copies == {"varying.mp3", "studio.aiff", "phone.wav"}
    copy = await world.client().get(await link(own(), items["studio.aiff"].view_key))
    assert copy.headers["content-type"] == "audio/mp4", "or browsers refuse to play it"


# --- Documents and text ------------------------------------------------------------------


async def test_pdf_pages_are_counted_and_measured(world: World):
    """Given two pages of different sizes, the first decides the size, in points."""
    pages = [sample.photo(595, 842), sample.photo(842, 595)]
    data = sample.encoded(pages[0], "PDF", save_all=True, append_images=pages[1:], resolution=72)
    item = (await processed(world, {"a.pdf": data}))["a.pdf"]
    assert item.state == ItemState.READY, item.error
    assert (item.page_count, item.width, item.height) == (2, 595, 842)
    thumb = (await picture(item.thumb_key)).convert("RGB")
    assert thumb.size == (362, 512) and is_near(thumb.getpixel((5, 5)), (255, 0, 0))


async def test_a_pdf_is_found_by_what_it_says(world: World):
    """Given an invoice of two pages, words of both find it, also over the end of a line.

    A scan says nothing, and is found by its name only.
    """
    pages = [["Hartmann", "Medizintechnik"], ["for the mainten-", "ance: 4.468,81"]]
    scan = sample.encoded(sample.photo(595, 842), "PDF")
    items = await processed(world, {"r-1.pdf": sample.pdf(*pages), "scan.pdf": scan})
    viewer = await world.person("viewer")
    path = f"/datasets/{items['scan.pdf'].dataset_id}/items/query"

    async def found(words: str) -> list[str]:
        return [i["key"] for i in (await viewer.post(path, {"filter": {"q": words}}))["items"]]

    for words in ("hartmann medizin", "4.468,81", "maintenance", "r-1"):
        assert await found(words) == ["r-1.pdf"], words
    assert await found("scan") == ["scan.pdf"] and await found("obj") == []


async def test_text_files_become_text(world: World):
    """Given text in several encodings, the items hold the text itself, with its line ends."""
    german = "Größe: fünf Meter. Überall hängen Äpfel, und die Straße ist naß.\r\n"
    japanese = "これは日本語の文章です。文字コードを正しく判定できるでしょうか。\n" * 3
    texts = {
        "utf8.txt": (german, "utf-8"),
        "mark.txt": (german, "utf-8-sig"),
        "windows.txt": (german, "cp1252"),
        "wide.txt": (german, "utf-16"),
        "japan.txt": (japanese, "shift_jis"),
    }
    items = await processed(world, {n: t.encode(code) for n, (t, code) in texts.items()})
    for name, item in items.items():
        assert item.state == ItemState.READY, item.error
        assert item.content == {"text": texts[name][0]}, name
        assert item.uri is None and item.key == name
        assert item.checksum and item.size_bytes


# --- Point clouds ------------------------------------------------------------------------


def opened(data: bytes) -> tuple[dict, np.ndarray, np.ndarray | None, np.ndarray | None]:
    """Read the copy of a point cloud the way the editor does."""
    assert data[:4] == b"OAPC"
    (length,) = struct.unpack_from("<I", data, 4)
    header, place = json.loads(data[8 : 8 + length]), 8 + length
    assert place % 4 == 0
    n = header["count"]
    positions = np.frombuffer(data, "<f4", n * 3, place).reshape(-1, 3)
    place += n * 12
    intensity = color = None
    if header["intensity"]:
        intensity = np.frombuffer(data, np.uint8, n, place)
        place += n
    if header["color"]:
        color = np.frombuffer(data, np.uint8, n * 3, place).reshape(-1, 3)
        place += n * 3
    assert place == len(data)
    return header, positions, intensity, color


async def test_every_point_cloud_format_gives_the_same_points(world: World, tmp_path):
    """Given the same points in every format, each copy holds them with intensity and color."""
    files = {
        "ascii.pcd": sample.pcd("ascii"),
        "binary.pcd": sample.pcd("binary"),
        "compressed.pcd": sample.pcd("binary_compressed"),
        "ascii.ply": sample.ply("ascii"),
        "little.ply": sample.ply("binary_little_endian"),
        "big.ply": sample.ply("binary_big_endian"),
        "map.las": sample.las(tmp_path, "map.las"),
        "map.laz": sample.las(tmp_path, "map.laz"),
        "000001.bin": sample.kitti(),
        "sweep.pcd.bin": sample.kitti(5),
    }
    items = await processed(world, files)
    for name, item in items.items():
        assert item.state == ItemState.READY, f"{name}: {item.error}"
        header, positions, intensity, color = opened(await stored(item.view_key))
        origin = sample.LAS_ORIGIN if name.startswith("map") else (0, 0, 0)
        found = positions + np.array(header["offset"]) - origin
        assert np.abs(found - sample.POINTS).max() < 0.001, name
        assert header["min"] == positions.min(axis=0).tolist()
        assert (color is None) == name.endswith(".bin"), name
        if color is not None:
            assert (color == sample.COLORS).all(), name
        assert (intensity is None) == name.endswith(".ply"), name
        if intensity is not None:
            assert intensity[0] == 0 and intensity[-1] == 255 and (np.diff(intensity) > 0).all()
        assert (
            item.signals["points"] == header["total"] == len(sample.POINTS) + ("pcd" in name[-4:])
        )
        assert (await picture(item.thumb_key)).size == (512, 384)


def driven(data: bytes) -> tuple[dict, bytes]:
    """Read the copy of a drive the way the editor does: its header, and what follows it."""
    assert data[:4] == b"OADR"
    (length,) = struct.unpack_from("<I", data, 4)
    return json.loads(data[8 : 8 + length]), data[8 + length :]


async def test_a_drive_is_one_item_with_its_scans_poses_and_pictures(world: World):
    """Given a drive.json, each scan can be loaded alone, and poses count from the first one."""
    ahead = [[[0, -1, 0, 100 + x], [1, 0, 0, 50], [0, 0, 1, 7]] for x in (0, 2, 4)]
    item = (await processed(world, {"trip.zip": sample.drive(ahead)}))["trip.zip"]
    assert (item.state, item.modality) == (ItemState.READY, "pointcloud"), item.error
    assert (item.frame_count, item.fps, item.duration_ms) == (3, 5, 600)
    header, rest = driven(await stored(item.view_key))
    for scan in header["scans"]:
        _, positions, *_ = opened(rest[scan["at"] : scan["at"] + scan["bytes"]])
        assert np.abs(positions - sample.POINTS).max() < 0.001
        at, size = scan["pictures"]["front"]
        assert Image.open(io.BytesIO(rest[at : at + size])).size == (200, 100)
    # The first scan looks along y of the world, so what lies ahead in x is to its right.
    assert header["scans"][2]["pose"] == pytest.approx([1, 0, 0, 0, 0, 1, 0, -4, 0, 0, 1, 0])
    camera = header["cameras"]["front"]
    assert (camera["width"], camera["height"]) == (200, 100)
    assert camera["matrix"] == [v for row in sample.CAMERA for v in row]


def _line(rows) -> str:
    return " ".join(str(v) for row in rows for v in row)


async def test_drives_of_kitti_and_boreas_are_taken_as_they_are(world: World):
    """Given a car that drives 2 m in 0.2 s, every layout says so in the axes of its scanner."""
    unit = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0]]
    to_camera = [[0, -1, 0, 0], [0, 0, -1, 0], [1, 0, 0, 0]]
    lens = [[700, 0, 100, 0], [0, 700, 50, 0], [0, 0, 1, 0]]
    picture = io.BytesIO()
    Image.new("RGB", (200, 100)).save(picture, "PNG")
    image, scan = picture.getvalue(), sample.kitti()
    six = np.zeros((len(sample.POINTS), 6), "<f4")
    six[:, :3] = sample.POINTS
    turn = "R: 1 0 0 0 1 0 0 0 1"
    files = {
        "odometry.zip": {
            "00/velodyne/000000.bin": scan,
            "00/velodyne/000001.bin": scan,
            "00/image_2/000000.png": image,
            "00/image_2/000001.png": image,
            "00/calib.txt": f"P2: {_line(lens)}\nTr: {_line(to_camera)}",
            "00/times.txt": "0.0\n0.2",
            # The camera looks along z.
            "00/poses.txt": f"{_line(unit)}\n{_line([*unit[:2], [0, 0, 1, 2]])}",
        },
        "raw.zip": {
            "d/velodyne_points/data/0.bin": scan,
            "d/velodyne_points/data/1.bin": scan,
            "d/velodyne_points/timestamps.txt": "2011-09-26 13:02:25.951199337\n"
            "2011-09-26 13:02:26.151199337",
            "d/image_02/data/0.png": image,
            "d/image_02/data/1.png": image,
            "calib_velo_to_cam.txt": "calib_time: 15-Mar-2012\nR: 0 -1 0 0 0 -1 1 0 0\nT: 0 0 0",
            "calib_cam_to_cam.txt": f"R_rect_00: 1 0 0 0 1 0 0 0 1\nP_rect_02: {_line(lens)}",
            "calib_imu_to_velo.txt": f"{turn}\nT: 0 0 0",
            # 2 m along the equator, to the east, where the car faces.
            "d/oxts/data/0.txt": "0 0 0 0 0 0 1 1",
            "d/oxts/data/1.txt": "0 0.0000179663 0 0 0 0 1 1",
        },
        "boreas.zip": {
            "lidar/1598989376587273.bin": six.tobytes(),
            "lidar/1598989376787273.bin": six.tobytes(),
            "camera/1598989376572434.png": image,
            "camera/1598989376812513.png": image,
            "calib/P_camera.txt": "\n".join(_line([r]) for r in lens),
            "calib/T_camera_lidar.txt": "\n".join(_line([r]) for r in to_camera),
            "applanix/lidar_poses.csv": "GPSTime,easting,northing,altitude,ve,vn,vu,roll,pitch,"
            "heading\n1598989376587273,600000,4800000,100,0,0,0,0,0,0\n"
            "1598989376787273,600002,4800000,100,0,0,0,0,0,0",
        },
        "bare.zip": {"10.pcd": sample.pcd("ascii"), "9.pcd": sample.pcd("ascii")},
    }
    items = await processed(world, {name: sample.zipped(f) for name, f in files.items()})
    for name, item in items.items():
        assert (item.state, item.frame_count) == (ItemState.READY, 2), f"{name}: {item.error}"
        header, _ = driven(await stored(item.view_key))
        if name == "bare.zip":
            assert "pose" not in header["scans"][1] and header["cameras"] == {}
            continue
        assert header["fps"] == pytest.approx(5), name
        pose = [1, 0, 0, 2, 0, 1, 0, 0, 0, 0, 1, 0]
        assert header["scans"][1]["pose"] == pytest.approx(pose, abs=1e-3), name
        assert len(header["scans"][1]["pictures"]) == 1, name
        [camera] = header["cameras"].values()
        across, down, depth = np.array(camera["matrix"]).reshape(3, 4) @ (7, 1, 0, 1)
        assert (across / depth, down / depth) == pytest.approx((0, 50)), name


async def test_bad_drives_say_what_to_do(world: World):
    """Given ZIP files with something missing, the item says which file, and what helps."""
    scan = sample.kitti()
    files = {
        "photos.zip": {"a.jpg": b"x"},
        "two.zip": {"a/1.bin": scan, "b/1.bin": scan},
        "gone.zip": {"drive.json": '{"scans": [{"file": "1.bin"}]}'},
        "poses.zip": {"1.bin": scan, "2.bin": scan, "poses.txt": "1 0 0 0 0 1 0 0 0 0 1 0"},
    }
    items = await processed(world, {name: sample.zipped(f) for name, f in files.items()})
    said = {name: item.error or "" for name, item in items.items()}
    assert "has no scans in it" in said["photos.zip"]
    assert "scans in a and b" in said["two.zip"] and "drive.json" in said["two.zip"]
    assert "names 1.bin, which is not in this ZIP" in said["gone.zip"]
    assert "2 scans, but 1 positions of the sensor in poses.txt" in said["poses.zip"]


async def test_a_scan_shows_the_picture_that_its_metadata_names(world: World):
    """Given a scan with a calibration and the key of a picture, its copy holds both."""
    dataset = await world.dataset()
    out = io.BytesIO()
    Image.new("RGB", (200, 100)).save(out, "PNG")
    calibration = "P2: 7 0 1 0 0 7 1 0 0 0 1 0\nR0_rect: 1 0 0 0 1 0 0 0 1\nTr_velo_to_cam: "
    meta = {"calib": calibration + "0 -1 0 0 0 0 -1 0 1 0 0 0", "image": "1.png"}
    scan = await world.upload("1.bin", sample.kitti())
    await world.add_files(dataset, {"1.png": out.getvalue()})
    async with session() as db:
        row = ItemIn(key="1.bin", uri=scan, metadata=meta)
        await add_items(db, await db.get_one(Dataset, dataset.id), [row])
        await db.commit()
    await world.run_jobs()
    item = (await world.items_of(dataset))["1.bin"]
    assert (item.state, item.frame_count) == (ItemState.READY, None), item.error
    header, _ = driven(await stored(item.view_key))
    assert header["cameras"]["Camera"]["width"] == 200 and len(header["scans"]) == 1


async def test_large_point_clouds_are_thinned_evenly(world: World, monkeypatch):
    """Given more points than the editor draws, the copy keeps some of every part."""
    monkeypatch.setattr(pointclouds, "_MOST_POINTS", 1000)
    points = np.zeros((10_000, 4), "<f4")
    points[:, 0] = np.arange(10_000)
    item = (await processed(world, {"a.bin": points.tobytes()}))["a.bin"]
    header, positions, _, _ = opened(await stored(item.view_key))
    assert (header["count"], header["total"]) == (1000, 10_000)
    assert (positions[:, 0] // 10 == np.arange(1000)).all()


# --- Where files are ---------------------------------------------------------------------


@pytest.fixture
async def file_server():
    """Serve files over HTTP with ranges, as S3 and web servers do.

    Counts the bytes sent, and notes which programs asked for them.
    """
    files: dict[str, bytes] = {}
    sent: dict[str, int] = {}
    programs: set[str] = set()

    async def answer(reader, writer):
        head = (await reader.readuntil(b"\r\n\r\n")).decode()
        method, path, _ = head.split("\r\n")[0].split(" ")
        path = path.partition("?")[0]
        programs.update(re.findall(r"(?i)\nuser-agent: (\w+)", head))
        if path.startswith("/redirect"):
            location = path.removeprefix("/redirect")
            writer.write(f"HTTP/1.1 302 Found\r\nLocation: {location}\r\n".encode())
            writer.write(b"Content-Length: 0\r\nConnection: close\r\n\r\n")
        elif path not in files:
            status = "503 Busy" if path == "/busy.jpg" else "404 Not Found"
            writer.write(f"HTTP/1.1 {status}\r\nContent-Length: 0\r\n".encode())
            writer.write(b"Connection: close\r\n\r\n")
        else:
            data, status, extra = files[path], "200 OK", ""
            for line in head.lower().split("\r\n"):
                if line.startswith("range: bytes="):
                    first, _, last = line.removeprefix("range: bytes=").partition("-")
                    end = min(int(last) + 1 if last else len(data), len(data))
                    extra = f"Content-Range: bytes {first}-{end - 1}/{len(data)}\r\n"
                    data, status = data[int(first) : end], "206 Partial Content"
            writer.write(
                f'HTTP/1.1 {status}\r\nContent-Length: {len(data)}\r\n{extra}ETag: "1"\r\n'
                "Last-Modified: Wed, 01 Jan 2025 00:00:00 GMT\r\n"
                "Accept-Ranges: bytes\r\nConnection: close\r\n\r\n".encode()
            )
            if method == "GET":
                sent[path] = sent.get(path, 0) + len(data)
                writer.write(data)
        try:
            await writer.drain()
            writer.close()
        except ConnectionError:
            pass

    server = await asyncio.start_server(answer, "127.0.0.1", 0)
    server.address = f"http://127.0.0.1:{server.sockets[0].getsockname()[1]}"
    server.files, server.sent, server.programs = files, sent, programs
    yield server
    server.close()


async def test_files_are_read_from_buckets_and_public_addresses(
    world: World, file_server, tmp_path
):
    """Given files in a connected bucket and on a web server, they are processed like uploads."""
    photo = sample.encoded(sample.photo(), "JPEG")
    video = sample.numbered_video(tmp_path)
    file_server.files |= {"/bucket/in/a b.jpg": photo, "/bucket/in/a%20b.jpg": photo}
    file_server.files |= {"/bucket/in/a.mp4": video, "/a.mp4": video, "/a.jpg": photo}
    connection = await world.add(
        StorageConnection(
            org_id=world.org.id,
            name="s",
            provider="s3",
            bucket="bucket",
            prefix="in/",
            region="us-east-1",
            endpoint_url=file_server.address,
            proxy=True,
            credentials=encrypt(json.dumps({"access_key_id": "a", "secret_access_key": "b"})),
        )
    )
    dataset = await world.dataset()
    async with session() as db:
        (await db.get_one(type(dataset), dataset.id)).connection_id = connection.id
        await db.commit()
    web = file_server.address
    await world.add_files(
        dataset,
        {
            "bucket.jpg": "s3://bucket/in/a b.jpg",
            "bucket.mp4": "s3://bucket/in/a.mp4",
            "gone.jpg": "s3://bucket/in/gone.jpg",
            "gone.mp4": "s3://bucket/in/gone.mp4",
            "web.jpg": f"{web}/a.jpg",
            "web.mp4": f"{web}/redirect/a.mp4",
            "lost.jpg": f"{web}/lost.jpg",
            "private.mp4": f"{web}/redirecthttp://169.254.169.254/a.mp4",
        },
    )
    await world.run_jobs()
    items = await world.items_of(dataset)
    for name in ("bucket.jpg", "web.jpg"):
        assert items[name].state == ItemState.READY, items[name].error
        assert (items[name].width, items[name].size_bytes) == (640, len(photo))
    for name in ("bucket.mp4", "web.mp4"):
        assert items[name].state == ItemState.READY, items[name].error
        assert (items[name].frame_count, items[name].size_bytes) == (50, len(video))
    for name in ("gone.jpg", "gone.mp4"):
        assert items[name].error == "This file is no longer in storage. Upload it again"
    assert items["lost.jpg"].error == "127.0.0.1 does not give out this file (error 404)"
    assert "does not connect to" in items["private.mp4"].error
    assert "Lavf" not in file_server.programs, "ffmpeg connects to this server only"


def test_a_program_may_stop_reading_a_file():
    """Given ffmpeg, which hangs up anywhere to jump in a video, the server logs no error."""
    errors, size = [], 1_000_000

    @contextlib.asynccontextmanager
    async def fetch(wanted):
        async def chunks():
            for _ in range(2):
                yield b"x" * size
                await asyncio.sleep(0.1)  # as a bucket takes, and the program hangs up meanwhile

        yield 200, {}, chunks()

    async def hang_up_after(count, url):
        parts = urlsplit(url)
        reader, writer = await asyncio.open_connection(parts.hostname, parts.port, limit=1024)
        writer.write(f"GET {parts.path} HTTP/1.1\r\n\r\n".encode())
        await reader.readexactly(count)
        writer.transport.abort()

    async def main():
        asyncio.get_running_loop().set_exception_handler(lambda _, what: errors.append(what))
        async with media_files._relay(fetch) as url:
            await asyncio.gather(*[hang_up_after(n, url) for n in range(0, size, 20_000)])
            await asyncio.sleep(0.4)

    uvloop.run(main())  # as in the server; asyncio itself lets writing to nobody pass
    assert errors == []


# --- The job -----------------------------------------------------------------------------


async def _finish_waiting(world: World) -> None:
    """Make jobs that wait for their next try due, and run them."""
    async with session() as db:
        await db.execute(
            update(Job)
            .where(Job.org_id == world.org.id, Job.state == "queued")
            .values(run_at=Job.created_at)
        )
        await db.commit()
    await world.run_jobs()


async def test_an_unreachable_file_is_tried_again_before_it_fails(world: World, file_server):
    """Given a server that is busy, the item waits, is ready once it answers, or fails at last."""
    dataset = await world.dataset()
    photo = sample.encoded(sample.photo(), "JPEG")
    await world.add_files(dataset, {"a.jpg": f"{file_server.address}/busy.jpg", "b.jpg": photo})
    await world.run_jobs()
    items = await world.items_of(dataset)
    assert (items["a.jpg"].state, items["b.jpg"].state) == ("processing", "ready")
    file_server.files["/busy.jpg"] = photo
    await _finish_waiting(world)
    assert (await world.items_of(dataset))["a.jpg"].state == ItemState.READY

    other = await world.dataset()
    del file_server.files["/busy.jpg"]
    await world.add_files(other, {"a.jpg": f"{file_server.address}/busy.jpg"})
    for _ in range(3):
        await _finish_waiting(world)
    item = (await world.items_of(other))["a.jpg"]
    assert (item.state, item.error) == ("failed", "127.0.0.1 answered with error 503")


async def test_failed_items_are_processed_again_on_request(world: World):
    """Given a failed item whose file was repaired, a manager can process it again."""
    dataset = await world.dataset()
    photo = sample.encoded(sample.photo(), "JPEG")
    await world.add_files(dataset, {"good.jpg": photo, "bad.jpg": b"broken"})
    await world.run_jobs()
    before = await world.items_of(dataset)
    await obstore.put_async(own().store, before["bad.jpg"].uri.removeprefix("upload://"), photo)

    path = f"/datasets/{dataset.id}/items/reprocess"
    await (await world.person("viewer")).post(path, {}, expect=403)
    manager = await world.person("manager")
    assert await manager.post(path, {}, expect=202) == {"count": 1}
    waiting = (await world.items_of(dataset))["bad.jpg"]
    assert (waiting.state, waiting.error) == ("processing", None)
    await world.run_jobs()
    after = await world.items_of(dataset)
    assert after["bad.jpg"].state == ItemState.READY and after["bad.jpg"].width == 640
    assert after["good.jpg"].thumb_key == before["good.jpg"].thumb_key

    chosen = {"items": {"item_ids": [str(before["good.jpg"].id)]}}
    assert await manager.post(path, chosen, expect=202) == {"count": 1}
    await world.run_jobs()
    again = (await world.items_of(dataset))["good.jpg"]
    assert again.thumb_key != before["good.jpg"].thumb_key
    files = [
        f["path"] async for page in obstore.list(own().store, f"{world.org.id}/") for f in page
    ]
    assert again.thumb_key in files and before["good.jpg"].thumb_key not in files


async def test_words_of_a_recording_are_kept_until_its_file_changes(world: World, tmp_path):
    """Given words that came with a recording, measuring it keeps them. Measuring it again on
    request, or another file under its name, forgets them, as something else may be said there.
    """
    dataset, owner = await world.dataset(), await world.person("owner")

    async def given(words: str | None) -> str | None:
        async with session() as db:
            where = Item.dataset_id == dataset.id
            if words:
                await db.execute(update(Item).where(where).values(file_text=words))
                await db.commit()
            await world.run_jobs()
            return await db.scalar(select(Item.file_text).where(where))

    items = await world.add_files(dataset, {"a.wav": sample.tone(tmp_path, "a.wav")})
    assert await given("Good morning") == "Good morning"
    chosen = {"items": {"item_ids": [str(items["a.wav"].id)]}}
    await owner.post(f"/datasets/{dataset.id}/items/reprocess", chosen, expect=202)
    assert await given(None) is None
    assert await given("Good morning") == "Good morning"
    await world.add_files(dataset, {"a.wav": sample.tone(tmp_path, "b.wav", seconds=3)})
    assert await given(None) is None


async def test_running_twice_changes_nothing(world: World):
    """Given two workers with the same job, each item is finished once and no file is left over."""
    dataset = await world.dataset()
    photo = sample.encoded(sample.photo(), "TIFF")
    items = await world.add_files(dataset, {f"{n}.tif": photo for n in range(4)})
    payload = {"item_ids": [str(item.id) for item in items.values()]}
    job = queue.Running(items["0.tif"].id, "items.process", payload, None, None, None)
    results = await asyncio.gather(media.process_items(job), media.process_items(job))
    assert sum(result["ready"] for result in results) >= 4
    assert await media.process_items(job) == {"ready": 0, "failed": 0}
    after = await world.items_of(dataset)
    keys = {key for item in after.values() for key in (item.thumb_key, item.view_key)}
    files = [
        f["path"] async for page in obstore.list(own().store, f"{world.org.id}/") for f in page
    ]
    assert len(files) == 4 * 3 and keys <= set(files)
    await world.run_jobs()


async def test_items_of_a_job_that_stopped_its_worker_fail(world: World):
    """Given a job that gave up without a word, its items say so instead of waiting for ever."""
    dataset = await world.dataset()
    await world.add_files(dataset, {"a.jpg": b"x"})
    async with session() as db:
        job = await db.scalar(select(Job).where(Job.org_id == world.org.id))
        job.state, job.attempts, job.locked_until = "running", 3, job.created_at
        await db.commit()
    await world.run_jobs()
    assert (await world.items_of(dataset))["a.jpg"].state == ItemState.PROCESSING
    await media.give_up_on_crashes()
    item = (await world.items_of(dataset))["a.jpg"]
    assert item.state == ItemState.FAILED and "The server stopped" in item.error

    owner = await world.person("owner")
    await owner.post(f"/datasets/{dataset.id}/items/reprocess", {}, expect=202)
    await media.give_up_on_crashes()
    assert (await world.items_of(dataset))["a.jpg"].state == ItemState.PROCESSING
    await world.run_jobs()


async def test_requests_are_answered_while_files_are_processed(world: World):
    """Given large photos being decoded, the event loop is never held up for long."""
    noise = np.random.default_rng(0).integers(0, 255, (3000, 4000, 3), np.uint8)
    photo = sample.encoded(Image.fromarray(noise), "JPEG", quality=80)
    await world.add_files(await world.dataset(), {f"{n}.jpg": photo for n in range(12)})
    working = asyncio.create_task(world.run_jobs())
    late = []
    while not working.done():
        before = time.perf_counter()
        await asyncio.sleep(0.005)
        late.append(time.perf_counter() - before - 0.005)
    await working
    assert len(late) > 10 and np.percentile(late, 95) < 0.1
