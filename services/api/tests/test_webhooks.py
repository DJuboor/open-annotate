"""Webhooks: signed, retried, and one slow receiver does not hold up the others."""

import asyncio
import hmac
import json
import re
import textwrap
import threading
import time
import uuid
from datetime import UTC, datetime, timedelta
from http.server import BaseHTTPRequestHandler, HTTPServer

import httpx
import uuid_utils
from sqlalchemy import select, update

from openannotate_server import webhooks
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.events import emit
from openannotate_server.models import AuditEvent, Webhook, WebhookDelivery
from tests.servers import serve
from tests.world import World


async def _hook(owner, world, url, **more):
    body = {"url": url, "events": ["task.completed"]} | more
    return await owner.post(f"/orgs/{world.org.id}/webhooks", body, expect=201)


async def _emit(world, *payloads, project_id=None):
    async with session() as db:
        for payload in payloads or ({"task_id": "1"},):
            await emit(db, "task.completed", payload, org_id=world.org.id, project_id=project_id)
        await db.commit()


async def _deliveries(owner, hook):
    return (await owner.get(f"/webhooks/{hook['id']}/deliveries"))["items"]


async def _make_due(hook):
    async with session() as db:
        mine = WebhookDelivery.webhook_id == uuid.UUID(hook["id"])
        await db.execute(update(WebhookDelivery).where(mine).values(next_at=datetime.now(UTC)))
        await db.commit()


def _documented_receiver(secret, got):
    """Return the receiver from the docstring of webhooks.py, ready to run."""
    code = re.search(r"(    class Receiver.*?json.loads\(body\)\)\n)", webhooks.__doc__, re.S)[1]
    names = {
        "BaseHTTPRequestHandler": BaseHTTPRequestHandler,
        "SECRET": secret,
        "handle": got.append,
        "hmac": hmac,
        "json": json,
        "time": time,
    }
    exec(textwrap.dedent(code), names)
    names["Receiver"].log_message = lambda *_: None
    return HTTPServer(("127.0.0.1", 0), names["Receiver"])


async def test_the_documented_receiver_accepts_our_signature(world: World):
    """Given the receiver from the documentation, it accepts our events and refuses forged ones."""
    owner, secret, got = await world.person(), {}, []
    server = _documented_receiver("not known yet", got)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    url = f"http://127.0.0.1:{server.server_port}/"
    try:
        hook = await _hook(owner, world, url)
        secret = hook["secret"]
        await _emit(world, {"task_id": "7", "name": "Straße"})
        await webhooks.deliver()
        [refused] = await _deliveries(owner, hook)
        assert (refused["state"], refused["status_code"]) == ("queued", 401) and got == []

        server.RequestHandlerClass.do_POST.__globals__["SECRET"] = secret
        await _make_due(hook)
        await webhooks.deliver()
        [arrived] = await _deliveries(owner, hook)
        assert arrived["state"] == "delivered" and arrived["status_code"] == 204
        [event] = got
        assert event["id"] == arrived["id"] and event["event"] == "task.completed"
        assert event["payload"] == {"task_id": "7", "name": "Straße"}
        assert datetime.fromisoformat(event["created_at"]) < datetime.now(UTC)

        async with httpx.AsyncClient() as client:
            old = {"OpenAnnotate-Signature": webhooks.sign_webhook(secret, 1000, b"{}")}
            assert (await client.post(url, content=b"{}", headers=old)).status_code == 401
    finally:
        await asyncio.to_thread(server.shutdown)
        server.server_close()


async def test_the_secret_is_shown_once(world: World):
    """Given a new webhook, only the answer to its creation holds the secret."""
    owner = await world.person()
    hook = await _hook(owner, world, "http://127.0.0.1:9/")
    assert hook["secret"].startswith("whsec_")
    [listed] = await owner.get(f"/orgs/{world.org.id}/webhooks")
    assert listed["secret"] is None and listed["last_status"] is None
    body = {"url": "http://127.0.0.1:9/new", "events": ["export.ready"]}
    changed = await owner.put(f"/webhooks/{hook['id']}", body)
    assert changed["secret"] is None and changed["url"] == "http://127.0.0.1:9/new"
    async with session() as db:
        stored = await db.get_one(Webhook, uuid.UUID(hook["id"]))
        assert hook["secret"].encode() not in stored.secret
        events = await db.scalars(select(AuditEvent).where(AuditEvent.org_id == world.org.id))
        assert not any(hook["secret"] in json.dumps(e.detail) for e in events)


async def test_failures_are_retried_for_a_day_and_then_given_up(world: World):
    """Given a receiver that is down, attempts get rarer and end after about a day."""
    owner = await world.person()

    async def answer(_):
        return 500, None

    async with serve(answer) as url:
        hook = await _hook(owner, world, url)
        await _emit(world)
        waits = []
        while True:
            await webhooks.deliver()
            [d] = await _deliveries(owner, hook)
            if d["state"] == "failed":
                break
            next_at, tried = map(datetime.fromisoformat, (d["next_at"], d["attempted_at"]))
            waits.append(timedelta(seconds=round((next_at - tried).total_seconds())))
            await webhooks.deliver()
            [same] = await _deliveries(owner, hook)
            assert same["attempts"] == d["attempts"], "nothing is sent before it is due"
            await _make_due(hook)
    assert d["attempts"] == len(waits) + 1 and d["error"] == "It answered with status 500"
    assert waits == sorted(waits)
    assert timedelta(hours=20) < sum(waits, timedelta()) < timedelta(hours=28)
    [listed] = await owner.get(f"/orgs/{world.org.id}/webhooks")
    assert listed["last_status"] == 500 and listed["last_delivery_at"]


async def test_retry_sends_a_given_up_delivery_again(world: World):
    """Given a delivery that was given up, the retry button sends it, once it is due."""
    owner = await world.person()
    answers = [404, 200]

    async def answer(_):
        return answers.pop(0), None

    async with serve(answer) as url:
        hook = await _hook(owner, world, url)
        await _emit(world)
        async with session() as db:
            mine = WebhookDelivery.webhook_id == uuid.UUID(hook["id"])
            values = {"attempts": len(webhooks.DELAYS)}
            await db.execute(update(WebhookDelivery).where(mine).values(values))
            await db.commit()
        await webhooks.deliver()
        [failed] = await _deliveries(owner, hook)
        assert failed["state"] == "failed"

        path = f"/webhooks/{hook['id']}/deliveries/{failed['id']}/retry"
        again = await owner.post(path, expect=202)
        assert (again["state"], again["attempts"], again["error"]) == ("queued", 0, None)
        [listed] = await owner.get(f"/orgs/{world.org.id}/webhooks")
        assert listed["last_delivery_at"] is None, "it is on its way, and has not failed again"
        await webhooks.deliver()
        [arrived] = await _deliveries(owner, hook)
        assert arrived["state"] == "delivered" and arrived["attempts"] == 1

        other = await _hook(owner, world, url)
        path = f"/webhooks/{other['id']}/deliveries/{failed['id']}/retry"
        await owner.post(path, expect=404)


async def test_a_slow_receiver_delays_only_itself(world: World):
    """Given many events for a receiver that hangs, those for another arrive at once."""
    owner = await world.person()
    release, arrived, waiting = asyncio.Event(), [], []

    async def hang(call):
        waiting.append(call)
        await release.wait()
        return 200, None

    async def quick(call):
        arrived.append(call.json["payload"]["n"])
        return 200, None

    async with serve(hang) as slow, serve(quick) as fast:
        await _hook(owner, world, slow)
        await _hook(owner, world, fast)
        await _emit(world, *({"n": n} for n in range(150)))
        working = asyncio.create_task(webhooks.deliver())
        async with asyncio.timeout(10):
            while len(arrived) < 150:
                await asyncio.sleep(0.01)
        # An event that happens while the slow receiver is still thinking is not held up either.
        await _emit(world, {"n": 150})
        async with asyncio.timeout(5):
            while len(arrived) < 151:
                await asyncio.sleep(0.01)
        assert sorted(arrived) == list(range(151))
        assert 0 < len(waiting) < 20, "the slow receiver gets a small share"
        release.set()
        await working
        assert len({c.json["id"] for c in waiting}) == 151


async def test_two_workers_never_send_the_same_delivery(world: World):
    """Given several workers at once, every event is sent exactly once."""
    owner, got = await world.person(), []

    async def answer(call):
        got.append(call.json["id"])
        return 200, None

    async with serve(answer) as url:
        await _hook(owner, world, url)
        await _emit(world, *({"n": n} for n in range(100)))
        await asyncio.gather(*(webhooks.deliver() for _ in range(4)))
    assert len(got) == len(set(got)) == 100


async def test_a_delivery_survives_its_worker(world: World):
    """Given a worker that is stopped in the middle of sending, the event is sent again later."""
    owner, calls = await world.person(), []

    async def answer(call):
        calls.append(call.json["id"])
        if len(calls) == 1:
            await asyncio.sleep(30)
        return 200, None

    async with serve(answer) as url:
        hook = await _hook(owner, world, url)
        await _emit(world)
        worker = asyncio.create_task(webhooks.deliver())
        while not calls:
            await asyncio.sleep(0.01)
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        await webhooks.deliver()
        assert len(calls) == 1, "somebody may still be sending it"
        await _make_due(hook)
        await webhooks.deliver()
        [d] = await _deliveries(owner, hook)
    assert d["state"] == "delivered" and d["attempts"] == 2


async def test_redirects_are_not_followed(world: World):
    """Given a receiver that redirects, nothing is sent to where it points."""
    owner, paths = await world.person(), []

    async def answer(call):
        paths.append(call.path)
        return 307, None, {"location": "/elsewhere"}

    async with serve(answer) as url:
        hook = await _hook(owner, world, url)
        await _emit(world)
        await webhooks.deliver()
        [d] = await _deliveries(owner, hook)
    assert paths == ["/"] and d["state"] == "queued" and "redirect" in d["error"]


async def test_a_test_event_reaches_the_receiver(world: World):
    """Given the test button, a signed event arrives; an unreachable receiver is explained."""
    owner, got = await world.person(), []

    async def answer(call):
        got.append(call.json)
        return 200, None

    async with serve(answer) as url:
        hook = await _hook(owner, world, url)
        queued = await owner.post(f"/webhooks/{hook['id']}/test", expect=202)
        assert queued["event"] == "webhook.test" and queued["state"] == "queued"
        await webhooks.deliver()
    assert [e["id"] for e in got] == [queued["id"]]
    await owner.post(f"/webhooks/{hook['id']}/test", expect=202)
    await webhooks.deliver()
    [failed, _] = await _deliveries(owner, hook)
    assert failed["error"].startswith("Nothing answers at this address")

    off = {"url": url, "events": ["task.completed"], "enabled": False}
    await owner.put(f"/webhooks/{hook['id']}", off)
    await owner.post(f"/webhooks/{hook['id']}/test", expect=409)
    await _emit(world)
    assert len(await _deliveries(owner, hook)) == 2, "a webhook that is off gets no events"


async def test_bad_webhooks_are_refused_with_a_reason(world: World, app, monkeypatch):
    """Given an unknown event, another tenant's project or a blocked address, it says why."""
    owner = await world.person()
    path = f"/orgs/{world.org.id}/webhooks"
    good = {"url": "http://127.0.0.1:9/", "events": ["task.completed"]}
    problem = await owner.post(path, good | {"events": ["task.done"]}, expect=422)
    assert "task.done" in problem["message"] and "task.completed" in problem["message"]
    async with World(app) as other:
        foreign = await other.project(images=1)
        await owner.post(path, good | {"project_id": str(foreign.id)}, expect=404)
    url = "http://169.254.169.254/latest"
    problem = await owner.post(path, good | {"url": url}, expect=422)
    assert problem["code"] == "blocked_address"
    monkeypatch.setenv("OA_ALLOW_PRIVATE_URLS", "false")
    reload()
    try:
        await owner.post(path, good, expect=422)
    finally:
        monkeypatch.undo()
        reload()


async def test_webhooks_of_a_project_hear_only_about_it(world: World):
    """Given webhooks for one project and for all, each gets what it asked for."""
    owner = await world.person()
    one, other = await world.project(images=1), await world.project(images=1)
    narrow = await _hook(owner, world, "http://127.0.0.1:9/", project_id=str(one.id))
    wide = await _hook(owner, world, "http://127.0.0.1:9/")
    await _emit(world, {"p": 1}, project_id=one.id)
    await _emit(world, {"p": 2}, project_id=other.id)
    assert [d["payload"]["p"] for d in await _deliveries(owner, narrow)] == [1]
    assert [d["payload"]["p"] for d in await _deliveries(owner, wide)] == [2, 1]


async def test_old_deliveries_are_removed(world: World):
    """Given deliveries of 31 and 29 days ago, only the newer one stays."""
    owner = await world.person()
    hook = await _hook(owner, world, "http://127.0.0.1:9/")
    for days in (31, 29):
        moment = int((datetime.now(UTC) - timedelta(days=days)).timestamp() * 1e9)
        await world.add(
            WebhookDelivery(
                id=uuid.UUID(bytes=uuid_utils.uuid7(nanoseconds=moment).bytes),
                webhook_id=uuid.UUID(hook["id"]),
                event="task.completed",
                payload={"days": days},
                state="delivered",
            )
        )
    await webhooks.remove_old_deliveries()
    assert [d["payload"]["days"] for d in await _deliveries(owner, hook)] == [29]
