"""Found objects are looked at one by one, and what people say about them counts."""

import io
import uuid

from PIL import Image, ImageDraw
from sqlalchemy import select

from openannotate_server import reports, suggestions, work
from openannotate_server.db import session
from openannotate_server.models import Assignment, Item, Project, Task
from openannotate_server.protocol import PredictedLabel
from tests.world import Person, World


def found(x: float, sure: float, class_id: str = "car", size: float = 50) -> PredictedLabel:
    """Return a box that a model suggests."""
    data = {"x": x, "y": 10, "w": size, "h": size}
    return PredictedLabel(class_id=class_id, kind="bbox", data=data, confidence=sure)


async def tasks_of(project: Project) -> list[uuid.UUID]:
    """Return the tasks of a project in the order of its items."""
    async with session() as db:
        query = select(Task.id).join(Item).where(Task.project_id == project.id)
        return list(await db.scalars(query.order_by(Item.key)))


async def suggest(
    project: Project, *pictures: list[PredictedLabel], run: str = "08:00:00", finished: bool = False
) -> list[uuid.UUID]:
    """Let a model suggest these for the first pictures of a project, and return their tasks."""
    tasks = (await tasks_of(project))[: len(pictures)]
    async with session() as db:
        origin = f"Finder · 2027-01-01 {run} UTC"
        answers = dict(zip(tasks, pictures, strict=True))
        await suggestions.save(db, project.id, "Finder", origin, answers, finished=finished)
        await db.commit()
    return tasks


async def counts(person: Person, project: Project, class_id: str = "car") -> dict:
    """Return what the page says about a class."""
    answer = await person.get(f"/projects/{project.id}/objects")
    return next(c for c in answer["classes"] if c["class_id"] == class_id)


async def page(person: Person, project: Project, class_id: str = "car", **more) -> list[dict]:
    """Return the next objects somebody gets."""
    asked = {"class_id": class_id} | more
    return await person.post(f"/projects/{project.id}/objects/next", asked)


async def test_the_least_sure_come_first_and_some_by_chance(world: World):
    """Given 40 objects, a page of 8 has the six least sure ones and two others, and a second
    person gets none of them.
    """
    rosa, tom = await world.person("reviewer", "Rosa"), await world.person("reviewer", "Tom")
    project = await world.project(rosa, tom, images=4)
    sureness = [round(0.1 + i * 0.02, 2) for i in range(40)]
    await suggest(project, *([found(i, s) for i, s in enumerate(sureness[n::4])] for n in range(4)))
    assert (await counts(rosa, project))["left"] == 40

    first = await page(rosa, project, limit=8)
    assert len({o["id"] for o in first}) == 8
    assert len([o for o in first if o["confidence"] < 0.25]) >= 6
    second = await page(rosa, project, limit=8, besides=[o["id"] for o in first])
    others = await page(tom, project, limit=8)
    seen = [o["id"] for o in first + second + others]
    assert len(set(seen)) == 24


async def test_pictures_that_people_label_are_left_out(world: World):
    """Given suggestions for 30 pictures, those that somebody has, and those that people label
    without seeing suggestions, have no objects to check.
    """
    rosa, ann = await world.person("reviewer", "Rosa"), await world.person("annotator", "Ann")
    project = await world.project(rosa, ann, images=30, blind_percent=50)
    tasks = await suggest(project, *([found(0, 0.5)] for _ in range(30)))
    shown = {t for t in tasks if not work.is_blind(project, t)}
    assert 0 < len(shown) < 30
    taken = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    shown -= {uuid.UUID(taken)}
    assert (await counts(rosa, project))["left"] == len(shown)
    assert {uuid.UUID(o["task_id"]) for o in await page(rosa, project)} == shown


async def test_a_tile_shows_the_object_and_what_is_around_it(world: World):
    """Given a red square at the edge of a picture, its tile has it where the outline says, and
    nobody gets another part of the picture with the same address.
    """
    rosa = await world.person("reviewer", "Rosa")
    project = await world.project(rosa, images=1)
    (task_id,) = await suggest(project, [found(590, 0.5)])
    picture = Image.new("RGB", (640, 480), "white")
    ImageDraw.Draw(picture).rectangle((590, 10, 639, 59), fill="red")
    async with session() as db:
        item_id = (await db.get_one(Task, task_id)).item_id
    await world.picture(item_id, picture)

    await counts(rosa, project)
    (shown,) = await page(rosa, project, side=160)
    left, top, width, height = shown["near"]["box"]
    assert (left + width, width, height) == (640, 85, 85)
    answer = await world.client().get(shown["near"]["url"])
    assert answer.status_code == 200, answer.text
    tile = Image.open(io.BytesIO(answer.content)).convert("RGB")
    assert tile.size == (85, 85)  # it is never made larger than it is
    at = tile.getpixel((590 - left + 25, 10 - top + 25))
    assert at[0] > 200 and at[1] < 60
    assert min(tile.getpixel((5, 80))) > 200
    other = shown["near"]["url"].replace("box=555", "box=100")
    assert other != shown["near"]["url"]
    assert (await world.client().get(other)).status_code == 403


async def test_what_somebody_said_is_kept_and_can_be_taken_back(world: World):
    """Given decisions about three objects, they are counted and not shown again, and taking one
    back brings it back.
    """
    rosa = await world.person("reviewer", "Rosa")
    project = await world.project(rosa, images=1)
    await suggest(project, [found(0, 0.3), found(100, 0.5), found(200, 0.7), found(300, 0.9)])
    await counts(rosa, project)
    a, b, c, d = [o["id"] for o in await page(rosa, project, limit=4)]
    decide = f"/projects/{project.id}/objects/decide"
    await rosa.post(decide, {"ids": [a], "verdict": "right"})
    await rosa.post(decide, {"ids": [b], "verdict": "wrong"})
    await rosa.post(decide, {"ids": [c], "verdict": "other", "class_id": "person"})
    assert [o["id"] for o in await page(rosa, project)] == [d]
    await rosa.post(decide, {"ids": [b], "verdict": None})
    assert {o["id"] for o in await page(rosa, project)} == {b, d}
    await rosa.post(decide, {"ids": [d], "verdict": "other"}, expect=422)


async def opened(person: Person, project: Project) -> dict[int, dict]:
    """Return the labels somebody starts from in their next picture, by their left edge."""
    work = await person.post(f"/projects/{project.id}/next", {})
    return {int(a["data"]["x"]): a for a in work["annotations"]}


async def decide(
    person: Person, project: Project, verdict: str | None, *ids: str, **more
) -> list[str]:
    """Say something about objects, and return those it came too late for."""
    said = {"ids": list(ids), "verdict": verdict} | more
    return (await person.post(f"/projects/{project.id}/objects/decide", said))["gone"]


def by_place(objects: list[dict]) -> dict[int, str]:
    """Return the ids of objects by their left edge."""
    return {round(o["rings"][0][0][0]): o["id"] for o in objects}


async def test_people_start_from_what_was_decided(world: World):
    """Given one object each that is right, wrong, of another class and not decided, whoever opens
    the picture has the first confirmed, not the second, the third changed and the last as a
    suggestion, and what the model said is still there.
    """
    rosa, ann = await world.person("reviewer", "Rosa"), await world.person("annotator", "Ann")
    project = await world.project(rosa, ann, images=1)
    (task_id,) = await suggest(
        project, [found(0, 0.3), found(100, 0.5), found(200, 0.7), found(300, 0.9)]
    )
    await counts(rosa, project)
    at = by_place(await page(rosa, project))
    assert await decide(rosa, project, "right", at[0]) == []
    await decide(rosa, project, "wrong", at[100], at[300])
    await decide(rosa, project, "other", at[200], class_id="person")
    await decide(rosa, project, None, at[300])

    labels = await opened(ann, project)
    assert {x: (a["class_id"], a["edited"]) for x, a in labels.items()} == {
        0: ("car", True),
        200: ("person", True),
        300: ("car", False),
    }
    async with session() as db:
        sets = (await db.scalars(select(Assignment).where(Assignment.task_id == task_id))).all()
        raw = next(a for a in sets if (a.origin or "").startswith("Finder"))
        said = (await work.labels_of_all(db, [raw]))[raw.id]
    assert [(a.class_id, a.edited) for a in said] == [("car", False)] * 4
    # Somebody works on the picture now, so a decision about it comes too late.
    assert await decide(rosa, project, "wrong", at[300]) == [at[300]]


async def test_a_later_run_leaves_alone_what_people_checked(world: World):
    """Given decisions, a second run that finds most of the objects again, slightly elsewhere, asks
    about the new one only, and people start from what was decided.
    """
    rosa, ann = await world.person("reviewer", "Rosa"), await world.person("annotator", "Ann")
    project = await world.project(rosa, ann, images=1)
    places = (0, 100, 200, 300)
    await suggest(project, [found(x, 0.5) for x in places])
    await counts(rosa, project)
    at = by_place(await page(rosa, project))
    await decide(rosa, project, "right", at[0], at[300])
    await decide(rosa, project, "wrong", at[100])
    await decide(rosa, project, "other", at[200], class_id="person")

    # It does not find the last one any more, and calls the third what people called it.
    second = [found(3, 0.6), found(103, 0.6), found(203, 0.6, "person"), found(400, 0.6)]
    await suggest(project, second, run="09:00:00")
    await reports.compute_again(project.id, "objects")
    await world.run_jobs()
    assert await counts(rosa, project) == {
        "class_id": "car",
        **{"left": 1, "right": 2, "wrong": 1, "other": 0},
    }
    assert (await counts(rosa, project, "person"))["right"] == 1
    assert list(by_place(await page(rosa, project))) == [400]
    labels = await opened(ann, project)
    assert {x: (a["class_id"], a["edited"]) for x, a in labels.items()} == {
        0: ("car", True),
        200: ("person", True),
        300: ("car", True),
        400: ("car", False),
    }
