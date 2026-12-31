"""A very large picture becomes pieces that several people share, with everything in its place."""

import io
import json
import zipfile
from typing import Any

import numpy as np
import obstore
import pytest
import shapely
from PIL import Image
from sqlalchemy import select

from openannotate_server import geometry, pieces, queue
from openannotate_server.db import session
from openannotate_server.models import Batch, Dataset, Item, Job, Project, Task, new_id
from openannotate_server.pieces import edges
from openannotate_server.storage import own
from tests.test_exports import download, make, records_of
from tests.test_windows import HEIGHT, IN_ACCRA, WIDTH, picture, tiff
from tests.world import Person, World

SHAPES = ["bbox", "polygon", "polyline", "keypoints", "mask"]
SCHEMA = {
    "classes": [
        {
            "id": "roof",
            "name": "Roof",
            "color": "#D55E00",
            "kinds": SHAPES,
            "skeleton": {"points": [{"id": "middle", "name": "Middle"}], "edges": []},
            "attributes": [{"id": "number", "name": "Number", "type": "text"}],
        }
    ],
    "relations": [{"id": "of", "name": "Part of"}],
    "questions": [{"id": "sharp", "title": "Is it sharp?", "type": "boolean"}],
}
# 3001 x 2100 pixels in pieces of about 1,024 are 3 x 2, which meet at 1000, 1050 and 2000, 1050.
ACROSS_FOUR = [(900.5, 950), (1100, 960), (1110, 1150), (890, 1140)]
HOLE = [(950, 1000), (1050, 1000), (1050, 1100), (950, 1100)]


def label(kind: str, **data: Any) -> dict[str, Any]:
    made = {"id": str(new_id()), "class_id": "roof", "kind": kind, "data": data}
    return made | ({"attributes": {"number": "R-7"}} if kind != "relation" else {})


async def mosaic(world: World, *people: Person, **workflow: Any) -> Project:
    """Create a project with a GeoTIFF of Accra as its only picture."""
    project = await world.project(*people, images=1, schema=SCHEMA, **workflow)
    uri = await world.upload("mosaic.tif", tiff(picture(), extratags=IN_ACCRA))
    async with session() as db:
        dataset = await world.dataset_of(project)
        [item] = await db.scalars(select(Item).where(Item.dataset_id == dataset.id))
        item.key, item.uri, item.state, item.tags = "town/mosaic.tif", uri, "processing", ["town"]
        batch = Batch(id=new_id(), project_id=project.id, name="First", task_count=1)
        db.add(batch)
        await db.flush()
        [task] = await db.scalars(select(Task).where(Task.project_id == project.id))
        task.batch_id = batch.id
        queue.enqueue(db, "items.process", {"item_ids": [str(item.id)]})
        await db.commit()
    await world.run_jobs()
    return project


async def open_it(person: Person, project: Project, *labels: dict[str, Any], submit: bool) -> str:
    """Take the next task, label it, and submit it or leave it open. Returns its path."""
    task = await person.post(f"/projects/{project.id}/next")
    path = f"/tasks/{task['task']['id']}"
    body = {"base_version": task["work"]["version"], "upserts": labels}
    if submit:
        await person.post(f"{path}/submit", body)
    else:
        await person.put(f"{path}/annotations", body)
    return path


async def rows(project: Project) -> dict[str, tuple[Task, Item]]:
    async with session() as db:
        query = select(Task, Item).join(Item, Item.id == Task.item_id)
        found = await db.execute(query.where(Task.project_id == project.id).order_by(Item.key))
        return {item.key: (task, item) for task, item in found}


async def on_the_map(world: World, owner: Person, project: Project) -> dict[str, Any]:
    """Export GeoJSON, and return all shapes of each kind joined, in degrees."""
    export = await make(world, owner, project, "geojson")
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    found: dict[str, list[Any]] = {}
    for name in archive.namelist():
        if name.endswith(".geojson"):
            for feature in json.loads(archive.read(name))["features"]:
                shape = shapely.geometry.shape(feature["geometry"])
                found.setdefault(shape.geom_type.removeprefix("Multi"), []).append(shape)
    return {kind: shapely.union_all(shapes) for kind, shapes in found.items()}


async def test_a_finished_mosaic_becomes_pieces_with_everything_in_its_place(world: World):
    """Given a finished GeoTIFF with labels across the edges, its pieces show the same town.

    Each is a file of its own with a place on the earth, is finished, and has its part of the
    labels. GeoJSON puts everything where it was. A second run of the job changes nothing.
    """
    lena = await world.person("owner")
    project = await mosaic(world, lena, review_percent=0)
    dataset = await world.dataset_of(project)
    outline = label("polygon", rings=[ACROSS_FOUR, HOLE])
    tree = label("keypoints", points={"middle": [1500, 200, 2]})
    size = (HEIGHT, WIDTH)
    mask = geometry.to_mask("polygon", {"rings": [[(1900, 400), (2101, 400), (2000, 600)]]}, size)
    await open_it(
        lena,
        project,
        outline,
        tree,
        label("bbox", x=1950, y=1900, w=100, h=150),
        label("polyline", points=[(100, 1800), (2900, 1900)]),
        label("mask", **mask),
        {"id": str(new_id()), "class_id": "of", "kind": "relation"}
        | {"data": {"source": tree["id"], "target": outline["id"]}},
        {"id": str(new_id()), "class_id": "sharp", "kind": "answer", "data": {"value": True}},
        submit=True,
    )
    before = await on_the_map(world, lena, project)

    path = f"/projects/{project.id}/pieces"
    counted = await lena.post(f"{path}/count", {"filter": {}})
    [first, second, _] = counted["sizes"]
    assert first == {"side": 1024, "pictures": 1, "pieces": 6, "width": 1000, "height": 1050}
    assert (second["pictures"], second["pieces"]) == (0, 0)  # 3001 / 2048 rounds to 1
    await lena.post(path, {"filter": {}, "side": 2048}, expect=422)
    job = await lena.post(path, {"filter": {}, "side": 1024}, expect=202)
    await world.run_jobs()

    found = await rows(project)
    assert list(found) == [
        f"town/mosaic_r{r}_c{c}_1000x1050.png" for r in (1, 2) for c in (1, 2, 3)
    ]
    pixels = picture()
    for n, (task, item) in enumerate(found.values()):
        top, left = n // 3 * 1050, [0, 1000, 2000][n % 3]
        width = [1000, 1000, 1001][n % 3]
        assert (item.state, item.width, item.height) == ("ready", width, 1050)
        assert (item.dataset_id, item.tags) == (dataset.id, ["town"])
        assert item.meta["cut_from"] == "town/mosaic.tif" and item.meta["cut_at"] == [left, top]
        corner = [806_000 + left * 0.05, 617_000 - top * 0.05]
        assert item.meta["crs"] == "EPSG:32630"
        assert [item.meta["transform"][i] for i in (2, 5)] == pytest.approx(corner, abs=1e-4)
        file = await obstore.get_async(own().store, item.uri.removeprefix("upload://"))
        image = Image.open(io.BytesIO(bytes(await file.bytes_async())))
        part = pixels[top : top + 1050, left : left + width]
        assert np.array_equal(np.asarray(image.convert("RGB")), part)
        assert (task.state, task.open_slots) == ("done", 0)
    assert await world.wrong_slots(project.id) == []
    labels = [r["labels"] for r in await exported(world, lena, project)]
    kinds = [sorted(x["kind"] for x in some if x["kind"] != "answer") for some in labels]
    assert kinds == [
        ["polygon"],
        ["keypoints", "mask", "polygon", "relation"],
        ["mask"],
        ["polygon", "polyline"],
        ["bbox", "polygon", "polyline"],
        ["bbox", "polyline"],
    ]
    assert all(sum(x["kind"] == "answer" for x in some) == 1 for some in labels)
    assert {x["attributes"].get("number") for some in labels for x in some} == {"R-7", None}

    after = await on_the_map(world, lena, project)
    assert before.keys() == after.keys() == {"Polygon", "Point", "LineString"}
    a_millimeter = 1e-8  # degrees
    for kind, shape in before.items():
        assert shape.hausdorff_distance(after[kind]) < a_millimeter

    async with session() as db:
        stays = await db.scalar(select(Item).where(Item.key == "town/mosaic.tif"))
        assert stays is not None and stays.dataset_id == dataset.id
        assert (await db.get_one(Dataset, dataset.id)).item_count == 7
        batch = await db.scalar(select(Batch).where(Batch.project_id == project.id))
        assert batch is not None and batch.task_count == 6
        done = await db.get_one(Job, job["id"])
        assert done.result == {"pictures": 1, "pieces": 6, "left": []}
        db.add(Job(kind=done.kind, payload=done.payload, project_id=project.id, org_id=done.org_id))
        await db.commit()
    await world.run_jobs()
    assert [t.id for t, _ in (await rows(project)).values()] == [t.id for t, _ in found.values()]
    assert await world.tasks_by_dataset(project.id) == {dataset.id: 6}


async def exported(world: World, owner: Person, project: Project) -> list[dict[str, Any]]:
    records = await records_of(owner, await make(world, owner, project, "openannotate"))
    return [records[key] for key in sorted(records)]


async def test_what_somebody_began_is_where_the_pieces_start(world: World, monkeypatch):
    """Given a mosaic that Kim has open, it is refused. Taken back, the pieces have her labels.

    When the server stops after half of the work, the next run finishes it and nothing is there
    twice. Another project with the same picture keeps it, and has not got new data.
    """
    lena, kim = await world.person("owner", "Lena"), await world.person("annotator", "Kim")
    project = await mosaic(world, lena, kim)
    dataset = await world.dataset_of(project)
    other = await world.project(lena, images=0, schema=SCHEMA)
    batch = {"dataset_id": str(dataset.id), "name": "All", "items": {"filter": {}}}
    await lena.post(f"/projects/{other.id}/batches", batch, expect=201)
    await world.run_jobs()
    box = label("bbox", x=900, y=100, w=200, h=100)
    await open_it(kim, project, box, submit=False)

    path, cut = f"/projects/{project.id}/pieces", {"filter": {}, "side": 1024}
    refused = await lena.post(path, cut, expect=409)
    assert "Kim has “town/mosaic.tif” open" in refused["message"]
    [task] = [t for t, _ in (await rows(project)).values()]
    await lena.post(
        f"/projects/{project.id}/tasks/edit", {"task_ids": [str(task.id)], "action": "unassign"}
    )
    await kim.post(path, cut, expect=403)
    job = await lena.post(path, cut, expect=202)

    replace, stops = pieces._replace, [True]

    async def stopping(*args: Any) -> None:
        await replace(*args)
        if stops.pop():
            raise RuntimeError("the server stopped")

    monkeypatch.setattr(pieces, "_replace", stopping)
    running = queue.Running(
        id=job["id"],
        kind=pieces.CUT,
        payload={"cut": cut},
        org_id=world.org.id,
        project_id=project.id,
        created_by=lena.id,
    )
    async with session() as db:
        (await db.get_one(Job, job["id"])).state = "running"
        await db.commit()
    with pytest.raises(RuntimeError):
        await pieces.cut_pictures(running)
    assert list(await rows(project)) == ["town/mosaic.tif"]
    monkeypatch.setattr(pieces, "_replace", replace)
    await pieces.cut_pictures(running)
    await world.run_jobs()

    found = await rows(project)
    assert len(found) == 6 and {t.state for t, _ in found.values()} == {"todo"}
    assert len(await world.items_of(dataset)) == 7
    assert await world.wrong_slots(project.id) == []
    for person, column, x in ((kim, 1, 900), (lena, 2, 0)):  # both at the same time
        space = await person.post(f"/projects/{project.id}/next")
        assert space["item"]["key"] == f"town/mosaic_r1_c{column}_1000x1050.png"
        [start] = space["annotations"]
        assert start["data"] == {"x": x, "y": 100, "w": 100, "h": 100, "r": 0}
    assert list(await rows(other)) == ["town/mosaic.tif"]
    assert (await lena.get(f"/projects/{other.id}/attention"))["arrived"] == []


def test_all_pieces_are_equally_large():
    """Given sides of a picture, they are divided into equal parts, to the last pixel."""
    assert edges(8000, 2048) == [0, 2000, 4000, 6000, 8000]
    assert edges(6000, 4096) == [0, 6000]
    assert edges(6200, 4096) == [0, 3100, 6200]
    assert edges(3001, 1024) == [0, 1000, 2000, 3001]
