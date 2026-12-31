"""What several people said elsewhere, imported as work of their own."""

import json
from typing import Any

from sqlalchemy import func, select

from openannotate_server.accounts import add_membership
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    DailyStat,
    Membership,
    Project,
    Submission,
    Task,
    User,
    new_id,
)
from tests.test_exports import do_task, make, records_of
from tests.test_label_imports import bring_in
from tests.test_moving import everything, look, move
from tests.world import Person, World, box

MOOD = {
    "questions": [
        {
            "id": "mood",
            "title": "Mood",
            "type": "select",
            "options": [{"id": "good", "name": "Good"}, {"id": "bad", "name": "Bad"}],
        }
    ]
}


def said(who: str | None, *values: str, **more: Any) -> dict[str, Any]:
    """Return what somebody answered, as our own format has it."""
    labels = [{"class_id": "mood", "kind": "answer", "data": {"value": v}} for v in values]
    return {"stage": "annotate", "user": who, "labels": labels} | more


def lines(*items: list[dict[str, Any]]) -> str:
    """Return a file with everybody's labels of text-0, text-1 and so on."""
    rows = [{"key": f"text-{n}", "labels": [], "label_sets": s} for n, s in enumerate(items)]
    return "".join(json.dumps(row) + "\n" for row in rows)


async def texts(world: World, *people: Person, n: int = 3, **workflow: Any) -> Project:
    contents = tuple({"text": f"Text {i}"} for i in range(n))
    return await world.project(*people, contents=contents, schema=MOOD, **workflow)


async def send(
    world: World, owner: Person, project: Project, content: str, **more: Any
) -> dict[str, Any]:
    """Import everybody's labels, check that the preview said the same, and return the result."""
    options = {"format": "openannotate", "use_as": "everybody", "origin": "Old tool"} | more
    body = {"uri": await world.upload("a.jsonl", content)} | options
    before = await owner.post(f"/projects/{project.id}/label-imports/preview", body)
    done = await bring_in(world, owner, project, content, "a.jsonl", **options)
    assert before | {"examples": []} == done["result"]  # only a preview shows some
    return done["result"]


async def tasks_of(owner: Person, project: Project) -> dict[str, dict[str, Any]]:
    found = await owner.post(f"/projects/{project.id}/tasks/query", {})
    return {t["item_key"]: t for t in found["items"]}


async def count(model: Any, *where: Any) -> int:
    async with session() as db:
        return await db.scalar(select(func.count()).select_from(model).where(*where)) or 0


async def test_tasks_end_up_as_if_people_had_labeled_here(world: World):
    """Given two people per item, agreement finishes a task, a dispute goes to review.

    One answer leaves the task open for one more person, who gets it from the queue.
    """
    owner = await world.person("owner")
    lena = await world.person("annotator")
    wanted = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await texts(world, lena, **wanted)
    result = await send(
        world,
        owner,
        project,
        lines(
            [said("r1", "good"), said("r2", "good"), said("r3", "bad")],
            [said("r1", "good"), said(lena.user.email.upper(), "bad")],
            [said("r1", "bad")],
        ),
    )
    numbers = ("finished", "to_review", "left_open", "people_count", "answers", "changed_answers")
    assert [result[k] for k in numbers] == [0, 2, 1, 4, 6, 6]
    known = {p["name"]: p["user"] for p in result["people"]}
    assert known[lena.user.email.upper()]["id"] == str(lena.id)
    assert (known["r1"]["has_account"], known["r1"]["email"]) == (False, "")
    tasks = await tasks_of(owner, project)
    scores = [tasks[f"text-{n}"]["agreement"] for n in range(3)]
    assert (round(scores[0], 2), *scores[1:]) == (0.33, 0, None)
    assert await world.wrong_slots(project.id) == []
    assert (await lena.post(f"/projects/{project.id}/next"))["item"]["key"] == "text-2"
    names = {p["user"]["name"] for p in tasks["text-0"]["people"]}
    assert names == {"r1", "r2", "r3"}

    # Everything counts only for the people who are here.
    assert await count(DailyStat, DailyStat.project_id == project.id) == 0
    members = await owner.get(f"/orgs/{world.org.id}/members")
    assert len(members["items"] if isinstance(members, dict) else members) == 2


async def test_a_dispute_in_a_file_asks_more_people_first(world: World):
    """Given two people per item and two more after a dispute, a file counts as the first ones."""
    owner = await world.person("owner")
    wanted = {"labels_per_item": 2, "ask_more": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await texts(world, **wanted)
    rows = ("good", "bad"), ("good", "bad", "good"), ("good", "bad", "good", "bad")
    file = lines(*([said(f"r{n}", mood) for n, mood in enumerate(row)] for row in rows))
    result = await send(world, owner, project, file)
    assert (result["left_open"], result["to_review"]) == (2, 1)
    assert await world.wrong_slots(project.id) == []
    async with session() as db:
        tasks = await db.scalars(
            select(Task).where(Task.project_id == project.id).order_by(Task.id)
        )
        assert [(t.labels_wanted, t.open_slots) for t in tasks] == [(4, 2), (4, 1), (4, 1)]


async def test_one_question_people_differ_about_needs_a_reviewer(world: World):
    """Given people who agree about two of three questions, two get a reviewer and five do not."""
    owner = await world.person("owner")
    asked = [{"id": q, "title": q, "type": "boolean"} for q in ("wet", "cold")]
    schema = {"questions": MOOD["questions"] + asked}
    more = [{"class_id": q, "kind": "answer", "data": {"value": True}} for q in ("wet", "cold")]

    def row(*moods: str) -> list[dict[str, Any]]:
        sets = [said(f"r{n}", mood) for n, mood in enumerate(moods)]
        return [s | {"labels": s["labels"] + more} for s in sets]

    contents = tuple({"text": f"Text {i}"} for i in range(2))
    project = await world.project(
        contents=contents, schema=schema, labels_per_item=2, review_percent=0, min_agreement=0.5
    )
    file = lines(row("good", "bad"), row("good", "good", "bad", "good", "good"))
    result = await send(world, owner, project, file)
    assert (result["finished"], result["to_review"]) == (1, 1)
    tasks = await tasks_of(owner, project)
    assert (tasks["text-0"]["state"], tasks["text-1"]["state"]) == ("review", "done")


async def test_the_same_file_changes_nothing_and_a_corrected_one_replaces(world: World):
    """Given a file sent twice, nothing doubles. A corrected answer moves the old one to history."""
    owner = await world.person("owner")
    project = await texts(world, n=2, labels_per_item=2, review_percent=0)
    first = lines([said("r1", "good"), said("r2", "bad")], [said("r1", "good"), said("r2", "good")])
    result = await send(world, owner, project, first)
    assert (result["finished"], result["changed_answers"]) == (2, 4)
    mine = (Annotation.project_id == project.id, Submission.project_id == project.id)
    before = await count(Annotation, mine[0]), await count(Submission, mine[1])
    assert (await send(world, owner, project, first))["changed_answers"] == 0
    assert (await count(Annotation, mine[0]), await count(Submission, mine[1])) == before

    fixed = lines([said("r1", "good"), said("r2", "good")], [said("r1", "good"), said("r3", "bad")])
    result = await send(world, owner, project, fixed)
    assert result["changed_answers"] == 2
    tasks = await tasks_of(owner, project)
    assert tasks["text-0"]["agreement"] == 1
    assert round(tasks["text-1"]["agreement"], 2) == 0.33
    history = await owner.get(f"/tasks/{tasks['text-0']['id']}/history")
    assert [e["action"] for e in history] == ["import", "import", "replace", "import"]
    assert history[2]["annotations"][0]["data"]["value"] == "bad"
    assert history[2]["user"]["name"] == "r2"


async def test_what_people_did_here_stays(world: World):
    """Given labels of a member and a decision of a reviewer, an import changes neither."""
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, lena, n=2, labels_per_item=2)
    space = await lena.post(f"/projects/{project.id}/next")
    answer = {"class_id": "mood", "kind": "answer", "data": {"value": "good"}}
    await do_task(lena, project, answer | {"id": str(new_id())})
    file = lines(
        [said(lena.user.email, "bad"), said("r1", "bad")], [said("r1", "good"), said("r2", "good")]
    )
    result = await send(world, owner, project, file)
    key = space["item"]["key"]
    assert result["problems"] == [
        f"Left 1 answer unchanged: these people labeled here too, for example {key}"
    ]
    tasks = await tasks_of(owner, project)
    body = {"tasks": [{"task_id": tasks["text-1"]["id"], "answers": []}]}
    await owner.post(f"/projects/{project.id}/settle", body)
    changed = lines([], [said("r1", "bad"), said("r2", "bad")])
    result = await send(world, owner, project, changed)
    assert result["finished"] == 1
    assert "already accepted by a reviewer" in result["problems"][0]


async def test_people_find_what_they_did_elsewhere_and_can_correct_it(world: World):
    """Given an answer of a member in a file, it is among what they finished, at the time it says.

    They can change it, and only what they do here counts for the day.
    """
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, lena, n=2, review_percent=0)
    then = "2026-11-02T09:00:00Z"
    file = lines([said(lena.user.email, "bad", submitted_at=then)], [said("r1", "good")])
    await send(world, owner, project, file)
    [old] = (await lena.get("/me/finished"))["items"]
    assert (old["item_key"], old["action"], old["finished_at"]) == ("text-0", "submit", then)
    assert (await owner.get("/me/finished"))["items"] == []

    space = await lena.post(f"/tasks/{old['task_id']}/take-back")
    assert await count(DailyStat, DailyStat.project_id == project.id) == 0
    [answer] = space["annotations"]
    better = {k: answer[k] for k in ("id", "class_id", "kind")} | {"data": {"value": "good"}}
    body = {"base_version": space["work"]["version"], "upserts": [better]}
    await lena.post(f"/tasks/{old['task_id']}/submit", body)
    async with session() as db:
        day = (await db.scalars(select(DailyStat).where(DailyStat.user_id == lena.id))).one()
    assert (day.submitted, day.completed) == (1, 1)


async def test_names_cannot_sign_in_and_sent_back_work_goes_to_the_queue(world: World):
    """Given labels of a name, nobody can use that name, and somebody else redoes the work."""
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, lena, n=1)
    await send(world, owner, project, lines([said("ghost@example.com", "bad")]))
    async with session() as db:
        ghost = await db.scalar(select(User).where(User.named_in == world.org.id))
    assert ghost.name == "ghost@example.com" and ghost.email.endswith("@name.invalid")
    assert await count(Membership, Membership.user_id == ghost.id) == 0
    for email in (ghost.name, ghost.email):
        body = {"email": email, "password": "password-for-trying"}
        await world.visitor().post("/auth/login", body, expect=422 if "invalid" in email else 401)
    [task] = (await tasks_of(owner, project)).values()
    await owner.post(f"/tasks/{task['id']}/claim", {"stage": "review"})
    await owner.post(f"/tasks/{task['id']}/return", {"comment": "Look again"})
    assert await world.wrong_slots(project.id) == []
    assert (await lena.post(f"/projects/{project.id}/next"))["task"]["id"] == task["id"]


async def test_labels_without_a_name_or_that_do_not_fit_are_reported(world: World):
    """Given answers that cannot be used, they are left out instead of saying nothing is there."""
    owner = await world.person("owner")
    project = await texts(world, n=2)
    file = lines([said(None, "good"), said("r1", "awful")], [said("r1")])
    result = await send(world, owner, project, file)
    assert (result["answers"], result["empty_items"]) == (1, 1)
    assert len(result["problems"]) == 3
    body = {"uri": await world.upload("a.jsonl", lines([said("r1", "good"), said("r2", "bad")]))}
    found = await owner.post(f"/projects/{project.id}/label-imports/preview", body)
    assert found["shared_items"] == 1
    assert found["problems"] == [
        "Kept one set of labels of 1 item that several people labeled, for example text-0"
    ]


async def test_a_name_that_is_a_member(world: World):
    """Given labels under a name in two projects, all of them become the member's.

    So do those of later files, without saying it again. What the member labeled too stays under
    the name, and the same file changes nothing. Nobody gets their own item a second time.
    """
    owner = await world.person("owner")
    lena = await world.person("annotator")
    first, second = await texts(world, n=1), await texts(world, lena, n=3, labels_per_item=2)
    await send(world, owner, first, lines([said("User 4", "good")]))
    space = await lena.post(f"/projects/{second.id}/next")
    answer = {"class_id": "mood", "kind": "answer", "data": {"value": "good"}}
    await do_task(lena, second, answer | {"id": str(new_id())})
    file = lines(*([said("User 4", "bad")] for _ in range(3)))
    await send(world, owner, second, file)
    opened = await lena.post(f"/projects/{second.id}/next")

    outsider = {"User 4": str(new_id())}
    body = {"uri": await world.upload("a.jsonl", file), "people": outsider}
    await owner.post(f"/projects/{second.id}/label-imports", body, expect=422)
    result = await send(world, owner, second, file, people={"User 4": str(lena.id)})
    assert (result["changed_answers"], result["problems"]) == (0, [])
    assert result["people"][0]["user"]["id"] == str(lena.id)
    assert (await send(world, owner, second, file))["changed_answers"] == 0

    tasks = await tasks_of(owner, second)
    both = tasks.pop(space["item"]["key"])
    assert {p["user"]["name"] for p in both["people"]} == {"User 4", lena.user.name}
    assert opened["item"]["key"] in tasks
    for task in [*tasks.values(), *(await tasks_of(owner, first)).values()]:
        assert [p["user"]["id"] for p in task["people"]] == [str(lena.id)]
        history = await owner.get(f"/tasks/{task['id']}/history")
        assert {e["user"]["id"] for e in history} == {str(lena.id)}
    assert await world.wrong_slots(second.id) == []
    await lena.post(f"/projects/{second.id}/next", expect=204)
    third = await texts(world, n=1)
    result = await send(world, owner, third, lines([said("User 4", "good")]))
    assert result["people"][0]["user"]["id"] == str(lena.id)


async def test_two_names_of_one_member_keep_both_answers(world: World):
    """Given an item that somebody labeled under two names, neither answer is lost or doubled."""
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, n=1, labels_per_item=2)
    file = lines([said("User 4", "good"), said(lena.user.email, "bad")])
    result = await send(world, owner, project, file, people={"User 4": str(lena.id)})
    assert (result["changed_answers"], result["finished"] + result["to_review"]) == (2, 1)
    [task] = (await tasks_of(owner, project)).values()
    assert {p["user"]["name"] for p in task["people"]} == {"User 4", lena.user.name}
    assert (await send(world, owner, project, file))["changed_answers"] == 0


async def test_somebody_who_joins_later_gets_the_work_under_their_address(world: World):
    """Given labels under an address, whoever joins with it has them, and exports say so."""
    owner = await world.person("owner")
    project = await texts(world, n=1, review_percent=0)
    await send(world, owner, project, lines([said("Jo@example.com", "good")]))
    async with session() as db:
        jo = User(name="Jo Berg", email="jo@example.com")
        db.add(jo)
        await db.flush()
        await add_membership(db, world.org.id, jo.id, "annotator")
        await db.commit()
    [task] = (await tasks_of(owner, project)).values()
    assert [p["user"]["name"] for p in task["people"]] == ["Jo Berg"]
    export = await make(world, owner, project, "openannotate", all_labels=True)
    [record] = (await records_of(owner, export)).values()
    assert record["label_sets"][0]["user"] == "jo@example.com"


async def test_saying_later_who_a_name_is(world: World):
    """Given names in a project, a manager says which member one is, and it is in the audit log.

    The member finds the project then, although nobody had added them to it.
    """
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, n=2)
    await send(world, owner, project, lines([said("User 4", "good")], [said("User 9", "bad")]))
    await lena.get(f"/projects/{project.id}", expect=404)
    listed = await owner.get(f"/projects/{project.id}/names")
    assert [(n["name"], n["tasks"]) for n in listed] == [("User 4", 1), ("User 9", 1)]
    path = f"/projects/{project.id}/names/{listed[0]['id']}"
    done = await owner.put(path, {"user_id": str(lena.id)})
    assert done == {"tasks": 1, "left": 0}
    assert (await lena.get(f"/projects/{project.id}"))["name"] == project.name
    assert [n["name"] for n in await owner.get(f"/projects/{project.id}/names")] == ["User 9"]
    assert (await tasks_of(owner, project))["text-0"]["people"][0]["user"]["id"] == str(lena.id)
    [event] = [
        e
        for e in (await owner.get(f"/orgs/{world.org.id}/audit"))["items"]
        if e["action"] == "project.name_is"
    ]
    assert (event["detail"]["called"], event["detail"]["tasks"]) == ("User 4", 1)


async def test_what_somebody_skipped_elsewhere_is_skipped_here(world: World):
    """Given skipped items, those that nobody labeled are skipped, with who it was and when.

    The same file changes nothing, a corrected one opens the item again, and our export has it.
    """
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, lena, review_percent=0)
    at = "2025-03-04T05:06:07Z"
    skip = said("User 9", is_skipped=True, submitted_at=at, active_ms=28_400)
    file = lines([skip], [skip, said("User 4", "good")], [])
    result = await send(world, owner, project, file)
    numbers = ("skipped", "finished", "left_open", "empty_items", "people_count", "answers")
    assert [result[k] for k in numbers] == [1, 1, 0, 1, 2, 3]
    assert (await send(world, owner, project, file))["changed_answers"] == 0
    tasks = await tasks_of(owner, project)
    assert [tasks[f"text-{n}"]["state"] for n in range(3)] == ["skipped", "done", "todo"]
    [event] = await owner.get(f"/tasks/{tasks['text-0']['id']}/history")
    assert (event["action"], event["user"]["name"], event["created_at"]) == ("skip", "User 9", at)
    assert await world.wrong_slots(project.id) == []

    options = {"all_labels": True, "states": ["skipped"]}
    export = await make(world, owner, project, "openannotate", **options)
    [record] = (await records_of(owner, export)).values()
    [one] = record["label_sets"]
    assert (one["user"], one["is_skipped"], one["submitted_at"][:10]) == ("User 9", True, at[:10])

    result = await send(world, owner, project, lines([said("User 9", "good")]))
    assert (result["changed_answers"], result["finished"]) == (1, 1)
    assert await world.wrong_slots(project.id) == []


async def test_what_a_member_skips_here_stays_skipped(world: World):
    """Given imported work that came back to the member, who skips it, the file does not undo it."""
    owner = await world.person("owner")
    lena = await world.person("annotator")
    project = await texts(world, lena, n=1)
    file = lines([said(lena.user.email, "good")])
    await send(world, owner, project, file)
    [task] = (await tasks_of(owner, project)).values()
    await owner.post(f"/tasks/{task['id']}/claim", {"stage": "review"})
    await owner.post(f"/tasks/{task['id']}/return", {"comment": "Look again"})
    await lena.post(f"/tasks/{task['id']}/claim", {"stage": "annotate"})
    await lena.post(f"/tasks/{task['id']}/skip", {"reason": "Too dark"})
    result = await send(world, owner, project, file)
    assert (result["changed_answers"], result["skipped"]) == (0, 1)
    assert "these people labeled here too" in result["problems"][0]


async def test_an_export_with_everybody_loses_nothing(world: World):
    """Given labels of two people and a reviewer's correction, another project gets all of it."""
    owner = await world.person("owner")
    people = [await world.person("annotator") for _ in range(2)]
    project = await world.project(*people, images=1, labels_per_item=2)
    for n, person in enumerate(people):
        await do_task(person, project, box(x=10 + n))
    [task] = (await tasks_of(owner, project)).values()
    await owner.post(f"/tasks/{task['id']}/claim", {"stage": "review"})
    fix = {"base_version": 0, "upserts": [box(x=50)]}
    await owner.post(f"/tasks/{task['id']}/accept", fix)
    export = await make(world, owner, project, "openannotate", all_labels=True)
    [before] = (await records_of(owner, export)).values()
    second = await world.project(images=1, labels_per_item=2)
    result = await send(world, owner, second, json.dumps(before) + "\n")
    assert (result["finished"], result["people_count"]) == (1, 2)
    again = await make(world, owner, second, "openannotate", all_labels=True)
    [after] = (await records_of(owner, again)).values()

    def content(sets: list[dict[str, Any]]) -> list[Any]:
        keep = ("stage", "user", "is_final", "labels")
        return sorted(([s[k] for k in keep] for s in sets), key=str)

    assert content(after["label_sets"]) == content(before["label_sets"])


async def test_moving_in_keeps_everybody(world: World):
    """Given a task of Label Studio with two annotations, both people come along, or only one."""
    owner = await world.person("owner")

    def made(who: int, choice: str) -> dict[str, Any]:
        result = {"id": "a", "type": "choices", "from_name": "mood", "to_name": "text"}
        return {"completed_by": who, "result": [result | {"value": {"choices": [choice]}}]}

    task = {"id": 1, "data": {"text": "Hello there"}}
    files = {"tasks.json": [task | {"annotations": [made(3, "Good"), made(4, "Bad")]}]}
    found = await look(world, owner, files)
    assert (found["shared_items"], found["people_count"], found["labels"]) == (1, 2, 2)
    [question] = found["label_schema"]["questions"]
    assert [o["name"] for o in question["options"]] == ["Good", "Bad"]
    moved = await move(world, owner, files)
    assert (moved["finished"], moved["people"], moved["problems"]) == (1, 2, [])
    [task] = (await owner.post(f"/projects/{moved['project_id']}/tasks/query", {}))["items"]
    assert (task["state"], task["agreement"]) == ("done", 0)
    assert {p["user"]["name"] for p in task["people"]} == {"User 3", "User 4"}

    one = await move(world, owner, files, everybody=False)
    assert "Kept one set of labels" in one["problems"][0]
    [record] = (await everything(world, owner, one)).values()
    assert record["labels"][0]["data"]["value"] == "Bad", "the newest"
