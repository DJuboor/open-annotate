"""Deleting datasets, projects and organizations with everything in them."""

import obstore
from sqlalchemy import func, select

from openannotate_server import purge
from openannotate_server.auth import Caller
from openannotate_server.db import session
from openannotate_server.models import Annotation, Assignment, Dataset, Item, Project, Task
from openannotate_server.storage import own, upload_key
from tests.world import World, box


async def _count(model, *where) -> int:
    async with session() as db:
        return await db.scalar(select(func.count()).select_from(model).where(*where)) or 0


async def test_deleting_a_dataset_removes_items_labels_and_files(world: World, monkeypatch):
    """Given labeled items, deleting their dataset hides it at once and then removes all of it."""
    monkeypatch.setattr(purge, "_CHUNK", 2)
    owner = await world.person("owner")
    project = await world.project(owner, images=5)
    space = await owner.post(f"/projects/{project.id}/next", {})
    task_id = space["task"]["id"]
    body = {"base_version": 0, "upserts": [box()]}
    await owner.post(f"/tasks/{task_id}/submit", body)
    async with session() as db:
        item = await db.scalar(select(Item).where(Item.org_id == world.org.id))
        dataset = await db.get_one(Dataset, item.dataset_id)
        key = upload_key(world.org.id, dataset.id, filename="a.jpg")
        await obstore.put_async(own().store, key, b"x")
        purge.remove(db, dataset, Caller(owner.user))
        await db.commit()
    await world.run_jobs()
    assert await _count(Item, Item.org_id == world.org.id) == 0
    assert await _count(Task, Task.project_id == project.id) == 0
    assert await _count(Assignment, Assignment.project_id == project.id) == 0
    assert await _count(Annotation, Annotation.project_id == project.id) == 0
    assert await _count(Dataset, Dataset.id == dataset.id) == 0
    assert [f async for f in obstore.list(own().store, prefix=f"{world.org.id}/")] == []


async def test_a_deleted_project_cannot_be_opened(world: World):
    """Given a project marked deleted, its tasks answer 404 before the job has run."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    task_id = (await owner.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    async with session() as db:
        purge.remove(db, await db.get_one(Project, project.id), Caller(owner.user))
        await db.commit()
    await owner.get(f"/tasks/{task_id}", expect=404)
    await owner.post(f"/projects/{project.id}/next", {}, expect=404)
    await world.run_jobs()
    assert await _count(Project, Project.id == project.id) == 0
