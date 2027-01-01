"""What a recording sounds like: which parts are heard, and that words find sounds."""

from importlib.resources import files
from pathlib import Path

import numpy as np
import pytest

from openannotate_server.alike import sound
from openannotate_server.alike.spectrum import loudness
from tests.sample_files import ffmpeg

SAMPLES = files("openannotate_server") / "samples/voices"


def test_a_tone_is_loudest_in_its_band():
    """Given tones from low to high, each is the loudest in a band, one above the other."""
    time = np.arange(48_000) / 48_000
    settings = {"window": 1024, "hop": 480, "bands": 64, "lowest": 50, "highest": 14_000}
    tones = [np.sin(2 * np.pi * hertz * time) for hertz in (200, 1000, 4000, 12_000)]
    power = [loudness(t, 48_000, **settings) for t in tones]
    assert power[0].shape == (101, 64)
    loudest = [p.mean(0).argmax() for p in power]
    assert loudest == sorted(set(loudest)) and loudest[0] < 8 and loudest[-1] > 56


@pytest.mark.parametrize(
    ("seconds", "count", "first", "last"), [(3, 1, 0, 0), (60, 6, 0, 50), (3600, 24, 70, 3520)]
)
async def test_which_parts_are_heard(monkeypatch, seconds: float, count, first, last):
    """Given up to four minutes, all is heard. Of an hour, 24 pieces that are spread over it."""
    starts = []

    async def sound_of(*_: object, start: float, seconds: float) -> np.ndarray:
        starts.append(start)
        return np.full(10, len(starts) % 2, np.float32)

    monkeypatch.setattr(sound, "sound_of", sound_of)
    monkeypatch.setattr(sound, "_hear", lambda samples: np.eye(512, dtype=np.float32)[0])
    found = await sound.recording("file:x", seconds, "audio/wav")
    assert found.shape == (768,) and found[0] == pytest.approx(1)
    assert (len(starts), starts[0], starts[-1]) == (count, first, last)


async def test_nothing_is_on_it(monkeypatch):
    """Given a silent recording, there is no vector."""

    async def sound_of(*_: object, **__: object) -> np.ndarray:
        return np.zeros(480_000, np.float32)

    monkeypatch.setattr(sound, "sound_of", sound_of)
    assert await sound.recording("file:x", 60, "audio/wav") is None


@pytest.mark.skipif(
    not sound.is_installed(), reason="openannotate-server fetch-models --to .../web/models"
)
async def test_the_real_model(tmp_path: Path):
    """Given a scene that is read aloud and something that beeps, words find each of them."""
    beeps = "aevalsrc='0.6*sin(2*PI*2000*t)*lt(mod(t,1),0.2)':d=12:s=48000"
    ffmpeg("-f", "lavfi", "-i", beeps, folder=tmp_path, name="beeps.wav")
    read = await sound.recording(f"file:{SAMPLES}/barber-in-a-hurry.mp3", 23.8, "audio/mpeg")
    alarm = await sound.recording(f"file:{tmp_path}/beeps.wav", 12, "audio/wav")
    assert read is not None and alarm is not None
    reader, beep = await sound.descriptions(["a man reading aloud", "a beep"])
    assert reader @ read > reader @ alarm + 0.2 and beep @ alarm > beep @ read + 0.2
    assert sound.has_speech(np.stack([read, alarm])).tolist() == [True, False]
