"""What the tests share: a server for files, small models with random weights, and an API client.

No test needs the internet or a real model. Real models are measured by tests/real.py, by hand.
"""

import socket
import threading
from collections.abc import Callable
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import ModuleType

import pytest
import tiny
from fastapi.testclient import TestClient
from openannotate_server import geometry as api_geometry
from openannotate_server import labels as api_labels

from openannotate_ml.app import build
from openannotate_ml.settings import Settings


@pytest.fixture(autouse=True)
def no_internet(monkeypatch):
    """Fail when anything looks up a host other than this machine."""
    look_up = socket.getaddrinfo

    def local_only(host, *args, **kwargs):
        assert host in ("127.0.0.1", "localhost", "testserver"), f"a test looked up {host}"
        return look_up(host, *args, **kwargs)

    monkeypatch.setattr(socket, "getaddrinfo", local_only)


@pytest.fixture(scope="session")
def contract() -> ModuleType:
    """labels.py of the API: what a label must look like."""
    return api_labels


@pytest.fixture(scope="session")
def geometry() -> ModuleType:
    """geometry.py of the API: how the product reads masks, polygons and tracks."""
    return api_geometry


class FileServer:
    """Serves a folder on this machine and remembers what was asked for."""

    def __init__(self, folder: Path) -> None:
        self.folder = folder
        self.requests: list[str] = []
        self.redirects: dict[str, str] = {}
        outer = self

        class Handler(SimpleHTTPRequestHandler):
            def do_GET(self):
                outer.requests.append(self.path)
                if to := outer.redirects.get(self.path):
                    self.send_response(302)
                    self.send_header("Location", to)
                    self.end_headers()
                else:
                    super().do_GET()

            def log_message(self, *args):
                pass

        class Server(ThreadingHTTPServer):
            request_queue_size = 100  # tests connect many times at once

        self._server = Server(("127.0.0.1", 0), partial(Handler, directory=folder))
        threading.Thread(target=self._server.serve_forever, daemon=True).start()

    def url(self, name: str) -> str:
        return f"http://127.0.0.1:{self._server.server_port}/{name}"

    def stop(self) -> None:
        self._server.shutdown()
        self._server.server_close()


@pytest.fixture
def files(tmp_path):
    server = FileServer(tmp_path)
    yield server
    server.stop()


@pytest.fixture(scope="session")
def tiny_models(tmp_path_factory) -> Path:
    """A models folder with a small random model in the place of each real one."""
    folder = tmp_path_factory.mktemp("models")
    tiny.save_all(folder)
    return folder


@pytest.fixture
def start(tiny_models) -> Callable[..., TestClient]:
    """Start the model server with some settings, on the CPU with the small models."""

    def _start(**settings) -> TestClient:
        defaults = {"device": "cpu", "offline": True, "models_dir": tiny_models}
        return TestClient(
            build(Settings(**{**defaults, "allowed_hosts": ["127.0.0.1"], **settings}))
        )

    return _start
