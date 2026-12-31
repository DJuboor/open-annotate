"""The same number of each kind in a project."""

from collections import Counter

import pytest
from sqlalchemy import func, select, update

from openannotate_server import batches
from openannotate_server.db import session
from openannotate_server.models import DatasetMap, Item, Job, Task
from tests.test_search import _look, _with_looks
from tests.world import World


async def _describe(dataset, **columns: list) -> None:
    """Set a column of the items of a dataset, in the order of their names."""
    async with session() as db:
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        for n, item in enumerate(await db.scalars(items)):
            for name, values in columns.items():
                setattr(item, name, values[n])
        await db.commit()


async def _taken(project) -> list[Item]:
    async with session() as db:
        found = select(Item).join(Task).where(Task.project_id == project.id).order_by(Item.key)
        return list(await db.scalars(found))


def _add(manager, project, dataset, evenly: str, sample: int, **filters):
    items = {"filter": filters, "sample": sample, "evenly": evenly}
    body = {"name": "Even", "dataset_id": str(dataset.id), "items": items}
    return manager.post(f"/projects/{project.id}/batches", body, expect=201)


async def test_a_rare_kind_gives_all_and_the_others_fill_up(world: World):
    """Given 12 cars, 6 trees and 2 ships, 14 pictures are 6, 6 and all 2, as said before.

    The tag of all pictures is no kind, and neither are pictures without any other tag.
    """
    manager = await world.person("manager")
    dataset = await world.dataset(images=23)
    kinds = ["car"] * 12 + ["tree"] * 6 + ["ship"] * 2
    await _describe(dataset, tags=[["2024", kind] for kind in kinds] + [["2024"]] * 3)
    ways = await manager.get(f"/datasets/{dataset.id}/kinds")
    assert [(w["evenly"], w["kinds"]) for w in ways] == [("tag", 3)]
    wanted = {"filter": {}, "sample": 14, "evenly": "tag"}
    spread = await manager.post(f"/datasets/{dataset.id}/items/spread", wanted)
    said = [(k["name"], k["items"], k["taken"]) for k in spread["kinds"]]
    assert said == [("car", 12, 6), ("tree", 6, 6), ("ship", 2, 2)]
    assert (spread["taken"], spread["without"]) == (14, 3)

    project = await world.project(manager, images=0)
    await _add(manager, project, dataset, "tag", 14)
    await world.run_jobs()
    assert Counter(i.tags[1] for i in await _taken(project)) == {"car": 6, "tree": 6, "ship": 2}


@pytest.mark.parametrize("evenly", ["folder", "metadata:site", "region"])
async def test_kinds_are_folders_values_or_groups_of_the_map(world: World, evenly: str):
    """Given 8 pictures of one kind and 3 of another, 4 pictures are 2 of each."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=11)
    kinds = ["a"] * 8 + ["b"] * 3
    keys = [f"{kind}/{n:02}.jpg" for n, kind in enumerate(kinds)]
    await _describe(dataset, key=keys, meta=[{"site": kind} for kind in kinds])
    made, _ = await world.map_of(dataset)
    async with session() as db:
        regions = [{"x": 0, "y": 0, "count": n, "name": name} for name, n in (("a", 8), ("b", 3))]
        region_of = b"".join(bytes([kind == "b", 0]) for kind in kinds)
        new = {"regions": regions, "region_of": region_of}
        await db.execute(update(DatasetMap).where(DatasetMap.id == made.id).values(new))
        await db.commit()
    ways = await manager.get(f"/datasets/{dataset.id}/kinds")
    assert (evenly, 2) in [(w["evenly"], w["kinds"]) for w in ways]
    wanted = {"filter": {}, "sample": 4, "evenly": evenly}
    spread = await manager.post(f"/datasets/{dataset.id}/items/spread", wanted)
    assert [(k["name"], k["taken"]) for k in spread["kinds"]] == [("a", 2), ("b", 2)]

    project = await world.project(manager, images=0)
    await _add(manager, project, dataset, evenly, 4)
    await world.run_jobs()
    assert Counter(i.key[0] for i in await _taken(project)) == {"a": 2, "b": 2}


async def test_of_pictures_that_look_the_same_one_is_taken_first(world: World):
    """Given five shots of one scene and two of others, three are of three scenes, four are not."""
    manager = await world.person("manager")
    looks = [_look(1, copy=n) for n in range(4)] + [_look(1), _look(2), _look(3)]
    dataset = await _with_looks(world, [(str(n), look) for n, look in enumerate(looks)])
    await _describe(dataset, tags=[["ship"]] * 7)
    for size, scenes in ((3, [1, 1, 1]), (4, [2, 1, 1])):
        project = await world.project(manager, images=0)
        await _add(manager, project, dataset, "tag", size)
        await world.run_jobs()
        taken = Counter(max(int(i.checksum) - 4, 0) for i in await _taken(project))
        assert sorted(taken.values(), reverse=True) == scenes


async def test_a_job_that_starts_over_keeps_the_numbers_even(world: World, monkeypatch):
    """Given a job that dies after three pictures, the second run completes 4 of each kind."""
    monkeypatch.setattr(batches, "_FILL_TOGETHER", 3)
    manager = await world.person("manager")
    project = await world.project(manager, images=0)
    dataset = await world.dataset(images=30)
    await _describe(dataset, tags=[["car"]] * 20 + [["ship"]] * 10)
    batch = await _add(manager, project, dataset, "tag", 8)
    add, calls = batches._add_tasks, []

    async def dies_the_second_time(*args):
        calls.append(args)
        if len(calls) == 2:
            raise ConnectionError("the worker lost its database")
        await add(*args)

    monkeypatch.setattr(batches, "_add_tasks", dies_the_second_time)
    await world.run_jobs()
    assert len(await _taken(project)) == 3
    async with session() as db:
        await db.execute(update(Job).where(Job.id == batch["job"]["id"]).values(run_at=func.now()))
        await db.commit()
    await world.run_jobs()
    assert Counter(i.tags[0] for i in await _taken(project)) == {"car": 4, "ship": 4}
