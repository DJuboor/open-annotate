"""From a recording to what each person says, with stand-ins for the models."""

import subprocess
from contextlib import nullcontext

import numpy as np
import pytest

from openannotate_ml import media, speech
from openannotate_ml.words import Word


class Stand:
    """Knows some models. Each writes down when something is loud, as one word a second."""

    def __init__(self, language="en", **more):
        self.asked = []
        self.models = {"transcribe": self._model("whisper", language)}
        self.models |= {"verbatim": self._model("verbatim", language)} | more

    def _model(self, name, language):
        stand = self

        class Model:
            def language(self, sound):
                return language if any(np.abs(piece).max() > 0.01 for piece in sound) else None

            def __call__(self, sound, language=None, hint=None):
                stand.asked.append((name, language))
                for second, piece in enumerate(sound):
                    if np.abs(piece).max() > 0.01:
                        yield Word(second * 1000, second * 1000 + 999, f" {second}", 0.9)

        return Model()

    def knows(self, name):
        return name in self.models

    def use(self, name):
        return nullcontext(self.models[name])


def find(windows):
    """Hear one person wherever there is sound."""
    at = 495 + 270 * np.arange(589)
    loud = np.stack([np.abs(windows[:, at - 100 + k]) for k in range(0, 200, 20)]).max(0) > 0.01
    return np.stack([loud, np.zeros_like(loud), np.zeros_like(loud)], axis=2)


@pytest.fixture
def call(tmp_path):
    """A call of 12 seconds: the left side is heard in the first 6, the right one in the last 4."""
    path = tmp_path / "call.wav"
    tones = [
        f"aevalsrc=0.5*sin(2200*t)*{when}:d=12:s=16000" for when in ("lt(t\\,6)", "gte(t\\,8)")
    ]
    command = ["ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", tones[0], "-f", "lavfi"]
    command += ["-i", tones[1], "-filter_complex", "[0][1]amerge=inputs=2", str(path)]
    subprocess.run(command, check=True)
    return path


def test_each_side_of_a_call_is_heard_by_itself(call):
    """Given a call with a channel for each side, each says its own words under its own number."""
    stand = Stand(turns=find, voices=lambda samples: np.eye(192)[0])
    found = speech.said_in(stand, call)
    assert [(s.text, s.voice) for s in found] == [("0 1 2 3 4 5", 0), ("8 9 10 11", 1)]


def test_a_stereo_recording_is_heard_as_one(call, tmp_path):
    """Given music or a meeting with the same on both channels, nothing is heard twice."""
    both = tmp_path / "both.wav"
    change = ["-af", "pan=stereo|c0=c0+c1|c1=c0+c1", str(both)]
    subprocess.run(["ffmpeg", "-loglevel", "error", "-i", str(call), *change], check=True)
    assert media.loudness(both) is None
    found = speech.said_in(Stand(turns=find, voices=lambda samples: np.eye(192)[0]), both)
    assert [(s.text, s.voice) for s in found] == [("0 1 2 3 4 5", 0), ("8 9 10 11", 0)]


@pytest.mark.parametrize(
    ("language", "hint", "model"),
    [("en", None, "verbatim"), ("sv", None, "whisper"), ("en", "Ibuprofen", "whisper")],
)
def test_the_language_decides_who_writes(call, language, hint, model):
    """Given a language only Whisper knows, or words that only it can be told, Whisper writes."""
    stand = Stand(language)
    found = speech.said_in(stand, call, hint=hint)
    assert stand.asked == [(model, language)]
    assert {s.voice for s in found} == {None}  # nobody looked for voices


def test_nothing_is_written_where_nobody_speaks(call):
    """Given seconds of silence, there are no words."""
    assert speech.said_in(Stand(), call, 6500, 7500) == []
