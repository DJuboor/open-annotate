"""The examples that people copy or run."""

import importlib
import sys
from pathlib import Path

import cv2
import numpy as np
import pytest
import tiny
from fastapi.testclient import TestClient
from test_app import ask, make_video, named

EXAMPLES = Path(__file__).parents[1] / "examples"


def test_the_custom_model_finds_qr_codes(files, monkeypatch, contract):
    """Given a picture with a QR code, the example returns its box under the id of the class."""
    code = cv2.QRCodeEncoder.create().encode("hello")
    code = cv2.resize(code, None, fx=6, fy=6, interpolation=cv2.INTER_NEAREST)
    picture = np.full((400, 500), 255, np.uint8)
    picture[100 : 100 + len(code), 200 : 200 + len(code)] = code
    cv2.imwrite(str(files.folder / "a.png"), picture)

    monkeypatch.setenv("OA_ML_ALLOWED_HOSTS", "127.0.0.1")
    monkeypatch.syspath_prepend(EXAMPLES)
    client = TestClient(importlib.import_module("custom_model").app)
    sys.modules.pop("custom_model")

    [able] = client.get("/capabilities").json()["capabilities"]
    assert (able["task"], able["kinds"]) == ("detect", ["bbox"])
    item = {"id": "1", "modality": "image", "media_type": "image/png", "url": files.url("a.png")}
    classes = [{"id": "code", "name": "QR code"}, {"id": "cat", "name": "Cat"}]
    body = {"task": "detect", "item": item, "classes": classes}
    [label] = client.post("/predict", json=body).json()["labels"]
    assert label["class_id"] == "code"
    box = contract.parse_payload(contract.Kind.BBOX, label["data"])
    assert abs(box.x - 200) < 20 and abs(box.y - 100) < 20 and abs(box.w - len(code)) < 40


def test_the_custom_model_is_short():
    """Given the promise in the README, the example stays under 50 lines."""
    assert len((EXAMPLES / "custom_model.py").read_text().splitlines()) < 50


@pytest.fixture
def sam3(tmp_path_factory, monkeypatch):
    """The server for SAM 3 with a small random model in the place of the real one."""
    folder = tmp_path_factory.mktemp("sam3")
    tiny.sam3(folder)
    monkeypatch.setenv("SAM3", str(folder))
    monkeypatch.setenv("OA_ML_ALLOWED_HOSTS", "127.0.0.1")
    monkeypatch.setenv("OA_ML_DEVICE", "cpu")
    monkeypatch.syspath_prepend(EXAMPLES)
    yield TestClient(importlib.import_module("sam3").app)
    sys.modules.pop("sam3")


@pytest.mark.parametrize("kind", ["mask", "polygon", "bbox"])
def test_sam3_finds_by_name_and_by_example(sam3, files, contract, geometry, kind):
    """Given a name, or a turned box as example, the answers are labels in pixels."""
    pixels = np.random.default_rng(1).integers(0, 255, (120, 160, 3), np.uint8)
    cv2.imwrite(str(files.folder / "a.png"), pixels)
    item = {"id": "1", "modality": "image", "media_type": "image/png", "url": files.url("a.png")}
    [detect, _] = sam3.get("/capabilities").json()["capabilities"]
    assert detect["by_example"]
    example = {"x": 20, "y": 20, "w": 60, "h": 50, "r": 10}
    for prompt in ({}, {"examples": [example]}):
        asked = {"prompt": prompt, "classes": named(kind), "min_confidence": 0}
        labels = ask(sam3, "detect", item, **asked)["labels"]
        assert labels
        for label in labels:
            assert (label["class_id"], label["kind"]) == ("thing", kind)
            contract.parse_payload(contract.Kind(kind), label["data"])
            x0, y0, x1, y1 = geometry.bounds_of(kind, label["data"])
            assert x0 < x1 <= 170 and y0 < y1 <= 130


def test_sam3_follows_an_object(sam3, files, contract):
    """Given a box in frame 15, the track ends where it was asked to end."""
    make_video(files.folder / "a.mp4")
    item = {"id": "2", "modality": "video", "media_type": "video/mp4", "url": files.url("a.mp4")}
    prompt = {"box": [20, 20, 60, 50], "frame": 15, "track_to": 20}
    [label] = ask(sam3, "track", item, prompt=prompt, classes=named("mask"))["labels"]
    track = contract.parse_payload(contract.Kind.MASK, label["data"])
    assert track.keyframes[0].frame >= 15 and track.end_frame == 20
