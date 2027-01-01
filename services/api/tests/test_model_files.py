"""Models that come with an installation: downloading, checking and serving their files."""

import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import pytest

from openannotate_server import cli, model_files
from openannotate_server.config import data_dir, reload
from tests.world import World

WEIGHTS = b"weights" * 1000


@pytest.fixture
def hub(tmp_path, monkeypatch):
    """A model hub with a small model for browsers and one for the server, and nothing installed."""
    pinned = {
        "id": "tiny",
        "license": "Apache-2.0",
        "repository": "org/tiny",
        "revision": "abc123",
        "config": {"image_size": 1024},
        "files": {
            "encoder.onnx": {
                "sha256": hashlib.sha256(WEIGHTS).hexdigest(),
                "size": len(WEIGHTS),
                "source": "onnx/encoder.onnx",
            }
        },
    }
    ours = {**pinned, "id": "ours", "runs_on": "server"}
    files, asked = {"/org/tiny/resolve/abc123/onnx/encoder.onnx": WEIGHTS}, []

    class Hub(BaseHTTPRequestHandler):
        def do_GET(self):
            asked.append(self.path)
            content = files.get(self.path)
            self.send_response(200 if content else 404)
            self.end_headers()
            self.wfile.write(content or b"")

        def log_message(self, *_):
            pass

    server = HTTPServer(("127.0.0.1", 0), Hub)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    lock = tmp_path / "pinned.json"
    lock.write_text(json.dumps([pinned, ours]))
    monkeypatch.setattr(model_files, "_PINNED", lock)
    monkeypatch.setattr(model_files, "_IN_APP", tmp_path / "app")
    monkeypatch.setenv("HF_ENDPOINT", f"http://127.0.0.1:{server.server_port}")
    monkeypatch.setenv("OA_DATA_DIR", str(tmp_path / "data"))
    monkeypatch.setenv("NO_PROXY", "127.0.0.1")
    reload()
    yield files, asked
    server.shutdown()
    server.server_close()
    monkeypatch.undo()
    reload()


async def test_a_fetched_model_is_listed_and_served(world: World, hub, monkeypatch):
    """Given the command to fetch models, browsers get their files once and keep them."""
    person = await world.person("annotator")
    assert await person.get("/browser-models") == []
    monkeypatch.setattr("sys.argv", ["openannotate-server", "fetch-models"])
    cli.main()
    [model] = await person.get("/browser-models")
    assert model["id"] == "tiny" and model["config"] == {"image_size": 1024}
    address = model["files"]["encoder.onnx"]
    answer = await person.client.get(address, headers={"Accept-Encoding": "gzip"})
    assert answer.content == WEIGHTS and "immutable" in answer.headers["cache-control"]
    assert answer.headers["content-length"] == str(len(WEIGHTS)), "it is sent as it is"
    assert answer.headers["cross-origin-embedder-policy"] == "credentialless"
    assert answer.headers["cross-origin-opener-policy"] == "same-origin"
    assert (await world.client().get(address)).status_code == 401

    for name in ("manifest.json", "..%2F..%2Fsecret_key", "other.onnx"):
        await person.get(f"/browser-models/tiny/{name}", expect=404)
    assert list(model_files.installed("server")) == ["ours"]
    await person.get("/browser-models/ours/encoder.onnx", expect=404)
    cli.main()
    assert len(hub[1]) == 2, "what is there already is not downloaded again"


async def test_a_changed_or_broken_file_is_never_used(world: World, hub):
    """Given a file that is not the pinned one, or was cut short, the model is not offered."""
    files, _ = hub
    person = await world.person("annotator")
    [path] = files
    files[path] = b"something else"
    with pytest.raises(RuntimeError, match="not the file that was pinned"):
        model_files.fetch(say=lambda _: None)
    assert await person.get("/browser-models") == []
    del files[path]
    with pytest.raises(httpx.HTTPStatusError):
        model_files.fetch(say=lambda _: None)

    files[path] = WEIGHTS
    model_files.fetch(say=lambda _: None)
    (data_dir() / "models/tiny/encoder.onnx").write_bytes(WEIGHTS[:100])
    assert await person.get("/browser-models") == []


def test_a_single_model_can_be_fetched(hub):
    """Given that only one is wanted, as for the public site, the others are left out."""
    model_files.fetch(only=["tiny"], say=lambda _: None)
    assert list(model_files.installed("browser")) == ["tiny"]
    assert not model_files.installed("server")


def test_models_that_came_with_the_app_are_not_downloaded(hub, tmp_path):
    """Given a package with the model for browsers inside, only the rest is missing."""
    _, asked = hub
    assert model_files.missing_bytes() == 2 * len(WEIGHTS)
    model_files.fetch(tmp_path / "app", only=["tiny"], say=lambda _: None)
    assert model_files.missing_bytes() == len(WEIGHTS)
    model_files.fetch(say=lambda _: None)
    assert model_files.missing_bytes() == 0 and len(asked) == 2
    assert not (data_dir() / "models/tiny").exists()


def test_a_model_we_changed_ourselves_comes_from_its_own_address(hub, tmp_path):
    """Given files that were made from a repository, they are taken from where they were put."""
    files, asked = hub
    files["/releases/models-1/encoder.onnx"] = WEIGHTS
    address = os.environ["HF_ENDPOINT"] + "/releases/models-1"
    lock = tmp_path / "pinned.json"
    pinned, _ = json.loads(lock.read_text())
    lock.write_text(json.dumps([{**pinned, "address": address}]))
    model_files.fetch(say=lambda _: None)
    assert list(model_files.installed("browser")) == ["tiny"]
    assert asked == ["/releases/models-1/encoder.onnx"]


def test_the_pinned_models_are_complete():
    """Given the checked-in list, each model names a fixed revision and the files it uses."""
    for entry in json.loads(model_files._PINNED.read_text()):
        manifest = model_files.Manifest.model_validate(entry)
        assert len(manifest.revision) == 40 and manifest.license in ("Apache-2.0", "MIT")
        config = manifest.config
        if config.get("task") == "segment":
            assert {*config["encoder"], *config["decoder"]} == set(manifest.files)
        if config.get("task") == "find":
            assert {config["model"], config["vocabulary"]} == set(manifest.files)
        if config.get("task") == "follow":
            assert {config["template"], config["search"]} == set(manifest.files)
