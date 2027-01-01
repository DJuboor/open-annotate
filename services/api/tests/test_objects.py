"""Found objects are looked at one by one, and what people say about them counts."""

import asyncio
import io
import uuid
from collections import Counter

import pytest
from PIL import Image, ImageDraw
from sqlalchemy import select

from openannotate_server import reports, suggestions, work
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    Assignment,
    FoundObject,
    Item,
    Project,
    Task,
    new_id,
)
from openannotate_server.object_quality import Share
from openannotate_server.protocol import PredictedLabel
from tests.servers import serve
from tests.test_exports import make, records_of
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


async def test_asking_twice_at_once_gives_the_same_objects(world: World):
    """Given requests of one person at the same moment, none of them says that nothing is left."""
    rosa = await world.person("reviewer", "Rosa")
    project = await world.project(rosa, images=1)
    await suggest(project, [found(0, 0.3), found(100, 0.5)])
    await counts(rosa, project)
    pages = await asyncio.gather(*(page(rosa, project) for _ in range(6)))
    assert [len(p) for p in pages] == [2] * 6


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
    cars = await counts(rosa, project)
    assert [cars[k] for k in ("left", "right", "wrong", "other")] == [1, 2, 1, 0]
    assert (await counts(rosa, project, "person"))["right"] == 1
    assert list(by_place(await page(rosa, project))) == [400]
    labels = await opened(ann, project)
    assert {x: (a["class_id"], a["edited"]) for x, a in labels.items()} == {
        0: ("car", True),
        200: ("person", True),
        300: ("car", True),
        400: ("car", False),
    }


async def finished_by_people(project: Project, cars: dict[uuid.UUID, list[int]]) -> None:
    """Finish pictures with cars at these places, as somebody who started from nothing."""
    async with session() as db:
        for task_id, places in cars.items():
            where = {"task_id": task_id, "project_id": project.id}
            final = Assignment(id=new_id(), **where, stage="annotate", state="submitted", version=1)
            db.add(final)
            await db.flush()
            task = await db.get_one(Task, task_id)
            task.state, task.final_assignment_id = "done", final.id
            for x in places:
                box = {"x": x, "y": 10, "w": 50, "h": 50}
                label = {"id": new_id(), "class_id": "car", "kind": "bbox", "data": box}
                db.add(Annotation(assignment_id=final.id, **where, **label))
        await db.commit()


async def test_how_good_a_model_is_equals_a_count_by_hand(world: World):
    """Given decisions about the least sure objects and some by chance, and pictures that people
    labeled without seeing suggestions, both shares are what a count by hand gives.
    """
    rosa = await world.person("manager", "Rosa")
    project = await world.project(rosa, images=80, blind_percent=40)
    tasks = await tasks_of(project)
    blind = {t for t in tasks if work.is_blind(project, t)}
    # In every picture the model finds the car at 0 and is right about it when it is sure. People
    # find it too where they look without suggestions, and another one in every third picture.
    pictures = [[found(0, (i + 1) / 100), found(300, 0.9, "person")] for i in range(80)]
    await suggest(project, *pictures)
    await counts(rosa, project)
    people = {t: [4, 200] if i % 3 == 0 else [4] for i, t in enumerate(tasks) if t in blind}
    await finished_by_people(project, people)

    shown = await page(rosa, project, limit=24)
    bad = [o["id"] for o in shown if o["confidence"] < 0.3]
    await decide(rosa, project, "wrong", *bad)
    await decide(rosa, project, "right", *(o["id"] for o in shown if o["id"] not in bad))
    async with session() as db:
        rows = (
            await db.scalars(
                select(FoundObject).where(
                    FoundObject.project_id == project.id, FoundObject.class_id == "car"
                )
            )
        ).all()
    first = min(f.draw for f in rows if f.verdict is None)
    chance = [f for f in rows if f.draw < first]
    assert 6 <= len(chance) < 24

    await reports.outdate(project.id, "objects")
    said = await counts(rosa, project)
    precision, recall = said["precision"], said["recall"]
    assert (precision["right"], precision["total"]) == (
        sum(f.verdict == "right" for f in chance),
        len(chance),
    )
    there = sum(len(places) for places in people.values())
    assert (recall["right"], recall["total"]) == (len(people), there)
    assert recall["low"] < len(people) / there < recall["high"]
    assert not recall["reaches"]


@pytest.mark.parametrize(
    ("pictures", "range_"),
    [
        # One object each: 90 of 100 is the plain Wilson interval.
        ([(1, 1)] * 90 + [(0, 1)] * 10, (0.826, 0.945)),
        # The same share in ten pictures that are all right or all wrong says much less.
        ([(10, 10)] * 9 + [(0, 10)], (0.631, 0.979)),
        # Nobody made a mistake, which promises less than that there are none.
        ([(1, 1)] * 20, (0.839, 1.0)),
    ],
)
def test_a_range_counts_pictures(pictures, range_):
    share = Share.of(pictures)
    assert (share.low, share.high) == pytest.approx(range_, abs=0.001)


async def test_from_a_run_over_checking_to_finished_pictures(world: World):
    """Given a model that finds every car, and marks a wrong one in each picture that it is less
    sure of, checking until both numbers reach the goal finishes the pictures that are left with
    the right labels. They can be told apart everywhere, and opened again all at once.
    """
    rosa = await world.person("manager", "Rosa")
    owner = await world.person("owner", "Olga")
    project = await world.project(rosa, owner, images=130)
    here = f"/projects/{project.id}"
    await rosa.patch(here, {"workflow": {"object_goal": 0.7}})
    await finished_by_people(project, {t: [0] for t in (await tasks_of(project))[:30]})

    async def answer(call):
        if call.path == "/capabilities":
            can = {"task": "detect", "modalities": ["image"], "kinds": ["bbox"], "model": "1"}
            return 200, {"protocol": 1, "capabilities": [can]}
        boxes = [found(0, 0.9), found(300, 0.2)]
        return 200, {"labels": [b.model_dump(mode="json") for b in boxes]}

    async with serve(answer) as url:
        model = {"name": "Finder", "kind": "http", "url": url}
        model = await owner.post(f"/orgs/{world.org.id}/models", model, expect=201)
        for finished in (True, False):
            asked = {"model_connection_id": model["id"], "finished": finished}
            await rosa.post(f"{here}/suggestions", asked, expect=202)
            await world.run_jobs()

    await counts(rosa, project)
    await rosa.post(f"{here}/objects/finish", {}, expect=409)
    while True:
        await reports.outdate(project.id, "objects")
        now = await rosa.get(f"{here}/objects")
        if now["finishing"]["is_ready"]:
            break
        shown = await page(rosa, project, limit=40)
        for verdict, place in (("right", 0), ("wrong", 300)):
            of_it = [o["id"] for o in shown if round(o["rings"][0][0][0]) == place]
            if of_it:
                await decide(rosa, project, verdict, *of_it)
    about = now["finishing"]
    assert about["unchecked"] > 0
    await rosa.post(f"{here}/objects/finish", {}, expect=202)
    await world.run_jobs()

    by_checking = {"finished_by_model": True, "origin": work.CHECKED}
    async with session() as db:
        finals = (
            await db.scalars(
                select(Assignment)
                .join(Task, Task.final_assignment_id == Assignment.id)
                .where(Task.project_id == project.id, Assignment.origin == work.CHECKED)
            )
        ).all()
        labels = await work.labels_of_all(db, finals)
    assert len(finals) == about["pictures"]
    # Nobody looked at all of them, but the wrong ones were all found before the sure ones.
    assert all([round(a.data["x"]) for a in some] == [0] for some in labels.values())
    assert {a.edited for some in labels.values() for a in some} == {True, False}
    kept = {t for t in await tasks_of(project) if work.blind_from(t) < 5}
    async with session() as db:
        left = select(Task.id).where(Task.project_id == project.id, Task.state == "todo")
        assert {*await db.scalars(left)} <= kept

    rows = (await rosa.post(f"{here}/tasks/query", {"filter": by_checking}))["items"]
    assert {row["finished_by"] for row in rows} == {work.CHECKED}
    lines = await records_of(rosa, await make(world, rosa, project, "openannotate"))
    told = Counter(line["finished_by"] for line in lines.values())
    assert told == {work.CHECKED: len(finals), None: 30}
    done = str(finals[0].task_id)
    assert (await rosa.get(f"/tasks/{done}/history"))[-1]["action"] == "accept_objects"
    await rosa.post(f"{here}/tasks/edit", {"action": "reopen", "filter": by_checking})
    await world.run_jobs()
    again = (await rosa.get(f"{here}/objects"))["finishing"]
    assert again == about
