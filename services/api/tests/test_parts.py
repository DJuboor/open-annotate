"""Keeping items together in a split, and saying when a split checks nothing."""

import io
import json
import zipfile
from collections import defaultdict

import numpy as np
import pytest
from sqlalchemy import select, update

from openannotate_server.alike import embedder, voice
from openannotate_server.db import session
from openannotate_server.models import Item, ItemEmbedding, Project, Task
from openannotate_server.parts import Split, counts, part_at, place_of
from tests.test_exports import do_task, download, make, records_of
from tests.world import World, box

SPLITS = [{"name": "train", "share": 0.8}, {"name": "val", "share": 0.2}]


async def film(
    project: Project,
    videos: list[str | None],
    *,
    alike: float | None = None,
    way: str = "look",
    model: str = embedder.MODEL,
) -> None:
    """Say from which video each picture is, one value per picture, in the order of their keys.

    With alike, pictures also get vectors: those of a video are that similar, all others are not.
    """
    chance = np.random.default_rng(0)
    scenes = defaultdict(lambda: chance.normal(size=768))
    async with session() as db:
        mine = select(Item).join(Task).where(Task.project_id == project.id).order_by(Item.key)
        for item, video in zip(await db.scalars(mine), videos, strict=True):
            item.meta = {"video": video, "camera": "front"} if video else {}
            item.key = f"{video}/{item.key}" if video else item.key
            if alike is not None:
                noise = chance.normal(size=768) * np.sqrt(1 / alike - 1)
                vector = scenes[video or item.key] + noise
                more = {"dataset_id": item.dataset_id, "way": way, "model": model}
                db.add(ItemEmbedding(item_id=item.id, embedding=vector.tolist(), **more))
        await db.commit()


def of(options: dict) -> dict:
    """Return a request about an export with these options, whose tasks nobody has done."""
    return {"format": "coco", "options": {"states": ["todo"], "splits": SPLITS} | options}


@pytest.mark.parametrize("by", ["metadata:video", "folder"])
async def test_pictures_of_a_video_stay_together(world: World, by: str):
    """Given ten videos and some pictures without one, no video is in two splits."""
    owner = await world.person("owner")
    project = await world.project(owner, images=36)
    videos = [f"v{i % 10}" for i in range(30)] + [None] * 6
    await film(project, videos)
    path = f"/projects/{project.id}/exports"

    found = await owner.post(f"{path}/splits", of({"keep_together": by}))
    export = await make(
        world, owner, project, "openannotate", **of({"keep_together": by})["options"]
    )

    records = await records_of(owner, export)
    where = defaultdict(set)
    for key, record in records.items():
        where[record["item"]["metadata"].get("video") or key].add(record["split"])
    assert all(len(splits) == 1 for splits in where.values())
    in_val = [r for r in records.values() if r["split"] == "val"]
    whole = {video for r in in_val if (video := r["item"]["metadata"].get("video"))}
    assert len(whole) == 2, "a fifth of ten"
    assert found["parts"][1] == {"name": "val", "items": len(in_val), "groups": 2}
    assert found["largest"] == {"name": "v9", "items": 3} and found["alike"] is None
    assert found["seed"] == export["options"]["seed"]

    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    assert json.loads(archive.read("export.json"))["keep_together"] == by
    assert "are in the same split" in archive.read("README.txt").decode()


async def test_videos_stay_where_they_were(world: World):
    """Given more videos after an export, the next one has the first ones in the same splits."""
    owner = await world.person("owner")
    project = await world.project(owner, images=60, review_percent=0)
    await film(project, [f"v{i // 6}" for i in range(60)])
    options = {"splits": SPLITS, "keep_together": "metadata:video"}
    for _ in range(12):
        await do_task(owner, project, box())
    first = await make(world, owner, project, "openannotate", **options)
    for _ in range(48):
        await do_task(owner, project, box())
    second = await make(world, owner, project, "openannotate", **options)

    before, after = await records_of(owner, first), await records_of(owner, second)
    assert len(before) == 12 and len(after) == 60
    assert {k: r["split"] for k, r in before.items()} == {k: after[k]["split"] for k in before}
    assert first["options"]["seed"] == second["options"]["seed"]


async def test_the_shares_come_out_right_with_few_videos(world: World):
    """Given ten videos of different length, splits are as close to their shares as they can be."""
    owner = await world.person("owner")
    project = await world.project(owner, images=100)
    lengths = [19, 17, 14, 12, 10, 9, 7, 6, 4, 2]
    await film(project, [f"v{i}" for i, n in enumerate(lengths) for _ in range(n)])
    thirds = [("train", 0.7), ("val", 0.2), ("test", 0.1)]
    splits = [{"name": name, "share": share} for name, share in thirds]
    body = of({"splits": splits, "keep_together": "metadata:video"})
    found = await owner.post(f"/projects/{project.id}/exports/splits", body)
    assert [p["items"] for p in found["parts"]] == pytest.approx([70, 20, 10], abs=2)
    # Without a seed of its own, an export of single pictures is divided as it always was.
    plain = await owner.post(f"/projects/{project.id}/exports/splits", of({}))
    assert plain["seed"] == 0 and sum(p["groups"] for p in plain["parts"]) == 0


async def test_only_what_pictures_share_is_offered(world: World):
    """Given videos, one camera for all, and names of classes, only what divides them is offered."""
    owner = await world.person("owner")
    project = await world.project(owner, images=12)
    await film(project, [f"v{i % 4}" for i in range(12)])
    async with session() as db:
        mine = select(Item).join(Task).where(Task.project_id == project.id)
        for i, item in enumerate(await db.scalars(mine.order_by(Item.key))):
            item.meta = item.meta | {"taken": i, "shows": ["Car", "Person"][i % 2], "at": [i]}
        await db.commit()
    offered = await owner.post(f"/projects/{project.id}/exports/keep-together", of({}))
    assert offered == [
        {"by": "folder", "groups": 4, "items": 12, "is_label": False},
        {"by": "metadata:video", "groups": 4, "items": 12, "is_label": False},
        {"by": "metadata:shows", "groups": 2, "items": 12, "is_label": True},
    ]


async def test_a_split_that_checks_nothing_is_said(world: World):
    """Given frames of videos, val has near copies of train until each video is kept together."""
    owner = await world.person("owner")
    project = await world.project(owner, images=100)
    await film(project, [f"v{i % 10}" for i in range(100)], alike=0.99)
    path = f"/projects/{project.id}/exports/splits"
    alone = await owner.post(path, of({}))
    checked = alone["parts"][1]["items"]
    assert alone["alike"] == {"checked": checked, "alike": checked, "is_much": True}
    assert alone["remedy"]["by"] == "folder" and alone["remedy"]["alike"] == 0
    together = await owner.post(path, of({"keep_together": "folder"}))
    assert together["alike"]["alike"] == 0 and together["remedy"] is None


async def test_pictures_that_are_only_similar_are_no_problem(world: World):
    """Given pictures of one kind, such as receipts, none is almost the same as another."""
    owner = await world.person("owner")
    project = await world.project(owner, images=100)
    await film(project, ["receipts"] * 100, alike=0.93)
    found = await owner.post(f"/projects/{project.id}/exports/splits", of({}))
    assert found["alike"]["alike"] == 0 and not found["alike"]["is_much"]


async def test_a_voice_in_both_parts_is_said(world: World):
    """Given ten people with ten recordings each, a split is fair when each is in one part."""
    owner = await world.person("owner")
    project = await world.project(owner, images=100)
    people = [f"p{i % 10}" for i in range(100)]
    await film(project, people, alike=0.8, way="voice", model=voice.MODEL)
    async with session() as db:
        mine = select(Task.item_id).where(Task.project_id == project.id)
        await db.execute(update(Item).where(Item.id.in_(mine)).values(modality="audio"))
        await db.commit()
    path = f"/projects/{project.id}/exports/splits"
    found = await owner.post(path, of({}))
    assert found["alike"]["is_much"] and found["alike"]["alike"] == found["alike"]["checked"]
    assert found["remedy"]["alike"] == 0


async def test_the_database_divides_as_python_does(world: World):
    """Given keys in any script, counting splits in the database gives what an export has."""
    project = await world.project(images=200)
    async with session() as db:
        mine = select(Item).join(Task).where(Task.project_id == project.id)
        items = (await db.scalars(mine)).all()
        for i, item in enumerate(items):
            item.key = f"bücher/{i}/写真 {i}.jpg"
        await db.commit()
        splits = [Split(name=n, share=s) for n, s in (("a", 0.5), ("b", 0.3), ("c", 0.2))]
        ids = select(Task.item_id).where(Task.project_id == project.id)
        found = await counts(db, ids, splits, 7, None)
    wanted = [part_at(splits, place_of(7, item.key)) for item in items]
    assert {p.name: p.items for p in found} == {n: wanted.count(n) for n in "abc"}
