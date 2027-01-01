"""The task engine, exercised through the API the editors use."""

import asyncio
import copy
from datetime import UTC, datetime, timedelta
from types import SimpleNamespace
from typing import Any

import pytest
from sqlalchemy import func, select, update

from openannotate_server import work
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.events import EVENTS
from openannotate_server.labels import LabelSchema, Segment
from openannotate_server.models import (
    Annotation,
    Assignment,
    DailyStat,
    Item,
    Ontology,
    OntologyVersion,
    Project,
    Task,
    Webhook,
    WebhookDelivery,
    new_id,
)
from tests.test_quality import answer
from tests.world import CARS, World, box, statements, uid

RATING = {
    "questions": [
        {
            "id": "helpful",
            "title": "Helpful?",
            "type": "rating",
            "scope": "response",
            "required": True,
            "explain": True,
        }
    ]
}
CHAT = {
    "messages": [{"role": "user", "content": "Hi"}],
    "responses": [
        {"id": "a", "content": "Hello", "model": "secret-model-1"},
        {"id": "b", "content": "Yo", "model": "secret-model-2"},
    ],
}


async def _label(person, project, *boxes, stage="annotate", active_ms=0):
    """Take the next task, save boxes on it and submit it. Returns the task id."""
    space = await person.post(f"/projects/{project.id}/next", {"stage": stage})
    task_id = space["task"]["id"]
    body = {"base_version": space["work"]["version"], "upserts": list(boxes) or [box()]}
    done = await person.post(f"/tasks/{task_id}/submit", body | {"active_ms": active_ms})
    assert done["problems"] == []
    return task_id


async def _task(task_id) -> Task:
    async with session() as db:
        return await db.get_one(Task, task_id)


async def test_label_review_and_accept(world: World):
    """Given one label per item and full review, labels become final when a reviewer accepts."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)

    task_id = await _label(ann, project, box(1), box(2))
    assert (await _task(task_id)).state == "review"
    assert await ann.post(f"/projects/{project.id}/next", {}, expect=204) is None

    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert space["task"]["id"] == task_id and len(space["annotations"]) == 2
    done = await rev.post(f"/tasks/{task_id}/accept", {"base_version": 0})
    assert done == {"state": "done", "problems": [], "version": 0}

    task = await _task(task_id)
    async with session() as db:
        final = await db.get_one(Assignment, task.final_assignment_id)
        assert final.user_id == ann.id, "an untouched review keeps the annotator's labels"
        copies = select(func.count()).where(Annotation.task_id == task.id)
        assert await db.scalar(copies) == 2, "and copies nothing"
    history = await (await world.person("owner")).get(f"/tasks/{task_id}/history")
    assert [e["action"] for e in history] == ["submit", "accept"]


async def test_a_task_comes_with_a_small_picture(world: World):
    """Given an item with a thumbnail, its task has the address of it, and without one nothing."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=1)
    path = f"/projects/{project.id}/next"
    space = await ann.post(path, {})
    assert space["item"]["thumb_url"] is None
    async with session() as db:
        (await db.get_one(Item, uid(space["item"]["id"]))).thumb_key = "small"
        await db.commit()
    space = await ann.get(f"/tasks/{space['task']['id']}")
    assert "small" in space["item"]["thumb_url"]


async def test_reviewer_changes_keep_label_ids(world: World):
    """Given a reviewer moves one box and deletes another, both versions can be compared by id."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)
    kept, moved, removed = box(1), box(2), box(3)
    task_id = await _label(ann, project, kept, moved, removed)

    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    moved_again = moved | {"data": moved["data"] | {"x": 99}}
    changes = {"upserts": [moved_again], "deletes": [removed["id"]], "base_version": 0}
    await rev.post(f"/tasks/{task_id}/accept", changes)

    sets = await rev.get(f"/tasks/{task_id}/labels")
    by_stage = {s["stage"]: s for s in sets}
    assert by_stage["review"]["is_final"] and not by_stage["annotate"]["is_final"]
    before = {a["id"]: a["data"]["x"] for a in by_stage["annotate"]["annotations"]}
    after = {a["id"]: a["data"]["x"] for a in by_stage["review"]["annotations"]}
    assert before == {kept["id"]: 1, moved["id"]: 2, removed["id"]: 3}
    assert after == {kept["id"]: 1, moved["id"]: 99}


async def test_returned_work_comes_back_first_with_the_reason(world: World):
    """Given a reviewer returns work, its author gets it next, and the old labels are kept."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=2)
    task_id = await _label(ann, project, box(1))
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Too loose"})

    space = await ann.post(f"/projects/{project.id}/next", {})
    assert space["task"]["id"] == task_id
    assert space["returned_because"] == "Too loose" and space["work"]["state"] == "returned"

    redone = {
        "base_version": space["work"]["version"],
        "deletes": [space["annotations"][0]["id"]],
        "upserts": [box(7)],
    }
    await ann.post(f"/tasks/{task_id}/submit", redone)
    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert space["task"]["id"] == task_id, "it goes back to the reviewer who returned it"
    assert [a["data"]["x"] for a in space["annotations"]] == [7]
    history = await rev.get(f"/tasks/{task_id}/history")
    assert [e["action"] for e in history] == ["submit", "return", "submit"]
    assert [a["data"]["x"] for a in history[1]["annotations"]] == [1]

    async with session() as db:
        stats = await db.get_one(
            DailyStat, (project.id, datetime.now(UTC).date(), ann.id, "annotate")
        )
        assert (stats.submitted, stats.returned, stats.accepted) == (2, 1, 0)


async def test_work_counts_on_the_day_that_it_is_where_somebody_is(world: World):
    """Given two people on the two sides of the date line, each worked on the day it is there.

    What they finished today begins at their own midnight. A chart ends on its reader's day, for
    which counts what was done where the next day has begun already.
    """
    east, west = await world.person("annotator", "East"), await world.person("annotator", "West")
    project = await world.project(east, west, images=2, review_percent=0)
    days = {}
    for person, offset in ((east, 14 * 60), (west, -12 * 60)):
        await person.put("/me/clock", {"utc_offset": offset}, expect=204)
        await _label(person, project)
        days[person.id] = (datetime.now(UTC) + timedelta(minutes=offset)).date()
    assert days[east.id] > days[west.id]
    async with session() as db:
        found = select(DailyStat.user_id, DailyStat.day).where(DailyStat.project_id == project.id)
        assert dict((await db.execute(found)).all()) == days
    boss = await world.person("manager")
    only = {"since": str(days[west.id]), "until": str(days[west.id])}
    for offset, seen in ((14 * 60, {"West"}), (-12 * 60, {"East", "West"})):
        await boss.put("/me/clock", {"utc_offset": offset}, expect=204)
        report = await boss.get(f"/orgs/{world.org.id}/report", params=only)
        assert {p["user"]["name"] for p in report["people"]} == seen
        assert [day["submitted"] for day in report["days"]] == [len(seen)]
    midnight = datetime.combine(days[west.id], datetime.min.time(), UTC) + timedelta(hours=12)
    for ago, finished in ((timedelta(), 1), (timedelta(seconds=1), 0)):
        async with session() as db:
            mine = update(Assignment).where(Assignment.user_id == west.id)
            await db.execute(mine.values(submitted_at=midnight - ago))
            await db.commit()
        [row] = await west.get("/me/work")
        assert row["submitted_today"] == finished
    for person, offset in ((east, 14 * 60), (west, -12 * 60)):
        await boss.put("/me/clock", {"utc_offset": offset}, expect=204)
        found = await boss.get(f"/projects/{project.id}/stats")
        shown = found["days"]
        assert (shown[-1]["day"], shown[-1]["completed"]) == (str(days[person.id]), 2)
        assert {p["user"]["name"] for p in found["people"]} == {"East", "West"}
        assert sum(day["submitted"] for day in shown) == 2
        [active] = (await boss.get(f"/orgs/{world.org.id}/overview"))["activity"]
        assert sum(active["days"]) == 2
        members = await boss.get(f"/orgs/{world.org.id}/members")
        worked = {m["user"]["name"]: sum(m["recent"]) for m in members}
        assert (worked["East"], worked["West"]) == (1, 1)
        detail = await boss.get(f"/orgs/{world.org.id}/members/{east.id}")
        assert [day["day"] for day in detail["days"]] == [min(shown[-1]["day"], str(days[east.id]))]


async def test_only_the_person_whose_labels_are_chosen_gets_them_back(world: World):
    """Given two people who differ, one gets the task again, and it counts for nobody else."""
    ann, bob = await world.person("annotator", "Ann"), await world.person("annotator", "Bob")
    rev = await world.person("reviewer", "Rev")
    settings = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(ann, bob, rev, images=1, **settings)
    task_id = await _label(ann, project, box(1))
    await _label(bob, project, box(500))
    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    [bobs] = [s["assignment_id"] for s in space["others"] if s["user"]["name"] == "Bob"]
    body = {"comment": "Look again", "assignment_ids": [bobs]}
    await rev.post(f"/tasks/{task_id}/return", body)

    await ann.post(f"/projects/{project.id}/next", {}, expect=204)
    space = await bob.post(f"/projects/{project.id}/next", {})
    assert space["task"]["id"] == task_id and space["returned_because"] == "Look again"
    async with session() as db:
        returned = (DailyStat.project_id == project.id, DailyStat.returned > 0)
        stats = select(DailyStat.user_id, DailyStat.returned).where(*returned)
        assert (await db.execute(stats)).all() == [(bob.id, 1)]

    redone = {"base_version": space["work"]["version"], "upserts": [box(1)]}
    redone["deletes"] = [space["annotations"][0]["id"]]
    await bob.post(f"/tasks/{task_id}/submit", redone)
    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert len(space["others"]) == 2, "the other labels still count"


async def test_looking_at_an_undecided_task_says_whose_labels_are_shown(world: World):
    """Given two alike and one other, a look shows what a review starts from, and by whom."""
    people = [await world.person("annotator", name) for name in ("Ann", "Bob", "Cem")]
    rev = await world.person("reviewer", "Rev")
    settings = {"labels_per_item": 3, "review_percent": 100}
    project = await world.project(*people, rev, images=1, **settings)
    for person, x in zip(people, (1, 2, 500), strict=True):
        task_id = await _label(person, project, box(x))

    space = await rev.get(f"/tasks/{task_id}")
    [shown] = [s for s in space["others"] if s["assignment_id"] == space["shown"]]
    assert shown["user"]["name"] in ("Ann", "Bob") and shown["annotations"] == space["annotations"]

    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/accept", {"base_version": 0})
    assert (await rev.get(f"/tasks/{task_id}"))["shown"] is None, "now it is decided"


async def test_looking_at_a_task_that_somebody_has_begun_shows_their_work(world: World):
    """Given a suggestion, a look shows it until Ann saves a box, and then all that she has."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, boss, images=1)
    task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    of = {"task_id": uid(task_id), "project_id": project.id}
    model = Assignment(id=new_id(), stage="suggest", state="submitted", origin="Model", **of)
    await world.add(model)
    await world.add(Annotation(assignment_id=model.id, source="model", **of, **box(1)))
    assert [a["data"]["x"] for a in (await boss.get(f"/tasks/{task_id}"))["annotations"]] == [1]

    await ann.put(f"/tasks/{task_id}/annotations", {"base_version": 0, "upserts": [box(2)]})
    space = await boss.get(f"/tasks/{task_id}")
    assert [a["data"]["x"] for a in space["annotations"]] == [2]
    [shown] = [s for s in space["others"] if s["assignment_id"] == space["shown"]]
    assert shown["user"]["name"] == "Ann"


async def test_no_task_is_handed_out_twice(world: World):
    """Given twenty people asking at once, each open task goes to exactly one of them."""
    people = [await world.person("annotator", f"P{i}") for i in range(20)]
    project = await world.project(*people, images=15)
    spaces = await asyncio.gather(
        *(p.client.post(f"/api/v1/projects/{project.id}/next", json={}) for p in people)
    )
    taken = [s.json()["task"]["id"] for s in spaces if s.status_code == 200]
    assert len(taken) == len(set(taken)) == 15
    assert sorted(s.status_code for s in spaces)[-5:] == [204] * 5


async def test_consensus_waits_for_everybody_and_reviews_disputes(world: World):
    """Given three labels per item, disagreement sends the item to review and agreement ends it."""
    people = [await world.person("annotator", f"P{i}") for i in range(3)]
    rev = await world.person("reviewer", "Rev")
    settings = {"labels_per_item": 3, "review_percent": 0, "min_agreement": 0.8}
    project = await world.project(*people, rev, images=2, **settings)

    first = {await _label(p, project, box(5)) for p in people}
    assert len(first) == 1, "everybody gets the same item before the next one"
    task = await _task(first.pop())
    assert task.state == "done" and task.agreement == 1

    second = [await _label(p, project, box(x)) for p, x in zip(people, (1, 1, 300), strict=True)]
    task = await _task(second[0])
    assert task.state == "review" and task.agreement == pytest.approx(1 / 3)
    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert [a["data"]["x"] for a in space["annotations"]] == [1], "starts from the majority"
    assert len(space["others"]) == 3
    odd = next(s for s in space["others"] if s["annotations"][0]["data"]["x"] == 300)
    space = await rev.post(f"/tasks/{task.id}/base/{odd['assignment_id']}")
    assert [a["data"]["x"] for a in space["annotations"]] == [300]
    await rev.post(f"/tasks/{task.id}/accept", {"base_version": 0})
    assert str((await _task(task.id)).final_assignment_id) == odd["assignment_id"]


async def test_more_people_are_asked_before_a_reviewer(world: World):
    """Given two people who disagree, two more are asked, once, and only then a reviewer.

    Whoever takes their labels back before anybody came can still make that unnecessary.
    """
    rev = await world.person("reviewer", "Rev")
    ann, bob, cy, dee = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy", "Dee")]
    settings = {"labels_per_item": 2, "ask_more": 2, "review_percent": 0, "min_agreement": 0.4}
    project = await world.project(rev, ann, bob, cy, dee, images=3, **settings)

    async def found(task_id):
        task = await _task(task_id)
        assert await world.wrong_slots(project.id) == []
        return task.state, task.labels_wanted, task.open_slots

    async def all_label(task_ids, places):
        for person, x in zip((ann, bob), places, strict=True):
            task_ids.add(await _label(person, project, box(x)))
        assert await found(max(task_ids)) == ("todo", 4, 2)

    ids: set[str] = set()
    await all_label(ids, (1, 300))
    [first] = ids
    history = await rev.get(f"/tasks/{first}/history")
    assert [e["action"] for e in history] == ["submit", "submit", "ask_more"]
    await bob.post(f"/tasks/{first}/take-back", {})
    assert await found(first) == ("todo", 2, 0)
    await bob.post(f"/tasks/{first}/submit", {"base_version": 1, "upserts": [box(300)]})
    assert await found(first) == ("todo", 4, 2)

    # Four people of whom two pairs agree share too little, and nobody else is asked.
    for person, x in ((cy, 1), (dee, 300)):
        assert await _label(person, project, box(x)) == first
    assert await found(first) == ("review", 4, 1)

    await all_label(ids := set(), (1, 300))
    [second] = ids
    for person in (cy, dee):
        assert await _label(person, project, box(1)) == second
    assert await found(second) == ("done", 4, 0)


async def test_a_reviewer_decides_when_nobody_more_wants_to(world: World):
    """Given a dispute that three more people skip, it is not lost but goes to a reviewer."""
    people = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy", "Dee", "Eve")]
    settings = {"labels_per_item": 2, "ask_more": 1, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(*people, images=1, **settings)
    task_id = await _label(people[0], project, box(1))
    await _label(people[1], project, box(300))
    for person, state in zip(people[2:], ("todo", "todo", "review"), strict=True):
        await person.post(f"/projects/{project.id}/next", {})
        await person.post(f"/tasks/{task_id}/skip", {"reason": "Too blurry"})
        assert (await _task(task_id)).state == state
        assert await world.wrong_slots(project.id) == []


async def test_asking_twice_at_the_same_moment_gives_the_same_task(world: World):
    """Given items for several people, one person who asks from many windows gets one task."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=30, labels_per_item=3)
    at = f"/projects/{project.id}"
    spaces = await asyncio.gather(*(ann.post(f"{at}/next", {}) for _ in range(8)))
    first = {space["task"]["id"] for space in spaces}
    assert len(first) == 1
    pages = await asyncio.gather(*(ann.post(f"{at}/next-page", {"limit": 5}) for _ in range(8)))
    first_page = {row["task_id"] for row in pages[0]}
    assert len(first_page) == 5 and first < first_page
    assert all({row["task_id"] for row in page} == first_page for page in pages)


@pytest.mark.parametrize(("again", "state"), [("reopen", "done"), ("return", "review")])
async def test_only_what_a_reviewer_sent_back_goes_to_review_for_sure(
    world: World, again: str, state: str
):
    """Given a project that reviews nothing, a task that was only opened again is done at once."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=1, review_percent=0)
    task_id = await _label(ann, project, answer(True))
    edit = f"/projects/{project.id}/tasks/edit"
    if again == "return":
        await manager.post(edit, {"action": "send_to_review", "task_ids": [task_id]})
    await manager.post(edit, {"action": again, "reason": "Again", "task_ids": [task_id]})
    await _label(ann, project, answer(False))
    assert (await _task(task_id)).state == state


async def test_one_question_is_enough_for_a_dispute(world: World):
    """Given three questions and a limit of 50 %, two people who differ on one get a reviewer.

    Of five people, the four who say the same decide.
    """
    schema = {"questions": [{"id": q, "title": q, "type": "boolean"} for q in "abc"]}
    settings = {"schema": schema, "images": 1, "review_percent": 0, "min_agreement": 0.5}
    people = [await world.person("annotator", f"P{i}") for i in range(5)]
    for count, state, mean, least in ((2, "review", 2 / 3, 0), (5, "done", 2.6 / 3, 0.6)):
        some = people[:count]
        project = await world.project(*some, labels_per_item=count, **settings)
        for n, person in enumerate(some):
            answers = {"a": True, "b": n > 0, "c": False}
            task_id = await _label(person, project, *(answer(v, q) for q, v in answers.items()))
        task = await _task(task_id)
        assert task.state == state
        assert (task.agreement, task.least_agreement) == pytest.approx((mean, least))


async def test_labels_that_only_one_person_drew_need_a_reviewer(world: World):
    """Given the same answer, but boxes from one of two people, a reviewer decides at 50 %."""
    people = [await world.person("annotator", n) for n in ("Ann", "Ben")]
    settings = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(*people, images=1, **settings)
    task_id = await _label(people[0], project, box(1), box(300), answer(True))
    await _label(people[1], project, answer(True))
    task = await _task(task_id)
    assert (task.state, task.agreement, task.least_agreement) == ("review", 0.5, 0)


async def test_a_dispute_ends_when_a_reviewer_settles_it(world: World):
    """Given two tasks that people labeled differently, the one a reviewer accepted is settled."""
    people = [await world.person("annotator", f"P{i}") for i in range(2)]
    rev = await world.person("reviewer", "Rev")
    settings = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.8}
    project = await world.project(*people, rev, images=3, **settings)
    for x in (300, 300, 1):  # they agree about the last one
        tasks = [await _label(p, project, box(at)) for p, at in zip(people, (1, x), strict=True)]
        assert tasks[0] == tasks[1]

    async def disputed(**more):
        body = {"filter": {"disputed_below": 0.8, **more}}
        found = await rev.post(f"/projects/{project.id}/tasks/query", body)
        return {t["id"] for t in found["items"]}

    before = await disputed()
    assert len(before) == 2
    task_id = (await rev.post(f"/projects/{project.id}/next", {"stage": "review"}))["task"]["id"]
    await rev.post(f"/tasks/{task_id}/accept", {"base_version": 0})
    assert await disputed() == before - {task_id}
    assert await disputed(or_settled=True) == before


async def test_saves_from_two_windows_do_not_overwrite_each_other(world: World):
    """Given a save based on an old version, it is refused and nothing is lost."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=1)
    space = await ann.post(f"/projects/{project.id}/next", {})
    path = f"/tasks/{space['task']['id']}/annotations"
    first = box(1)
    saved = await ann.put(path, {"base_version": 0, "upserts": [first]})
    assert saved == {"version": 1, "annotation_count": 1}
    problem = await ann.put(path, {"base_version": 0, "upserts": [box(2)]}, expect=409)
    assert problem["code"] == "version_conflict"
    again = await ann.put(path, {"base_version": 1, "upserts": [first, box(2)]})
    assert again == {"version": 2, "annotation_count": 2}, "repeating a label does not copy it"


async def test_a_label_that_comes_back_has_its_place_again(world: World):
    """Given a label that was deleted and brought back, the order and so the numbers stay."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=1)
    path = f"/tasks/{(await ann.post(f'/projects/{project.id}/next', {}))['task']['id']}"
    first, second = box(1), box(2)
    for version, change in enumerate(
        ({"upserts": [first]}, {"upserts": [second]}, {"deletes": [first["id"]]})
    ):
        await ann.put(f"{path}/annotations", {"base_version": version} | change)
    await ann.put(f"{path}/annotations", {"base_version": 3, "upserts": [first]})
    labels = (await ann.get(path))["annotations"]
    assert [a["id"] for a in labels] == [first["id"], second["id"]]


async def test_a_suggestion_can_be_confirmed_without_changing_it(world: World):
    """Given a suggestion, saving it as confirmed is remembered; saving it again is not enough."""
    ann = await world.person("annotator", "Ann")
    project = await world.project(ann, images=1)
    task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    suggestion = box() | {"source": "model", "confidence": 0.8}

    edited = []
    for version, confirmed in enumerate((False, False, True, False)):
        body = {"base_version": version, "upserts": [suggestion | {"edited": confirmed}]}
        await ann.put(f"/tasks/{task_id}/annotations", body)
        edited.append((await ann.get(f"/tasks/{task_id}"))["annotations"][0]["edited"])
    assert edited == [False, False, True, True]


async def test_a_suggestion_that_a_model_goes_on_with_is_still_to_check(world: World):
    """Given a change, it counts as a person's, unless the editor says that nobody made it."""
    ann = await world.person("annotator", "Ann")
    project = await world.project(ann, images=1)
    task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    suggestion = box() | {"source": "model", "confidence": 0.8}

    edited = []
    changes = [{}, {"data": box(2)["data"], "edited": False}, {"data": box(3)["data"]}]
    for version, change in enumerate(changes):
        body = {"base_version": version, "upserts": [suggestion | change]}
        await ann.put(f"/tasks/{task_id}/annotations", body)
        edited.append((await ann.get(f"/tasks/{task_id}"))["annotations"][0]["edited"])
    assert edited == [False, False, True]


async def test_an_abandoned_task_returns_to_the_queue_and_can_be_resumed(world: World):
    """Given a lease that ran out, somebody else may take the task; until then it resumes."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=1)
    space = await ann.post(f"/projects/{project.id}/next", {})
    task_id = space["task"]["id"]
    await ann.put(f"/tasks/{task_id}/annotations", {"base_version": 0, "upserts": [box(1)]})
    assert await ben.post(f"/projects/{project.id}/next", {}, expect=204) is None

    async def expire():
        async with session() as db:
            past = datetime.now(UTC) - timedelta(minutes=1)
            await db.execute(
                update(Assignment)
                .where(Assignment.task_id == task_id, Assignment.state == "active")
                .values(lease_until=past)
            )
            await db.commit()
        await work.release_expired()

    await expire()
    assert (await _task(task_id)).open_slots == 1
    late = await ann.put(f"/tasks/{task_id}/annotations", {"base_version": 1, "upserts": [box(2)]})
    assert late["annotation_count"] == 2, "saving takes the task back while it is still free"

    await expire()
    space = await ben.post(f"/projects/{project.id}/next", {})
    assert space["task"]["id"] == task_id and space["annotations"] == []
    problem = await ann.put(f"/tasks/{task_id}/annotations", {"base_version": 2}, expect=409)
    assert problem["code"] == "not_yours"


async def test_what_another_tab_gave_back_is_still_theirs(world: World):
    """Given a task that one tab gave back, the other goes on, and hears who finished it."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=2)
    for how, body in (("skip", {"reason": "Dark"}), ("submit", {"base_version": 0})):
        task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
        await ann.post(f"/tasks/{task_id}/release", {}, expect=204)
        await ann.post(f"/tasks/{task_id}/{how}", body)
        refused = await ann.put(f"/tasks/{task_id}/annotations", {"base_version": 0}, expect=409)
        assert refused["code"] == ("already_skipped" if how == "skip" else "already_submitted")


async def test_missing_answers_block_submitting_but_are_saved(world: World):
    """Given a required rating for every response, submitting lists the ones left out."""
    ann = await world.person("annotator")
    project = await world.project(ann, contents=(CHAT,), schema=RATING)
    space = await ann.post(f"/projects/{project.id}/next", {})
    assert "secret-model" not in str(space), "model names are hidden to avoid bias"
    answer = {
        "id": str(new_id()),
        "class_id": "helpful",
        "kind": "answer",
        "data": {"value": 4, "target": "responses/a"},
    }
    path = f"/tasks/{space['task']['id']}"
    result = await ann.post(f"{path}/submit", {"base_version": 0, "upserts": [answer]})
    assert [p["field"] for p in result["problems"]] == [
        "helpful@responses/a",
        "helpful@responses/b",
    ]
    answer["data"]["note"] = "Friendly"
    other = answer | {
        "id": str(new_id()),
        "data": {"value": 1, "target": "responses/b", "note": "Rude"},
    }
    result = await ann.post(f"{path}/submit", {"base_version": 1, "upserts": [answer, other]})
    assert result == {"state": "review", "problems": [], "version": 2}


async def test_labels_that_the_schema_outgrew_have_to_be_corrected(world: World):
    """Given a finished and an open task when a class and an option go, only the open one stops.

    Whoever opens it is told the old names, and a filter finds both until their labels fit again.
    """
    manager = await world.person("manager")
    schema = copy.deepcopy(CARS)
    options = [{"id": "sun", "name": "Sunny"}, {"id": "rain", "name": "Raining"}]
    weather = {"id": "weather", "title": "Weather?", "type": "select", "options": options}
    schema["questions"].append(weather)
    project = await world.project(manager, images=3, schema=schema, review_percent=0)
    person, rain = box(class_id="person"), answer("rain", "weather")
    finished = await _label(manager, project, box(class_id="person"))
    await _label(manager, project, box())
    opened = (await manager.post(f"/projects/{project.id}/next"))["task"]["id"]
    body = {"base_version": 0, "upserts": [person, rain, box()]}
    await manager.put(f"/tasks/{opened}/annotations", body)

    narrower = copy.deepcopy(schema)
    del narrower["classes"][1], narrower["questions"][1]["options"][1]
    async with session() as db:
        old = await db.get_one(OntologyVersion, project.ontology_version_id)
        new = OntologyVersion(ontology_id=old.ontology_id, version=2, label_schema=narrower)
        db.add(new)
        await db.commit()
    await manager.post(f"/projects/{project.id}/ontology/{new.id}", params={"confirm": True})

    async def found() -> set[str]:
        query = {"filter": {"misfits": True}}
        page = await manager.post(f"/projects/{project.id}/tasks/query", query)
        return {task["id"] for task in page["items"]}

    assert await found() == {finished, opened}
    assert (await _task(finished)).state == "done"
    space = await manager.get(f"/tasks/{opened}")
    assert [(p["id"], p["name"]) for p in space["former_parts"]] == [
        ("person", "Person"),
        ("weather/rain", "Raining"),
    ]
    result = await manager.post(f"/tasks/{opened}/submit", {"base_version": 1})
    assert [(p["annotation_id"], p["field"]) for p in result["problems"]] == [
        (person["id"], "class_id"),
        (None, "weather"),
    ]
    person["class_id"], rain["data"] = "car", {"value": "sun"}
    body = {"base_version": 1, "upserts": [person, rain]}
    assert (await manager.post(f"/tasks/{opened}/submit", body))["problems"] == []
    assert await found() == {finished}


@pytest.mark.parametrize("stage", ["annotate", "review"])
async def test_answers_that_nobody_asks_for_are_left_out(world: World, stage: str):
    """Given answers to a question that is gone, and to two that a changed answer hides, one of
    them because of the other, finishing the work takes them away without a word."""

    def ask(id_: str, show_if: str | None = None) -> dict[str, Any]:
        shown = {"show_if": {"field": show_if, "any_of": [True]}} if show_if else {}
        return {"id": id_, "title": id_, "type": "boolean", "required": True} | shown

    def answer(question: str, value: bool) -> dict[str, Any]:
        return {"id": str(new_id()), "class_id": question, "kind": "answer"} | {
            "data": {"value": value}
        }

    manager = await world.person("manager")
    schema = {"questions": [ask("tone"), ask("why", "moves"), ask("one"), ask("moves", "one")]}
    project = await world.project(manager, images=1, schema=schema)
    task = (await manager.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    said = [answer(q, True) for q in ("tone", "one", "moves", "why")]
    work = {"base_version": 0, "upserts": said, "stage": "annotate"}
    if stage == "annotate":
        await manager.put(f"/tasks/{task}/annotations", work)
    else:
        await manager.post(f"/tasks/{task}/submit", work)
        await manager.post(f"/tasks/{task}/claim", {"stage": "review"})
    async with session() as db:
        old = await db.get_one(OntologyVersion, project.ontology_version_id)
        without = {"questions": schema["questions"][1:]}
        new = OntologyVersion(ontology_id=old.ontology_id, version=2, label_schema=without)
        db.add(new)
        await db.commit()
    await manager.post(f"/projects/{project.id}/ontology/{new.id}", params={"confirm": True})

    changed = said[1] | {"data": {"value": False}}
    act, version = ("submit", 1) if stage == "annotate" else ("accept", 0)
    body = {"base_version": version, "upserts": [changed]}
    assert (await manager.post(f"/tasks/{task}/{act}", body))["problems"] == []
    labels = (await manager.get(f"/tasks/{task}/labels"))[-1]["annotations"]
    assert [(a["class_id"], a["data"]["value"]) for a in labels] == [("one", False)]


def test_messages_after_the_first_mistake_need_no_answer():
    """Given a question that ends after an answer, only the messages up to there need one."""
    question = {"id": "step", "title": "Is it right?", "type": "boolean", "scope": "message"}
    schema = {"questions": [question | {"required": True, "stop_after": [False]}]}
    checker = SchemaChecker(LabelSchema.model_validate(schema))
    steps = {"messages": [{"role": "assistant", "content": f"Step {n}"} for n in range(4)]}

    def left(*values: bool) -> list[str]:
        answers = [
            SimpleNamespace(
                id=new_id(),
                class_id="step",
                kind="answer",
                attributes={},
                data={"value": value, "target": f"messages/{n}"},
            )
            for n, value in enumerate(values)
        ]
        return [m.field for m in checker.missing(answers, steps)]

    assert left(True) == ["step@messages/1", "step@messages/2", "step@messages/3"]
    assert left(True, False) == []


async def test_saying_whose_voice_it_is_does_not_check_the_words(world: World):
    """Given what a model heard, naming the speaker leaves it to be checked, and a word does not."""
    ann = await world.person("annotator")
    names = [{"id": n, "name": n, "color": "#0072B2", "kinds": ["segment"]} for n in ("a", "b")]
    project = await world.project(ann, images=1, schema={"classes": names})
    said = {"start_ms": 0, "end_ms": 900, "text": "Yes", "voice": 1}
    heard = {
        "id": str(new_id()),
        "class_id": "",
        "kind": "segment",
        "data": said,
        "source": "model",
    }
    task = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    edited = []
    changes = ({}, {"class_id": "a"}, {"class_id": "b"}, {"data": said | {"text": "Yes."}})
    for version, change in enumerate(changes):
        heard |= change
        await ann.put(f"/tasks/{task}/annotations", {"base_version": version, "upserts": [heard]})
        edited.append((await ann.get(f"/tasks/{task}"))["annotations"][0]["edited"])
    assert edited == [False, False, False, True]


@pytest.mark.parametrize(
    ("words", "text", "kept"),
    [
        ([(0, 400, "Hel"), (400, 900, "lo.")], "Hel lo.", True),
        ([(0, 400, "猫"), (400, 900, "が")], "猫が", True),
        ([(0, 400, "Hello")], "Hello there", False),  # changed by who does not know of words
        ([(400, 900, "Hello"), (300, 950, "there")], "Hello there", False),
        ([(0, 1400, "Hello")], "Hello", False),  # after the end
    ],
)
def test_words_that_do_not_fit_their_segment_are_left_out(words, text, kept):
    """Given words of a transcript with times, they stay if they say the same, in order, inside."""
    timed = [{"start_ms": a, "end_ms": b, "text": said} for a, b, said in words]
    segment = Segment(start_ms=0, end_ms=1000, text=text, words=timed)
    assert (segment.words is not None) == kept and segment.text == text


async def test_responses_are_judged_by_the_criteria_of_their_item(world: World):
    """Given a prompt with two criteria of its own and two responses, four answers are needed."""
    met = {"id": "met", "title": "Does it?", "type": "boolean", "scope": "criterion"}
    rubric = [
        {"id": "c1", "criterion": "Greets back", "points": 2},
        {"id": "c2", "criterion": "Is rude", "points": -5, "tags": ["axis:tone"]},
    ]
    ann = await world.person("annotator")
    schema = {"questions": [met | {"required": True}]}
    project = await world.project(ann, contents=(CHAT | {"rubric": rubric},), schema=schema)
    space = await ann.post(f"/projects/{project.id}/next", {"stage": "annotate"})
    assert space["item"]["content"]["rubric"] == rubric
    url = f"/tasks/{space['task']['id']}/submit"
    places = [f"responses/{r}/criteria/{c}" for c in ("c1", "c2") for r in "ab"]

    some = [answer(True, "met", place) for place in places[:2]]
    sent = await ann.post(url, {"base_version": space["work"]["version"], "upserts": some})
    assert [p["field"] for p in sent["problems"]] == [f"met@{place}" for place in places[2:]]
    rest = [answer(False, "met", place) for place in places[2:]]
    sent = await ann.post(url, {"base_version": sent["version"], "upserts": rest})
    assert sent["problems"] == []


async def test_people_who_label_see_the_metadata_chosen_for_them(world: World):
    """Given a project that shows one field, annotators get that one and managers get them all."""
    ann, owner = await world.person("annotator"), await world.person("owner")
    project = await world.project(ann, images=1, shown_fields=["prompt", "seed"])
    known = {"prompt": "A cat plays the piano", "true_label": "cat"}
    async with session() as db:
        await db.execute(update(Item).where(Item.org_id == project.org_id).values(meta=known))
        await db.commit()
    space = await ann.post(f"/projects/{project.id}/next", {})
    assert space["item"]["metadata"] == {"prompt": "A cat plays the piano"}
    assert (await owner.get(f"/tasks/{space['task']['id']}"))["item"]["metadata"] == known
    assert await owner.get(f"/projects/{project.id}/fields") == ["prompt", "true_label"]


async def test_a_new_answer_takes_the_place_of_the_old_one(world: World):
    """Given an answer, one with another id to the same question replaces it, for that response."""
    ann = await world.person("annotator")
    project = await world.project(ann, contents=(CHAT,), schema=RATING)
    space = await ann.post(f"/projects/{project.id}/next", {"stage": "annotate"})
    url = f"/tasks/{space['task']['id']}"

    def rate(response: str, value: int) -> dict:
        data = {"target": f"responses/{response}", "value": value, "note": "Because"}
        return {"id": str(new_id()), "class_id": "helpful", "kind": "answer", "data": data}

    saves = [[rate("a", 1), rate("b", 2)], [rate("a", 5)]]
    for version, upserts in enumerate(saves):
        await ann.put(f"{url}/annotations", {"base_version": version, "upserts": upserts})
    found = [a["data"] for a in (await ann.get(url))["annotations"]]
    assert {a["target"]: a["value"] for a in found} == {"responses/a": 5, "responses/b": 2}
    assert len(found) == 2

    twice = {"base_version": 2, "upserts": [rate("a", 3), rate("a", 4)]}
    assert "one answer" in (await ann.put(f"{url}/annotations", twice, expect=422))["message"]


async def test_every_task_has_its_own_order_of_responses(world: World):
    """Given 40 chats, either response stands first in many, and the item stays as it was."""
    ann, owner = await world.person("annotator"), await world.person()
    contents = tuple(CHAT for _ in range(40))
    project = await world.project(ann, contents=contents, schema=RATING)
    first = []
    for _ in range(40):
        space = await ann.post(f"/projects/{project.id}/next", {"skip_task_id": None})
        task_id = space["task"]["id"]
        same = await owner.get(f"/tasks/{task_id}")
        assert space["response_order"] == same["response_order"], "or nobody understands a note"
        assert [r["id"] for r in space["item"]["content"]["responses"]] == ["a", "b"]
        first.append(space["response_order"][0])
        await ann.post(f"/tasks/{task_id}/skip", {"reason": "Next"})
    assert 8 < first.count("a") < 32


async def test_relations_join_only_the_classes_they_may(world: World):
    """Given a relation whose end is of another class or was deleted, submitting says so."""
    drives = {"id": "drives", "name": "Drives", "source": ["person"], "target": ["car"]}
    drives["required"] = True
    ann = await world.person("annotator")
    project = await world.project(ann, images=1, schema=CARS | {"relations": [drives]})
    space = await ann.post(f"/projects/{project.id}/next", {})
    ana, car = box(class_id="person"), box()
    link = {"id": str(new_id()), "class_id": "drives", "kind": "relation"}
    link["data"] = {"source": car["id"], "target": ana["id"]}
    path, body = f"/tasks/{space['task']['id']}/submit", {"upserts": [ana, car, link]}
    result = await ann.post(path, body | {"base_version": 0})
    assert [p["message"] for p in result["problems"]] == [
        "Person needs “Drives”",
        "“Drives” must start at Person",
        "“Drives” must end at Car",
    ]
    link["data"] = {"source": ana["id"], "target": car["id"]}
    body = {"upserts": [link], "deletes": [car["id"]]}
    result = await ann.post(path, body | {"base_version": 1})
    assert [p["message"] for p in result["problems"]] == ["“Drives” joins a label that is gone"]
    result = await ann.post(path, {"base_version": 2, "upserts": [car]})
    assert result["state"] == "review" and result["problems"] == []


async def test_archived_projects_hand_out_no_tasks(world: World):
    """Given an archived project, no route gives anybody a task, and what is open can be saved."""
    owner = await world.person()
    project = await world.project(owner, images=3)
    path = f"/projects/{project.id}"
    done = (await owner.post(f"{path}/next", {}))["task"]["id"]
    await owner.post(f"/tasks/{done}/submit", {"base_version": 0})
    held = (await owner.post(f"{path}/next", {}))["task"]["id"]
    async with session() as db:
        is_free = (Task.project_id == project.id, Task.state == "todo", Task.open_slots == 1)
        free = str(await db.scalar(select(Task.id).where(*is_free)))
    await owner.patch(path, {"archived": True})

    people = {"action": "assign", "task_ids": [free], "user_ids": [str(owner.user.id)]}
    for route, body in {
        f"{path}/next": {},
        f"{path}/next-page": {},
        f"{path}/tasks/edit": people,
        f"/tasks/{free}/claim": {},
        f"/tasks/{done}/take-back": {},
    }.items():
        assert (await owner.post(route, body, 409))["code"] == "project_archived", route
    answers = {"tasks": [{"task_id": free}, {"task_id": held}]}
    refused, saved = await owner.post(f"{path}/answers", answers)
    assert "archived" in refused["error"] and saved["error"] is None

    await owner.patch(path, {"archived": False})
    assert (await owner.post(f"{path}/next", {}))["task"]["id"] == free


async def test_a_project_without_classes_and_questions_hands_out_no_tasks(world: World):
    """Given an empty label schema, no route gives anybody a task, and nothing waits for them.

    Once the project has a question it does. Where people talk with models, they need none.
    """
    ann = await world.person("annotator")
    empty = {"classes": []}
    project = await world.project(ann, images=2, schema=empty)
    path = f"/projects/{project.id}"
    async with session() as db:
        task = await db.scalar(select(Task).where(Task.project_id == project.id).limit(1))
        assert task is not None
        given = {"task_id": task.id, "project_id": project.id, "user_id": ann.id}
        task.open_slots = 0
        shown = Item.id.in_(select(Task.item_id).where(Task.project_id == project.id))
        await db.execute(update(Item).where(shown).values(thumb_key=Item.key))
        db.add(Assignment(**given, stage="annotate", state="assigned"))
        await db.commit()
    for route in (f"{path}/next", f"{path}/next-page", f"/tasks/{task.id}/claim"):
        refused = await ann.post(route, {}, 409)
        assert (
            refused["code"] == "nothing_to_label" and "a class or a question" in refused["message"]
        )
    [row] = await ann.get("/me/work")
    assert row["project_id"] == str(project.id) and row["up_next"] == []
    assert row["to_annotate"] == row["assigned_to_annotate"] == 0

    version = await world.add(
        OntologyVersion(
            ontology_id=(await world.add(Ontology(org_id=world.org.id, name="Q"))).id,
            version=1,
            label_schema={"questions": CARS["questions"]},
        )
    )
    async with session() as db:
        (await db.get_one(Project, project.id)).ontology_version_id = version.id
        await db.commit()
    [row] = await ann.get("/me/work")
    assert (row["to_annotate"], row["assigned_to_annotate"], len(row["up_next"])) == (1, 1, 1)
    assert (await ann.post(f"{path}/next", {}))["task"]["id"] == str(task.id)

    talk = await world.project(ann, contents=({"topic": "Tea"},), schema=empty, talk={"models": []})
    waiting = {row["project_id"]: row["to_annotate"] for row in await ann.get("/me/work")}
    assert waiting[str(talk.id)] == 1
    await ann.post(f"/projects/{talk.id}/next", {})


def test_required_values_that_change_along_a_track_are_checked_where_it_is_visible():
    """Given a track, a required value may be missing only in the keyframes that are hidden."""
    options = [{"id": "fully", "name": "Fully"}]
    seen = {"id": "seen", "name": "Seen", "type": "select", "required": True, "per_frame": True}
    schema = {
        "classes": [
            {
                "id": "car",
                "name": "Car",
                "color": "#e5484d",
                "kinds": ["bbox"],
                "attributes": [seen | {"options": options}],
            }
        ]
    }
    checker = SchemaChecker(LabelSchema.model_validate(schema))
    keyframes = [{"attributes": {"seen": "fully"}}, {"hidden": True}, {"attributes": {}}]
    track = SimpleNamespace(
        id=new_id(), class_id="car", kind="bbox", attributes={}, data={"keyframes": keyframes}
    )
    assert [m.field for m in checker.missing([track], None)] == ["seen"]
    keyframes[2]["attributes"]["seen"] = "fully"
    assert checker.missing([track], None) == []


async def test_a_long_track_is_saved_in_parts(world: World):
    """Given a saved track, the keyframes that are sent take the place of those in their frames."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=1, schema=CARS)
    space = await ann.post(f"/projects/{project.id}/next", {})
    path = f"/tasks/{space['task']['id']}/annotations"

    def at(frame: int, x: float) -> dict[str, Any]:
        return {"frame": frame, "shape": {"x": x, "y": 0, "w": 5, "h": 5}}

    track = box() | {"data": {"keyframes": [at(0, 1), at(1, 2), at(2, 3)], "end_frame": 2}}
    await ann.put(path, {"base_version": 0, "upserts": [track]})
    filled = at(1, 9) | {"computed": "filled"}
    change = {"id": track["id"], "keyframes": [filled], "gone": [2], "end_frame": 1}
    saved = await ann.put(path, {"base_version": 1, "tracks": [change]})
    assert saved["version"] == 2

    [label] = (await ann.get(f"/tasks/{space['task']['id']}"))["annotations"]
    assert [(k["frame"], k["shape"]["x"]) for k in label["data"]["keyframes"]] == [(0, 1), (1, 9)]
    assert [k.get("computed") for k in label["data"]["keyframes"]] == [None, "filled"]
    assert label["data"]["end_frame"] == 1
    wrong = change | {"keyframes": [{"frame": 1, "shape": {"x": 1}}]}
    refused = await ann.put(path, {"base_version": 2, "tracks": [wrong]}, 422)
    assert refused["code"] == "bad_label"
    unknown = change | {"id": str(new_id())}
    await ann.put(path, {"base_version": 2, "tracks": [unknown]}, 422)


async def test_labels_that_do_not_fit_the_schema_are_refused(world: World):
    """Given labels a correct editor never sends, saving names what is wrong."""
    ann = await world.person("annotator")
    options = [{"id": "rain", "name": "Rain"}, {"id": "none", "name": "Nothing", "alone": True}]
    seen = {"id": "seen", "title": "Seen?", "type": "multiselect", "options": options}
    better = {"id": "better", "title": "Better?", "type": "preference", "max": 1, "tie": False}
    schema = CARS | {"questions": [seen, better]}
    project = await world.project(ann, images=1, schema=schema)
    space = await ann.post(f"/projects/{project.id}/next", {})
    path = f"/tasks/{space['task']['id']}/annotations"
    wrong = {
        "“Nothing” excludes the others": answer(["rain", "none"], "seen"),
        "must be at most 1": answer(2, "better"),
        "must say which one is better": answer(0, "better"),
        "no class 'dog'": box(class_id="dog"),
        "not labeled with polygon": box(class_id="person")
        | {"kind": "polygon", "data": {"rings": [[[0, 0], [1, 0], [1, 1]]]}},
        "no attribute 'speed'": box(attributes={"speed": 3}),
        "must be true or false": box(attributes={"occluded": "yes"}),
        "the width of the box is 0 or less": box() | {"data": {"x": 0, "y": 0, "w": 0, "h": 5}},
        "h: Field required": box() | {"data": {"x": 0, "y": 0, "w": 5}},
    }
    for message, label in wrong.items():
        problem = await ann.put(path, {"base_version": 0, "upserts": [label]}, expect=422)
        assert message in problem["message"]


async def test_gold_tasks_measure_people_without_telling_them(world: World):
    """Given gold tasks in the mix, people are scored on them and they never leave the queue."""
    ann, boss = await world.person("annotator"), await world.person("manager", "Boss")
    project = await world.project(ann, images=1, gold_percent=100)
    async with session() as db:
        task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
    answer = box(5)
    await boss.put(f"/tasks/{task_id}/gold", {"annotations": [answer]}, expect=204)

    space = await ann.post(f"/projects/{project.id}/next", {})
    assert "gold" not in str(space["task"]) and space["annotations"] == []
    result = await ann.post(
        f"/tasks/{task_id}/submit", {"base_version": 0, "upserts": [box(5), box(300)]}
    )
    assert result["state"] == "todo"
    async with session() as db:
        done = await db.scalar(select(Assignment).where(Assignment.user_id == ann.id))
        assert done.gold_score == pytest.approx(2 / 3)
    assert await ann.post(f"/projects/{project.id}/next", {}, expect=204) is None


async def test_a_known_answer_has_to_be_complete(world: World):
    """Given a required question, a known answer without it is refused, as nobody could match it."""
    boss = await world.person("manager")
    question = {"id": "topic", "title": "Topic", "type": "text", "required": True}
    project = await world.project(images=1, schema={"questions": [question]})
    async with session() as db:
        task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
    problem = await boss.put(f"/tasks/{task_id}/gold", {"annotations": []}, expect=422)
    assert problem["message"] == (
        "Answer “Topic”: a known answer needs everything that is required"
    )
    answer = {"id": str(new_id()), "class_id": "topic", "kind": "answer", "data": {"value": "Cats"}}
    await boss.put(f"/tasks/{task_id}/gold", {"annotations": [answer]}, expect=204)


async def test_skipping_and_doing_later(world: World):
    """Given a skipped task, a manager decides; given one put off, it comes after the others."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=3)
    space = await ann.post(f"/projects/{project.id}/next", {})
    first = space["task"]["id"]
    result = await ann.post(f"/tasks/{first}/skip", {"reason": "Corrupt image"})
    assert result["state"] == "skipped"
    second = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    await ann.post(f"/tasks/{second}/release", {}, expect=204)
    third = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    assert third not in (first, second)
    ahead = await ann.post(f"/projects/{project.id}/next", {"skip_task_id": third})
    assert ahead["task"]["id"] == second, "nothing else is left"
    for task_id in (second, third):
        await ann.post(f"/tasks/{task_id}/release", {}, expect=204)
    page = await ann.post(f"/projects/{project.id}/next-page", {"limit": 5})
    assert {t["task_id"] for t in page} == {second, third}


async def test_the_last_tasks_are_not_held_ahead(world: World):
    """Given fewer open tasks than people, whoever works on one does not get another ahead."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    for images, status in ((3, 200), (2, 204)):
        project = await world.project(ann, ben, images=images)
        current = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
        ahead = {"skip_task_id": current}
        await ann.post(f"/projects/{project.id}/next", ahead, expect=status)
        assert await ben.post(f"/projects/{project.id}/next", {}), "one is left for Ben"


async def test_annotators_see_only_their_own_tasks(world: World):
    """Given a task somebody else has, an annotator cannot open, save or comment on it."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=1)
    task_id = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    await ben.get(f"/tasks/{task_id}", expect=404)
    await ben.put(f"/tasks/{task_id}/annotations", {"base_version": 0}, expect=404)
    await ben.post(f"/tasks/{task_id}/comments", {"body": "Hi"}, expect=404)
    await ann.post(f"/tasks/{task_id}/accept", {"base_version": 0}, expect=404)
    comment = await ann.post(f"/tasks/{task_id}/comments", {"body": "Hi"}, expect=201)
    await ben.patch(f"/comments/{comment['id']}", {"resolved": True}, expect=404)


async def test_a_task_that_was_not_taken_has_to_be_taken_first(world: World):
    """Given an open task, a manager who can read it learns what to do before changing it."""
    boss = await world.person("manager")
    project = await world.project(images=1)
    async with session() as db:
        task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
    path, work = f"/tasks/{task_id}", {"base_version": 0, "upserts": [box()]}
    problem = await boss.post(f"{path}/submit", work, expect=409)
    assert problem["code"] == "not_taken" and f"POST {path}/claim" in problem["message"]
    await boss.put(f"{path}/annotations", work, expect=409)
    await boss.post(f"{path}/claim", {})
    assert (await boss.post(f"{path}/submit", work))["problems"] == []


async def test_large_saves_are_one_statement(world: World):
    """Given ten thousand boxes in one save, they are stored within a second or two."""
    ann = await world.person("annotator")
    project = await world.project(ann, images=1, review_percent=0)
    everything = {"url": "https://example.com", "secret": b"", "events": list(EVENTS)}
    await world.add(Webhook(org_id=world.org.id, **everything))
    space = await ann.post(f"/projects/{project.id}/next", {})
    boxes = [box(i % 600) for i in range(10_000)]
    started = datetime.now(UTC)
    path = f"/tasks/{space['task']['id']}/annotations"
    saved = await ann.put(path, {"base_version": 0, "upserts": boxes})
    assert saved["annotation_count"] == 10_000
    assert datetime.now(UTC) - started < timedelta(seconds=5)
    async with session() as db:
        query = select(func.count()).select_from(WebhookDelivery)
        query = query.join(Webhook, Webhook.id == WebhookDelivery.webhook_id)
        assert await db.scalar(query.where(Webhook.org_id == world.org.id)) == 0, "saving is quiet"


async def test_a_page_of_tasks_is_answered_at_once(world: World):
    """Given a page of images, each is submitted by itself and one bad answer stops no others."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=5, review_percent=0)
    page = await ann.post(f"/projects/{project.id}/next-page", {"limit": 3})
    assert len(page) == 3
    rest = await ben.post(f"/projects/{project.id}/next-page", {"limit": 10})
    assert len(rest) == 2 and not {t["task_id"] for t in page} & {t["task_id"] for t in rest}

    def answer(task, value):
        data = {"id": str(new_id()), "class_id": "blurry", "kind": "answer"}
        return {"task_id": task["task_id"], "upserts": [data | {"data": {"value": value}}]}

    tasks = [answer(page[0], True), answer(page[1], "maybe"), answer(page[2], False)]
    tasks.append(answer(rest[0], True))
    results = await ann.post(f"/projects/{project.id}/answers", {"tasks": tasks})
    assert [r["state"] for r in results] == ["done", None, "done", None]
    assert "true or false" in results[1]["error"] and results[3]["error"] == "Task not found"
    again = await ann.post(f"/projects/{project.id}/next-page", {"limit": 3})
    assert [t["task_id"] for t in again] == [page[1]["task_id"]]

    # Given back because it took long: the answer still counts, until somebody else has the task.
    for task in (page[1], rest[0], rest[1]):
        person = ann if task is page[1] else ben
        await person.post(f"/tasks/{task['task_id']}/release", expect=204)
    results = await ann.post(f"/projects/{project.id}/answers", {"tasks": [answer(page[1], True)]})
    assert results[0]["state"] == "done"
    await ann.post(f"/projects/{project.id}/next-page", {"limit": 5})
    results = await ben.post(f"/projects/{project.id}/answers", {"tasks": [answer(rest[0], True)]})
    assert results[0]["error"] == "This task is no longer assigned to you"


async def test_what_is_wrong_with_one_answer_stands_beside_the_others(world: World):
    """Given a page with every mistake a program can make, each has its reason, the rest is done."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=8, review_percent=0)
    path = f"/projects/{project.id}/answers"
    page = await ann.post(f"/projects/{project.id}/next-page", {"limit": 7})
    [other] = await ben.post(f"/projects/{project.id}/next-page", {"limit": 1})

    def answered(task, **more):
        return {"task_id": task["task_id"], "upserts": [answer(True)]} | more

    await ann.post(path, {"tasks": [answered(page[0])]})
    await ann.post(f"/tasks/{page[1]['task_id']}/skip", {"reason": "Too dark"})
    first = box()
    tasks = {
        "You already finished this task": answered(page[0]),
        "Task not found": answered(other),
        "Send one answer to a question, not several": answered(
            page[2], upserts=[answer(True), answer(False)]
        ),
        "Send each label once, not several times": answered(
            page[3], upserts=[first, answer(True) | {"id": first["id"]}]
        ),
        "This task was changed in another window": answered(page[4], base_version=3),
        "This task has other suggestions now": answered(page[5], based_on=str(new_id())),
        None: answered(page[6]),
    }
    results = await ann.post(path, {"tasks": list(tasks.values())})
    expected = ["Task not found", *list(tasks)[1:]]  # only who sees the project hears more
    assert [r["error"] for r in results] == expected
    assert [r["state"] for r in results] == [None] * 6 + ["done"]
    left = await ann.post(f"/projects/{project.id}/next-page", {"limit": 10})
    assert {t["task_id"] for t in left} == {t["task_id"] for t in page[2:6]}
    assert all(t["version"] == 0 and t["annotations"] == [] for t in left)

    owner = await world.person("owner")
    both = [answered(other), answered(page[2]), answered(page[2])]
    await ben.post(f"/tasks/{other['task_id']}/release", expect=204)
    await ann.post(f"/tasks/{page[2]['task_id']}/release", expect=204)
    results = await owner.post(path, {"tasks": both})
    assert [r["error"] for r in results] == [None, None, "You already finished this task"]


@pytest.mark.parametrize("people", [1, 3])
async def test_a_long_page_takes_no_more_statements_than_a_short_one(world: World, people: int):
    """Given suggestions, known answers, a webhook and a review of some, 50 tasks cost as 5 do."""
    everybody = [await world.person("annotator") for _ in range(people)]
    everything = {"url": "https://example.com", "secret": b"", "events": list(EVENTS)}
    await world.add(Webhook(org_id=world.org.id, **everything))

    async def count(size: int) -> tuple[int, int]:
        flow = {"labels_per_item": people, "min_agreement": 0.6, "gold_percent": 100}
        project = await world.project(*everybody, images=size, **flow)
        async with session() as db:
            of_project = select(Task).where(Task.project_id == project.id).order_by(Task.id)
            tasks = (await db.scalars(of_project)).all()
            for n, task in enumerate(tasks):
                if n % 5 == 0:
                    work.make_gold(task, [Annotation(**answer(True), attributes={})])
                elif n % 2:
                    about = {"task_id": task.id, "project_id": project.id}
                    model = Assignment(id=new_id(), **about, stage="suggest", state="submitted")
                    db.add(model)
                    await db.flush()
                    said = {"id": new_id(), "class_id": "blurry", "kind": "answer"}
                    data = {"data": {"value": False}, "source": "model"}
                    db.add(Annotation(assignment_id=model.id, **about, **said, **data))
            # Half of those that everybody agrees on go to a reviewer, in a short page as well.
            draws = sorted(work._draw(t.id) for t in tasks[1::2] if t.gold is None)
            row = await db.get_one(Project, project.id)
            row.workflow = row.workflow | {"review_percent": draws[len(draws) // 2]}
            await db.commit()
        for n, person in enumerate(everybody):
            with statements() as taking:
                page = await person.post(f"/projects/{project.id}/next-page", {"limit": size})
            assert len(page) == size
            body = []
            for i, task in enumerate(sorted(page, key=lambda t: t["task_id"])):
                own = [] if task["annotations"] and i % 4 else [answer((i + n) % 3 > 0)]
                body.append({k: task[k] for k in ("task_id", "based_on")} | {"upserts": own})
            with statements() as answering:
                results = await person.post(f"/projects/{project.id}/answers", {"tasks": body})
            assert not any(r["error"] or r["problems"] for r in results)
        assert {r["state"] for r in results} == {"todo", "review", "done"}
        assert await world.wrong_slots(project.id) == []
        return len(taking), len(answering)

    short, long = await count(5), await count(50)
    assert long == short
    assert short[0] <= 30 and short[1] <= 40


async def test_people_who_answer_the_same_tasks_at_once_do_not_wait_in_a_circle(world: World):
    """Given two people who send the same pages in opposite order, and take and review meanwhile."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    rosa = await world.person("reviewer", "Rosa")
    project = await world.project(ann, ben, rosa, images=90, labels_per_item=2, gold_percent=20)
    path = f"/projects/{project.id}"
    async with session() as db:
        tasks = (await db.scalars(select(Task).where(Task.project_id == project.id))).all()
        for task in tasks[::9]:
            work.make_gold(task, [Annotation(**answer(True), attributes={})])
        await db.commit()

    async def review():
        for _ in range(5):
            space = await rosa.client.post(f"/api/v1{path}/next", json={"stage": "review"})
            if space.status_code == 200:
                at = f"/tasks/{space.json()['task']['id']}"
                await rosa.post(f"{at}/accept", {"stage": "review", "base_version": 0})

    for _ in range(5):
        pages = [await p.post(f"{path}/next-page", {"limit": 30}) for p in (ann, ben)]
        bodies = [
            [{"task_id": t["task_id"], "upserts": [answer(True)]} for t in page] for page in pages
        ]
        bodies[0].sort(key=lambda t: t["task_id"])
        bodies[1].sort(key=lambda t: t["task_id"], reverse=True)
        sent = [
            p.post(f"{path}/answers", {"tasks": b})
            for p, b in zip((ann, ben), bodies, strict=True)
            if b
        ]
        taking = [p.post(f"{path}/next-page", {"limit": 60}) for p in (ann, ben)]
        found = await asyncio.gather(*sent, *taking, review())
        assert not any(r["error"] for results in found[: len(sent)] for r in results)
    assert await world.wrong_slots(project.id) == []


async def test_returned_work_goes_to_people_who_can_still_open_the_project(world: World):
    """Given a manager who labels without being added to the project, their work returns to them."""
    boss, rev = await world.person("manager", "Boss"), await world.person("reviewer", "Rev")
    project = await world.project(rev, images=1)
    task_id = await _label(boss, project)
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Again"})
    space = await boss.post(f"/projects/{project.id}/next", {})
    assert space["work"]["state"] == "returned"


async def test_finished_work_can_be_taken_back_until_somebody_builds_on_it(world: World):
    """Given a task submitted by mistake, its author goes on, and totals count it once."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)
    task_id = await _label(ann, project, box(1), box(2), active_ms=1000)

    space = await ann.post(f"/tasks/{task_id}/take-back")
    assert space["work"]["state"] == "active" and len(space["annotations"]) == 2
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"}, expect=204)
    body = {"base_version": space["work"]["version"], "upserts": [box(3)], "active_ms": 500}
    done = await ann.post(f"/tasks/{task_id}/submit", body)
    assert done["state"] == "review"
    async with session() as db:
        day = await db.scalar(select(DailyStat).where(DailyStat.user_id == ann.id))
        assert (day.submitted, day.annotations, day.active_ms) == (1, 3, 1500)

    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    refused = await ann.post(f"/tasks/{task_id}/take-back", expect=409)
    assert refused["code"] == "task_taken"

    await rev.post(f"/tasks/{task_id}/accept", {"base_version": 0})
    await rev.post(f"/tasks/{task_id}/take-back", {"stage": "review"})
    task = await _task(task_id)
    assert (task.state, task.open_slots, task.final_assignment_id) == ("review", 0, None)
    async with session() as db:
        totals = select(func.sum(DailyStat.accepted), func.sum(DailyStat.completed))
        totals = totals.where(DailyStat.project_id == project.id)
        assert (await db.execute(totals)).one() == (0, 0)


async def test_sending_back_can_be_undone_until_somebody_begins(world: World):
    """Given work sent back by mistake, the reviewer has it again, and totals forget about it."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)
    task_id = await _label(ann, project, box(1))
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Too loose"})

    space = await rev.post(f"/tasks/{task_id}/take-back", {"stage": "review"})
    assert (space["task"]["state"], space["work"]["state"]) == ("review", "active")
    assert [a["data"]["x"] for a in space["annotations"]] == [1]
    assert space["returned_because"] is None and len(space["others"]) == 1
    await ann.post(f"/projects/{project.id}/next", {}, expect=204)
    async with session() as db:
        totals = select(func.sum(DailyStat.returned), func.sum(DailyStat.submitted))
        totals = totals.where(DailyStat.project_id == project.id)
        assert (await db.execute(totals)).one() == (0, 1)

    await rev.post(f"/tasks/{task_id}/return", {"comment": "Still too loose"})
    space = await ann.post(f"/projects/{project.id}/next", {})
    assert space["returned_because"] == "Still too loose"
    await ann.put(f"/tasks/{task_id}/annotations", {"base_version": space["work"]["version"]})
    refused = await rev.post(f"/tasks/{task_id}/take-back", {"stage": "review"}, expect=409)
    assert refused["message"] == "It cannot be taken back, because somebody already works on it"


async def test_a_finished_task_is_changed_from_where_somebody_looks_at_it(world: World):
    """Given a finished task, who made it goes on with it, and a manager with what is final."""
    ann, bob = await world.person("annotator", "Ann"), await world.person("annotator", "Bob")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, bob, images=1, review_percent=0)
    task_id = await _label(ann, project, box(1), box(2))
    path = f"/tasks/{task_id}"
    assert (await ann.get(f"{path}?stage=annotate"))["can_change"]
    space = await ann.post(f"{path}/change")
    assert (space["work"]["stage"], space["work"]["state"]) == ("annotate", "active")
    assert (await boss.post(f"{path}/change", expect=409))["code"] == "cannot_change"
    done = {"base_version": space["work"]["version"]}
    assert (await ann.post(f"{path}/submit", done))["state"] == "done"

    looking = await boss.get(path)
    assert looking["work"] is None and looking["can_change"]
    space = await boss.post(f"{path}/change")
    assert (space["work"]["stage"], len(space["annotations"])) == ("review", 2)
    await boss.post(f"{path}/accept", {"base_version": 0, "upserts": [box(3)]})
    assert (await _task(task_id)).annotation_count == 3
    assert (await boss.post(f"{path}/change"))["work"]["stage"] == "review", "their own again"
    assert not (await ann.get(f"{path}?stage=annotate"))["can_change"]


async def test_taking_back_one_of_several_label_sets(world: World):
    """Given two people labeled an item, one taking theirs back opens it for nobody else."""
    ann, bob = await world.person("annotator", "Ann"), await world.person("annotator", "Bob")
    project = await world.project(ann, bob, images=1, labels_per_item=2, review_percent=0)
    first = await _label(ann, project)
    await _label(bob, project)
    assert (await _task(first)).state == "done"

    await ann.post(f"/tasks/{first}/take-back")
    task = await _task(first)
    assert (task.state, task.open_slots, task.final_assignment_id) == ("todo", 0, None)
    async with session() as db:
        completed = select(func.sum(DailyStat.completed)).where(DailyStat.project_id == project.id)
        assert await db.scalar(completed) == 0
