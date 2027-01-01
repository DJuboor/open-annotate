"""models.yaml, choosing models, downloading them, and the copy of the protocol."""

import hashlib
import subprocess
import sys
import threading
from dataclasses import replace
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import pytest

from openannotate_ml import protocol
from openannotate_ml.registry import Model, all_models, models_in_use
from openannotate_ml.settings import Settings

API = Path(__file__).parents[2] / "api" / "openannotate_server"


def test_the_protocol_is_the_same_as_in_the_api():
    """Given the two copies of protocol.py, they are equal. Copy the API's when this fails."""
    assert Path(protocol.__file__).read_text() == (API / "protocol.py").read_text()


def test_every_model_may_be_used_by_everybody():
    """Given models.yaml, all licenses are permissive and all files exact.

    Each role has a default, except for reading pages, which takes half a minute for each without
    a graphics card, for sentences about pictures, which takes longer, and for the two that find
    sounds, which few need.
    """
    models = all_models().values()
    assert {m.license for m in models} <= {"Apache-2.0", "MIT"}
    for model in models:
        exact = len(model.sha256) == len(model.files) if model.sha256 else len(model.revision) == 40
        assert exact or model.bundled
    with_default = {m.role for m in models} - {"read", "phrases", "hear", "animals"}
    assert sorted(m.role for m in models if m.default) == sorted(with_default)


def test_settings_choose_models():
    """Given settings, a role uses another model or none, and a wrong name lists the right ones."""
    env = {"OA_ML_SEGMENT": "sam2.1-hiera-large", "OA_ML_DETECT": "off", "OA_ML_OCR": ""}
    in_use = models_in_use(Settings.from_env(env))
    assert in_use["segment"].name == "sam2.1-hiera-large"
    assert "detect" not in in_use and "ocr" in in_use
    with pytest.raises(ValueError, match=r"OA_ML_SEGMENT is 'sam'\. It can be sam2\.1-hiera-tiny"):
        models_in_use(Settings.from_env({"OA_ML_SEGMENT": "sam"}))


@pytest.fixture
def hub():
    """A stand-in for huggingface.co, which has every file of every model."""
    asked: list[str] = []

    class Handler(BaseHTTPRequestHandler):
        def do_HEAD(self):
            asked.append(self.path)
            body = self.path.encode()
            self.send_response(200)
            self.send_header("ETag", f'"{hashlib.sha1(body).hexdigest()}"')
            self.send_header("X-Repo-Commit", self.path.split("/")[4])
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            return body

        def do_GET(self):
            self.wfile.write(self.do_HEAD())

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    server.asked = asked
    yield server
    server.shutdown()
    server.server_close()


def run(*arguments, **env):
    program = Path(sys.executable).with_name("openannotate-ml")
    return subprocess.run([program, *arguments], env=env, capture_output=True, text=True)


def test_download_fetches_what_is_configured_once(hub, tmp_path):
    """Given a choice of models, `download` fetches their pinned files, and nothing again later."""
    env = {
        "HF_ENDPOINT": f"http://127.0.0.1:{hub.server_port}",
        "OA_ML_MODELS_DIR": str(tmp_path),
        "OA_ML_DETECT": "off",
        "OA_ML_TRANSCRIBE": "off",
        "OA_ML_NAMES": "off",
        "HOME": str(tmp_path),
    }
    done = run("download", **env)
    assert done.returncode == 0, done.stderr
    model = all_models()["sam2.1-hiera-tiny"]
    assert model.is_installed(Settings(models_dir=tmp_path))
    pinned = f"/facebook/sam2.1-hiera-tiny/resolve/{model.revision}/model.safetensors"
    assert pinned in hub.asked
    assert not [path for path in hub.asked if "grounding" in path or "whisper" in path]

    hub.asked.clear()
    assert run("download", **env).returncode == 0
    assert hub.asked == []


def test_files_from_an_address_are_checked(hub, tmp_path):
    """Given a file at an address, it is kept when it has the checksum, and otherwise refused."""
    address = f"http://127.0.0.1:{hub.server_port}"
    right = hashlib.sha256(b"/a/b/c/d/a%2Bb.csv").hexdigest()
    about = Model("a", "animals", "MIT", f"{address}/a/b/c/d", "1", 1, ("a+b.csv",), (right,))
    settings = Settings(models_dir=tmp_path)
    assert (about.download(settings) / "a+b.csv").read_bytes() == b"/a/b/c/d/a%2Bb.csv"

    other = replace(about, name="b", sha256=("0" * 64,))
    with pytest.raises(ValueError, match="is not the file"):
        other.download(settings)
    assert not other.is_installed(settings)


def test_download_is_refused_offline(tmp_path):
    """Given the offline setting, `download` says so instead of trying."""
    done = run("download", OA_ML_OFFLINE="1", OA_ML_MODELS_DIR=str(tmp_path), HOME=str(tmp_path))
    assert done.returncode == 1 and "OA_ML_OFFLINE is on" in done.stderr


def test_the_list_shows_licenses(tmp_path):
    """Given `models`, every model is listed with its license, and those in use are marked."""
    lines = run("models", HOME=str(tmp_path)).stdout.splitlines()
    assert len(lines) == len(all_models())
    [tiny] = [line for line in lines if "sam2.1-hiera-tiny " in line]
    assert "Apache-2.0" in tiny and tiny.endswith("in use")
