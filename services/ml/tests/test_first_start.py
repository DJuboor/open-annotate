"""What a server says while it gets ready: GET /healthz at the first start, and without its card."""

import threading
import time

import pytest
import torch

from openannotate_ml.registry import Model, all_models

ONLY_CLICKS = {role: "off" for role in ("detect", "embed", "transcribe", "ocr")} | {
    "train": "off",
    "train_outlines": "off",
}


def test_it_says_how_much_it_has_downloaded(start, tmp_path, monkeypatch):
    """Given no files, it downloads at the start, counts what is there, and says when it is done."""
    half, rest = threading.Event(), threading.Event()
    sam = all_models()["sam2.1-hiera-tiny"]

    def download(model: Model, settings):
        folder = model.folder(settings)
        (folder / ".cache").mkdir(parents=True)
        with (folder / ".cache" / "model.incomplete").open("wb") as file:
            file.truncate(70 * 1000**2)
        half.set()
        assert rest.wait(10)
        for name in model.files:
            (folder / name).write_text("{}")

    monkeypatch.setattr(Model, "download", download)
    client = start(offline=False, models_dir=tmp_path, models=ONLY_CLICKS)
    assert half.wait(10)
    said = client.get("/healthz").json()
    assert (said["status"], said["device"], said["card"]) == ("ok", "cpu", None)
    assert said["downloading"] == {"done_mb": 70, "total_mb": sam.size_mb, "problem": None}

    rest.set()
    deadline = time.monotonic() + 10
    while client.get("/healthz").json()["downloading"] and time.monotonic() < deadline:
        time.sleep(0.01)
    assert client.get("/healthz").json()["downloading"] is None


def test_it_says_when_a_download_fails(start, tmp_path, monkeypatch):
    """Given no internet, what is missing and where it comes from can be read."""
    tried = threading.Event()

    def download(model: Model, settings):
        tried.set()
        raise OSError("no route to host")

    monkeypatch.setattr(Model, "download", download)
    client = start(offline=False, models_dir=tmp_path, models=ONLY_CLICKS)
    assert tried.wait(10)
    deadline = time.monotonic() + 10
    while not (said := client.get("/healthz").json()["downloading"])["problem"]:
        assert time.monotonic() < deadline
    assert said["problem"] == (
        "sam2.1-hiera-tiny could not be downloaded from facebook/sam2.1-hiera-tiny"
    )


@pytest.mark.skipif(torch.cuda.is_available(), reason="there is a card here")
def test_it_does_not_start_without_the_card_it_was_promised(start):
    """Given the setting for an NVIDIA card and none, it ends with what to do about it."""
    with pytest.raises(SystemExit, match="driver 580 or later"):
        start(device="cuda")
