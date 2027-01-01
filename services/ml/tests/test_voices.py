"""Who speaks when, with stand-ins for the two models."""

import numpy as np

from openannotate_ml.media import LOUD_MS, SAMPLE_RATE
from openannotate_ml.voices import Turn, turns_in, turns_on

FRAMES = 589
VOICES = {1: np.eye(192)[0], 2: np.eye(192)[1]}


def find(windows):
    """Hear the first person of a window where the samples are 1, the second where they are 2."""
    at = 495 + 270 * np.arange(FRAMES)
    heard = np.round(windows[:, at])
    found = []
    for one in heard:
        people = list(dict.fromkeys(v for v in one.tolist() if v))
        found.append(
            np.stack([one == (people[n] if n < len(people) else -1) for n in range(3)], axis=1)
        )
    return np.stack(found)


def read(samples):
    return VOICES[round(float(np.median(samples)))]


def sound(*parts):
    """Return pieces in which somebody, or nobody, is heard for some seconds each."""
    whole = np.concatenate(
        [np.full(seconds * SAMPLE_RATE, who, np.float32) for who, seconds in parts]
    )
    return iter(np.array_split(whole, 7))


def near(turns, *expected, within=60):
    assert [t.voice for t in turns] == [voice for *_, voice in expected]
    for turn, (start, end, _) in zip(turns, expected, strict=True):
        assert abs(turn.start_ms - start) < within and abs(turn.end_ms - end) < within


def test_the_same_voice_has_the_same_number_later():
    """Given two people who take turns over several windows, each keeps a number."""
    turns = turns_in(sound((2, 8), (0, 2), (1, 12), (2, 9)), find, read)
    near(turns, (0, 8000, 0), (10000, 22000, 1), (22000, 31000, 0))


def test_silence_has_no_voices():
    """Given silence, nobody speaks."""
    assert turns_in(sound((0, 12)), find, read) == []


def test_a_microphone_does_not_count_what_another_hears_better():
    """Given two microphones, the first also hearing the second person, each has one voice."""
    loud = np.zeros((2, 20 * 1000 // LOUD_MS))
    loud[0, :500], loud[0, 500:], loud[1, 500:] = 0.5, 0.1, 0.5
    turns = turns_on(loud, [sound((1, 20)), sound((0, 10), (1, 10))], find)
    near(turns, (0, 10000, 0), (10000, 20000, 1), within=200)
    assert all(isinstance(turn, Turn) for turn in turns)
