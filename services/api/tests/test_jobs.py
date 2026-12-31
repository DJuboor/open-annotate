"""Seeing and stopping background jobs, and which of them run first."""

import asyncio
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from openannotate_server import queue
from openannotate_server.db import session
from openannotate_server.models import AuditEvent, Job
from openannotate_server.queue import _handlers, handler
from tests.world import World


async def _job(world, person=None, **more):
    return await world.add(
        Job(org_id=world.org.id, kind="nothing", created_by=person and person.id, **more)
    )


async def test_people_see_jobs_by_permission(world: World):
    """Given jobs of two people, viewers see both and annotators only what they started."""
    viewer, annotator = await world.person("viewer"), await world.person("annotator")
    manager = await world.person("manager")
    first = await _job(world, manager, state="succeeded")
    second = await _job(world, annotator, state="succeeded")
    await _job(world, state="succeeded")  # upkeep that nobody started
    path = f"/orgs/{world.org.id}/jobs"

    ids = [j["id"] for j in (await viewer.get(path))["items"]]
    assert ids == [str(second.id), str(first.id)], "newest first"
    assert [j["id"] for j in (await annotator.get(path))["items"]] == [str(second.id)]
    await viewer.get(f"/jobs/{first.id}")
    await annotator.get(f"/jobs/{second.id}")
    await annotator.get(f"/jobs/{first.id}", expect=404)

    page = await viewer.get(path, params={"limit": 1})
    assert page["next"] == str(second.id)
    page = await viewer.get(path, params={"limit": 1, "after": page["next"]})
    assert [j["id"] for j in page["items"]] == [str(first.id)] and page["next"] is None


async def test_jobs_are_found_by_project_and_state(world: World):
    """Given jobs of several projects, only the active ones of one are listed when asked."""
    owner = await world.person()
    one, other = await world.project(images=1), await world.project(images=1)
    running = await _job(world, owner, project_id=one.id, state="running")
    done = await _job(world, owner, project_id=one.id, state="succeeded")
    await _job(world, owner, project_id=other.id, state="failed")
    path = f"/orgs/{world.org.id}/jobs"
    found = await owner.get(path, params={"project_id": str(one.id)})
    assert [j["id"] for j in found["items"]] == [str(done.id), str(running.id)]
    found = await owner.get(path, params={"project_id": str(one.id), "active": True})
    assert [j["id"] for j in found["items"]] == [str(running.id)]
    await owner.post(f"/jobs/{running.id}/cancel")


async def test_people_hear_that_no_worker_is_there(world: World):
    """Given a job that is due for two minutes, the list says so unless a worker is busy."""
    owner, now = await world.person(), datetime.now(UTC)
    path = f"/orgs/{world.org.id}/jobs"
    waiting = await _job(world, owner, run_at=now - timedelta(minutes=2))
    assert (await owner.get(path, params={"active": True}))["no_worker"]
    busy = await _job(world, owner, state="running", locked_until=now + timedelta(minutes=2))
    assert not (await owner.get(path, params={"active": True}))["no_worker"]
    for job in (waiting, busy):
        await owner.post(f"/jobs/{job.id}/cancel")


async def test_a_cancelled_job_stops_at_its_next_step(world: World):
    """Given a running job, cancelling it stops the handler, and finished jobs stay finished."""
    manager, annotator = await world.person("manager"), await world.person("annotator")
    steps = []

    @handler("test.steps")
    async def work(job):
        for n in range(3):
            steps.append(n)
            if n == 1:
                await manager.post(f"/jobs/{job.id}/cancel")
            await job.progress(n / 3)

    try:
        job = await world.add(
            Job(org_id=world.org.id, kind="test.steps", created_by=manager.id, priority=100)
        )
        await annotator.post(f"/jobs/{job.id}/cancel", expect=404)
        await world.run_jobs()
    finally:
        del _handlers["test.steps"]
    assert steps == [0, 1]
    seen = await manager.get(f"/jobs/{job.id}")
    assert seen["state"] == "cancelled" and seen["finished_at"]
    async with session() as db:
        mine = select(AuditEvent.action).where(AuditEvent.org_id == world.org.id)
        assert (await db.scalars(mine)).all() == ["job.cancelled"]

    done = await _job(world, manager, state="succeeded")
    assert (await manager.post(f"/jobs/{done.id}/cancel"))["state"] == "succeeded"
    own = await _job(world, annotator)
    assert (await annotator.post(f"/jobs/{own.id}/cancel"))["state"] == "cancelled"


async def test_long_jobs_leave_a_place_for_an_import(world: World, monkeypatch):
    """Given more long jobs than a worker has places, an import that comes after them still runs."""
    owner, path = await world.person(), f"/orgs/{world.org.id}/jobs"
    monkeypatch.setattr(queue, "_periodic", [])
    may_end, imported = asyncio.Event(), asyncio.Event()

    @handler("test.compute", is_long=True)
    async def compute(job):
        await may_end.wait()

    @handler("test.import")
    async def bring(job):
        imported.set()

    for kind in ("test.compute", "test.compute", "test.import"):
        await world.add(Job(org_id=world.org.id, kind=kind))
    worker = asyncio.create_task(queue.run_worker(2))
    try:
        async with asyncio.timeout(5):
            await imported.wait()
        may_end.set()
        async with asyncio.timeout(5):
            while (await owner.get(path, params={"active": True}))["items"]:
                await asyncio.sleep(0.05)
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        del _handlers["test.compute"], _handlers["test.import"]
