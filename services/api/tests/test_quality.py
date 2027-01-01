"""Statistics, agreement and evaluation, through the API and as people see them."""

import asyncio
import csv
import io
from datetime import UTC, datetime, time, timedelta

import pytest
from sqlalchemy import select, text, update

from openannotate_server import quality, reports
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    Assignment,
    DailyStat,
    Dataset,
    Item,
    Job,
    OntologyVersion,
    Project,
    Report,
    Task,
    new_id,
)
from tests.world import World, box, uid

TODAY = datetime.now(UTC).date()


def answer(value, question="blurry", target=None):
    """Return an answer with a new id."""
    data = {"value": value} | ({"target": target} if target else {})
    return {"id": str(new_id()), "class_id": question, "kind": "answer", "data": data}


async def label(person, project, *labels, active_ms=0):
    """Take the next task, submit labels for it and return its id."""
    space = await person.post(f"/projects/{project.id}/next", {})
    task_id = space["task"]["id"]
    body = {"base_version": space["work"]["version"], "upserts": labels, "active_ms": active_ms}
    done = await person.post(f"/tasks/{task_id}/submit", body)
    assert done["problems"] == []
    return task_id


async def suggest(project, task_id, *labels, origin="yolo", confidence=0.9):
    """Store suggestions of a model for a task."""
    async with session() as db:
        work = Assignment(
            task_id=task_id,
            project_id=project.id,
            stage="suggest",
            state="submitted",
            origin=origin,
            version=1,
        )
        db.add(work)
        await db.flush()
        for one in labels:
            row = {"confidence": confidence, "source": "model"} | one | {"id": uid(one["id"])}
            db.add(Annotation(assignment_id=work.id, project_id=project.id, task_id=task_id, **row))
        await db.commit()


async def tasks_of(project):
    async with session() as db:
        query = select(Task).where(Task.project_id == project.id).order_by(Task.id)
        return (await db.scalars(query)).all()


async def make_large(monkeypatch):
    """Have every project treated as one that is too large to report on in a request."""
    monkeypatch.setattr(quality, "_SMALL_TASKS", -1)


# --- Statistics --------------------------------------------------------------------------


async def test_a_guest_sees_how_far_a_project_is_but_not_who_did_it(world: World):
    """Given finished work, somebody who may only look gets progress and days, without people."""
    ann, guest = await world.person("annotator", "Ann"), await world.person("guest", "Rosa")
    project = await world.project(ann, guest, images=2, review_percent=0)
    await label(ann, project, box(1))
    stats = await guest.get(f"/projects/{project.id}/stats")
    assert stats["progress"]["done"] == 1 and stats["days"][-1]["submitted"] == 1
    assert stats["people"] == []
    await guest.get(f"/projects/{project.id}/stats.csv", expect=403)


async def test_stats_add_up_the_work_of_each_person_and_day(world: World):
    """Given two people, a review that sends one task back, and earlier days, totals add up."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    rev, boss = await world.person("reviewer", "Rev"), await world.person("manager", "Boss")
    project = await world.project(ann, ben, rev, images=4)
    first = await label(ann, project, box(1), box(2), active_ms=4000)
    second = await label(ann, project, box(3), active_ms=2000)
    await label(ben, project, active_ms=3000)
    for task_id, action, body in (
        (first, "accept", {"base_version": 0, "active_ms": 1000}),
        (second, "return", {"comment": "Too loose"}),
    ):
        await rev.post(f"/tasks/{task_id}/claim", {"stage": "review"})
        await rev.post(f"/tasks/{task_id}/{action}", body)
    yesterday = {"day": TODAY - timedelta(days=1), "stage": "annotate", "submitted": 5}
    long_ago = {"day": TODAY - timedelta(days=90), "stage": "annotate", "submitted": 70}
    for old in (yesterday, long_ago):
        await world.add(DailyStat(project_id=project.id, user_id=ann.id, **old))

    stats = await boss.get(f"/projects/{project.id}/stats")
    people = {p["user"]["name"]: p for p in stats["people"]}
    assert list(people) == ["Ann", "Ben", "Rev"], "most work first, and only who did some"
    assert people["Ann"] | {"user": None} == {
        "user": None,
        "submitted": 7,
        "reviewed": 0,
        "skipped": 0,
        "annotations": 3,
        "active_ms": 6000,
        "tasks_per_hour": 4200.0,
        "median_task_ms": 3000,
        "accepted_first_time": 0.5,
        "decided_count": 2,
        "gold_score": None,
        "gold_count": 0,
        "agreement": None,
        "agreement_count": 0,
        "submitted_by_day": [0] * 29 + [5, 2],
        "reviewed_by_day": [0] * 31,
        "active_ms_by_day": [0] * 30 + [6000],
    }
    assert people["Rev"]["reviewed"] == 2 and people["Rev"]["median_task_ms"] is None
    assert people["Rev"]["active_ms"] == 1000

    assert len(stats["days"]) == 31 and stats["days"][0]["submitted"] == 0
    assert stats["days"][-2]["submitted"] == 5
    assert stats["days"][-1] == {
        "day": TODAY.isoformat(),
        "submitted": 3,
        "accepted": 1,
        "corrected": 0,
        "returned": 1,
        "skipped": 0,
        "completed": 1,
        "active_ms": 10_000,
    }
    early = {"since": str(TODAY - timedelta(days=91)), "until": str(TODAY - timedelta(days=89))}
    stats = await boss.get(f"/projects/{project.id}/stats", params=early)
    assert [d["submitted"] for d in stats["days"]] == [0, 70, 0]


async def test_labels_that_a_reviewer_decided_otherwise_were_not_accepted(world: World):
    """Given one of two people whose answers are overruled, their work is not counted as accepted.

    A box that the reviewer moves a little changes nothing, and taking the decisions back takes
    that back too.
    """
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    rev, boss = await world.person("reviewer", "Rev"), await world.person("manager")
    project = await world.project(ann, ben, rev, images=2, labels_per_item=2)
    one, two = [t.id for t in await tasks_of(project)]
    for person, blurry in ((ann, True), (ben, False)):
        for n in (1, 2):
            await label(person, project, box(n), answer(blurry))

    async def shares() -> dict[str, tuple[float | None, int]]:
        people = (await boss.get(f"/projects/{project.id}/stats"))["people"]
        by_name = {p["user"]["name"]: p for p in people}
        fields = ("accepted_first_time", "decided_count")
        return {n: tuple(by_name[n][f] for f in fields) for n in ("Ann", "Ben")}

    settle = f"/projects/{project.id}/settle"
    decided = {"task_id": str(one), "answers": [{"question_id": "blurry", "value": True}]}
    await rev.post(settle, {"tasks": [decided]})
    assert await shares() == {"Ann": (1, 1), "Ben": (0, 1)}
    space = await rev.post(f"/tasks/{two}/claim", {"stage": "review"})
    moved = [
        a | {"data": a["data"] | {"x": 12}} for a in space["annotations"] if a["kind"] == "bbox"
    ]
    said = [answer(True)] if not any(a["kind"] == "answer" for a in space["annotations"]) else []
    await rev.post(f"/tasks/{two}/accept", {"base_version": 0, "upserts": moved + said})
    assert await shares() == {"Ann": (1, 2), "Ben": (0, 2)}
    await rev.post(f"/tasks/{two}/take-back", {"stage": "review"})
    await rev.post(f"{settle}/undo", {"task_ids": [str(one)]})
    assert await shares() == {"Ann": (None, 0), "Ben": (None, 0)}


async def test_a_period_must_make_sense(world: World):
    boss = await world.person("manager")
    project = await world.project(images=1)
    path = f"/projects/{project.id}/stats"
    problem = await boss.get(
        path, params={"since": "2026-02-02", "until": "2026-02-01"}, expect=422
    )
    assert problem["message"] == "The first day is after the last day"
    problem = await boss.get(path, params={"since": "0001-01-01"}, expect=422)
    assert "two years" in problem["message"]


async def test_time_on_redone_work_is_counted_once(world: World):
    """Given 4 s of work, sent back, and 2 s of changes, the person is paid for 6 s, not 10. The
    reviewer worked 1 s each time."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)
    task_id = await label(ann, project, box(1), active_ms=4000)
    review = {"base_version": 0, "active_ms": 1000}
    await rev.post(f"/tasks/{task_id}/claim", {"stage": "review"})
    await rev.put(f"/tasks/{task_id}/annotations", review | {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Again"})
    await label(ann, project, active_ms=2000)
    await rev.post(f"/tasks/{task_id}/claim", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/accept", review)
    async with session() as db:
        times = select(DailyStat.stage, DailyStat.active_ms).where(
            DailyStat.project_id == project.id
        )
        assert dict((await db.execute(times)).all()) == {"annotate": 6000, "review": 2000}


async def test_the_forecast_uses_the_last_seven_active_days(world: World):
    """Given 7 days with 2 finished tasks each and an older day with 100, 5 tasks take 3 days."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=6, review_percent=0)
    path = f"/projects/{project.id}/stats"
    assert (await boss.get(path))["forecast"] == {"remaining": 6, "per_day": 0, "done_on": None}

    await label(ann, project)
    tomorrow = (await boss.get(path, params={"until": str(TODAY)}))["forecast"]
    assert tomorrow["per_day"] == 1, "with no other day, today has to do"

    for ago, completed in [*((2 * i, 2) for i in range(1, 8)), (40, 100)]:
        day = TODAY - timedelta(days=ago)
        row = {"day": day, "stage": "annotate", "completed": completed, "submitted": 1}
        await world.add(DailyStat(project_id=project.id, user_id=ann.id, **row))
    async with session() as db:
        await db.execute(text("UPDATE projects SET stats_at = NULL"))
        await db.commit()
    done_on = str(TODAY + timedelta(days=3))
    found = await boss.get(path)
    assert found["forecast"] == {"remaining": 5, "per_day": 2, "done_on": done_on}
    assert found["done_by_day"][-1] == 1, "as many as are done now"
    rows = [(await p.get(f"/orgs/{world.org.id}/projects"))[0] for p in (boss, ann)]
    assert [r["done_on"] for r in rows] == [done_on, None], "the list says the same, to managers"

    await boss.patch(f"/projects/{project.id}", {"archived": True})
    stopped = {"remaining": 5, "per_day": 0, "done_on": None}
    assert (await boss.get(path))["forecast"] == stopped, "it gives out no tasks"
    await boss.patch(f"/projects/{project.id}", {"archived": False})

    async with session() as db:
        taken_back = update(DailyStat).where(DailyStat.project_id == project.id)
        await db.execute(taken_back.values(completed=-1))
        await db.commit()
    assert (await boss.get(path))["forecast"] == {"remaining": 5, "per_day": 0, "done_on": None}


async def test_what_was_done_is_counted_back_from_now(world: World):
    """Given tasks that were imported, finished twice or are open again, each counts at most once.

    It counts on the day on which its labels became final, whoever finished it.
    """
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=6, review_percent=0)
    tasks = [await label(ann, project, box(1)) for _ in range(2)]
    edit = f"/projects/{project.id}/tasks/edit"
    await boss.post(edit, {"action": "reopen", "task_ids": tasks})
    await label(ann, project)  # one of the two again, and that goes to a reviewer
    await boss.post(edit, {"action": "accept", "task_ids": tasks})
    imported = [t for t in await tasks_of(project) if str(t.id) not in tasks]
    async with session() as db:
        for task, ago in zip(imported[:3], (3, 2, 2), strict=True):
            noon = datetime.combine(TODAY, time(12), UTC) - timedelta(days=ago)
            values = {"state": "done", "open_slots": 0, "completed_at": noon}
            await db.execute(update(Task).where(Task.id == task.id).values(values))
        await db.commit()

    async def asked(first, last):
        params = {"since": str(_ago(first)), "until": str(_ago(last))}
        found = await boss.get(f"/projects/{project.id}/stats", params=params)
        return found["done_by_day"], [d["completed"] for d in found["days"]]

    assert await asked(4, 0) == ([0, 1, 3, 3, 4], [0, 1, 2, 0, 1])
    assert await asked(3, 1) == ([1, 3, 3], [1, 2, 0]), "what came after the period is taken off"


def _ago(days):
    return TODAY - timedelta(days=days)


async def test_the_csv_has_a_line_per_person_and_day(world: World):
    """Given a person whose name is a formula, a spreadsheet shows it and does not run it."""
    eve, boss = await world.person("annotator", "=1+1"), await world.person("manager", "Boss")
    project = await world.project(eve, images=1)
    await label(eve, project, box(1), active_ms=1800)
    past = {"day": TODAY - timedelta(days=3), "stage": "annotate", "submitted": 2}
    await world.add(DailyStat(project_id=project.id, user_id=eve.id, active_ms=5_400_000, **past))
    response = await boss.client.get(f"/api/v1/projects/{project.id}/stats.csv")
    assert response.status_code == 200 and "attachment" in response.headers["content-disposition"]
    old, new = csv.DictReader(io.StringIO(response.text))
    assert (old["day"], old["submitted"], old["active_hours"]) == (str(past["day"]), "2", "1.5000")
    assert (new["day"], new["submitted"], new["annotations"]) == (str(TODAY), "1", "1")
    assert new["name"] == "'=1+1" and new["active_hours"] == "0.0005"


async def test_classes_and_answers_are_counted_in_final_labels(world: World):
    """Given two finished tasks and one in review, only finished labels count, by answer."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=3, review_percent=0)
    await label(ann, project, box(1), box(2), answer(True))
    await label(ann, project, box(3), answer(True))
    space = await ann.post(f"/projects/{project.id}/next", {})
    unfinished = {"base_version": 0, "upserts": [box(4)]}
    await ann.put(f"/tasks/{space['task']['id']}/annotations", unfinished)
    stats = await boss.get(f"/projects/{project.id}/stats")
    assert stats["computed_at"] and not stats["refreshing"] and not stats["sampled"]
    rows = {(c["name"], c["value"]): (c["count"], c["task_count"]) for c in stats["classes"]}
    assert rows == {
        ("Car", None): (3, 2),
        ("Person", None): (0, 0),
        ("Is it blurry?: Yes", "true"): (2, 2),
        ("Is it blurry?: No", "false"): (0, 0),
    }
    for said, tasks in (("true", 2), ("false", 0)):
        wanted = {"filter": {"class_id": "car", "answers": [f"blurry:{said}"]}}
        found = await boss.post(f"/projects/{project.id}/tasks/query", wanted)
        assert len(found["items"]) == tasks, "each number leads to the tasks behind it"


async def test_a_class_leads_to_the_tasks_whose_final_labels_have_it(world: World):
    """Given a car that a reviewer made a person, only the person is found once it is done."""
    ann, rev = await world.person("annotator", "Ann"), await world.person("reviewer", "Rev")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, rev, images=1)

    async def found(class_id):
        wanted = {"filter": {"class_id": class_id}}
        return len((await boss.post(f"/projects/{project.id}/tasks/query", wanted))["items"])

    task_id = await label(ann, project, box(1))
    assert await found("car") == 1, "until then what people marked counts"
    space = await rev.post(f"/tasks/{task_id}/claim", {"stage": "review"})
    drop = [a["id"] for a in space["annotations"]]
    fixed = {"base_version": 0, "upserts": [box(1, class_id="person")], "deletes": drop}
    await rev.post(f"/tasks/{task_id}/accept", fixed)
    assert (await found("car"), await found("person")) == (0, 1)


async def test_numbers_are_counted_along_their_scale(world: World):
    """Given answers of 0, 0.5 and 1 to a question from 0 to 1, each is where it belongs."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    asked = {"id": "humor", "title": "Humor", "type": "number", "min": 0, "max": 1}
    schema = {"questions": [asked, asked | {"id": "spam", "title": "Spam"}]}
    project = await world.project(ann, images=3, review_percent=0, schema=schema)
    for value in (0, 0.5, 1):
        await label(ann, project, answer(value, "humor"))
    (humor,) = (await boss.get(f"/projects/{project.id}/stats"))["numbers"]
    assert (humor["question_id"], humor["mean"]) == ("humor", 0.5), "nobody answered the other"
    assert (humor["low"], humor["high"]) == (0, 1)
    assert [i for i, n in enumerate(humor["counts"]) if n] == [0, 10, 19]


async def test_an_organization_at_a_glance(world: World):
    """Given two labels that Ann drew and one that was imported, there are three."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=2)
    await label(ann, project, box(1), box(2))
    uri = await world.upload("labels.csv", "key,class,x,y,w,h\n00001.jpg,Car,1,2,30,40\n")
    body = {"uri": uri, "format": "csv", "use_as": "final"}
    await boss.post(f"/projects/{project.id}/label-imports", body, expect=202)
    await world.run_jobs()
    async with session() as db:
        await db.execute(update(Item).where(Item.org_id == world.org.id).values(size_bytes=1000))
        await db.execute(update(Dataset).where(Dataset.org_id == world.org.id).values(item_count=2))
        await db.commit()
    found = await boss.get(f"/orgs/{world.org.id}/stats")
    assert found["days"][-1]["submitted"] == 1 and len(found["days"]) == 31
    del found["days"]
    assert found == {
        "projects": 1,
        "items": 2,
        "annotations": 3,
        "members": 2,
        "storage_bytes": 2000,
    }


# --- Agreement ---------------------------------------------------------------------------


async def test_three_people_label_the_same_items(world: World):
    """Given two images: all agree on the first, and on the second Cy misses the car and says it
    is blurry. Pairs with Cy then score (0 + 0) / 2, and Ann and Ben 1."""
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cy")]
    boss = await world.person("manager", "Boss")
    project = await world.project(*people, images=2, labels_per_item=3)
    for person in people:
        await label(person, project, box(5), answer(False))
    for person in people:
        odd = person.user.name == "Cy"
        labels = [answer(True)] if odd else [box(5), answer(False)]
        hard = await label(person, project, *labels)

    found = await boss.get(f"/projects/{project.id}/quality")
    assert found["computed_at"] and not found["refreshing"] and not found["sampled"]
    assert found["compared_items"] == 2
    assert found["agreement"] == pytest.approx((1 + 1 / 3) / 2)
    assert [t["id"] for t in found["lowest"]] == [hard]
    rows = {c["class_id"]: c for c in found["classes"]}
    assert rows["car"]["metric"] == "iou" and rows["car"]["agreement"] == pytest.approx(4 / 6)
    assert rows["blurry"]["agreement"] == pytest.approx(4 / 6)
    # No no no | no no yes: 2/6 disagree within an image, 2 * 5 * 1 / 30 between all.
    assert rows["blurry"]["alpha"] == pytest.approx(0)
    assert rows["person"]["item_count"] == 0 and rows["person"]["alpha"] is None
    pairs = {(p["a"]["name"], p["b"]["name"]): p for p in found["pairs"]}
    pairs = {tuple(sorted(names)): p for names, p in pairs.items()}
    assert pairs["Ann", "Ben"]["agreement"] == 1 and pairs["Ann", "Ben"]["item_count"] == 2
    assert pairs["Ann", "Cy"]["agreement"] == pytest.approx(0.5)
    kappas = {row["class_id"]: row["kappa"] for row in pairs["Ann", "Cy"]["by_class"]}
    assert kappas["blurry"] == pytest.approx(0), "no no, no yes"

    stats = await boss.get(f"/projects/{project.id}/stats")
    agreement = {p["user"]["name"]: p["agreement"] for p in stats["people"]}
    assert agreement == {"Ann": 0.75, "Ben": 0.75, "Cy": 0.5}


async def test_a_rubric_is_reported_per_criterion_and_as_a_whole(world: World):
    """Given two graders of two responses, each criterion and the weighted score get a number."""
    schema = {
        "questions": [
            {"type": "boolean", "id": "right", "title": "Right?", "weight": 3},
            {"type": "rating", "id": "tone", "title": "Tone", "weight": 1},
        ]
    }
    for question in schema["questions"]:
        question |= {"scope": "response", "group": "Grade"}
    chat = {
        "messages": [{"role": "user", "content": "Hi"}],
        "responses": [{"id": "a", "content": "Hello"}, {"id": "b", "content": "Yo"}],
    }
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, ben, contents=(chat,), schema=schema, labels_per_item=2)
    for person, tone in ((ann, 5), (ben, 1)):
        grades = [
            ("right", True, "a"),
            ("tone", tone, "a"),
            ("right", False, "b"),
            ("tone", 1, "b"),
        ]
        await label(person, project, *(answer(v, q, f"responses/{r}") for q, v, r in grades))
    found = await boss.get(f"/projects/{project.id}/quality")
    rows = {c["class_id"]: c for c in found["classes"]}
    assert (rows["right"]["agreement"], rows["right"]["alpha"]) == (1, 1)
    assert rows["tone"]["agreement"] == 0.5 and rows["tone"]["weight"] == 1
    (rubric,) = found["rubrics"]
    # Response a scores 4/4 and 3/4, response b 0 twice.
    assert rubric["group"] == "Grade" and rubric["criteria"] == ["right", "tone"]
    assert rubric["agreement"] == pytest.approx((0.75 + 1) / 2)
    assert 0.8 < rubric["alpha"] < 1


async def test_criteria_of_their_own_count_together(world: World):
    """Given prompts with two and three criteria, both prompts weigh the same in agreement."""
    met = {"type": "boolean", "id": "met", "title": "Met?", "scope": "criterion"}
    chats = [
        {
            "messages": [{"role": "user", "content": f"Question {n}"}],
            "responses": [{"id": "a", "content": "Hello"}],
            "rubric": [{"id": f"c{i}", "criterion": f"Point {i}"} for i in range(n + 1)],
        }
        for n in (1, 2)
    ]
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    wanted = {"schema": {"questions": [met]}, "labels_per_item": 2}
    project = await world.project(ann, ben, contents=tuple(chats), **wanted)
    for person, last in ((ann, True), (ben, False)):
        for n in (1, 2):
            values = [i != 0 for i in range(n)] + [last]
            places = [f"responses/a/criteria/c{i}" for i in range(n + 1)]
            await label(
                person, project, *(answer(v, "met", p) for v, p in zip(values, places, strict=True))
            )
    [row] = (await boss.get(f"/projects/{project.id}/quality"))["classes"]
    assert row["agreement"] == pytest.approx((1 / 2 + 2 / 3) / 2)
    assert row["alpha"] is not None and 0 < row["alpha"] < 1


async def test_ticking_nothing_is_an_answer_where_it_was_asked(world: World):
    """Given four texts and two people, who name topics, of which "Threat" has a second question.

    On the first text only Ann ticks a threat and how bad it is. Ben was not asked the second
    question. On the others nobody ticks anything, and once Ben did that before the question came.
    """
    options = [{"id": i, "name": i.title()} for i in ("threat", "insult")]
    topics = {"id": "topics", "title": "Topics", "type": "multiselect", "options": options}
    how = {"id": "how", "title": "How", "type": "multiselect", "options": options}
    how |= {"show_if": {"field": "topics", "any_of": ["threat"]}}
    schema = {"questions": [topics, how]}
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    texts = tuple({"text": f"Text {n}"} for n in range(4))
    project = await world.project(ann, ben, contents=texts, schema=schema, labels_per_item=2)
    for n in range(4):
        said = [answer(["threat"], "topics"), answer(["insult"], "how")] if n == 0 else []
        await label(ann, project, *said)
        await label(ben, project)
    found = await boss.get(f"/projects/{project.id}/quality")
    rows = {row["class_id"]: row for row in found["classes"]}
    assert rows["topics"]["item_count"] == 4 and rows["topics"]["people"] == 2
    assert rows["topics"]["agreement"] == pytest.approx(3 / 4)
    assert rows["topics"]["alpha"] == pytest.approx(0), "one yes of eight, which nobody shared"
    assert rows["how"]["alpha"] is None, "only Ann was asked"

    # The question about topics came after the first version, and after all of this work.
    async with session() as db:
        first = await db.get_one(OntologyVersion, project.ontology_version_id)
        second = OntologyVersion(
            ontology_id=first.ontology_id, version=2, label_schema=first.label_schema
        )
        first.label_schema = {"questions": []}
        db.add(second)
        await db.flush()
        await db.execute(
            update(Project).where(Project.id == project.id).values(ontology_version_id=second.id)
        )
        await db.commit()
    await reports.outdate(project.id, "quality")
    found = await boss.get(f"/projects/{project.id}/quality")
    assert found["classes"][0]["alpha"] is None, "nobody saw it, and Ann alone answered it"


async def test_people_who_are_asked_because_others_disagree_do_not_count(world: World):
    """Given two images, one on which Ann and Ben disagree, so that two more people are asked.

    Everybody else agrees with Ann. The number stays what the first two gave, whatever is settled.
    """
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cy", "Dee")]
    boss = await world.person("manager", "Boss")
    settings = {"labels_per_item": 2, "ask_more": 2, "min_agreement": 0.4, "review_percent": 0}
    project = await world.project(*people, images=2, **settings)
    for n in range(2):
        for person, is_blurry in zip(people[:2], (True, n == 1), strict=True):
            await label(person, project, answer(is_blurry))
    for person in people[2:]:
        await label(person, project, answer(True))
    found = await boss.get(f"/projects/{project.id}/quality")
    assert found["compared_items"] == 2 and found["agreement"] == 0.5
    assert found["classes"][0]["people"] == 2
    assert [p["item_count"] for p in found["pairs"]] == [2]


async def test_agreement_says_who_saw_suggestions(world: World):
    """Given three images, one with a suggestion that both people start from and accept."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, ben, images=3, labels_per_item=2)
    (first, *_) = await tasks_of(project)
    await suggest(project, first.id, box(5))
    for person, x in ((ann, 5), (ben, 300)):
        for _ in range(3):
            space = await person.post(f"/projects/{project.id}/next", {})
            is_first = space["task"]["id"] == str(first.id)
            body = {"base_version": space["work"]["version"], "active_ms": 0}
            body |= {"upserts": [] if is_first else [box(x)]}
            await person.post(f"/tasks/{space['task']['id']}/submit", body)
    found = await boss.get(f"/projects/{project.id}/quality")
    assert found["agreement"] == pytest.approx(1 / 3) and found["suggested_items"] == 1
    assert found["suggestions"]["item_count"] == 2 and found["suggestions"]["agreement"] == 0


async def test_gold_results_and_scoring_again(world: World):
    """Given a gold answer that was wrong, scoring again corrects scores and daily totals."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=1, gold_percent=100)
    (task,) = await tasks_of(project)
    ends = [box(5), box(300)]
    link = {"source": ends[0]["id"], "target": ends[1]["id"]}
    async with session() as db:
        await db.execute(
            text("""
                UPDATE ontology_versions SET label_schema =
                    label_schema || '{"relations": [{"id": "tows", "name": "Tows"}]}'
                WHERE id = :id
            """),
            {"id": project.ontology_version_id},
        )
        await db.commit()
    tows = {"id": str(new_id()), "class_id": "tows", "kind": "relation", "data": link}
    await boss.put(f"/tasks/{task.id}/gold", {"annotations": [box(300)]}, expect=204)
    await label(ann, project, *ends, tows)
    path = f"/projects/{project.id}/quality"
    (result,) = (await boss.get(path))["gold"]
    assert result["user"]["name"] == "Ann" and result["task_count"] == 1
    assert result["score"] == pytest.approx(2 / 4)

    await boss.put(f"/tasks/{task.id}/gold", {"annotations": [*ends, tows]}, expect=204)
    for _ in range(2):  # running it again changes nothing
        job = await boss.post(f"{path}/recompute", expect=202)
        assert job["kind"] == "quality.recompute" and job["state"] == "queued"
        await world.run_jobs()
    (result,) = (await boss.get(path))["gold"]
    assert result["score"] == pytest.approx(1), "gold relations find their ends"
    stats = await boss.get(f"/projects/{project.id}/stats")
    assert stats["people"][0]["gold_score"] == pytest.approx(1)


async def test_recompute_scores_finished_tasks_again(world: World):
    """Given scores that are out of date, only tasks everybody finished get a new one."""
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    project = await world.project(ann, ben, images=2, labels_per_item=2)
    for person in (ann, ben):
        done = await label(person, project, box(5))
    await label(ann, project, box(5))
    async with session() as db:
        old = {"agreement": 0.1, "least_agreement": 0.1}
        await db.execute(update(Task).where(Task.id == done).values(**old))
        await db.commit()
    first = await boss.post(f"/projects/{project.id}/quality/recompute", expect=202)
    second = await boss.post(f"/projects/{project.id}/quality/recompute", expect=202)
    assert first["id"] == second["id"], "asking twice does not do the work twice"
    await world.run_jobs()
    scores = {str(t.id): (t.agreement, t.least_agreement) for t in await tasks_of(project)}
    assert scores.pop(done) == (1, 1) and list(scores.values()) == [(None, None)]
    async with session() as db:
        assert (await db.get_one(Job, first["id"])).result == {"tasks": 1, "gold_tasks": 0}


async def test_a_large_project_answers_at_once_and_catches_up(world: World, monkeypatch):
    """Given a project too large for a request, the page gets the old report and a job starts,
    one however many people ask. The sample is smaller than the project, and it says so."""
    await make_large(monkeypatch)
    monkeypatch.setattr(quality, "COMPARED_PAIRS", 2)
    monkeypatch.setattr(quality, "COUNTED_TASKS", 1)
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    boss = await world.person("manager", "Boss")
    settings = {"labels_per_item": 2, "review_percent": 0}
    project = await world.project(ann, ben, images=3, **settings)
    for _ in range(3):
        for person in (ann, ben):
            await label(person, project, box(5))
    path = f"/projects/{project.id}/quality"
    empty = await asyncio.gather(*(boss.get(path) for _ in range(5)))
    for page in empty:
        assert page["computed_at"] is None and page["refreshing"] and page["classes"] == []
    async with session() as db:
        jobs = select(Job).where(Job.project_id == project.id, Job.kind == "report")
        assert len((await db.scalars(jobs)).all()) == 1

    await world.run_jobs()
    found = await boss.get(path)
    assert found["computed_at"] and not found["refreshing"]
    assert found["sampled"] and found["compared_items"] == 3 and found["agreement"] == 1
    assert found["pairs"][0]["item_count"] == 2
    path_of_stats = f"/projects/{project.id}/stats"
    assert (await boss.get(path_of_stats))["refreshing"], "labels are counted by themselves"
    await world.run_jobs()
    stats = await boss.get(path_of_stats)
    assert stats["sampled"] and stats["classes"][0]["count"] == 3, "scaled up from one task"

    async with session() as db:
        an_hour_ago = datetime.now(UTC) - timedelta(hours=1)
        await db.execute(update(Report).values(computed_at=an_hour_ago))
        await db.commit()
    old = await boss.get(path)
    assert old["refreshing"] and old["agreement"] == 1, "the old numbers stay until new ones exist"
    await world.run_jobs()


async def test_a_report_that_fails_says_so_and_is_not_tried_on_every_visit(
    world: World, monkeypatch
):
    await make_large(monkeypatch)

    async def broken(report, progress):
        raise ValueError("out of luck")

    monkeypatch.setitem(reports._computes, "quality", broken)
    boss = await world.person("manager")
    project = await world.project(images=1)
    path = f"/projects/{project.id}/quality"
    await boss.get(path)
    for _ in range(3):
        async with session() as db:
            past = datetime.now(UTC) - timedelta(minutes=1)
            await db.execute(update(Job).where(Job.state == "queued").values(run_at=past))
            await db.commit()
        await world.run_jobs()
    found = await boss.get(path)
    assert not found["refreshing"] and "out of luck" in found["refresh_error"]


# --- Models ------------------------------------------------------------------------------


async def test_a_model_is_compared_with_final_labels(world: World):
    """Given a model that finds one of two cars, invents one, and ran twice on a task, its newest
    suggestions are measured against finished tasks only."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=3, review_percent=0, blind_percent=100)
    first, second, third = await tasks_of(project)
    await suggest(project, first.id, box(400))
    await suggest(project, first.id, box(1))
    await suggest(project, second.id, box(300), confidence=0.4)
    await suggest(project, third.id, box(1))
    await suggest(project, third.id, box(1), origin="import")
    await label(ann, project, box(1))
    await label(ann, project, box(1))

    origins = await boss.get(f"/projects/{project.id}/evaluations")
    assert [(o["origin"], o["task_count"]) for o in origins] == [("import", 1), ("yolo", 3)]
    path = f"/projects/{project.id}/evaluation"
    found = await boss.get(path, params={"origin": "yolo"})
    assert found["task_count"] == found["total_tasks"] == 2 and not found["sampled"]
    car = found["classes"][0]
    assert (car["precision"], car["recall"], car["f1"], car["support"]) == (0.5, 0.5, 0.5, 2)
    assert found["mean_ap"] == pytest.approx(51 / 101), "right up to a recall of one half"
    assert found["confusion_labels"] == ["Car", "Nothing there"]
    assert found["confusion"] == [[1, 1], [1, 0]]
    assert [t["id"] for t in found["worst"]] == [str(second.id)]

    sure = await boss.get(path, params={"origin": "yolo", "min_confidence": 0.5})
    assert sure["classes"][0]["precision"] == 1 and sure["mean_ap"] == found["mean_ap"]
    problem = await boss.get(path, params={"origin": "gpt"}, expect=404)
    assert "gpt" in problem["message"]


async def test_a_judge_is_compared_with_people(world: World):
    """Given a judge that is right on 2 of 3 images, accuracy, kappa and confusion say so."""
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=3, review_percent=0, blind_percent=100)
    for task, (person, judge) in zip(
        await tasks_of(project), [(True, True), (False, False), (False, True)], strict=True
    ):
        await suggest(project, task.id, answer(judge), origin="judge", confidence=None)
        assert await label(ann, project, answer(person)) == str(task.id)
    found = await boss.get(f"/projects/{project.id}/evaluation", params={"origin": "judge"})
    (question,) = found["questions"]
    assert found["accuracy"] == question["accuracy"] == pytest.approx(2 / 3)
    assert question["kappa"] == pytest.approx(0.4), "2/3 right, 4/9 by chance"
    assert question["confusion"] == [[1, 0], [1, 1]]


async def test_a_large_evaluation_is_a_job(world: World, monkeypatch):
    await make_large(monkeypatch)
    ann, boss = await world.person("annotator", "Ann"), await world.person("manager", "Boss")
    project = await world.project(ann, images=1, review_percent=0)
    (task,) = await tasks_of(project)
    await suggest(project, task.id, box(1))
    await label(ann, project)
    path, params = f"/projects/{project.id}/evaluation", {"origin": "yolo"}
    waiting = await boss.get(path, params=params)
    assert waiting["refreshing"] and waiting["task_count"] == 0 and waiting["mean_ap"] is None
    await world.run_jobs()
    found = await boss.get(path, params=params)
    assert not found["refreshing"] and found["classes"][0]["recall"] == 1
    assert found["worst"] == []


# --- The totals behind it ----------------------------------------------------------------


async def test_reviewers_who_accept_at_the_same_time_do_not_block_each_other(world: World):
    """Given tasks whose three people started in different orders, accepting all of them at once,
    one by one or several together, succeeds and counts every one."""
    people = [await world.person("manager", f"P{i}") for i in range(3)]
    reviewers = [await world.person("reviewer", f"R{i}") for i in range(6)]
    project = await world.project(*reviewers, images=9, labels_per_item=3)
    tasks = [str(t.id) for t in await tasks_of(project)]
    for i, task_id in enumerate(tasks):
        for person in people[i % 3 :] + people[: i % 3]:
            await person.post(f"/tasks/{task_id}/claim")
            await person.post(f"/tasks/{task_id}/submit", {"base_version": 0})
    reviews = list(zip(reviewers, tasks[:6], strict=True))
    for reviewer, task_id in reviews:
        await reviewer.post(f"/tasks/{task_id}/claim", {"stage": "review"})
    accept = {"base_version": 0}
    await asyncio.gather(
        *(r.post(f"/tasks/{t}/accept", accept) for r, t in reviews),
        people[0].post(
            f"/projects/{project.id}/tasks/edit", {"action": "accept", "task_ids": tasks[6:]}
        ),
    )
    async with session() as db:
        query = select(DailyStat).where(DailyStat.project_id == project.id)
        rows = (await db.scalars(query)).all()
    assert sum(r.accepted for r in rows) == 27 and sum(r.completed for r in rows) == 9
