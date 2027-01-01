"""The labels behind the numbers: where people, gold answers and models differ."""

import csv
import io
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.differences import Differ, Mixup
from openannotate_server.evaluation import NONE
from openannotate_server.labels import LabelSchema
from openannotate_server.models import AuditEvent, DailyStat, Project, Task
from tests import sample_files as sample
from tests.test_quality import answer, label, suggest, tasks_of
from tests.world import World, box

TODAY = datetime.now(UTC).date()


async def test_two_people_differ_in_a_class_an_answer_and_what_they_missed(world: World):
    """Given a car that Ben calls a person, a car he missed and another answer, all three show."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, ben, images=2, labels_per_item=2)
    first = await label(ann, project, box(1), box(300), box(600), answer(True))
    second = await label(ann, project, box(1))
    theirs = [box(1), box(300, class_id="person"), answer(False)]
    assert await label(ben, project, *theirs) == first
    assert await label(ben, project, box(1)) == second

    path, pair = f"/projects/{project.id}/differences", {"user_id": ann.id, "other_id": ben.id}
    found = await boss.get(path, params=pair)
    assert (found["total"], found["examined"], found["compared"], found["alike"]) == (2, 2, 2, 1)
    mixups = {(m["question"], m["a_name"], m["b_name"]): m["count"] for m in found["mixups"]}
    assert mixups == {
        (None, "Car", "Person"): 1,
        (None, "Car", None): 1,
        ("Is it blurry?", "Yes", "No"): 1,
    }
    uses = {(u["question_id"], u["id"]): (u["a"], u["b"], u["both"]) for u in found["uses"]}
    assert uses == {
        (None, "car"): (4, 2, 2),
        (None, "person"): (0, 1, 0),
        ("blurry", "true"): (1, 0, 0),
        ("blurry", "false"): (0, 1, 0),
    }
    mixed = next(m for m in found["mixups"] if m["b_name"] == "Person")
    assert (mixed["tasks"], mixed["a_color"], mixed["b_color"]) == (1, "#2563EB", "#F97316")
    (example,) = found["examples"]
    assert example["task"]["id"] == first
    assert (example["a"]["user"]["name"], example["b"]["user"]["name"]) == ("Ann", "Ben")
    car = next(d for d in example["differences"] if d["class_id"] == "car")
    assert (car["a_count"], car["b_count"], car["matched"], car["overlap"]) == (3, 1, 1, 1)

    turned = await boss.get(path, params={"user_id": ben.id, "a": "person", "b": "car"})
    assert [e["count"] for e in turned["examples"]] == [1]
    nowhere = await boss.get(path, params={"user_id": ann.id, "a": "person", "b": "car"})
    assert nowhere["examples"] == []
    only = await boss.get(path, params={"class_id": "blurry"})
    assert only["compared"] == 1 and [c["class_id"] for c in only["classes"]] == ["blurry"]
    assert [m["question_id"] for m in only["mixups"]] == ["blurry"]


async def test_remarks_in_own_words_are_no_difference(world: World):
    """Given two who agree but write other remarks, and differ about the next photo, one shows.

    It begins with the question that they were asked to agree about.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    questions = [
        {"id": "remark", "title": "What do you see?", "type": "text"},
        {"id": "blurry", "title": "Is it blurry?", "type": "boolean"},
    ]
    schema = {"questions": questions}
    project = await world.project(ann, ben, images=2, labels_per_item=2, schema=schema)
    for person, second in ((ann, True), (ben, False)):
        for blurry in (True, second):
            remark = answer(f"{person.id} saw a car", "remark")
            differed = await label(person, project, remark, answer(blurry))
    path = f"/projects/{project.id}/differences"
    found = await boss.get(path)
    assert (found["compared"], found["alike"]) == (2, 1)
    assert [c["class_id"] for c in found["classes"]] == ["blurry"]
    for params in ({}, {"question_id": "blurry", "a": "false", "b": "true"}):
        (example,) = (await boss.get(path, params=params))["examples"]
        assert example["task"]["id"] == differed
        assert [d["class_id"] for d in example["differences"]] == ["blurry", "remark"]
    only = await boss.get(path, params={"class_id": "remark"})
    assert (only["compared"], len(only["examples"])) == (2, 2)


async def test_what_two_people_wrote_about_the_same_place_is_named(world: World):
    """Given two totals on the same boxes, both texts are there, and what is alike is not.

    It is a difference also where most of the labels are the same.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    text = {"id": "text", "name": "Text", "type": "text"}
    paid = {"id": "paid", "name": "Paid", "type": "boolean"}
    looks = {"color": "#000000", "kinds": ["bbox"]}
    classes = [
        {"id": "total", "name": "Total", "attributes": [text]} | looks,
        {"id": "line", "name": "Line", "attributes": [text, paid]} | looks,
    ]
    project = await world.project(ann, ben, labels_per_item=2, schema={"classes": classes})
    for person, total, last in (
        (ann, "4.468,81 €", {"text": "Bolts"}),
        (ben, "4,468.81", {"text": "Bolts ", "paid": True}),
    ):
        lines = [box(30 * i, class_id="line", attributes={"text": str(i)}) for i in range(2, 20)]
        await label(
            person,
            project,
            box(1, class_id="total", attributes={"text": total}),
            *lines,
            box(700, class_id="line", attributes=last),
        )
    found = await boss.get(f"/projects/{project.id}/differences")
    (example,) = found["examples"]
    total, line = example["differences"]
    assert (total["class_id"], total["matched"], total["value_count"]) == ("total", 1, 1)
    assert total["values"] == [{"name": None, "a": "4.468,81 €", "b": "4,468.81"}]
    assert line["score"] > 0.9
    assert line["values"] == [{"name": "Paid", "a": "No", "b": "Yes"}]


def _turn(speaker: str, start: int, end: int, **attributes):
    data = {"start_ms": start, "end_ms": end}
    return {"id": None, "class_id": speaker, "kind": "segment", "data": data} | {
        "attributes": attributes
    }


NUMBERED = {
    "classes": [
        {"id": "who", "name": "Speakers", "color": "#000000", "kinds": [], "interchangeable": True},
        *(
            {
                "id": f"s{n}",
                "name": f"Speaker {n}",
                "color": "#000000",
                "kinds": ["segment", "bbox"],
                "parent": "who",
                "attributes": [{"id": "loud", "name": "Loud", "type": "boolean"}],
            }
            for n in (1, 2, 3)
        ),
    ]
}


def test_speakers_differ_where_a_turn_went_to_somebody_else_and_not_by_their_number():
    """Given other numbers, one turn given to another speaker and one that is missing."""
    differ = Differ(LabelSchema.model_validate(NUMBERED))
    a = [_turn("s1", 0, 9000), _turn("s2", 9000, 15_000), _turn("s1", 15_000, 16_000)]
    b = [_turn("s3", 0, 9000, loud=True), _turn("s1", 9000, 15_000), _turn("s1", 15_000, 16_000)]
    found = differ.compare([*a, _turn("s2", 20_000, 21_000)], b)
    (row,) = found.rows
    assert (row.name, row.a_count, row.b_count, row.matched) == ("Speakers", 4, 3, 2)
    assert found.mixups == {
        Mixup(None, "who", "who"): 1,
        Mixup(None, "who", NONE): 1,
        Mixup("who/loud", NONE, "true"): 1,
    }
    names = {differ.names_of(m) for m in found.mixups}
    assert (None, "Speakers", "Speakers, another one") in names
    assert ("Speakers: Loud", None, "Yes") in names


def test_speech_cut_in_other_places_is_no_difference():
    """Given one turn that Ben cut in two, with the same words, there is nothing to settle."""
    differ = Differ(LabelSchema.model_validate(NUMBERED))

    def said(speaker: str, start: int, end: int, text: str) -> dict[str, Any]:
        turn = _turn(speaker, start, end)
        return turn | {"data": turn["data"] | {"text": text}}

    a = [said("s1", 0, 9000, "one two three four")]
    b = [said("s2", 0, 4000, "One two,"), said("s2", 4000, 9000, "three four.")]
    found = differ.compare(a, b)
    (row,) = found.rows
    assert (row.a_count, row.b_count, row.is_alike, row.overlap) == (1, 2, True, 1)
    assert not found.mixups
    (row,) = differ.compare(a, [b[0], said("s2", 4000, 9000, "nine ten")]).rows
    assert not row.is_alike and row.value_count == 1


def test_equal_parts_differ_one_by_one():
    """Given 10 parts of sleep, one of which Ben calls deep in the middle of a light stretch."""
    classes = [
        {"id": c, "name": c, "color": "#000000", "kinds": ["segment"]} for c in ("light", "deep")
    ]
    differ = Differ(LabelSchema.model_validate({"classes": classes, "part_ms": 1000}))
    ben = [_turn("light", 0, 4000), _turn("deep", 4000, 5000), _turn("light", 5000, 10_000)]
    found = differ.compare([_turn("light", 0, 10_000)], ben)
    rows = {r.class_id: (r.a_count, r.b_count, r.matched) for r in found.rows}
    assert rows == {"light": (10, 9, 9), "deep": (0, 1, 0)}
    assert found.mixups == {Mixup(None, "light", "deep"): 1}
    assert not any(r.is_alike for r in found.rows)


def test_an_event_beside_the_parts_is_one_thing():
    """Given the same parts for both, and an arousal that Ben calls an apnea, that is one mix-up."""
    stage = {"id": "light", "name": "Light", "part_ms": 1000}
    events = [{"id": c, "name": c} for c in ("arousal", "apnea")]
    classes = [c | {"color": "#000000", "kinds": ["segment"]} for c in (stage, *events)]
    differ = Differ(LabelSchema.model_validate({"classes": classes}))
    night = _turn("light", 0, 4000)
    found = differ.compare([night, _turn("arousal", 500, 900)], [night, _turn("apnea", 500, 900)])
    assert found.mixups == {Mixup(None, "arousal", "apnea"): 1}
    rows = {r.class_id: (r.a_count, r.b_count, r.matched) for r in found.rows}
    assert rows == {"light": (4, 4, 4), "arousal": (1, 0, 0), "apnea": (0, 1, 0)}


async def test_the_heading_of_the_speakers_finds_the_tasks_with_any_of_them(world: World):
    """Given two people who number differently, they agree, and the report leads to the task."""
    ann, ben = await world.person("annotator"), await world.person("annotator")
    boss = await world.person("manager")
    project = await world.project(ann, ben, images=2, schema=NUMBERED, labels_per_item=2)
    task = await label(ann, project, box(1, class_id="s1"), box(300, class_id="s2"))
    assert await label(ben, project, box(1, class_id="s2"), box(300, class_id="s1")) == task
    found = await boss.get(f"/projects/{project.id}/differences", params={"class_id": "who"})
    assert (found["compared"], found["alike"]) == (1, 1)
    shown = await boss.post(f"/projects/{project.id}/tasks/query", {"filter": {"class_id": "who"}})
    assert [(t["id"], t["agreement"]) for t in shown["items"]] == [(task, 1)]
    count = await boss.post(f"/projects/{project.id}/tasks/count", {"filter": {"class_id": "who"}})
    assert count["total"] == 1


def test_one_choice_in_place_of_another_is_a_mixup():
    """Given a question with several choices, one that takes the place of one is named with it.

    Where somebody only chose more, there is nothing it was taken for.
    """
    options = [{"id": i, "name": i.title()} for i in ("anger", "annoyance", "joy")]
    asked = {"id": "feels", "title": "Feels?", "type": "multiselect", "options": options}
    differ = Differ(LabelSchema.model_validate({"questions": [asked]}))

    def mixups(first, second):
        return dict(differ.compare([answer(first, "feels")], [answer(second, "feels")]).mixups)

    assert mixups(["anger", "joy"], ["annoyance", "joy"]) == {
        Mixup("feels", "anger", "annoyance"): 1
    }
    assert mixups(["joy"], ["joy", "anger"]) == {Mixup("feels", NONE, "anger"): 1}


async def test_a_parked_car_is_the_same_however_often_it_was_placed(world: World):
    """Given a drive of 10 m, a car placed once and one placed in each scan agree.

    Given a second car that faces the other way, that is what differs, and nothing else.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    car = {"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["cuboid"]}
    project = await world.project(ann, ben, images=0, labels_per_item=2, schema={"classes": [car]})
    dataset = await world.dataset()
    ahead = [[[1, 0, 0, 5 * i], [0, 1, 0, 0], [0, 0, 1, 0]] for i in range(3)]
    await world.add_files(dataset, {"trip.zip": sample.drive(ahead)})
    await world.run_jobs()
    item = (await world.items_of(dataset))["trip.zip"]
    await world.add_task(project, item.id, labels_wanted=2, open_slots=2)

    def followed(y, *places, yaw=0):
        keyframes = [
            {"frame": f, "shape": {"center": [x, y, 0], "size": [4, 2, 1], "rotation": [0, 0, yaw]}}
            for f, x in places
        ]
        return {
            "id": str(uuid.uuid4()),
            "class_id": "car",
            "kind": "cuboid",
            "data": {"keyframes": keyframes},
        }

    await label(ann, project, followed(3, (0, 20)), followed(-3, (0, 20)))
    await label(
        ben, project, followed(3, (0, 20), (1, 15), (2, 10)), followed(-3, (0, 20), yaw=180)
    )
    found = await boss.get(f"/projects/{project.id}/differences")
    [one] = found["examples"][0]["differences"]
    assert (one["matched"], one["overlap"], one["turned"]) == (2, pytest.approx(1), 1)
    assert (one["heading"], one["score"]) == (pytest.approx(90), pytest.approx(0.75))
    [mixup] = found["mixups"]
    assert (mixup["question"], mixup["count"]) == ("Car: where the front is", 1)


async def test_somebody_is_compared_with_what_a_reviewer_made_final(world: World):
    """Given one task a reviewer corrects, one they accept and one they return, each is listed."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, rev, images=3)
    fixed, fine, returned = [await label(ann, project, box(1), answer(True)) for _ in range(3)]
    for task_id in (fixed, fine, returned):
        await rev.post(f"/tasks/{task_id}/claim", {"stage": "review"})
    space = await rev.get(f"/tasks/{fixed}", params={"stage": "review"})
    old = next(a["id"] for a in space["annotations"] if a["kind"] == "answer")
    change = {"base_version": 0, "upserts": [answer(False)], "deletes": [old]}
    await rev.post(f"/tasks/{fixed}/accept", change)
    await rev.post(f"/tasks/{fine}/accept", {"base_version": 0})
    await rev.post(f"/tasks/{returned}/return", {"comment": "Too loose"})

    path, params = f"/projects/{project.id}", {"user_id": ann.id}
    found = await boss.get(f"{path}/differences", params=params | {"against": "final"})
    assert (found["compared"], found["alike"]) == (2, 1)
    (example,) = found["examples"]
    assert example["task"]["id"] == fixed and example["b"]["user"]["name"] == "Rev"
    (row,) = example["differences"]
    assert (row["name"], row["a"], row["b"]) == ("Is it blurry?", "Yes", "No")
    past = {"since": str(TODAY - timedelta(days=9)), "until": str(TODAY - timedelta(days=2))}
    found = await boss.get(f"{path}/differences", params=params | {"against": "final"} | past)
    assert found["compared"] == 0
    (back,) = await boss.get(f"{path}/returns", params=params)
    assert (back["task_id"], back["comment"], back["reviewer"]["name"]) == (
        returned,
        "Too loose",
        "Rev",
    )
    assert await boss.get(f"{path}/returns", params=params | past) == []


async def test_a_gold_answer_everybody_misses_is_in_doubt(world: World):
    people = [await world.person("annotator", f"P{i}") for i in range(3)]
    boss = await world.person("manager", "Boss")
    project = await world.project(*people, images=2, gold_percent=100)
    for task, right in zip(await tasks_of(project), (True, False), strict=True):
        gold = {"annotations": [answer(right)]}
        await boss.put(f"/tasks/{task.id}/gold", gold, expect=204)
        for person in people:
            await label(person, project, answer(True))
    wrong, right = await boss.get(f"/projects/{project.id}/gold")
    assert (wrong["missed"], wrong["score"], wrong["is_doubtful"]) == (3, 0, True)
    assert (right["missed"], right["score"], right["is_doubtful"]) == (0, 1, False)
    assert wrong["known"] == [{"text": "No", "color": None}]
    params = {"against": "gold", "task_id": wrong["task"]["id"]}
    found = await boss.get(f"/projects/{project.id}/differences", params=params)
    assert len(found["examples"]) == 3 and found["examples"][0]["b"]["user"] is None
    space = await boss.get(f"/tasks/{wrong['task']['id']}")
    assert space["others"][-1]["origin"] == "Known answer"


async def test_finished_work_survives_being_gold_for_a_while(world: World):
    """Given a finished task that was a test in between, its labels are final again after it."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, ben, images=2, review_percent=0, gold_percent=100)
    done, unfinished = await label(ann, project, box(1)), (await tasks_of(project))[1].id
    await boss.put(f"/tasks/{unfinished}/gold", {}, expect=409)
    await boss.put(f"/tasks/{done}/gold", {}, expect=204)
    counts = (await boss.get(f"/projects/{project.id}/stats"))["classes"]
    assert counts[0]["count"] == 0, "gold answers are not finished work"
    assert await label(ben, project, box(300)) == done
    await boss.delete(f"/tasks/{done}/gold")
    space = await boss.get(f"/tasks/{done}")
    assert space["task"]["state"] == "done"
    (only,) = space["others"]
    assert only["user"]["name"] == "Ann" and only["is_final"]
    assert await world.wrong_slots(project.id) == []


async def test_a_cell_of_the_confusion_matrix_opens_its_tasks(world: World):
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=2, review_percent=0)
    first, second = await tasks_of(project)
    await suggest(project, first.id, box(1, class_id="person"), answer(False), confidence=0.6)
    await suggest(project, second.id, box(1))
    for _ in range(2):
        space = await ann.post(f"/projects/{project.id}/next", {})
        drop = [a["id"] for a in space["annotations"]]
        body = {"base_version": 0, "upserts": [box(1), answer(True)], "deletes": drop}
        await ann.post(f"/tasks/{space['task']['id']}/submit", body)
    path, model = f"/projects/{project.id}/evaluation", {"origin": "yolo"}
    found = await boss.get(path, params=model)
    assert found["seen_tasks"] == 2, "both started from the suggestions"
    mixups = {(m["question"], m["a_name"], m["b_name"], m["count"]) for m in found["mixups"]}
    assert mixups == {(None, "Car", "Person", 1), ("Is it blurry?", "Yes", "No", 1)}
    car = next(u for u in found["uses"] if u["id"] == "car")
    assert (car["a"], car["b"], car["both"]) == (2, 1, 1)
    cell = {"truth": "car", "said": "person"}
    (row,) = await boss.get(f"{path}/tasks", params=model | cell)
    assert (row["task"]["id"], row["count"]) == (str(first.id), 1)
    assert await boss.get(f"{path}/tasks", params=model | cell | {"min_confidence": 0.7}) == []
    asked = {"question_id": "blurry", "truth": "true", "said": "false"}
    assert len(await boss.get(f"{path}/tasks", params=model | asked)) == 1


async def test_the_report_adds_up_all_projects(world: World):
    """Given work of two people on two projects, one of them deleted since, every hour counts.

    Each project says how far it is and how much people agree, in the file as well.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    streets, old = await world.project(), await world.project()
    async with session() as db:
        (await db.get_one(Project, old.id)).deleted_at = datetime.now(UTC)
        first = await db.scalar(select(Task).where(Task.project_id == streets.id).limit(1))
        first.state, first.agreement = "done", 0.8
        await db.commit()
    hour = 3_600_000
    for project, person, hours in ((streets, ann, 2), (old, ann, 1), (streets, ben, 1)):
        done = {"stage": "annotate", "submitted": 5, "active_ms": hours * hour}
        await world.add(DailyStat(project_id=project.id, user_id=person.id, day=TODAY, **done))
    # Somebody whose labels a reviewer accepted today did not work today.
    cem = await world.person("annotator", "Cem")
    decided = {"stage": "annotate", "accepted": 3}
    await world.add(DailyStat(project_id=old.id, user_id=cem.id, day=TODAY, **decided))
    path = f"/orgs/{world.org.id}/report"
    found = await boss.get(path)
    assert [(p["user"]["name"], p["projects"], p["active_ms"] / hour) for p in found["people"]] == [
        ("Ann", 2, 3),
        ("Ben", 1, 1),
    ]
    assert [(p["is_deleted"], p["people"], p["submitted"]) for p in found["projects"]] == [
        (False, 2, 10),
        (True, 1, 5),
    ]
    assert [(p["done"], p["total"], p["agreement"]) for p in found["projects"]] == [
        (1, 3, 0.8),
        (0, 3, None),
    ]
    assert found["days"][-1]["submitted"] == found["people"][0]["submitted_by_day"][-1] + 5 == 15
    # For 5 tasks everybody needs 1.5 hours in one project, and in the other 1 hour.
    slow = [(p["task_ms"] * 5 / hour, p["usual_task_ms"] * 5 / hour) for p in found["people"]]
    assert slow == [(1.5, 1.25), (1, 1.5)]
    assert {p["accepted_first_time"] for p in found["people"]} == {None}
    only = await boss.get(path, params={"user_id": ben.id})
    assert only["people"][0]["usual_task_ms"] * 5 / hour == 1.5, "still that of everybody"
    assert len(only["projects"]) == 1 and only["days"][-1]["active_ms"] == hour
    response = await boss.client.get(f"/api/v1{path}.csv", params={"project_id": str(streets.id)})
    rows = list(csv.DictReader(io.StringIO(response.text)))
    assert [(r["name"], r["project"], r["active_hours"]) for r in rows] == [
        ("Ann", "Street signs", "2.0000"),
        ("Ben", "Street signs", "1.0000"),
    ]
    assert {(r["completed"], r["project_done"], r["project_agreement"]) for r in rows} == {
        ("0", "0.3333", "0.8000")
    }
    await ann.get(f"{path}.csv", expect=403)
    await boss.client.get(f"/api/v1/projects/{streets.id}/stats.csv", params={"since": str(TODAY)})
    async with session() as db:
        events = await db.scalars(
            select(AuditEvent).where(AuditEvent.org_id == world.org.id).order_by(AuditEvent.id)
        )
        said = [(e.action, e.actor_id, e.detail["project"], e.detail["until"]) for e in events]
    assert said == [("report.downloaded", boss.id, "Street signs", str(TODAY))] * 2
    await ann.get(path, expect=403)


async def test_the_report_knows_teams(world: World):
    """Given two people of a team and one of none, there is a row for each, and they add up.

    One team can be looked at alone. A file has a row for each person, with all of the period.
    """
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cem")]
    boss, streets, harbors = await world.person("manager"), *[await world.project() for _ in "ab"]
    hour, day = 3_600_000, timedelta(days=1)
    for project, person, when, hours, tasks in (
        (streets, people[0], TODAY, 2, 4),
        (harbors, people[0], TODAY - day, 1, 1),
        (streets, people[1], TODAY, 1, 1),
        (streets, people[2], TODAY, 2, 5),
    ):
        done = {"stage": "annotate", "submitted": tasks, "active_ms": hours * hour}
        await world.add(DailyStat(project_id=project.id, user_id=person.id, day=when, **done))
    path = f"/orgs/{world.org.id}"
    assert (await boss.get(f"{path}/report"))["teams"] == []
    owner = await world.person("owner")
    two = [str(p.id) for p in people[:2]]
    await owner.patch(f"{path}/members", {"user_ids": two, "team": "Manila"}, expect=204)
    found = await boss.get(f"{path}/report")
    assert {p["user"]["name"]: p["team"] for p in found["people"]} == {
        "Ann": "Manila",
        "Ben": "Manila",
        "Cem": None,
    }
    rows = [
        (t["team"], t["people"], t["projects"], t["submitted"], t["active_ms"] / hour)
        for t in found["teams"]
    ]
    assert rows == [("Manila", 2, 2, 6, 4), (None, 1, 1, 5, 2)]
    assert [n / hour for n in found["teams"][0]["active_ms_by_day"][-2:]] == [1, 3]
    # 10 tasks of the streets took 5 hours, and the only one of the harbors 1.
    assert found["teams"][0]["task_ms"] * 6 / hour == 4
    assert found["teams"][0]["usual_task_ms"] * 6 / hour == 3.5
    for team, names in (("Manila", {"Ann", "Ben"}), ("", {"Cem"}), ("Lisbon", set())):
        only = await boss.get(f"{path}/report", params={"team": team})
        assert {p["user"]["name"] for p in only["people"]} == names

    async def file(**asked: str) -> list[dict[str, str]]:
        response = await boss.client.get(f"/api/v1{path}/report.csv", params=asked)
        return list(csv.DictReader(io.StringIO(response.text)))

    assert [(r["name"], r["team"]) for r in await file(team="Manila")] == [
        ("Ann", "Manila"),
        ("Ann", "Manila"),
        ("Ben", "Manila"),
    ]
    each = [
        (r["name"], r["email"], r["team"], r["submitted"], r["reviewed"], r["active_hours"])
        for r in await file(rows="people")
    ]
    ann, ben, cem = (p.user.email for p in people)
    assert each == [
        ("Ann", ann, "Manila", "5", "0", "3.0000"),
        ("Ben", ben, "Manila", "1", "0", "1.0000"),
        ("Cem", cem, "", "5", "0", "2.0000"),
    ]


async def test_hours_stay_with_the_team_somebody_was_in(world: World):
    """Given people who worked before and after they got a team, all of it counts for that team.

    It stays there when somebody moves or leaves. A new name for everybody in it is its new name.
    """
    ann, ben = [await world.person("annotator", name) for name in ("Ann", "Ben")]
    boss, owner = await world.person("manager"), await world.person("owner")
    first, second = await world.project(ann, ben), await world.project(ann, ben)
    path = f"/orgs/{world.org.id}"

    async def label(person, project) -> None:
        task_id = (await person.post(f"/projects/{project.id}/next", {}))["task"]["id"]
        await person.post(f"/tasks/{task_id}/submit", {"base_version": 0, "upserts": [box()]})

    async def put(team: str | None, *people) -> dict[str | None, int]:
        """Put people into a team, and return how many tasks count for each."""
        body = {"user_ids": [str(p.id) for p in people], "team": team}
        await owner.patch(f"{path}/members", body, expect=204)
        found = await boss.get(f"{path}/report")
        return {t["team"]: t["submitted"] for t in found["teams"]}

    await label(ann, first)
    assert await put("Porto", ann, ben) == {"Porto": 1}
    assert await put(None, ann, ben) == {}, "a mistake that is taken back leaves nothing behind"
    assert await put("Manilla", ann, ben) == {"Manilla": 1}
    await label(ann, second)
    await label(ben, first)
    assert await put("Manila", ann, ben) == {"Manila": 3}
    assert await put("Lisbon", ann) == {"Manila": 3}
    await label(ann, second)
    await owner.delete(f"{path}/members/{ann.id}")
    assert await put("Lisbon", ben) == {"Manila": 2, "Lisbon": 2}
    response = await boss.client.get(f"/api/v1{path}/report.csv", params={"rows": "people"})
    rows = csv.DictReader(io.StringIO(response.text))
    assert [(r["name"], r["team"], r["submitted"]) for r in rows] == [
        ("Ann", "Lisbon", "2"),
        ("Ann", "Manila", "1"),
        ("Ben", "Manila", "1"),
    ]
