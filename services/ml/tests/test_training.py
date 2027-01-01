"""From labels to a model: its progress, its answers, its ZIP, and what goes wrong.

Two steps with small random models teach nothing. They take the same path as a real training.
"""

import json
import subprocess
import sys
import tempfile
import time
import zipfile
from pathlib import Path

import numpy as np
import pytest
import tiny
import torch
import transformers
from PIL import Image

from openannotate_ml import shapes, trained, trainer, trainings
from openannotate_ml.detr import Answers, Detr
from openannotate_ml.pictures import Known, Pictures
from openannotate_ml.runtime import Runtime
from openannotate_ml.scores import Said, Truth, rate
from openannotate_ml.settings import Settings
from openannotate_ml.trained import TrainedDetector

CLASSES = [
    {"id": "c1", "name": "cat", "kinds": ["bbox"]},
    {"id": "c2", "name": "dog", "kinds": ["polygon"]},
]


@pytest.fixture(autouse=True)
def steps(monkeypatch):
    """Say how many steps a training has, in the process that does it. Two when not said."""

    def _steps(count):
        code = "import sys; from openannotate_ml import train, trainer; "
        code += f"trainer.steps_for = lambda _: {count}; trainer._ROUNDS = {min(count, 1000)}; "
        code += "trainer._PATIENCE = 10**9; train.main()"
        monkeypatch.setattr(trainings, "PROGRAM", ["-c", code])

    _steps(2)
    return _steps


@pytest.fixture
def models(tiny_models, tmp_path):
    """A models folder of its own, with the small models and no training."""
    folder = tmp_path / "models"
    folder.mkdir()
    for model in tiny_models.iterdir():
        if model.name != "trained":
            (folder / model.name).symlink_to(model)
    return folder


def examples(files, count=6):
    """Pictures with a box and a triangle each. The last two are for checking."""
    made = []
    for i in range(count):
        pixels = np.random.default_rng(i).integers(0, 255, (120, 160, 3), np.uint8)
        Image.fromarray(pixels).save(files.folder / f"{i}.png")
        item = {"id": str(i), "modality": "image", "media_type": "image/png"}
        item |= {"url": files.url(f"{i}.png"), "width": 160, "height": 120}
        box = {"x": 10, "y": 10, "w": 60, "h": 40}
        triangle = {"rings": [[[90, 20], [150, 20], [120, 90]]]}
        labels = [
            {"class_id": "c1", "kind": "bbox", "data": box},
            {"class_id": "c2", "kind": "polygon", "data": triangle},
        ]
        made.append({"item": item, "labels": labels, "checking": i >= count - 2})
    return made


def train(client, body, *states):
    """Ask for a training and wait until it is in one of the states."""
    answer = client.post("/train", json={"id": "m1", "name": "Pets", "classes": CLASSES} | body)
    assert answer.status_code == 200, answer.text
    until = time.monotonic() + 120
    while (now := client.get("/train/m1").json())["state"] not in (states or ("done", "failed")):
        assert time.monotonic() < until, now
        time.sleep(0.1)
    while now["state"] in ("done", "failed") and (models_of(client) / "log.txt").exists():
        time.sleep(0.05)  # it says so just before the folder is tidy
    return now


def models_of(client):
    return client.app.state.trainer._folder / "m1"


@pytest.mark.parametrize("outlines", [False, True])
def test_labels_become_a_model(start, files, models, contract, outlines, tmp_path):
    """Given labeled pictures, the new model answers like any other, and its ZIP says the same."""
    client = start(models_dir=models)
    body = {"examples": examples(files), "outlines": outlines}

    now = train(client, body)

    assert now["state"] == "done", now["problem"]
    assert now["score"]["classes"][0]["objects"] == 2
    assert [r["pictures"] for r in now["rounds"]] == sorted(r["pictures"] for r in now["rounds"])
    left = {p.name for p in (models / "trained/m1").iterdir()}
    assert left == {"about.json", "config.json", "model.safetensors", "model.zip", "status.json"}

    able = client.get("/capabilities").json()
    assert able["trains"]
    [mine] = [c for c in able["capabilities"] if c["id"] == "m1"]
    assert (mine["model"], [c["name"] for c in mine["classes"]]) == ("Pets", ["cat", "dog"])

    # In another project the classes have other ids, and one of them does not exist.
    ask = {"task": "detect", "model": "m1", "item": body["examples"][0]["item"]}
    ask |= {"min_confidence": 0, "classes": [{"id": "x", "name": "Dog", "kinds": ["polygon"]}]}
    labels = client.post("/predict", json=ask).json()["labels"]
    assert labels
    for label in labels:
        assert (label["class_id"], label["kind"]) == ("x", "polygon")
        contract.parse_payload(contract.Kind.POLYGON, label["data"])

    picture = files.folder / "0.png"
    found = client.post("/models/m1/find?min_confidence=0", content=picture.read_bytes()).json()
    archive = tmp_path / "taken"
    (tmp_path / "m1.zip").write_bytes(client.get("/models/m1/file").content)
    zipfile.ZipFile(tmp_path / "m1.zip").extractall(archive)
    code = "import json, find; print(json.dumps([[o['class'], o['confidence'], o['box']] for o in "
    code += f"find.find({str(picture)!r}, 0)[1]]))"
    done = subprocess.run([sys.executable, "-c", code], cwd=archive, capture_output=True, text=True)
    assert done.returncode == 0, done.stderr
    alone = json.loads(done.stdout)
    assert len(alone) == len(found["objects"]) > 0
    # Random weights are equally sure of many things, so the order can differ.
    others = [(o["class"], pytest.approx(o["box"], abs=0.1)) for o in found["objects"]]
    assert all((name, box) in others for name, _, box in alone)

    assert client.delete("/models/m1").status_code == 204
    assert all(c["id"] is None for c in client.get("/capabilities").json()["capabilities"])


def test_a_stopped_training_keeps_what_it_has(start, files, models, steps):
    """Given a long training, stopping it after a while gives a model."""
    steps(100_000)
    client = start(models_dir=models)
    train(client, {"examples": examples(files)}, "training")
    client.post("/train/m1/stop")
    now = train(client, {"examples": examples(files)})
    assert now["state"] == "done", now["problem"]


def test_a_training_goes_on_after_the_server_was_restarted(start, files, models, steps):
    """Given a server that ended while it trained, the next one finishes without new links."""
    steps(100_000)
    first = start(models_dir=models)
    train(first, {"examples": examples(files)}, "training")
    first.app.state.trainer.close()
    files.requests.clear()
    steps(2)

    now = train(start(models_dir=models), {"examples": examples(files)})

    assert now["state"] == "done", now["problem"]
    assert files.requests == []


def test_a_training_without_pictures_says_why(start, files, models):
    """Given pictures behind links that no longer work, the problem names the reason."""
    body = {"examples": examples(files)}
    for file in files.folder.glob("*.png"):
        file.unlink()
    now = train(start(models_dir=models), body)
    assert now["state"] == "failed"
    assert "No picture could be read" in now["problem"] and "404" in now["problem"]
    assert [p.name for p in (models / "trained/m1").iterdir()] == ["status.json"]


def test_pictures_for_checking_are_needed(start, files, models):
    """Given only pictures to learn from, the answer says what is missing."""
    body = {"id": "m1", "name": "Pets", "classes": CLASSES, "examples": examples(files)[:3]}
    response = start(models_dir=models).post("/train", json=body)
    assert response.status_code == 422
    assert "checking" in response.json()["detail"]


def little_to_learn():
    """A small model, and a black picture to learn from and to check with."""
    model = Detr(tiny.learner(transformers.RfDetrForObjectDetection))
    none = np.zeros(0, np.int64)
    known = Known(np.array([1]), np.array([[0.2, 0.2, 0.6, 0.6]]), np.zeros((0, 4)), none, none)
    with tempfile.NamedTemporaryFile() as file:
        pictures = Pictures(Path(file.name), 2, 80)
    return model, trainer.Data(pictures, [known, known], [0], [1]), torch.device("cpu")


@pytest.mark.parametrize("kind", ["RfDetrForObjectDetection", "RfDetrForInstanceSegmentation"])
def test_a_model_is_checked_as_openannotate_checks_it(kind, monkeypatch, tmp_path):
    """Given a picture for checking, the answers that count while the model learns are those that
    it gives later, when it is asked about the original."""
    torch.manual_seed(1)
    model = Detr(tiny.learner(getattr(transformers, kind))).eval()
    torch.nn.init.zeros_(model._boxes.class_embed.bias)  # so that it is sure of something
    model.model.save_pretrained(tmp_path / "model")
    large = np.random.default_rng(1).integers(0, 255, (90, 130, 3), np.uint8)
    picture = Image.fromarray(large).resize((900, 700))
    pictures = Pictures(tmp_path / "pixels", 1, round(model.size * 1.25))
    pictures.put(0, picture, model.size)
    none, corner = np.zeros(0, np.int64), [np.array([[0, 0], [1, 0], [0, 1]])]
    known = Known(none, np.zeros((0, 4)), np.array([[0, 0, 1, 1]]), np.array([0]), none)
    known.ignored_rings = [corner]
    counted = []
    monkeypatch.setattr(trainer, "rate", lambda pairs, _: counted.extend(pairs))

    trainer.evaluate(model, trainer.Data(pictures, [known], [], [0]), torch.device("cpu"))

    [(truth, said)] = counted
    runtime = Runtime(Settings(device="cpu"))
    ask = TrainedDetector(runtime, tmp_path / "model", torch.device("cpu"))
    answers = ask(picture, 0.05, (model.size, model.size))
    assert len(answers) == len(said.sureness) > 0
    assert said.sureness == pytest.approx([one.confidence for one, _ in answers], abs=1e-3)
    if model.has_masks:
        assert (said.masks == [shapes.clean(mask) for _, mask in answers]).mean() > 0.999
        assert truth.ignored_masks.mean() == pytest.approx(0.5, abs=0.03)


def test_a_trained_model_marks_an_object_once():
    """Given a tank with three boxes, one of them as another class, only the surest one counts.
    An airplane whose wing covers half of its neighbor is another airplane."""
    tank, again, airplane, neighbor = (
        [0.1, 0.1, 0.4, 0.4],
        [0.11, 0.1, 0.4, 0.4],
        [0.5, 0.5, 0.8, 0.8],
        [0.59, 0.5, 0.89, 0.8],
    )
    boxes = torch.tensor([[tank, airplane, again, again, neighbor]])
    sureness = torch.tensor([[0.9, 0.8, 0.7, 0.6, 0.5]])
    masks = sureness[..., None, None].expand(-1, -1, 4, 4)
    [said] = Answers(boxes, torch.tensor([[1, 0, 1, 0, 0]]), sureness, masks).said()
    assert said.classes.tolist() == [1, 0, 0]
    assert said.sureness == pytest.approx([0.9, 0.8, 0.5])
    assert said.masks[:, 0, 0] == pytest.approx(said.sureness)


def test_outlines_are_compared_and_not_the_boxes_around_them():
    """Given a triangle, and an answer that fills the box around it, half of it is right."""
    box, class_ = np.array([[0, 0, 1, 1]]), np.array([0])
    corner = np.tri(40, dtype=bool)[None]
    truth = Truth(box, class_, masks=corner, ignored_masks=corner[:0])
    for mask, ap in ((corner, 1), (np.ones_like(corner), 0.1)):
        score = rate([(truth, Said(box, class_, np.array([0.9]), mask))], 1)
        assert score.ap == pytest.approx(ap)


def test_the_readme_rounds_as_the_page_does():
    """Given 5 of 8, 996 of 1,000 and 1 of 1,000: 63%, not yet all of them, and not none."""
    shares = [trained._share(s) for s in (0.625, 0.996, 0.001, 1, 0)]
    assert shares == ["63%", "99%", "1%", "100%", "0%"]


def test_too_little_memory_makes_the_batches_smaller(monkeypatch):
    """Given a device that holds two pictures at a time, a batch of eight is learned in four."""
    seen = []

    def learn(model, pictures, targets, parts, device):
        seen.append(parts)
        if len(pictures) / parts > 2:
            raise RuntimeError("MPS backend out of memory")

    monkeypatch.setattr(trainer, "_learn", learn)
    trainer.fit(*little_to_learn(), lambda *_: None, lambda: False, steps=2)
    assert seen == [1, 2, 4, 4]


def test_masks_can_be_read_back():
    """Given bitmaps, writing them as masks and reading those gives the same pixels."""
    dice = np.random.default_rng(1)
    for share in (0, 0.02, 0.5, 1):
        bitmap = dice.random((37, 23)) < share
        assert (shapes.from_mask(shapes.to_mask(bitmap)) == bitmap).all()
