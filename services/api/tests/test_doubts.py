"""Finding the tasks whose labels need a decision, and settling them."""

import uuid

import numpy as np
import pytest
from sqlalchemy import func, select

from openannotate_server.db import session
from openannotate_server.doubts import _Case, _Group, by_worth, times_expected, unlike_neighbors
from openannotate_server.models import Annotation, DailyStat, Submission, Task
from openannotate_server.reports import outdate
from tests.test_quality import answer, make_large, suggest
from tests.world import CARS, World, box, uid

LAND = {
    "questions": [
        {
            "id": "land",
            "title": "What is it?",
            "type": "select",
            "required": True,
            "options": [
                {"id": "dense", "name": "Dense housing", "color": "#EF4444"},
                {"id": "medium", "name": "Medium housing"},
                {"id": "river", "name": "River"},
                {"id": "highway", "name": "Highway"},
            ],
        }
    ]
}

SHOW_FOR_VANS = {"field": "kind", "any_of": ["van"]}


async def tasks_by_key(world: World, project):
    """Return the ids of the tasks of a project, in the order of the names of their items."""
    items = await world.items_of(await world.dataset_of(project))
    async with session() as db:
        tasks = await db.scalars(select(Task).where(Task.project_id == project.id))
        by_item = {t.item_id: str(t.id) for t in tasks}
    return [by_item[items[key].id] for key in sorted(items)]


async def label_all(person, project, labels):
    """Have a person take every task they can get, and give each its labels."""
    taken = await person.post(f"/projects/{project.id}/next-page", {"limit": 100})
    tasks = [
        {"task_id": t["task_id"], "base_version": t["version"], "upserts": labels[t["task_id"]]}
        for t in taken
        if t["task_id"] in labels
    ]
    done = await person.post(f"/projects/{project.id}/answers", {"tasks": tasks})
    assert [d for d in done if d["error"] or d["problems"]] == []


async def land(person, project, said):
    """Have a person say what kind of land each task shows."""
    await label_all(person, project, {i: [answer(v, "land")] for i, v in said.items()})


async def three_people(world: World, rows, *others, **workflow):
    """Create a project in which three people gave each task one of the answers of its row."""
    people = [await world.person("annotator", name) for name in ("Ann", "Ben", "Cem")]
    project = await world.project(
        *people, *others, images=len(rows), schema=LAND, labels_per_item=3, **workflow
    )
    tasks = await tasks_by_key(world, project)
    for n, person in enumerate(people):
        await land(person, project, {i: row[n] for i, row in zip(tasks, rows, strict=True)})
    return project, tasks


def decide(task_id, *values, question="land"):
    """Return a decision about a task."""
    return {"task_id": task_id, "answers": [{"question_id": question, "value": v} for v in values]}


async def state_of(world: World, project, task_id):
    """Return a task and its history, after checking that the free places are right."""
    assert await world.wrong_slots(project.id) == []
    async with session() as db:
        query = select(Submission.action).where(Submission.task_id == uid(task_id))
        actions = (await db.scalars(query.order_by(Submission.id))).all()
        return await db.get_one(Task, uid(task_id)), list(actions)


# --- Finding them ------------------------------------------------------------------------


def test_answers_that_people_confuse_stand_out_from_those_they_use_much():
    """Given "neutral" against others 90 times, and anger against annoyance 40 times.

    Neutral is one of the 260 sides 90 times, so it meets others because it is used so much.
    """

    def pairs(a, b, n):
        return [_Case(uuid.uuid4(), "feeling", a, b) for _ in range(n)]

    cases = pairs("anger", "neutral", 30) + pairs("annoyance", "neutral", 30)
    cases += pairs("joy", "neutral", 30) + pairs("anger", "annoyance", 40)
    times = times_expected(cases)
    assert times["feeling", "anger", "neutral"] == pytest.approx(30 * 260 / (70 * 90))
    assert times["feeling", "anger", "annoyance"] == pytest.approx(40 * 260 / (70 * 70))
    groups = [
        _Group("differ", pairs(a, b, n), times=times["feeling", a, b])
        for a, b, n in (("anger", "neutral", 60), ("anger", "annoyance", 40))
    ]
    assert [g.cases[0].b for g in by_worth(groups)] == ["annoyance", "neutral"]


async def test_the_same_two_answers_are_a_group_in_each_place(world: World):
    """Given housing mixed up in two corners of a map, each is a group, with its votes.

    Two tasks about other answers are too few for a group, and those people agree on are left out.
    """
    boss = await world.person("manager", "Boss")
    rows = [("dense", "dense", "medium")] * 4 + [("medium", "dense", "medium")] * 3
    rows += [("river", "highway", "river"), ("river", "dense", "river")] + [("river",) * 3] * 3
    project, tasks = await three_people(world, rows)
    places = [(0.1, 0.1 + n / 100) for n in range(4)] + [(0.9, 0.9 + n / 100) for n in range(3)]
    made, _ = await world.map_of(await world.dataset_of(project), places + [(0.5, 0.5)] * 5)

    found = await boss.get(f"/projects/{project.id}/doubts")
    assert found["computed_at"] and not found["refreshing"]
    assert (found["limit"], found["open"], found["settled"]) == (0.5, 9, 0)
    first, second, others = found["doubts"]
    for group, count, votes in ((first, 4, [8, 4]), (second, 3, [3, 6])):
        assert group["title"] == "Dense housing or medium housing?"
        assert (group["kind"], group["question_id"]) == ("differ", "land")
        assert (group["tasks"], group["open"], group["map_id"]) == (count, count, str(made.id))
        assert [s["value"] for s in group["sides"]] == ["dense", "medium"]
        assert [s["name"] for s in group["sides"]] == ["Dense housing", "Medium housing"]
        assert [s["color"] for s in group["sides"]] == ["#EF4444", None]
        assert [s["votes"] for s in group["sides"]] == votes
    assert abs(first["x"] - 0.1) < 0.01 and abs(second["y"] - 0.91) < 0.01
    assert (others["title"], others["sides"], others["open"]) == ("Other different answers", [], 2)

    card = first["examples"][0]
    assert len(first["examples"]) == 4 and card["task"]["id"] in tasks[:4]
    assert card["n"] in range(4) and card["task"]["disputed"]
    assert card["task"]["needs_decision"]
    most, least = card["task"]["said"]
    assert (most["text"], most["count"], most["is_final"]) == ("Dense housing", 2, False)
    assert [p["name"] for p in most["people"]] == ["Ann", "Ben"]
    assert (least["text"], [p["name"] for p in least["people"]]) == ("Medium housing", ["Cem"])

    # Cards of all tasks say which of them are in a group.
    cards = await boss.post(f"/projects/{project.id}/tasks/cards", {"limit": 100})
    needed = {c["task"]["id"] for c in cards["items"] if c["task"]["needs_decision"]}
    assert len(cards["items"]) == 12 and needed == set(tasks[:9])

    # The list of a group goes page by page, and says what most people think.
    path = f"/projects/{project.id}/doubts/tasks"
    page = await boss.get(path, params={"doubt": second["id"], "limit": 2})
    rest = await boss.get(path, params={"doubt": second["id"], "limit": 2, "after": page["next"]})
    listed = page["items"] + rest["items"]
    assert {t["task_id"] for t in listed} == set(tasks[4:7]) and rest["next"] is None
    assert {(t["question_id"], t["proposed"]) for t in listed} == {("land", "medium")}
    assert listed[0]["url"].startswith("https://example.com/")

    # Computed again, the same questions keep their ids.
    await outdate(project.id, "doubts")
    again = await boss.get(f"/projects/{project.id}/doubts")
    assert [d["id"] for d in again["doubts"]] == [d["id"] for d in found["doubts"]]


async def test_the_question_that_nobody_can_decide_is_asked(world: World):
    """Given five people, a question that four answer the same is not the one to ask about."""
    boss = await world.person("manager")
    people = [await world.person("annotator", f"P{n}") for n in range(5)]
    schema = {"questions": [*LAND["questions"], {"id": "wet", "title": "Wet?", "type": "boolean"}]}
    project = await world.project(*people, images=4, schema=schema, labels_per_item=5)
    tasks = await tasks_by_key(world, project)
    for n, person in enumerate(people):
        land_of = {i: [answer("river" if n == 0 else "highway", "land")] for i in tasks}
        wet = {i: [answer(n < 2, "wet")] for i in tasks[:3]}
        await label_all(person, project, {i: land_of[i] + wet.get(i, []) for i in tasks})
    found = await boss.get(f"/projects/{project.id}/doubts")
    [group] = found["doubts"]
    assert (group["question_id"], group["tasks"], found["open"]) == ("wet", 3, 3)
    assert [s["votes"] for s in group["sides"]] == [6, 9]


def test_what_most_items_are_called_says_little_about_one_of_them():
    """Given an item among 5 of another answer, that counts where few items have that answer.

    Of 40 items on a line, each has the 5 before and after it as its closest.
    """
    near = np.array([[(n + by) % 40 for by in range(-5, 6) if by] for n in range(40)])
    indoors, outdoors, street = 0, 1, 2
    answers = np.full(40, outdoors, np.int32)
    answers[[3, 4, 20]] = indoors
    assert unlike_neighbors(near, answers)[0].tolist() == []
    answers[[*range(3), *range(4, 8), *range(34, 40)]] = street
    points, says, votes = unlike_neighbors(near, answers)
    assert (points.tolist(), says.tolist(), votes.tolist()) == ([3], [street], [9])


async def test_a_label_unlike_similar_items_is_found_with_one_annotator(world: World):
    """Given 3 pictures of a highway labeled River among 9 that are not, these are one group.

    The oddest picture that nobody has labeled is another, and gold is in none.
    """
    boss, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=120, schema=LAND, review_percent=0)
    tasks = await tasks_by_key(world, project)  # Ann has the first 100 open
    said = {i: "highway" for i in tasks[:12]} | {i: "river" for i in tasks[12:100]}
    await land(ann, project, said | {tasks[n]: "river" for n in (2, 5, 8)})
    # Two kinds of pictures that were labeled, and one that was not.
    vectors = [[1, n / 1000, 0] for n in range(12)] + [[0, 1, n / 1000] for n in range(12)]
    vectors += [[n / 1000, 0, 1] for n in range(96)]
    # Its closest five include at most two of the three.
    odd = [255 if n in (110, 115) else 10 for n in range(120)]
    await world.map_of(await world.dataset_of(project), vectors=vectors, oddness=odd)

    found = await boss.get(f"/projects/{project.id}/doubts")
    unlike = found["doubts"][0]
    assert unlike["title"] == "Labeled River, but looks like Highway"
    assert unlike["kind"] == "unlike_neighbors"
    assert [s["value"] for s in unlike["sides"]] == ["river", "highway"]
    page = await boss.get(f"/projects/{project.id}/doubts/tasks", params={"doubt": unlike["id"]})
    assert {t["task_id"] for t in page["items"]} == {tasks[n] for n in (2, 5, 8)}
    assert {(t["proposed"], t["suggested"]) for t in page["items"]} == {("river", "highway")}
    unusual = found["doubts"][1]
    assert (unusual["kind"], unusual["tasks"]) == ("unusual", 1), "at most 1 % of 120"
    assert unusual["examples"][0]["task"]["id"] in (tasks[110], tasks[115])
    assert found["open"] == 4 and len(found["doubts"]) == 2

    # Somebody who looks at it and says that it is right settles it, too.
    done = await boss.post(f"/projects/{project.id}/settle", {"tasks": [decide(tasks[2])]})
    assert done == [{"task_id": tasks[2], "state": "done", "problems": [], "error": None}]
    found = await boss.get(f"/projects/{project.id}/doubts")
    assert found["doubts"][0]["open"] == 2


async def test_a_model_that_is_sure_of_another_answer(world: World):
    """Given ten answers and a model that contradicts four, only what it is surest of counts."""
    boss, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=10, schema=LAND, review_percent=0)
    tasks = await tasks_by_key(world, project)
    await land(ann, project, dict.fromkeys(tasks, "river"))
    for n, task_id in enumerate(tasks):
        value = "highway" if n in (0, 7, 8, 9) else "river"
        one = answer(value, "land")
        await suggest(project, task_id, one, confidence=0.5 + n / 20)
    [group] = (await boss.get(f"/projects/{project.id}/doubts"))["doubts"]
    assert group["title"] == "Labeled River, but a model is sure of Highway"
    page = await boss.get(f"/projects/{project.id}/doubts/tasks", params={"doubt": group["id"]})
    assert {t["task_id"] for t in page["items"]} == set(tasks[7:])
    assert {(t["proposed"], t["suggested"]) for t in page["items"]} == {("river", "highway")}


async def test_what_is_unlike_everything_else_waits_until_tasks_are_finished(world: World):
    """Given a new project with an odd picture, nothing is to decide in it.

    Once tasks are finished the odd picture is asked about, after what people disagree on.
    """
    boss = await world.person("manager")
    people = [await world.person("annotator", name) for name in ("Ann", "Ben")]
    project = await world.project(
        *people, images=250, schema=LAND, labels_per_item=2, review_percent=0
    )
    tasks = await tasks_by_key(world, project)  # they have at most 200 open
    odd = [255 if n == 240 else 10 for n in range(250)]
    await world.map_of(await world.dataset_of(project), [(0.5, 0.5)] * 250, oddness=odd)
    path = f"/projects/{project.id}/doubts"
    new = await boss.get(path)
    assert (new["doubts"], new["open"]) == ([], 0)
    assert (await boss.get(f"/orgs/{world.org.id}/overview"))["disputed"] == []

    for person, second in zip(people, ("river", "highway"), strict=True):
        await land(person, project, {tasks[0]: "river", tasks[1]: second})
    await outdate(project.id, "doubts")
    found = await boss.get(path)
    assert [d["kind"] for d in found["doubts"]] == ["differ", "unusual"]
    assert found["open"] == 2


async def test_objects_of_two_classes_and_edges(world: World):
    """Given boxes that two people named differently or drew apart, both questions are asked."""
    boss = await world.person("manager")
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=8, labels_per_item=2, min_agreement=0.95)
    tasks = await tasks_by_key(world, project)
    clear = answer(False)
    mine = {i: [box(10), clear | answer(False)] for i in tasks}
    theirs = {i: [box(10, class_id="person"), answer(False)] for i in tasks[:3]}
    theirs |= {i: [box(22), answer(False)] for i in tasks[3:6]}
    theirs |= {i: [box(10), answer(False)] for i in tasks[6:]}
    await label_all(ann, project, mine)
    await label_all(ben, project, theirs)
    found = await boss.get(f"/projects/{project.id}/doubts")
    groups = {d["title"]: d for d in found["doubts"]}
    assert set(groups) == {"Car or person?", "Where are the edges of “Car”?"}
    assert [s["votes"] for s in groups["Car or person?"]["sides"]] == [3, 3]
    assert groups["Car or person?"]["question_id"] is None
    assert groups["Where are the edges of “Car”?"]["sides"] == []
    params = {"doubt": groups["Car or person?"]["id"]}
    page = await boss.get(f"/projects/{project.id}/doubts/tasks", params=params)
    for task in page["items"]:
        assert [s["text"] for s in task["kept"]["said"]] == ["No", "Car"]
        assert [a["class_id"] for a in task["kept"]["labels"]].count("car") == 1
    said = groups["Car or person?"]["examples"][0]["task"]["said"]
    assert {(s["text"], s["value"], s["count"]) for s in said} == {
        ("No", False, 2),
        ("Car", "car", 1),
        ("Person", "person", 1),
    }


async def test_objects_come_before_an_answer(world: World):
    """Given people who differ about boxes, and in some tasks about an answer too.

    Deciding the answer would keep the boxes of one of them unseen, so the group is about these.
    Where they drew the same, the answer is the question.
    """
    boss = await world.person("manager")
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=7, labels_per_item=2, min_agreement=0.5)
    tasks = await tasks_by_key(world, project)
    await label_all(ann, project, {i: [box(10), answer(True)] for i in tasks})
    theirs = {i: [answer(n % 2 == 0)] for n, i in enumerate(tasks[:4])}
    theirs |= {i: [box(10), answer(False)] for i in tasks[4:]}
    await label_all(ben, project, theirs)
    found = await boss.get(f"/projects/{project.id}/doubts")
    groups = {d["title"]: d["open"] for d in found["doubts"]}
    assert groups == {"Car or nothing?": 4, "Is it blurry: yes or no?": 3}


async def test_nobody_proposes_one_of_two_equal_answers(world: World):
    """Given four people, a tie and silence of most of them leave the decision open."""
    boss = await world.person("manager")
    people = [await world.person("annotator", f"P{n}") for n in range(4)]
    project = await world.project(*people, images=3, labels_per_item=4, min_agreement=0.6)
    tasks = await tasks_by_key(world, project)
    said = {tasks[0]: [True, True, False, False], tasks[1]: [True], tasks[2]: [True, True, False]}
    for n, person in enumerate(people):
        mine = {i: [answer(v[n])] if n < len(v) else [] for i, v in said.items()}
        await label_all(person, project, mine)
    [group] = (await boss.get(f"/projects/{project.id}/doubts"))["doubts"]
    page = await boss.get(f"/projects/{project.id}/doubts/tasks", params={"doubt": group["id"]})
    found = {t["task_id"]: (t["silent"], t["proposed"]) for t in page["items"]}
    assert found == {tasks[0]: (0, None), tasks[1]: (3, None), tasks[2]: (1, True)}


async def test_what_is_too_few_for_a_group_says_what_it_is_about(world: World):
    """Given one task, or two about the same answers, the title names these, and else none."""
    boss = await world.person("manager")
    wet, dense = ("river", "highway", "river"), ("dense", "medium", "dense")
    titles = []
    for rows in ([wet], [wet, wet], [wet, dense]):
        project, _ = await three_people(world, rows)
        found = await boss.get(f"/projects/{project.id}/doubts")
        titles.append([d["title"] for d in found["doubts"]])
    assert titles == [["River or highway?"], ["River or highway?"], ["Different answers"]]


async def test_several_questions_are_not_settled_by_one_answer(world: World):
    """Given people who differ about two questions, it says what stays when nobody changes it."""
    boss = await world.person("manager")
    people = [await world.person("annotator", n) for n in ("Ann", "Ben")]
    schema = {"questions": [*LAND["questions"], *CARS["questions"]]}
    project = await world.project(*people, images=3, schema=schema, labels_per_item=2)
    tasks = await tasks_by_key(world, project)
    for person, *said in ((people[0], "river", True), (people[1], "highway", False)):
        await label_all(
            person, project, {i: [answer(said[0], "land"), answer(said[1])] for i in tasks}
        )
    [group] = (await boss.get(f"/projects/{project.id}/doubts"))["doubts"]
    assert (group["title"], group["sides"]) == ("Different answers to several questions", [])
    page = await boss.get(f"/projects/{project.id}/doubts/tasks", params={"doubt": group["id"]})
    task = page["items"][0]
    assert (task["question_id"], task["proposed"]) == (None, None)
    [done] = await boss.post(f"/projects/{project.id}/settle", {"tasks": [{"task_id": tasks[0]}]})
    assert done["state"] == "done"
    space = await boss.get(f"/tasks/{task['task_id']}")
    final = [a["data"]["value"] for a in space["annotations"]]
    assert {s["value"] for s in task["kept"]["said"]} == set(final)


async def test_large_projects_get_their_groups_from_a_job(world: World, monkeypatch):
    """Given a large project, the first visit says that it is being computed."""
    boss = await world.person("manager")
    project, _ = await three_people(world, [("river", "river", "highway")] * 3)
    await make_large(monkeypatch)
    found = await boss.get(f"/projects/{project.id}/doubts")
    assert (found["computed_at"], found["refreshing"], found["doubts"]) == (None, True, [])
    await world.run_jobs()
    found = await boss.get(f"/projects/{project.id}/doubts")
    assert [d["title"] for d in found["doubts"]] == ["River or highway?"]


async def test_a_blind_reviewer_is_not_told_who_said_it(world: World):
    """Given blind review, a reviewer sees how many said what, but not who. A manager does."""
    rev, boss = await world.person("reviewer", "Rev"), await world.person("manager", "Boss")
    rows = [("river", "river", "highway")] * 3
    project, _ = await three_people(world, rows, rev, blind_review=True)
    for person, names in ((rev, []), (boss, ["Ann", "Ben"])):
        [group] = (await person.get(f"/projects/{project.id}/doubts"))["doubts"]
        params = {"doubt": group["id"]}
        page = await person.get(f"/projects/{project.id}/doubts/tasks", params=params)
        for said in (group["examples"][0]["task"]["said"], page["items"][0]["said"]):
            assert (said[0]["count"], [p["name"] for p in said[0]["people"]]) == (2, names)


# --- Settling them -----------------------------------------------------------------------


async def test_settling_tasks_in_review(world: World):
    """Given three disputed tasks, a reviewer settles two, and the group has one left at once."""
    rev = await world.person("reviewer", "Rev")
    project, tasks = await three_people(world, [("river", "river", "highway")] * 3, rev)
    [group] = (await rev.get(f"/projects/{project.id}/doubts"))["doubts"]
    body = {"tasks": [decide(tasks[0], "dense"), decide(tasks[1], "river")], "active_ms": 9000}
    done = await rev.post(f"/projects/{project.id}/settle", body)
    assert [(d["state"], d["error"]) for d in done] == [("done", None)] * 2

    for task_id, value in ((tasks[0], "dense"), (tasks[1], "river")):
        task, actions = await state_of(world, project, task_id)
        assert actions == ["submit"] * 3 + ["accept"] and task.round == 1
        query = {"filter": {"task_id": task_id}, "limit": 1}
        [full] = (await rev.post(f"/projects/{project.id}/tasks/query", query))["items"]
        assert full["state"] == "done"
        space = await rev.get(f"/tasks/{task_id}")
        assert [a["data"]["value"] for a in space["annotations"]] == [value]

    found = await rev.get(f"/projects/{project.id}/doubts")
    assert (found["open"], found["settled"]) == (1, 2)
    assert [(d["id"], d["tasks"], d["open"]) for d in found["doubts"]] == [(group["id"], 3, 1)]
    params = {"doubt": group["id"]}
    path = f"/projects/{project.id}/doubts/tasks"
    assert [t["task_id"] for t in (await rev.get(path, params=params))["items"]] == [tasks[2]]
    assert len((await rev.get(path, params=params | {"open": False}))["items"]) == 3
    query = {"filter": {"disputed_below": 0.5}}
    left = await rev.post(f"/projects/{project.id}/tasks/query", query)
    assert [t["id"] for t in left["items"]] == [tasks[2]]


async def test_settling_a_finished_task_reviews_it_again(world: World):
    """Given a task that is done, deciding otherwise changes its final label, also twice."""
    rev, eve = await world.person("reviewer", "Rev"), await world.person("reviewer", "Eve")
    boss = await world.person("manager")
    project, [task_id] = await three_people(
        world, [("river", "river", "highway")], rev, eve, review_percent=0
    )
    task, _ = await state_of(world, project, task_id)
    assert task.state == "done"
    path = f"/projects/{project.id}/settle"
    history = ["submit"] * 3
    for person, value in ((rev, "highway"), (eve, "dense"), (rev, "medium"), (rev, "river")):
        [done] = await person.post(path, {"tasks": [decide(task_id, value)]})
        assert (done["state"], done["error"]) == ("done", None)
        history += ["send_to_review", "accept"]
        task, actions = await state_of(world, project, task_id)
        assert (task.state, actions) == ("done", history)
        space = await boss.get(f"/tasks/{task_id}")
        assert [a["data"]["value"] for a in space["annotations"]] == [value]
    stats = await boss.get(f"/projects/{project.id}/stats")
    reviewed = {p["user"]["name"]: p["reviewed"] for p in stats["people"]}
    assert reviewed == {"Ann": 0, "Ben": 0, "Cem": 0, "Rev": 3, "Eve": 1}


async def test_what_was_settled_can_be_taken_back(world: World):
    """Given tasks settled by mistake, only who did it can undo it, until somebody goes on."""
    rev, eve = await world.person("reviewer", "Rev"), await world.person("reviewer", "Eve")
    boss = await world.person("manager")
    project, tasks = await three_people(world, [("river", "river", "highway")] * 3, rev, eve)
    path = f"/projects/{project.id}/settle"
    await rev.post(path, {"tasks": [decide(i, "highway") for i in tasks]})
    refused = await eve.post(f"{path}/undo", {"task_ids": tasks})
    assert [r["error"] for r in refused] == ["You have not settled this task"] * 3
    undone = await rev.post(f"{path}/undo", {"task_ids": tasks})
    assert [(u["state"], u["error"]) for u in undone] == [("review", None)] * 3

    found = await rev.get(f"/projects/{project.id}/doubts")
    assert (found["open"], found["settled"]) == (3, 0)
    [group] = found["doubts"]
    assert {s["name"]: s["votes"] for s in group["sides"]} == {"River": 6, "Highway": 3}
    stats = await boss.get(f"/projects/{project.id}/stats")
    assert {p["user"]["name"]: p["reviewed"] for p in stats["people"]}.get("Rev", 0) == 0
    [again] = await rev.post(path, {"tasks": [{"task_id": tasks[0]}]})
    assert again["state"] == "done"
    space = await rev.get(f"/tasks/{tasks[0]}")
    assert [a["data"]["value"] for a in space["annotations"]] == ["river"], "not their first answer"

    await eve.post(path, {"tasks": [decide(tasks[0], "dense")]})
    [late] = await rev.post(f"{path}/undo", {"task_ids": tasks[:1]})
    assert late["error"] == "Somebody else has already continued with this task"


async def totals(project):
    """Return what daily_stats holds, summed by person and stage, without the time."""
    sums = [
        func.sum(getattr(DailyStat, name))
        for name in ("submitted", "completed", "accepted", "corrected", "returned", "annotations")
    ]
    query = select(DailyStat.user_id, DailyStat.stage, *sums).where(
        DailyStat.project_id == project.id
    )
    async with session() as db:
        rows = await db.execute(query.group_by(DailyStat.user_id, DailyStat.stage))
        return {(row[0], row[1]): tuple(row[2:]) for row in rows if any(row[2:])}


@pytest.mark.parametrize("finished_by", ["agreement", "somebody else", "the same person"])
async def test_a_finished_task_is_finished_again_when_settling_it_is_taken_back(
    world: World, finished_by
):
    """Given a task that is done, settling it and undoing that changes nothing, also twice.

    It needs a decision again as before, and only one decision can be taken back.
    """
    rev, eve = await world.person("reviewer", "Rev"), await world.person("reviewer", "Eve")
    project, [task_id] = await three_people(
        world, [("river", "river", "highway")], rev, eve, review_percent=0
    )
    path = f"/projects/{project.id}/settle"
    if finished_by != "agreement":
        first = rev if finished_by == "the same person" else eve
        await first.post(path, {"tasks": [decide(task_id, "medium")]})

    async def now():
        task, _ = await state_of(world, project, task_id)
        async with session() as db:
            found = select(Annotation.id, Annotation.data, Annotation.source).where(
                Annotation.assignment_id == task.final_assignment_id
            )
            labels = [tuple(row) for row in await db.execute(found)]
        waiting = (await rev.get(f"/projects/{project.id}/doubts"))["open"]
        kept = (task.state, task.round, task.final_assignment_id, task.annotation_count)
        return *kept, labels, waiting, await totals(project)

    before = await now()
    assert before[0] == "done" and len(before[4]) == 1
    for _ in range(2):
        [done] = await rev.post(path, {"tasks": [decide(task_id, "dense")]})
        assert done["state"] == "done" and await now() != before
        [undone] = await rev.post(f"{path}/undo", {"task_ids": [task_id]})
        assert (undone["state"], undone["error"]) == ("done", None)
        assert await now() == before
    [again] = await rev.post(f"{path}/undo", {"task_ids": [task_id]})
    assert again["error"] == "You already took back your decision about this task"
    assert await now() == before


async def test_an_open_task_is_settled_only_when_everybody_is_done(world: World):
    """Given tasks that people still have to label, settling them says so and changes nothing."""
    rev, boss = await world.person("reviewer", "Rev"), await world.person("manager", "Boss")
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, rev, images=2, schema=LAND, labels_per_item=3)
    first, second = await tasks_by_key(world, project)
    path = f"/projects/{project.id}/settle"
    [done] = await rev.post(path, {"tasks": [decide(first, "river")]})
    assert done["state"] is None and "Nobody has labeled" in done["error"]
    await land(ann, project, {first: "river", second: "river"})
    await land(ben, project, {first: "highway"})
    [done] = await rev.post(path, {"tasks": [decide(first, "river")]})
    assert done["error"].startswith("One more person has to label this task")
    [done] = await rev.post(path, {"tasks": [decide(second, "river")]})
    assert done["error"].startswith("2 more people have")
    task, actions = await state_of(world, project, first)
    assert (task.state, task.open_slots, actions) == ("todo", 1, ["submit"] * 2)

    # Two people are enough from now on, and the task was not changed yet.
    await boss.patch(f"/projects/{project.id}", {"workflow": {"labels_per_item": 2}})
    [done] = await rev.post(path, {"tasks": [decide(first, "river")]})
    assert (done["state"], done["error"]) == ("done", None)
    task, actions = await state_of(world, project, first)
    assert (task.state, task.agreement, actions[-1]) == ("done", 0.0, "accept")


async def test_a_decision_must_fit_the_label_schema(world: World):
    """Given a wrong option or no answer to a required question, nothing changes."""
    rev, eve = await world.person("reviewer", "Rev"), await world.person("annotator", "Eve")
    project, [first, second, third] = await three_people(
        world, [("river", "river", "dense")] * 3, rev, eve
    )
    path = f"/projects/{project.id}/settle"
    tasks = [decide(first, "forest"), decide(second, None), decide(third, "dense")]
    wrong, empty, right = await rev.post(path, {"tasks": tasks})
    assert "What is it?" in wrong["error"] and wrong["state"] is None
    assert [p["message"] for p in empty["problems"]] == ["Answer “What is it?”"]
    assert empty["state"] is None and right["state"] == "done"
    task, actions = await state_of(world, project, second)
    assert (task.state, task.open_slots, actions) == ("review", 1, ["submit"] * 3)
    await eve.post(path, {"tasks": tasks}, expect=403)


async def test_other_labels_stay_and_answers_that_depend_on_a_changed_one_go(world: World):
    """Given boxes and three questions, a decision replaces one answer and what follows from it.

    The reason comes from the person who gave the same answer.
    """
    color = {"id": "color", "title": "Which color?", "type": "text"}
    kind = {"id": "kind", "title": "What kind?", "type": "select", "explain": True}
    kind |= {"options": [{"id": "van", "name": "Van"}, {"id": "bus", "name": "Bus"}]}
    schema = CARS | {
        "questions": [*CARS["questions"], kind, color | {"show_if": SHOW_FOR_VANS}],
    }
    rev = await world.person("reviewer", "Rev")
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, rev, images=1, schema=schema, labels_per_item=2)
    [task_id] = await tasks_by_key(world, project)
    for person, value, note in ((ann, "van", "It is small"), (ben, "bus", "It is long")):
        one = answer(value, "kind")
        one["data"]["note"] = note
        more = [answer("red", "color")] if value == "van" else []
        labels = [box(10), box(200), answer(False), one, *more]
        await label_all(person, project, {task_id: labels})
    path = f"/projects/{project.id}/settle"
    [done] = await rev.post(path, {"tasks": [decide(task_id, "bus", question="kind")]})
    assert (done["state"], done["error"], done["problems"]) == ("done", None, [])
    left = (await rev.get(f"/tasks/{task_id}"))["annotations"]
    answers = {a["class_id"]: a["data"] for a in left if a["kind"] == "answer"}
    assert answers == {
        "blurry": {"value": False},
        "kind": {"value": "bus", "note": "It is long"},
    }
    assert sum(a["kind"] == "bbox" for a in left) == 2
    await state_of(world, project, task_id)
