"""Labeling an area of a map at once: moving its border, labeling it and taking that back."""

import base64

import numpy as np
import pytest
from sqlalchemy import func, select

from openannotate_server import areas
from openannotate_server.db import session
from openannotate_server.models import Annotation, Assignment, Submission, Task
from openannotate_server.queue import Running
from tests.test_doubts import LAND, decide, land, tasks_by_key
from tests.test_quality import answer, suggest
from tests.world import CARS, World, bits, uid

RIVER = [{"question_id": "land", "value": "river"}]


def chosen(packed: str) -> set[int]:
    """Return the points that a set of them names."""
    found = np.unpackbits(np.frombuffer(base64.b64decode(packed), np.uint8), bitorder="little")
    return set(np.flatnonzero(found).tolist())


async def two_kinds(world: World, **project):
    """Create a project with 60 pictures of one kind and 60 of another, and its map."""
    rng = np.random.default_rng(1)
    middles = np.repeat([[1.0, 0, 0, 0], [0, 1.0, 0, 0]], 60, axis=0)
    vectors = np.hstack([middles, np.zeros((120, 4))]) + rng.normal(0, 0.35, (120, 8))
    made = await world.project(images=120, schema=LAND, **project)
    on_map, _ = await world.map_of(await world.dataset_of(made), vectors=vectors.tolist())
    return made, on_map


async def test_answers_move_the_border(world: World):
    """Given an area with wrong items in it and right ones left out, answers make it better.

    What somebody said about an item always stands, also when it is wrong.
    """
    ann = await world.person("manager")
    project, made = await two_kinds(world)
    wanted, start = set(range(60)), {*range(52), *range(60, 68)}
    path = f"/projects/{project.id}/areas/refine"
    area, fits, misses, at_random, shares = bits(*start, size=15), [], [], [], []
    for _ in range(4):
        points = {"map_id": str(made.id), "bits": area}
        body = {"points": points, "fits": fits, "misses": misses, "at_random": at_random}
        found = await ann.post(path, body)
        before, now = chosen(area), chosen(found["bits"])
        assert found["count"] == len(now)
        assert (found["added"], found["removed"]) == (len(now - before), len(before - now))
        assert set(fits) <= now and not set(misses) & now
        shares.append(len(now & wanted) / len(now | wanted))
        cards = found["ask"]
        assert len(cards) == 12 and not {c["n"] for c in cards} & {*fits, *misses}
        assert [c["at_random"] for c in cards] == [False, False, True] * 4
        assert {c["n"] for c in cards if c["at_random"]} <= now
        fits += [c["n"] for c in cards if c["n"] in wanted]
        misses += [c["n"] for c in cards if c["n"] not in wanted]
        at_random += [c["n"] for c in cards if c["at_random"]]
        area = found["bits"]
    assert shares[-1] > 0.95 > shares[0] >= len(start & wanted) / len(start | wanted) - 0.05
    estimate = found["estimate"]
    assert 5 <= estimate["checked"] <= 12 and estimate["low"] < 0.95 <= estimate["high"]

    odd = {"points": {"map_id": str(made.id), "bits": area}, "fits": [90], "misses": [10]}
    found = await ann.post(path, odd)
    now = chosen(found["bits"])
    assert 90 in now and 10 not in now and found["estimate"] is None


async def test_an_area_needs_items_of_the_project(world: World):
    """Given an empty area, or a map of others, the message says what to do."""
    ann = await world.person("manager")
    project, made = await two_kinds(world)
    path = f"/projects/{project.id}/areas/refine"
    empty = {"points": {"map_id": str(made.id), "bits": bits(size=15)}}
    assert "Draw it again" in (await ann.post(path, empty, expect=422))["message"]
    async with World(world._app) as other:
        eve = await other.person("manager")
        theirs = await other.project(images=3)
        await eve.post(f"/projects/{theirs.id}/areas/refine", empty, expect=404)


@pytest.mark.parametrize("in_job", [False, True])
async def test_an_area_is_labeled_and_taken_back(world: World, monkeypatch, in_job):
    """Given 10 items of which 3 were touched, 7 get a first answer, and undoing leaves no trace.

    The two that one person had labeled are corrected, and the one that she has open stays.

    One that a reviewer has looked at since stays finished.

    Nothing calls it a model: not the list, the models that can be compared, nor the history.
    """
    if in_job:
        monkeypatch.setattr(areas, "_LABEL_NOW", 3)
    boss, ann = await world.person("manager", "Boss"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=12, schema=LAND, labels_per_item=2)
    tasks = await tasks_by_key(world, project)
    made, _ = await world.map_of(await world.dataset_of(project))
    await suggest(project, tasks[5], answer("dense", "land"), origin="A model")
    await land(ann, project, {tasks[0]: "dense", tasks[1]: "river"})  # and has the others open
    async with session() as db:
        held = select(Assignment).where(
            Assignment.project_id == project.id,
            Assignment.state == "active",
            Assignment.task_id != uid(tasks[2]),
        )
        given_back = [str(a.task_id) for a in await db.scalars(held)]
    for task_id in given_back:
        await ann.post(f"/tasks/{task_id}/release", {"stage": "annotate"}, expect=204)

    path = f"/projects/{project.id}/areas/label"
    points = {"map_id": str(made.id), "bits": bits(*range(10))}
    body = {"filter": {"points": points}, "answers": RIVER, "checked": 6, "right": 6}
    await ann.post(path, body, expect=403)
    count = {"filter": body["filter"], "answers": RIVER}
    told = await boss.post(f"/projects/{project.id}/areas/count", count)
    done = await boss.post(path, body)
    assert (done["matched"], done["first"], done["corrected"], done["left"]) == (10, 7, 2, 1)
    assert told == {name: done[name] for name in told}
    assert (done["job"] is not None) == in_job
    await world.run_jobs()
    if in_job:
        job = await boss.get(f"/jobs/{done['job']['id']}")
        assert job["result"] == {"labeled": 7, "corrected": 2, "left": 0}

    query = {"filter": {"finished_by_model": True, "origin": "Labeled by area"}, "limit": 100}
    listed = (await boss.post(f"/projects/{project.id}/tasks/query", query))["items"]
    assert {t["id"] for t in listed} == set(tasks[3:10])
    assert {(t["state"], t["finished_by"]) for t in listed} == {("done", "Labeled by area")}
    by_models = {"filter": {"finished_by_model": True}, "limit": 100}
    assert (await boss.post(f"/projects/{project.id}/tasks/query", by_models))["items"] == []
    assert [o["origin"] for o in await boss.get(f"/projects/{project.id}/evaluations")] == [
        "A model"
    ]
    assert await world.wrong_slots(project.id) == []
    async with session() as db:
        labels = await db.scalars(select(Annotation).where(Annotation.task_id == uid(tasks[5])))
        assert {(a.data["value"], a.source) for a in labels} == {
            ("dense", "model"),
            ("river", "human"),
        }
        history = select(Submission).where(Submission.task_id == uid(tasks[5]))
        assert [(s.action, s.user_id) for s in await db.scalars(history)][-1:] == [
            ("label_area", boss.id)
        ]
    audit = await (await world.person("owner")).get(f"/orgs/{world.org.id}/audit")
    [entry] = [e for e in audit["items"] if e["action"] == "area.labeled"]
    assert entry["detail"]["n"] == 7 and entry["detail"]["checked"] == 6

    # What somebody decided about one of them stays.
    decision = {"tasks": [{"task_id": tasks[9], "answers": []}]}
    [settled] = await boss.post(f"/projects/{project.id}/settle", decision)
    assert settled["state"] == "done"
    undone = await boss.post(f"/projects/{project.id}/areas/undo", {"since": done["began_at"]})
    assert undone["changed"] == 8
    await world.run_jobs()
    async with session() as db:
        for task_id in tasks[3:9]:
            task = await db.get_one(Task, uid(task_id))
            assert (task.state, task.open_slots, task.round) == ("todo", 2, 1)
            assert (task.annotation_count, task.final_assignment_id) == (0, None)
            left = select(Assignment.origin).where(
                Assignment.task_id == task.id, Assignment.stage == "suggest"
            )
            origins = list(await db.scalars(left))
            assert origins == (["A model"] if task_id == tasks[5] else [])
        assert (await db.get_one(Task, uid(tasks[9]))).state == "done"
    assert await world.wrong_slots(project.id) == []
    space = await ann.post(f"/tasks/{tasks[5]}/claim", {"stage": "annotate"})
    assert [a["data"]["value"] for a in space["annotations"]] == ["dense"], "as it was before"


@pytest.mark.parametrize("in_job", [False, True])
async def test_wrong_labels_are_corrected_together(world: World, monkeypatch, in_job):
    """Given five photos with a wrong answer, a reviewer corrects them at once and takes it back.

    They stay finished with the new answer, and the history and the audit log say who did it. One
    that was corrected before gets the answer of then again. What a colleague has open, and what
    was right already, stays as it is.
    """
    if in_job:
        monkeypatch.setattr(areas, "_LABEL_NOW", 3)
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=9, schema=LAND, review_percent=0)
    tasks = await tasks_by_key(world, project)
    wrong = dict.fromkeys(tasks[:5], "dense")
    await land(ann, project, wrong | {tasks[5]: "river", tasks[6]: "dense"})
    path = f"/projects/{project.id}"
    before = {"tasks": [decide(tasks[0], "highway"), decide(tasks[6], "dense")]}
    await rev.post(f"{path}/settle", before)
    async with session() as db:
        reopened = await db.get_one(Task, uid(tasks[6]))
        reopened.state, reopened.open_slots, reopened.final_assignment_id = "review", 1, None
        await db.commit()
    other = await world.person("manager", "Boss")
    await other.post(f"/tasks/{tasks[6]}/claim", {"stage": "review"})

    body = {"task_ids": tasks[:8], "answers": RIVER}
    await ann.post(f"{path}/areas/label", body, expect=403)
    done = await rev.post(f"{path}/areas/label", body)
    counts = ("matched", "corrected", "first", "same", "left")
    assert [done[name] for name in counts] == [8, 5, 0, 1, 2], "Ann has the last one open"
    await world.run_jobs()
    query = {"filter": {"answers": ["land:river"], "states": ["done"]}}
    listed = (await rev.post(f"{path}/tasks/query", query))["items"]
    assert {t["id"] for t in listed} == set(tasks[:6])
    [event] = [e for e in (await rev.get(f"/tasks/{tasks[1]}/history")) if e["action"] == "accept"]
    assert (event["user"]["name"], event["comment"]) == ("Rev", "Labeled by area")
    audit = await (await world.person("owner")).get(f"/orgs/{world.org.id}/audit")
    [entry] = [e for e in audit["items"] if e["action"] == "area.labeled"]
    assert (entry["detail"]["n"], entry["detail"]["corrected"]) == (0, 5)

    undone = await rev.post(f"{path}/areas/undo", {"since": done["began_at"]})
    assert undone["changed"] == 5
    await world.run_jobs()
    for value, those in (("dense", tasks[1:5]), ("highway", tasks[:1]), ("river", [tasks[5]])):
        query = {"filter": {"answers": [f"land:{value}"], "states": ["done"]}}
        listed = (await rev.post(f"{path}/tasks/query", query))["items"]
        assert {t["id"] for t in listed} == set(those)
    assert await world.wrong_slots(project.id) == []


async def test_labels_are_corrected_before_everybody_has_labeled(world: World):
    """Given photos that one of three people labeled wrongly, a reviewer corrects them at once.

    They are finished then. Taking it back gives them to the two others again.
    """
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=3, schema=LAND, labels_per_item=3)
    tasks = await tasks_by_key(world, project)
    await land(ann, project, dict.fromkeys(tasks, "dense"))
    path = f"/projects/{project.id}"

    async def listed(state: str, answer: str) -> int:
        query = {"filter": {"answers": [f"land:{answer}"], "states": [state]}}
        return len((await rev.post(f"{path}/tasks/query", query))["items"])

    done = await rev.post(f"{path}/areas/label", {"task_ids": tasks, "answers": RIVER})
    assert (done["corrected"], done["left"]) == (3, 0)
    assert await listed("done", "river") == 3
    await rev.post(f"{path}/areas/undo", {"since": done["began_at"]})
    assert await listed("todo", "dense") == 3
    assert await world.wrong_slots(project.id) == []
    async with session() as db:
        left = select(Task.open_slots).where(Task.project_id == project.id)
        assert list(await db.scalars(left)) == [2, 2, 2]


async def test_undoing_an_area_leaves_the_one_labeled_before_it(world: World):
    """Given two areas that were labeled one after the other, undoing the second keeps the first."""
    boss = await world.person("manager")
    project = await world.project(images=8, schema=LAND)
    tasks = await tasks_by_key(world, project)
    for value, some in (("dense", tasks[:3]), ("river", tasks[3:])):
        body = {"task_ids": some, "answers": [{"question_id": "land", "value": value}]}
        done = await boss.post(f"/projects/{project.id}/areas/label", body)
    undone = await boss.post(f"/projects/{project.id}/areas/undo", {"since": done["began_at"]})
    assert undone["changed"] == 5
    query = {"filter": {"states": ["done"]}}
    listed = (await boss.post(f"/projects/{project.id}/tasks/query", query))["items"]
    assert {t["id"] for t in listed} == set(tasks[:3])


async def test_a_cancelled_job_labels_nothing_more(world: World, monkeypatch):
    """Given a job that is cancelled after its first part, the second part stays unlabeled."""
    monkeypatch.setattr(areas, "_LABEL_NOW", 3)
    monkeypatch.setattr(areas, "_TOGETHER", 3)
    boss = await world.person("manager")
    project = await world.project(images=8, schema=LAND)
    made, _ = await world.map_of(await world.dataset_of(project))
    points = {"map_id": str(made.id), "bits": bits(*range(8))}
    body = {"filter": {"points": points}, "answers": RIVER}
    job = (await boss.post(f"/projects/{project.id}/areas/label", body))["job"]
    report = Running.progress

    async def cancel_after(running, *told):
        await report(running, *told)
        await boss.post(f"/jobs/{job['id']}/cancel")

    monkeypatch.setattr(Running, "progress", cancel_after)
    await world.run_jobs()
    assert (await boss.get(f"/jobs/{job['id']}"))["state"] == "cancelled"
    async with session() as db:
        done = select(func.count()).where(Task.project_id == project.id, Task.state == "done")
        assert await db.scalar(done) == 3


async def test_an_area_can_be_left_for_people_to_confirm(world: World):
    """Given finish = false, people start from the answers, and doing it again replaces them."""
    boss, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=3, schema=LAND)
    tasks = await tasks_by_key(world, project)
    made, _ = await world.map_of(await world.dataset_of(project))
    points = {"map_id": str(made.id), "bits": bits(0, 1, 2)}
    for value in ("dense", "river"):
        answers = [{"question_id": "land", "value": value}]
        body = {"filter": {"points": points}, "answers": answers, "finish": False}
        done = await boss.post(f"/projects/{project.id}/areas/label", body)
        assert (done["matched"], done["first"], done["left"]) == (3, 3, 0)
    space = await ann.post(f"/tasks/{tasks[0]}/claim", {"stage": "annotate"}, expect=404)
    space = await ann.post(f"/projects/{project.id}/next", {})
    assert [a["data"]["value"] for a in space["annotations"]] == ["river"]
    async with session() as db:
        made_by = select(Assignment.origin).where(Assignment.project_id == project.id)
        assert (
            list(await db.scalars(made_by.where(Assignment.stage == "suggest")))
            == ["Labeled by area"] * 3
        )
    assert await world.wrong_slots(project.id) == []


async def test_answers_must_be_enough_to_finish_a_task(world: World):
    """Given wrong or missing answers, or things to mark, nothing is labeled and it says why."""
    boss = await world.person("manager")
    project = await world.project(images=3, schema=LAND)
    made, _ = await world.map_of(await world.dataset_of(project))
    points = {"map_id": str(made.id), "bits": bits(0, 1, 2)}
    path = f"/projects/{project.id}/areas/label"
    for value, words in (("forest", "What is it?"), (None, "Choose an answer")):
        answers = [{"question_id": "land", "value": value}]
        wrong = await boss.post(
            path, {"filter": {"points": points}, "answers": answers}, expect=422
        )
        assert words in wrong["message"]
    cars = await world.project(images=3, schema=CARS)
    made, _ = await world.map_of(await world.dataset_of(cars))
    points = {"map_id": str(made.id), "bits": bits(0, 1, 2)}
    body = {"filter": {"points": points}, "answers": [{"question_id": "blurry", "value": True}]}
    wrong = await boss.post(f"/projects/{cars.id}/areas/label", body, expect=422)
    assert "to people" in wrong["message"]
    done = await boss.post(f"/projects/{cars.id}/areas/label", body | {"finish": False})
    assert done["first"] == 3
