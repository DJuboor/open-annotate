"""Who speaks: which parts of a recording are heard, and whose voice it gets."""

from importlib.resources import files
from pathlib import Path

import numpy as np
import pytest

from openannotate_server.alike import voice
from tests.sample_files import ffmpeg, tone

SAMPLES = files("openannotate_server") / "samples/voices"


async def test_pauses_say_nothing(tmp_path: Path):
    """Given four seconds of silence and four of sound, only the sound is heard, in one part."""
    tone(tmp_path, "half.wav", seconds=8)
    [part] = await voice._parts(f"file:{tmp_path}/half.wav", 8, "audio/wav")
    assert len(part) == 4 * 16_000 and np.abs(part[:1000]).max() > 0.1


async def test_twelve_parts_of_a_long_recording(tmp_path: Path):
    """Given ten minutes, twelve parts of four seconds are heard, from all over it."""
    noise = ("-f", "lavfi", "-i", "anoisesrc=d=600:r=16000:a=0.5")
    ffmpeg(*noise, "-b:a", "32k", folder=tmp_path, name="long.mp3")
    parts = await voice._parts(f"file:{tmp_path}/long.mp3", 600, "audio/mpeg")
    assert [len(p) for p in parts] == [4 * 16_000] * 12


async def test_a_recording_gets_the_voice_that_is_heard_most(monkeypatch):
    """Given two people of whom one speaks in three parts of five, the vector is theirs."""
    people = np.eye(192, dtype=np.float32)
    turns = [people[0], people[1], people[0], None, people[1], people[0]]

    async def parts(*_: object) -> list[int]:
        return list(range(len(turns)))

    monkeypatch.setattr(voice, "_parts", parts)
    monkeypatch.setattr(voice, "_hear", lambda n: turns[n])
    found = await voice.recording("file:x", 30, "audio/wav")
    assert found.shape == (768,) and found[0] == pytest.approx(1)
    turns[:] = [None]
    assert await voice.recording("file:x", 30, "audio/wav") is None


@pytest.mark.skipif(
    not voice.is_installed(), reason="openannotate-server fetch-models --to .../web/models"
)
async def test_the_real_model(tmp_path: Path):
    """Given two stories with the same narrator and two other readers, only the narrator is one."""

    async def turn(story: str, start: float, seconds: float) -> np.ndarray:
        cut = ("-ss", str(start), "-t", str(seconds), "-i", str(SAMPLES / f"{story}.mp3"))
        ffmpeg(*cut, folder=tmp_path, name="turn.wav")
        found = await voice.recording(f"file:{tmp_path}/turn.wav", seconds, "audio/wav")
        assert found is not None
        return found

    narrator = await turn("barber-in-a-hurry", 9, 9.5)
    again = await turn("fire-at-the-haystack", 22.6, 5.4)
    others = [await turn("barber-in-a-hurry", 0.2, 8), await turn("dance-at-boqs-house", 29.6, 6)]
    assert 1 - narrator @ again < voice.SAME / 2
    assert all(1 - narrator @ other > voice.SAME * 1.3 for other in others)
