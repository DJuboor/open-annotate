"""Found objects are looked at one by one, and what people say about them counts."""

import io
import uuid

from PIL import Image, ImageDraw
from sqlalchemy import select

from openannotate_server import suggestions, work
from openannotate_server.db import session
from openannotate_server.models import Item, Project, Task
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
