"""Frames by number, sound by time."""

import subprocess

import numpy as np
import pytest
from PIL import Image

from openannotate_ml import media


def number_of(image):
    """Read the number that is written into a frame as eight black and white blocks."""
    row = np.asarray(image)[:, :, 0]
    blocks = [row[8:24, 16 * i + 4 : 16 * i + 12].mean() > 128 for i in range(8)]
    return sum(bit << i for i, bit in enumerate(blocks))


@pytest.fixture
def numbered(tmp_path):
    """Make a video of 100 frames that carry their number, with some encoder options."""

    def make(name, *options):
        for n in range(100):
            image = np.zeros((32, 128, 3), np.uint8)
            for i in range(8):
                image[:, 16 * i : 16 * i + 16] = 255 * (n >> i & 1)
            Image.fromarray(image).save(tmp_path / f"{n:03}.png")
        command = ["ffmpeg", "-loglevel", "error", "-framerate", "25", "-i", tmp_path / "%03d.png"]
        subprocess.run([*command, "-pix_fmt", "yuv420p", *options, tmp_path / name], check=True)
        return media.Video(tmp_path / name)

    return make


@pytest.mark.parametrize(
    ("name", "options"),
    [
        ("plain.mp4", ["-bf", "3", "-g", "40"]),
        ("late.ts", ["-bf", "2", "-g", "30"]),  # does not start at 0
        ("uneven.mkv", ["-vf", r"setpts=(N+gt(N\,50)*(N-50)*2)/25/TB", "-fps_mode", "vfr"]),
        ("vp9.webm", ["-g", "200", "-deadline", "realtime"]),
    ],
)
def test_frames_are_found_by_number(numbered, name, options):
    """Given videos with reordered, late or uneven frames, each number gives that frame."""
    video = numbered(name, *options)
    assert video.frame_count == 100
    assert [number_of(video.frame(n)) for n in (0, 1, 47, 51, 99)] == [0, 1, 47, 51, 99]
    assert [number_of(f) for f in video.frames(35, 45)] == list(range(35, 46))
    assert [number_of(f) for f in video.frames(80, 10)] == list(range(80, 9, -1))


def test_a_video_from_a_phone_is_upright(numbered, tmp_path):
    """Given a video stored on its side, frames come out the way a player shows them."""
    numbered("a.mp4")
    turn = ["ffmpeg", "-loglevel", "error", "-display_rotation", "90", "-i", tmp_path / "a.mp4"]
    subprocess.run([*turn, "-c", "copy", tmp_path / "b.mp4"], check=True)
    assert media.Video(tmp_path / "b.mp4").frame(5).size == (32, 128)


def test_sound_is_cut_at_the_asked_time(tmp_path):
    """Given a beep from 2 to 3 seconds, the part from 1.5 to 4 has it after half a second."""
    beep = "aevalsrc='if(between(t,2,3),sin(2*PI*440*t),0)':s=44100:d=5"
    command = ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", beep]
    subprocess.run([*command, tmp_path / "a.mp3"], check=True)
    samples = np.concatenate(list(media.sound(tmp_path / "a.mp3", 1500, 4000)))
    assert len(samples) == pytest.approx(2.5 * 16000, abs=800)
    loud = np.flatnonzero(np.abs(samples) > 0.3) / 16000
    assert loud[0] == pytest.approx(0.5, abs=0.06) and loud[-1] == pytest.approx(1.5, abs=0.06)


def test_playlists_are_not_followed(tmp_path):
    """Given a playlist that names another file, it is refused and that file is not read."""
    (tmp_path / "a.m3u8").write_text("#EXTM3U\n#EXTINF:1,\nfile:///etc/passwd\n#EXT-X-ENDLIST\n")
    with pytest.raises(media.HTTPException):
        media.Video(tmp_path / "a.m3u8")
