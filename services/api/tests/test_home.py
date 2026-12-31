"""The first page: people see what is in their hands, and managers what needs them."""

from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, select, update

from openannotate_server.db import session
from openannotate_server.models import (
    Assignment,
    Batch,
    DailyStat,
    Job,
    Report,
    Task,
    new_id,
)
from tests.test_doubts import decide, three_people
from tests.test_projects import _label
from tests.world import World, box


async def test_my_tasks_are_what_came_back_and_what_i_started(world: World):
    """Given work in every state, people see theirs, sent back first, with the reviewer's words.

    What the editor took ahead, and nobody has seen yet, is not something they started.
    """
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    bob = await world.person("annotator", "Bob")
    project = await world.project(ann, bob, images=5)
    sent_back = await _label(ann, project.id)
    begun = (await ann.post(f"/projects/{project.id}/next"))["task"]["id"]
    another = {"skip_task_id": begun}
    looked_at = (await ann.post(f"/projects/{project.id}/next", another))["task"]["id"]
    await ann.put(f"/tasks/{begun}/annotations", {"base_version": 0, "upserts": [box()]})

    async def held(person):
        return [(t["task_id"], t["returned_because"]) for t in await person.get("/me/tasks")]

    assert await held(ann) == [(begun, None)]
    assert (await ann.get("/me/work"))[0]["to_annotate"] == 3
    await ann.put(f"/tasks/{looked_at}/annotations", {"base_version": 0, "active_ms": 900})
    assert await held(ann) == [(looked_at, None), (begun, None)]
    await manager.post(f"/projects/{project.id}/next", {"stage": "review"})
    await manager.post(f"/tasks/{sent_back}/return", {"comment": "One car is missing"})
    still = [(looked_at, None), (begun, None)]
    assert await held(ann) == [(sent_back, "One car is missing"), *still]
    await ann.post(f"/tasks/{sent_back}/claim", {"stage": "annotate"})
    assert (await held(ann))[0] == (sent_back, "One car is missing"), "looking does not fix it"
    assert await held(bob) == [] and await held(manager) == []

    # Once their time is over, only what has labels of theirs is still something they started.
    async with session() as db:
        ended = Assignment.task_id.in_([begun, looked_at])
        await db.execute(update(Assignment).where(ended).values(state="released"))
        await db.execute(update(Task).where(Task.id.in_([begun, looked_at])).values(open_slots=1))
        await db.commit()
    assert await held(ann) == [(sent_back, "One car is missing"), (begun, None)]
    async with session() as db:
        await db.execute(update(Task).where(Task.id == begun).values(open_slots=0))
        await db.commit()
    assert await held(ann) == [(sent_back, "One car is missing")]


async def test_going_on_leads_to_the_task_that_was_open(world: World):
    """Given one task taken ahead of the open one, the open one is next, whatever is more urgent."""
    ann = await world.person("annotator", "Ann")
    project = await world.project(ann, images=2)
    ahead = (await ann.post(f"/projects/{project.id}/next"))["task"]["id"]
    seen = (await ann.post(f"/projects/{project.id}/next", {"skip_task_id": ahead}))["task"]["id"]
    await ann.put(f"/tasks/{seen}/annotations", {"base_version": 0, "active_ms": 900})
    assert (await ann.post(f"/projects/{project.id}/next"))["task"]["id"] == seen


async def test_people_find_what_they_finished_and_why_it_is_final(world: World):
    """Given finished work, its author sees it, the last first, until it is sent back."""
    ann, bob = await world.person("annotator", "Ann"), await world.person("annotator", "Bob")
    rev = await world.person("reviewer", "Rev")
    project = await world.project(ann, bob, rev, images=3)
    of = {"project_id": str(project.id)}
    first, second = await _label(ann, project.id), await _label(ann, project.id)
    skipped = (await ann.post(f"/projects/{project.id}/next"))["task"]["id"]
    await ann.post(f"/tasks/{skipped}/skip", {"reason": "Too dark"})

    async def finished(person, **params):
        page = await person.get("/me/finished", params=of | params)
        return [(t["task_id"], t["action"]) for t in page["items"]], page["next"]

    async def reviews() -> dict:
        page = await ann.get("/me/finished", params=of)
        return {t["task_id"]: t["review"] for t in page["items"]}

    found, after = await finished(ann, limit=2)
    assert found == [(skipped, "skip"), (second, "submit")]
    assert await finished(ann, after=after) == ([(first, "submit")], None)
    assert await finished(bob) == ([], None)
    await (await world.person("annotator", "Cy")).get("/me/finished", params=of, expect=404)

    # Over all projects it is there as well, and says where.
    other = await world.project(ann, images=1)
    third = await _label(ann, other.id)
    everything = (await ann.get("/me/finished", params={"org_id": str(world.org.id)}))["items"]
    assert [t["task_id"] for t in everything] == [third, skipped, second, first]
    assert everything[0]["project_name"] == other.name

    # Submitted again, it is there once and first.
    await ann.post(f"/tasks/{first}/take-back")
    assert (await finished(ann))[0] == [(skipped, "skip"), (second, "submit")]
    await ann.post(f"/tasks/{first}/submit", {"base_version": 1})
    assert [t for t, _ in (await finished(ann))[0]] == [first, skipped, second]

    space = await ann.get(f"/tasks/{second}", params={"stage": "annotate"})
    assert space["work"]["state"] == "submitted" and space["final_because"] is None
    reviewed = (await rev.post(f"/projects/{project.id}/next", {"stage": "review"}))["task"]["id"]
    space = await ann.get(f"/tasks/{reviewed}", params={"stage": "annotate"})
    assert "reviewer" in space["final_because"]
    await rev.post(f"/tasks/{reviewed}/accept", {"base_version": 0})
    assert (await finished(rev))[0] == [(reviewed, "accept")]
    [waiting] = {first, second} - {reviewed}
    assert await reviews() == {reviewed: "done", waiting: "open", skipped: None}
    # A reviewer opens their own finished work too when they ask for it.
    space = await rev.get(f"/tasks/{reviewed}", params={"stage": "review"})
    assert space["work"]["state"] == "submitted" and space["final_because"] is None


async def test_managers_see_what_needs_them_and_annotators_do_not(world: World):
    """Given an overdue batch, failed work and a proven model, only who is in charge sees them."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=3)
    path = f"/orgs/{world.org.id}/overview"
    past = datetime.now(UTC) - timedelta(days=2)
    late = await world.add(Batch(id=new_id(), project_id=project.id, name="Late", due_at=past))
    await world.add(Batch(id=new_id(), project_id=project.id, name="Empty", due_at=past))
    shared = {"org_id": world.org.id, "created_by": manager.id, "finished_at": datetime.now(UTC)}
    for kind, state in (
        ("labels.export", "failed"),
        ("labels.export", "succeeded"),
        ("labels.import", "failed"),
    ):
        job = Job(id=new_id(), project_id=project.id, kind=kind, state=state, **shared)
        await world.add(job)
    point = {"threshold": 0.9, "share": 1, "compared": 200, "agreed": 200, "low": 0.98, "high": 1}
    of_project = {"org_id": world.org.id, "project_id": project.id, "kind": "first_pass"}
    for origin, low in (("Sure", 0.98), ("Unsure", 0.5)):
        result = {"points": [point | {"low": low}]}
        await world.add(Report(**of_project, params={"origin": origin}, result=result))
    async with session() as db:
        tasks = (await db.scalars(select(Task).where(Task.project_id == project.id))).all()
        for task, state in zip(tasks, ("todo", "review", "done"), strict=True):
            task.batch_id, task.state = late.id, state
            for origin in ("Sure", "Unsure"):
                suggested = {"stage": "suggest", "state": "submitted", "origin": origin}
                db.add(Assignment(task_id=task.id, project_id=project.id, **suggested))
        await db.commit()

    found = await manager.get(path)
    assert [(b["name"], b["left"]) for b in found["overdue"]] == [("Late", 2)]
    assert [(j["kind"], j["project_name"]) for j in found["failed_jobs"]] == [
        ("labels.import", project.name)
    ]
    assert [(m["origin"], m["open"]) for m in found["sure_models"]] == [("Sure", 1)]
    nothing = {
        "disputed": [],
        "asked": [],
        "overdue": [],
        "failed_jobs": [],
        "sure_models": [],
        "activity": [],
    }
    assert await ann.get(path) == nothing

    await _label(ann, project.id)
    [active] = (await manager.get(path))["activity"]
    assert active["days"] == [0] * 13 + [1]
    assert (await ann.get(path))["activity"] == []


async def test_a_question_reaches_the_manager_and_the_answer_whoever_asked(world: World):
    """Given questions of two people about one item, each is told the answer until they open it.

    The manager sees what waits, and where. The two learn nothing from each other.
    """
    manager = await world.person("manager", "Max")
    ann, bob = await world.person("annotator", "Ann"), await world.person("annotator", "Bob")
    project = await world.project(ann, bob, images=2, labels_per_item=2)
    path, tasks = f"/orgs/{world.org.id}/overview", f"/projects/{project.id}/tasks/query"
    task_id = await _label(ann, project.id)
    assert await _label(bob, project.id) == task_id

    async def write(person, body):
        await person.post(f"/tasks/{task_id}/comments", {"body": body}, expect=201)

    async def answers(person):
        return [(a["answer"], a["answered_by"]["name"]) for a in await person.get("/me/answers")]

    async def asked():
        filters = {"filter": {"has_unanswered_comments": True}}
        listed = [t["id"] for t in (await manager.post(tasks, filters))["items"]]
        found = (await manager.get(path))["asked"]
        assert listed == [a["task_id"] for a in found]
        return [(a["count"], a["asked_by"]["name"], a["body"]) for a in found]

    await write(ann, "Is a van a car?")
    await write(bob, "What about bikes?")
    assert await asked() == [(1, "Bob", "What about bikes?")]
    assert (await ann.get(path))["asked"] == []
    assert await answers(ann) == [] and await answers(bob) == []

    await write(manager, "Yes, it is")
    assert await asked() == []
    assert await answers(ann) == await answers(bob) == [("Yes, it is", "Max")]
    [found] = await ann.get("/me/answers")
    assert (found["task_id"], found["stage"]) == (task_id, "annotate")
    await ann.post(f"/tasks/{task_id}/comments/seen", expect=204)
    assert await answers(ann) == [] and len(await answers(bob)) == 1
    await write(ann, "And a bus?")
    assert await asked() == [(1, "Ann", "And a bus?")]


async def test_an_answer_arrives_from_somebody_who_labels_the_item_too(world: World):
    """Given a manager with labels of their own, whoever asked still reads what the manager says."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(manager, ann, images=1, labels_per_item=3)
    task_id = await _label(manager, project.id)
    assert await _label(ann, project.id) == task_id
    comments = f"/tasks/{task_id}/comments"
    await ann.post(comments, {"body": "Is a van a car?"}, expect=201)
    await manager.post(comments, {"body": "Yes, it is"}, expect=201)
    assert [a["answer"] for a in await ann.get("/me/answers")] == ["Yes, it is"]
    read = (await ann.get(f"/tasks/{task_id}"))["comments"]
    assert [c["body"] for c in read] == ["Is a van a car?", "Yes, it is"]
    assert (await manager.get(f"/orgs/{world.org.id}/overview"))["asked"] == []


async def test_work_says_how_urgent_it_is_and_whether_a_page_of_it_can_be_answered(world: World):
    """Given a batch with a priority and only a question to answer, both are told of the project."""
    ann = await world.person("annotator", "Ann")
    manager = await world.person("manager")
    asks = {"questions": [{"id": "blurry", "title": "Blurry?", "type": "boolean"}]}
    quick, drawn = await world.project(ann, schema=asks), await world.project(ann)
    batch = await world.add(Batch(id=new_id(), project_id=quick.id, name="First"))
    async with session() as db:
        await db.execute(update(Task).where(Task.project_id == quick.id).values(batch_id=batch.id))
        await db.commit()
    await manager.patch(f"/batches/{batch.id}", {"priority": 10})
    work = {w["project_id"]: w for w in await ann.get("/me/work")}
    assert [work[str(p.id)]["priority"] for p in (quick, drawn)] == [10, 0]
    assert [work[str(p.id)]["many_at_a_time"] for p in (quick, drawn)] == [True, False]
    assert (await manager.get(f"/projects/{quick.id}"))["priority"] == 10
    async with session() as db:
        await db.execute(update(Task).where(Task.project_id == quick.id).values(state="done"))
        await db.commit()
    assert (await manager.get(f"/projects/{quick.id}"))["priority"] == 0, "nothing is left of it"


async def test_whoever_reviews_sees_where_people_disagree(world: World):
    """Given two groups of different answers, the home page shows the first one that is open."""
    reviewer, viewer = await world.person("reviewer"), await world.person("viewer")
    rows = [("dense", "dense", "medium")] * 4 + [("river", "highway", "river")] * 3
    project, tasks = await three_people(world, rows, reviewer)
    path = f"/orgs/{world.org.id}/overview"
    assert (await reviewer.get(path))["disputed"] == [], "it is computed in the background"
    await world.run_jobs()

    [found] = (await reviewer.get(path))["disputed"]
    assert (found["project_id"], found["open"], found["groups"]) == (str(project.id), 7, 2)
    assert found["title"] == "Dense housing or medium housing?"
    assert (await viewer.get(path))["disputed"] == []

    decisions = {"tasks": [decide(i, "dense") for i in tasks[:4]]}
    await reviewer.post(f"/projects/{project.id}/settle", decisions)
    [found] = (await reviewer.get(path))["disputed"]
    assert (found["open"], found["groups"]) == (3, 1)
    assert found["title"] == "River or highway?"

    async with session() as db:
        await db.execute(delete(DailyStat))  # as if all of these labels had been imported
        await db.commit()
    await reviewer.get(f"/orgs/{world.org.id}/projects")  # counts what waits for a reviewer
    overview = await reviewer.get(path)
    assert overview["activity"] == [] and [d["open"] for d in overview["disputed"]] == [3]
