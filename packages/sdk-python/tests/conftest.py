"""Tests run against a real server from services/api, which this starts with a database of its own.

Set OPENANNOTATE_TEST_PYTHON to the Python of an environment that has the server, to skip uv.
"""

import os
import secrets
import socket
import subprocess
import time
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

import openannotate as oa

API = Path(__file__).parents[3] / "services" / "api"
PASSWORD = "password-for-tests"


@pytest.fixture(scope="session")
def server(tmp_path_factory):
    """Start a server and return its address."""
    folder = tmp_path_factory.mktemp("server")
    with socket.socket() as free:
        free.bind(("127.0.0.1", 0))
        port = free.getsockname()[1]
    url = f"http://127.0.0.1:{port}"
    python = os.environ.get("OPENANNOTATE_TEST_PYTHON")
    command = [python] if python else ["uv", "run", "--project", str(API), "python"]
    settings = {
        "OA_DATA_DIR": str(folder / "data"),
        "OA_PUBLIC_URL": url,
        "OA_FETCH_MODELS": "false",
        "OA_ADMIN_EMAIL": "ada@example.com",
        "OA_ADMIN_PASSWORD": PASSWORD,
        "PYTHONPATH": str(API),
    }
    inherited = {k: v for k, v in os.environ.items() if k not in ("DATABASE_URL", "VIRTUAL_ENV")}
    with (folder / "log").open("w") as log:
        process = subprocess.Popen(
            [*command, "-m", "openannotate_server.cli", "up", "--port", str(port)],
            cwd=API,
            env=inherited | settings,
            stdout=log,
            stderr=log,
        )
    try:
        for _ in range(600):
            try:
                if httpx.get(f"{url}/api/v1/auth/status").is_success:
                    break
            except httpx.TransportError:
                pass
            if process.poll() is not None:
                break
            time.sleep(0.1)
        else:
            process.kill()
        if process.poll() is not None:
            pytest.exit(f"The server did not start:\n{(folder / 'log').read_text()[-4000:]}", 1)
        yield url
    finally:
        process.terminate()
        process.wait(20)


def _sign_in(url, email):
    browser = httpx.Client(base_url=f"{url}/api/v1", headers={"Origin": url})
    browser.post("/auth/login", json={"email": email, "password": PASSWORD}).raise_for_status()
    return browser


def _key_of(browser):
    """Return a key that acts as whoever is signed in."""
    [org] = browser.get("/me").json()["organizations"]
    made = browser.post(f"/orgs/{org['id']}/api-keys", json={"name": "tests"})
    return made.raise_for_status().json()["key"]


@pytest.fixture(scope="session")
def people(server):
    """Return the keys of Ada, who owns the organization, and of Lena, who labels."""
    ada = _sign_in(server, "ada@example.com")
    [org] = ada.get("/me").json()["organizations"]
    ada.patch(f"/orgs/{org['id']}", json={"name": "Acme"}).raise_for_status()
    body = {"emails": ["lena@example.com"], "role": "annotator"}
    invited = ada.post(f"/orgs/{org['id']}/invitations", json=body).raise_for_status().json()
    token = invited[0]["link"].rpartition("/")[2]
    new = {"name": "Lena", "password": PASSWORD}
    guest = httpx.Client(base_url=f"{server}/api/v1", headers={"Origin": server})
    guest.post(f"/invitations/{token}/accept", json=new).raise_for_status()
    return SimpleNamespace(ada=_key_of(ada), lena=_key_of(_sign_in(server, "lena@example.com")))


@pytest.fixture
def client(server, people, tmp_path, monkeypatch):
    """Return a client that finds the server in the environment, as those of users do."""
    monkeypatch.setenv("OPENANNOTATE_URL", server)
    monkeypatch.setenv("OPENANNOTATE_API_KEY", people.ada)
    monkeypatch.setenv("OPENANNOTATE_CONFIG", str(tmp_path / "login.json"))
    with oa.Client() as made:
        yield made
        for project in made.projects:
            project.delete(confirm=project.name)
        for dataset in made.datasets:
            dataset.delete(confirm=dataset.name)


@pytest.fixture
def lena(server, people):
    """Return a function that labels one task of a project as Lena."""
    with oa.Client(server, people.lena) as hers:

        def label(project, *labels, key=None):
            if key:
                [task] = [t for t in project.tasks() if t.key == key]
                project.edit_tasks("assign", [task], people=["lena@example.com"])
                space = hers.request("POST", f"/tasks/{task.id}/claim", {})
            else:
                space = hers.request("POST", f"/projects/{project.id}/next", {})
            upserts = [x.model_dump(include={"id", "class_id", "kind", "data"}) for x in labels]
            body = {"base_version": space["work"]["version"], "upserts": upserts}
            body["deletes"] = [x["id"] for x in space["annotations"]]  # what a model suggested
            done = hers.request("POST", f"/tasks/{space['task']['id']}/submit", body)
            assert done["problems"] == []
            return space["task"]["id"]

        yield label


@pytest.fixture
def name():
    """Return a name that is not taken."""
    return f"Try {secrets.token_hex(4)}"
