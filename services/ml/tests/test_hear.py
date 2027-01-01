"""Sounds that are found by their names, with small models."""

import wave

import numpy as np
import pytest
from test_app import ask, item

from openannotate_ml.hear import stretches

BOTH = {"hear": "pe-a-frame-base", "animals": "birdnet-v3.0"}


@pytest.fixture
def recording(files):
    """20 seconds that are silent, except for noise from second 8 to 14."""
    samples = np.zeros(20 * 16000, np.int16)
    noise = np.random.default_rng(1).choice([-30000, 30000], 6 * 16000)
    samples[8 * 16000 : 14 * 16000] = noise
    with wave.open(str(files.folder / "a.wav"), "wb") as file:
        file.setparams((1, 2, 16000, 0, "NONE", ""))
        file.writeframes(samples.tobytes())
    return item(files, "a.wav", "audio", "audio/wav")


def classes(*names: str) -> list[dict]:
    return [{"id": f"id of {name}", "name": name, "kinds": ["segment"]} for name in names]


def finds_sounds(able: dict) -> bool:
    return able["task"] == "detect" and "audio" in able["modalities"]


@pytest.mark.parametrize("name", ["Turdus merula", "amsel", "Blackbird (Turdus merula)"])
def test_an_animal_is_found_by_any_of_its_names(start, recording, contract, name):
    """Given noise that the model takes for a blackbird, it is one segment where the noise is."""
    client = start(models={"animals": "birdnet-v3.0"})
    asked = classes(name, "European Robin")
    [label] = ask(client, "detect", recording, classes=asked, min_confidence=0.3)["labels"]
    place = contract.parse_payload(contract.Kind.SEGMENT, label["data"])
    assert label["class_id"] == f"id of {name}"
    assert place.start_ms == pytest.approx(8000, abs=1000)
    assert place.end_ms == pytest.approx(14000, abs=1000)

    part = {"start_ms": 10000, "end_ms": 20000}
    answer = ask(client, "detect", recording, classes=asked, min_confidence=0.3, prompt=part)
    assert answer["labels"][0]["data"]["start_ms"] == 10000


def test_any_words_are_looked_for_when_their_model_is_there(start, recording, contract):
    """Given both models, the animal goes to one and words that it does not know to the other."""
    client = start(models=BOTH)
    asked = classes("Amsel", "a door")
    labels = ask(client, "detect", recording, classes=asked, min_confidence=0)["labels"]
    assert set(client.get("/healthz").json()["loaded"]) == {"hear", "animals"}
    places = [contract.parse_payload(contract.Kind.SEGMENT, label["data"]) for label in labels]
    assert all(0 <= place.start_ms < place.end_ms <= 20000 for place in places)


def test_what_finds_sounds_is_offered_when_it_was_chosen(start, recording):
    """Given only the model for animals, other names are refused, and with both, all are taken."""
    assert not [c for c in start().get("/capabilities").json()["capabilities"] if finds_sounds(c)]
    body = {"task": "detect", "item": recording, "classes": classes("a door")}
    client = start(models={"animals": "birdnet-v3.0"})
    answer = client.post("/predict", json=body)
    assert answer.status_code == 422 and "none of these is one" in answer.json()["detail"]

    able = start(models=BOTH).get("/capabilities").json()["capabilities"]
    [one] = [c for c in able if finds_sounds(c)]
    assert one["model"] == "birdnet-v3.0 and pe-a-frame-base" and one["kinds"] == ["segment"]


def test_a_short_pause_does_not_end_a_sound():
    """Given 40 ms steps, a pause of 160 ms is part of a sound, and one of 200 ms ends it."""
    sure = np.zeros((40, 1))
    sure[[2, 3, 8, 9, 15, 16]] = 0.9
    found = [(one.start_ms, one.end_ms) for one in stretches(sure, 40, 0.5, 1600)]
    assert found == [(80, 400), (600, 680)]


@pytest.mark.parametrize("length", [2400, 2000, 1900])
def test_a_sound_ends_with_its_recording(length):
    """Given a sound in each of three seconds, it ends where a shorter recording does."""
    [one] = stretches(np.full((3, 1), 0.9), 1000, 0.5, length)
    assert (one.start_ms, one.end_ms) == (0, length)
