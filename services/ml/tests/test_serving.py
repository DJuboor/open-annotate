"""The web part: the key, errors as text, and people who hang up."""

import threading
import time

import httpx
import pytest
import uvicorn
from fastapi import HTTPException
from fastapi.testclient import TestClient

from openannotate_ml.protocol import Capability, PredictResponse
from openannotate_ml.serving import create_app, stop_if_nobody_waits

ITEM = {"id": "1", "modality": "image", "media_type": "image/png", "url": "http://x/1.png"}
ASK = {"task": "detect", "item": ITEM}


def able():
    return [Capability(task="detect", modalities=["image"], kinds=["bbox"], model="m")]


def client_of(predict, **options):
    return TestClient(create_app(able, predict, **options))


def test_a_key_protects_everything_but_the_health_check():
    """Given a key, requests without it or with a wrong one are refused."""
    client = client_of(lambda request: PredictResponse(), key="secret")
    for headers in ({}, {"Authorization": "Bearer wrong"}, {"Authorization": "secret"}):
        assert client.get("/capabilities", headers=headers).status_code == 401
        assert client.post("/predict", json=ASK, headers=headers).status_code == 401
    right = {"Authorization": "Bearer secret"}
    assert client.get("/capabilities", headers=right).status_code == 200
    assert client.post("/predict", json=ASK, headers=right).status_code == 200
    assert client.get("/healthz").json() == {"status": "ok"}


@pytest.mark.parametrize(
    ("change", "status", "detail"),
    [
        ({"task": "ocr"}, 422, "This server has no model for ocr."),
        (
            {"item": {**ITEM, "modality": "audio"}},
            422,
            "detect works on image, and this item is audio.",
        ),
        ({"min_confidence": 7}, 422, "min_confidence: Input should be less than or equal to 1"),
    ],
)
def test_wrong_requests_are_explained_in_words(change, status, detail):
    """Given a request the server cannot answer, detail is a sentence, as the protocol says."""
    response = client_of(lambda request: PredictResponse()).post("/predict", json=ASK | change)
    assert (response.status_code, response.json()) == (status, {"detail": detail})


def test_failures_of_the_model_are_text_too():
    """Given a model that breaks and one that refuses, the client reads why."""

    def breaks(request):
        raise ValueError("wrong shape")

    def refuses(request):
        raise HTTPException(503, "busy")

    broken = client_of(breaks).post("/predict", json=ASK)
    assert broken.status_code == 500
    assert broken.json() == {"detail": "The model failed: ValueError: wrong shape"}
    refused = client_of(refuses).post("/predict", json=ASK)
    assert (refused.status_code, refused.json()) == (503, {"detail": "busy"})


def test_work_stops_when_the_client_hangs_up():
    """Given a long answer nobody waits for any more, the model stops working on it."""
    stopped = threading.Event()

    def long(request):
        try:
            for _ in range(200):
                stop_if_nobody_waits()
                time.sleep(0.05)
        except BaseException:
            stopped.set()
            raise
        return PredictResponse()

    server = uvicorn.Server(uvicorn.Config(create_app(able, long), port=0, log_level="error"))
    thread = threading.Thread(target=server.run)
    thread.start()
    while not server.started:
        time.sleep(0.01)
    port = server.servers[0].sockets[0].getsockname()[1]
    with pytest.raises(httpx.ReadTimeout):
        httpx.post(f"http://127.0.0.1:{port}/predict", json=ASK, timeout=0.3)
    assert stopped.wait(3)
    server.should_exit = True
    thread.join()
