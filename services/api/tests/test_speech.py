"""What is said in a recording: which parts are heard, and what is no speech."""

from importlib.resources import files

import numpy as np
import pytest

from openannotate_server.alike import speech
from openannotate_server.media.files import Unreadable

SAMPLES = files("openannotate_server") / "samples/voices"


@pytest.mark.parametrize(
    ("seconds", "starts"),
    [
        (0, [0]),
        (30, [0]),
        (70, [0, 30, 60]),
        (120, [0, 30, 60, 90]),
        (3600, [435, 1335, 2235, 3135]),
    ],
)
def test_which_parts_are_heard(seconds: float, starts: list[float]):
    """Given up to two minutes, all is heard. Of an hour, four parts away from both ends."""
    assert speech._starts(seconds) == starts


@pytest.mark.parametrize(
    ("tokens", "again"),
    [([1, 2, 3, 4, 5], 0), ([9, 7, 7, 7, 7], 3), ([1, 2] * 4, 6), ([1, 2] * 3, 0)],
)
def test_what_is_written_again_and_again(tokens: list[int], again: int):
    """Given the same words four times in a row, which Whisper does in noise, three are left out."""
    assert speech._repeated(tokens) == again


async def test_parts_without_words_leave_no_line(monkeypatch):
    """Given a recording in which somebody speaks in two of three parts, there are two lines."""
    heard = {0: "Good morning.", 30: "", 60: "Goodbye."}

    async def sound_of(*_: object, start: float, seconds: float) -> float:
        return start

    monkeypatch.setattr(speech, "sound_of", sound_of)
    monkeypatch.setattr(speech, "_hear", heard.__getitem__)
    assert await speech.written("file:x", 70, "audio/wav") == "Good morning.\nGoodbye."


@pytest.mark.skipif(
    not speech.is_installed(), reason="openannotate-server fetch-models --to .../web/models"
)
async def test_the_real_model():
    """Given a scene that is read aloud, its words are written. Of silence and noise, nothing is."""
    said = await speech.written(f"file:{SAMPLES}/barber-in-a-hurry.mp3", 23.8, "audio/mpeg")
    assert "It was the barber. He held a large nicked razor" in said
    noise = np.random.default_rng(0).normal(size=480_000).astype(np.float32) * 0.02
    assert [speech._hear(s) for s in (noise, 0 * noise, noise[:0])] == [""] * 3
    with pytest.raises(Unreadable):
        await speech.written(f"file:{SAMPLES}/sample.yaml", 5, "audio/mpeg")
