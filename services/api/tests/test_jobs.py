"""Seeing and stopping background jobs, and which of them run first."""

import asyncio
import threading
from collections.abc import AsyncIterator, Callable
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import UTC, datetime, timedelta

from sqlalchemy import select

from openannotate_server import queue
from openannotate_server.alike import running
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


async def _ask(priority: int, *items: str) -> None:
    async with session() as db:
        queue.enqueue(db, "test.long", {"items": items}, priority=priority)
        await db.commit()


@asynccontextmanager
async def _worker(monkeypatch, run: queue.Handler) -> AsyncIterator[None]:
    """Have a worker with four places run long jobs meanwhile."""
    monkeypatch.setattr(queue, "_periodic", [])
    monkeypatch.setattr(queue, "_handlers", {"test.long": run})
    monkeypatch.setattr(queue, "_long", {"test.long"})
    worker = asyncio.create_task(queue.run_worker(4))
    try:
        yield
    finally:
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)


async def _until(is_so: Callable[[], bool]) -> None:
    async with asyncio.timeout(10):
        while not is_so():
            await asyncio.sleep(0.02)


async def test_maps_that_nobody_asked_for_take_one_place(empty_installation, monkeypatch):
    """Given more of these maps than a worker has places, what people ask for starts at once."""
    started: list[int] = []
    may_end = asyncio.Event()

    async def compute(job: queue.Running) -> None:
        started.append(job.priority)
        await may_end.wait()

    for _ in range(4):
        await _ask(queue.LATER)
    async with _worker(monkeypatch, compute):
        await _until(lambda: bool(started))
        await _ask(5)
        await _ask(0)
        await _until(lambda: len(started) == 3)
        assert sorted(started) == [queue.LATER, 0, 5]
        may_end.set()
        await _until(lambda: len(started) == 6)


async def test_models_go_on_with_what_somebody_waits_for(empty_installation, monkeypatch):
    """Given a map that has the threads of the models for hours, a video is the next in line."""
    monkeypatch.setattr(running, "_for_items", ThreadPoolExecutor(1))
    seen: list[str] = []
    may_end = threading.Event()

    def look(item: str) -> None:
        may_end.wait(10)
        seen.append(item)

    async def read(job: queue.Running) -> None:
        await running.each(look, job.payload["items"])

    await _ask(queue.LATER, "photo 1", "photo 2", "photo 3")
    async with _worker(monkeypatch, read):
        await _until(lambda: running._line.qsize() == 2)
        await _ask(5, "video")
        await _until(lambda: running._line.qsize() == 3)
        may_end.set()
        await _until(lambda: len(seen) == 4)
    assert seen == ["photo 1", "video", "photo 2", "photo 3"]
