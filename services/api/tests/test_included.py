"""Models that the settings name: connected in every organization, and asked until they answer."""

import json
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import select

from openannotate_server import included, net
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.models import ModelConnection
from tests.servers import serve
from tests.test_assist import DETECTOR
from tests.world import World


@pytest.fixture
def settings(monkeypatch):
    """Name models in the settings, as `just up --models` does."""

    def name(**variables):
        for variable, value in variables.items():
            monkeypatch.setenv(variable, value)
        reload()

    yield name
    monkeypatch.undo()
    reload()


async def _models(owner, world):
    found = await owner.get(f"/orgs/{world.org.id}/models")
    return [m for m in found if m["kind"] != "built-in"]


async def _let_pass(minutes, **which):
    """Pretend that connections were checked so long ago."""
    checked = {"checked_at": (datetime.now(UTC) - timedelta(minutes=minutes)).isoformat()}
    async with session() as db:
        for model in await db.scalars(select(ModelConnection).filter_by(**which)):
            model.config = model.config | checked
        await db.commit()


class Server:
    """A model server with a key that still downloads its models, until it has them."""

    def __init__(self):
        self.downloading = {"done_mb": 2100, "total_mb": 3612, "problem": None}
        self.keys = set()
        self.is_up = True

    async def __call__(self, call):
        if not self.is_up:
            return 503, {"detail": "Later"}
        if call.path == "/healthz":
            card = {"name": "NVIDIA GeForce RTX 4090", "memory_gb": 24}
            return 200, {"device": "cuda", "card": card, "downloading": self.downloading}
        self.keys.add(call.headers.get("authorization"))
        return 200, DETECTOR


async def test_every_organization_gets_the_model_server(world: World, app, settings):
    """Given a model server in the settings, people see it, how far it is, and then what it does."""
    owner = await world.person("owner")
    server = Server()
    async with serve(server) as url:
        settings(OA_MODEL_SERVER=url, OA_MODEL_SERVER_KEY="secret")
        await included.connect_included()
        [model] = await _models(owner, world)
        assert model["name"] == "Model server" and model["included"] and model["has_api_key"]
        assert model["card"] == {"name": "NVIDIA GeForce RTX 4090", "memory_gb": 24}
        assert model["downloading"]["done_mb"] == 2100 and model["capabilities"] == []
        assert model["problem"] == "It is downloading its models, 2.1 of 3.6 GB"

        server.downloading = None
        await included.connect_included()
        [model] = await _models(owner, world)
        assert (model["downloading"], model["problem"]) == (None, None)
        assert [c["task"] for c in model["capabilities"]] == ["detect", "segment"]
        assert server.keys == {"Bearer secret"}

        async with World(app) as later:
            await included.connect_included()
            assert len(await _models(await later.person("owner"), later)) == 1
    log = await owner.get(f"/orgs/{world.org.id}/audit")
    [event] = [e for e in log["items"] if e["action"] == "model.created"]
    assert event["actor"] == "The settings of the server"


async def test_a_failure_heals_by_itself(world: World, settings):
    """Given a server that is away, it is asked again after a minute, and when it works, hourly."""
    owner = await world.person("owner")
    server = Server()
    server.downloading, server.is_up = None, False
    async with serve(server) as url:
        settings(OA_MODEL_SERVER=url)
        await included.connect_included()
        [model] = await _models(owner, world)
        assert "not available right now" in model["problem"]

        server.is_up = True
        await included.connect_included()
        assert (await _models(owner, world))[0]["problem"]
        await _let_pass(2, org_id=world.org.id)
        await included.connect_included()
        assert (await _models(owner, world))[0]["problem"] is None

        server.is_up = False
        await included.connect_included()
        assert (await _models(owner, world))[0]["problem"] is None
        await _let_pass(61, org_id=world.org.id)
        await included.connect_included()
        [model] = await _models(owner, world)
        assert model["problem"] and model["capabilities"]


async def test_what_an_administrator_changed_stays(world: World, settings):
    """Given a model that was disconnected or given another address, the settings leave it alone."""
    owner = await world.person("owner")
    server = Server()
    server.downloading = None
    async with serve(server) as url:
        settings(OA_MODEL_SERVER=url)
        await included.connect_included()
        [model] = await _models(owner, world)
        body = {"name": "Ours", "kind": "http", "url": "http://127.0.0.1:9/"}
        await owner.put(f"/models/{model['id']}", body)
        await included.connect_included()
        [model] = await _models(owner, world)
        assert (model["name"], model["url"], model["included"]) == ("Ours", body["url"], False)

        await owner.delete(f"/models/{model['id']}", expect=204)
        await included.connect_included()
        assert await _models(owner, world) == []


async def test_a_server_that_moved_is_found_again(world: World, settings):
    """Given another address and key in the settings after a restart, the connection follows."""
    owner = await world.person("owner")
    server = Server()
    server.downloading = None
    settings(OA_MODEL_SERVER="http://127.0.0.1:9")
    await included.connect_included()
    async with serve(server) as url:
        settings(OA_MODEL_SERVER=url, OA_MODEL_SERVER_KEY="new")
        await _let_pass(2, org_id=world.org.id)
        await included.connect_included()
        [model] = await _models(owner, world)
        assert model["url"].rstrip("/") == url and model["problem"] is None
        assert server.keys == {"Bearer new"}


async def test_one_that_a_person_connected_is_not_connected_twice(world: World, settings):
    """Given a server that somebody connected before the settings named it, it only gets the key."""
    owner = await world.person("owner")
    server = Server()
    async with serve(server) as url:
        body = {"name": "Mine", "kind": "http", "url": url}
        mine = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
        said = await owner.post(f"/models/{mine['id']}/check")
        assert said["error"] == "It is downloading its models, 2.1 of 3.6 GB"
        settings(OA_MODEL_SERVER=url, OA_MODEL_SERVER_KEY="made-by-the-chart")
        server.downloading = None
        await included.connect_included()
        [model] = await _models(owner, world)
    assert (model["name"], model["included"]) == ("Mine", False)
    assert model["capabilities"] and model["downloading"] is None
    assert "Bearer made-by-the-chart" in server.keys


async def test_a_language_model_is_found_by_its_address(world: World, settings):
    """Given the address of a server with one model, it is asked for that one."""
    owner = await world.person("owner")
    asked = set()

    async def answer(call):
        if call.path == "/v1/models":
            return 200, {"data": [{"id": "Qwen/Qwen3.5-4B"}]}
        asked.add(call.json["model"])
        has_picture = "image_url" in json.dumps(call.json)
        said = {"left": "green", "right": "yellow"} if has_picture else {"legs": 4}
        return 200, {"choices": [{"message": {"content": json.dumps(said)}}]}

    async with serve(answer) as url:
        settings(OA_LANGUAGE_MODEL=f"{url}/v1")
        await included.connect_included()
    [model] = await _models(owner, world)
    assert (model["name"], model["model"]) == ("Language model", "Qwen/Qwen3.5-4B")
    assert asked == {"Qwen/Qwen3.5-4B"}
    assert any(c["modalities"] == ["image"] for c in model["capabilities"])


async def test_its_address_may_be_private_when_others_may_not(settings):
    """Given an installation that refuses private addresses, the one in its settings still works."""
    settings(OA_ALLOW_PRIVATE_URLS="false", OA_MODEL_SERVER="http://127.0.0.1:8090")
    await net.check_url("http://127.0.0.1:8090/capabilities")
    with pytest.raises(net.Blocked):
        await net.check_url("http://127.0.0.1:8091/capabilities")
