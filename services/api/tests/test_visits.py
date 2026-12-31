"""Everybody who opens the public demo gets a copy of it, and can do nothing that costs much."""

import os
from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from PIL import Image
from sqlalchemy import func, select, update

from openannotate_server import config, demo, visits
from openannotate_server.accounts import Refused
from openannotate_server.db import session
from openannotate_server.models import Comment, Organization, Session, Submission, Task, User
from openannotate_server.response_order import order_of
from tests.test_access import ROUTES, _address
from tests.world import Visitor, World, box

ANSWERS = {"responses": [{"id": "a", "content": "Yes"}, {"id": "b", "content": "No"}]}


async def _invent(world: World) -> list[dict[str, str]]:
    """Do in a moment what demo.fill takes a minute for."""
    await world.person("owner", "Nora")
    ann = await world.person("annotator", "Ann")
    signs = await world.project(ann, images=1, review_percent=0)
    [item] = (await world.items_of(await world.dataset_of(signs))).values()
    await world.picture(item.id, Image.new("RGB", (4, 4)))
    task_id = (await ann.post(f"/projects/{signs.id}/next", {}))["task"]["id"]
    await ann.post(f"/tasks/{task_id}/submit", {"base_version": 0, "upserts": [box()]})
    talks = await world.project(ann, contents=(ANSWERS,) * 6)
    async with session() as db:
        for task in await db.scalars(select(Task).where(Task.project_id == talks.id)):
            first = order_of(task.id, ANSWERS)[0]
            db.add(Comment(task_id=task.id, project_id=talks.id, author_id=ann.id, body=first))
        await db.commit()
    return [{"title": "Label a photo", "project_id": str(signs.id), "page": "label"}]


@pytest.fixture
async def public_demo(empty_installation: None, app, monkeypatch) -> AsyncIterator[World]:
    """An installation for two visitors at a time, with work that was invented three days ago."""
    async with World(app) as world:

        async def fill(_password: str) -> list[dict[str, str]]:
            return await _invent(world)

        monkeypatch.setattr(demo, "fill", fill)
        monkeypatch.setenv("OA_DEMO_VISITORS", "2")
        config.reload()
        await visits.prepare()
        then = (datetime.now(UTC) - timedelta(days=3, hours=1)).timestamp()
        os.utime(visits._text(), (then, then))
        yield world
        visits._text().unlink()


async def _visit(world: World) -> tuple[Visitor, dict[str, Any]]:
    visitor = world.visitor()
    me = await visitor.post("/auth/visit", expect=201)
    return visitor, me["organizations"][0]


def _is_in_three_days(moment: datetime) -> bool:
    return timedelta(minutes=-5) < moment - datetime.now(UTC) - timedelta(days=3) < timedelta(0)


async def test_everybody_gets_a_copy(public_demo: World):
    """Given work that was invented three days ago, two visitors each find all of it, with every day
    three days later, and neither can open what the other has.
    """
    opened = []
    for visitor, org in (await _visit(public_demo), await _visit(public_demo)):
        projects = {p["modality"]: p for p in await visitor.get(f"/orgs/{org['id']}/projects")}
        [begin] = (await visitor.get("/me"))["visit"]["to_try"]
        assert begin["project_id"] == projects["image"]["id"]
        path = f"/projects/{projects['image']['id']}/tasks/query"
        [task] = (await visitor.post(path, {}))["items"]
        work = await visitor.get(f"/tasks/{task['id']}")
        assert work["annotations"][0]["class_id"] == "car"
        picture = await visitor.client.get(work["item"]["url"])
        assert picture.headers["content-type"] == "image/png"
        [change] = await visitor.get(f"/tasks/{task['id']}/history")
        assert _is_in_three_days(datetime.fromisoformat(change["created_at"]))
        opened.append((visitor, task["id"]))
    (first, _), (_, of_the_second) = opened
    await first.get(f"/tasks/{of_the_second}", expect=404)
    async with session() as db:
        said = select(Task.id, Comment.body).join(Comment, Comment.task_id == Task.id)
        said = (await db.execute(said)).all()
        sent = (await db.scalars(select(Submission.id))).all()
    assert len(sent) == 2, "reports find them by the time in their ids"
    assert all(_is_in_three_days(datetime.fromtimestamp((i.int >> 80) / 1000, UTC)) for i in sent)
    assert len(said) == 12
    assert all(order_of(task_id, ANSWERS)[0] == body for task_id, body in said), "A is still A"


async def test_visitors_do_only_what_is_allowed(public_demo: World):
    """Given a visitor, all that changes something is switched off, unless MAY names it."""
    visitor, org = await _visit(public_demo)
    changes = {r.name: r for r in ROUTES if r.methods != {"GET"} and r.name != "write_file"}
    assert not visits.MAY - set(changes)
    for name in set(changes) - visits.MAY:
        [method] = changes[name].methods
        address = _address(changes[name], {"org_id": org["id"]})
        answer = await visitor.client.request(method, address)
        assert (answer.status_code, answer.json()["code"]) == (403, "not_in_demo"), name
    await visitor.patch(f"/orgs/{org['id']}/roles/nothing", {"name": "Lead"}, expect=404)


async def test_what_visitors_send_ends_at_a_limit(public_demo: World, monkeypatch):
    """Given room for three small changes, the fourth is refused, and one that is large at once."""
    monkeypatch.setattr(visits, "_IN_ALL", 3 * visits._COUNTS_AT_LEAST)
    visitor, _ = await _visit(public_demo)
    for name in ("Uma", "Vic", "Wen"):
        await visitor.patch("/me", {"name": name})
    refused = await visitor.patch("/me", {"name": "Xia"}, expect=429)
    assert refused["code"] == "demo_used_up"
    other, _ = await _visit(public_demo)
    await other.patch("/me", {"name": "Yan"})
    refused = await other.patch("/me", {"name": "Z" * visits._AT_ONCE}, expect=413)
    assert refused["code"] == "too_large"


async def test_a_copy_goes_with_its_visitor(public_demo: World):
    """Given two visitors and no more room, when one signs out, everything of that copy is deleted,
    and somebody else can come and finds all files.
    """
    (first, gone), (_, stays) = await _visit(public_demo), await _visit(public_demo)
    await public_demo.visitor().post("/auth/visit", expect=503)
    await first.post("/auth/logout", expect=204)
    await visits.end_visits()
    async with session() as db:
        assert [str(i) for i in await db.scalars(select(Organization.id))] == [stays["id"]]
        assert await db.scalar(select(func.count(User.id))) == 2
    _, comes = await _visit(public_demo)
    files = [len([*(visits._files() / org["id"]).rglob("*.*")]) for org in (gone, stays, comes)]
    assert files == [0, files[1], files[1]] and files[1] > 0


async def test_whoever_is_away_makes_room(public_demo: World):
    """Given a visitor who did nothing for 20 minutes, their copy goes when somebody needs it."""
    away = update(Session).values(last_seen_at=datetime.now(UTC) - timedelta(minutes=20))
    visitor, _ = await _visit(public_demo)
    for full in (False, True):
        async with session() as db:
            await db.execute(away)
            await db.commit()
        if full:
            await _visit(public_demo)
        await visits.end_visits()
        await visitor.get("/me", expect=401 if full else 200)


async def test_an_installation_with_accounts_is_no_demo(empty_installation: None, app, monkeypatch):
    """Given people who use an installation, the setting neither locks them out nor deletes them."""
    async with World(app) as world:
        owner = await world.person("owner")
        await owner.post("/auth/visit", expect=404)
        monkeypatch.setenv("OA_DEMO_VISITORS", "2")
        config.reload()
        with pytest.raises(Refused):
            await visits.prepare()
        await visits.end_visits()
        assert (await owner.get("/me"))["organizations"][0]["id"] == str(world.org.id)
