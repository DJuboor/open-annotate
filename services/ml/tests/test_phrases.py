"""Sentences about pictures: the network that reads them, and which words it gets."""

import numpy as np
import pytest
import torch
from PIL import Image
from test_app import ask, item

from openannotate_ml.detect import Detector
from openannotate_ml.phrases import SentenceReader
from openannotate_ml.registry import all_models
from openannotate_ml.runtime import Runtime
from openannotate_ml.settings import Settings

UMBRELLA = "the person holding an umbrella"
SENTENCES = [UMBRELLA, "a dog that sleeps", "every cup on the table by the window", "last red car"]
WITH_SENTENCES = {"phrases": "falcon-perception"}


@pytest.fixture
def image():
    return Image.fromarray(np.random.default_rng(1).integers(0, 255, (120, 160, 3), np.uint8))


@pytest.fixture
def picture(files, image):
    image.save(files.folder / "a.png")
    return item(files, "a.png", "image", "image/png")


def test_a_sentence_gets_the_same_answer_whatever_else_is_asked(tiny_models, image):
    """Given one reading of a picture, sentences asked together find what each finds alone."""
    settings = Settings(device="cpu", models_dir=tiny_models)
    folder = all_models()["falcon-perception"].folder(settings)
    reader = SentenceReader(Runtime(settings), folder, torch.device("cpu"))

    def found(key, sentences, picture=image):
        answer = {sentence: [] for sentence in sentences}
        for one in reader(key, picture, sentences, min_confidence=0):
            answer[sentences[one.name]] += [*one.box, one.confidence]
        return answer

    alone = {}
    for n, sentence in enumerate(SENTENCES):
        alone |= found(f"read again {n}", [sentence])
    counts = {len(numbers) // 5 for numbers in alone.values()}
    assert len(counts) > 1, "they end after different numbers of objects"
    for n, sentences in enumerate((SENTENCES, SENTENCES[::-1], SENTENCES[1:3])):
        for sentence, numbers in found(f"read once {n}", sentences).items():
            assert numbers == pytest.approx(alone[sentence], abs=1e-4), sentence
    again = [UMBRELLA, UMBRELLA]
    assert found("read again 0", again, picture=None)[UMBRELLA] == 2 * alone[UMBRELLA], "known"


def test_names_go_to_the_detector_and_sentences_to_the_other(start, picture, monkeypatch):
    """Given a name and a sentence in one request, each goes to its model, and answers say which."""
    asked = []
    look = Detector.__call__
    monkeypatch.setattr(
        Detector, "__call__", lambda self, *given: asked.append(given[1]) or look(self, *given)
    )
    classes = [
        {"id": "a", "name": "traffic light", "kinds": ["bbox"]},
        {"id": "b", "name": UMBRELLA, "kinds": ["mask"]},
    ]
    client = start(models=WITH_SENTENCES)
    labels = ask(client, "detect", picture, classes=classes, min_confidence=0)["labels"]
    assert asked == [["traffic light", ""]]
    assert {(x["class_id"], x["kind"], x["model"]) for x in labels} == {
        ("a", "bbox", None),
        ("b", "mask", "falcon-perception"),
    }
    assert ask(client, "detect", picture, classes=classes[1:], min_confidence=0)["labels"]
    assert len(asked) == 1, "nothing is left for the detector"


def test_without_the_model_the_detector_gets_everything(start, picture, monkeypatch):
    """Given an installation that did not choose it, sentences go to the detector as they did."""
    asked = []
    monkeypatch.setattr(Detector, "__call__", lambda _, __, names, *___: asked.append(names) or [])
    client = start()
    ask(client, "detect", picture, classes=[{"id": "b", "name": UMBRELLA}])
    assert asked == [[UMBRELLA]]
    by = {
        c["task"]: c["sentences"]
        for which in (client, start(models=WITH_SENTENCES))
        for c in which.get("/capabilities").json()["capabilities"]
        if c["sentences"]
    }
    assert by == {"detect": "falcon-perception"}
