"""Adding items to projects, changing many tasks at once, and what stays right meanwhile."""

import asyncio
import random
from collections import Counter

import pytest
from sqlalchemy import func, select, update

from openannotate_server import batches
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    Assignment,
    AuditEvent,
    Batch,
    Item,
    Job,
    Submission,
    Task,
)
from tests.test_quality import suggest
from tests.world import CARS, World, box, statements, uid


async def _tasks(project, *where) -> list[Task]:
    async with session() as db:
        query = select(Task).where(Task.project_id == project.id, *where)
        return list(await db.scalars(query.order_by(Task.id)))


async def _submit(person, project, *boxes) -> str:
    """Take the next task, label and submit it. Returns the task id."""
    space = await person.post(f"/projects/{project.id}/next", {})
    task_id = space["task"]["id"]
    body = {"base_version": space["work"]["version"], "upserts": list(boxes) or [box()]}
    assert (await person.post(f"/tasks/{task_id}/submit", body))["problems"] == []
    return task_id


async def _edit(person, project, action: str, expect: int = 200, **body):
    path = f"/projects/{project.id}/tasks/edit"
    return await person.post(path, {"action": action} | body, expect=expect)


async def _add_batch(person, project, dataset, items=None, **body):
    body = {"name": "Night", "dataset_id": str(dataset.id), "items": items or {"filter": {}}} | body
    return await person.post(f"/projects/{project.id}/batches", body, expect=201)


async def _job(job) -> Job:
    async with session() as db:
        return await db.get_one(Job, job["id"])


async def _run_again(job) -> None:
    """Put a job back in the queue, as if its worker had died at the end."""
    async with session() as db:
        await db.execute(update(Job).where(Job.id == job["id"]).values(state="queued"))
        await db.commit()
    await World.run_jobs()


# --- Adding items ------------------------------------------------------------------------


async def test_a_batch_adds_what_can_be_labeled_and_says_what_it_left_out(world: World):
    """Given items of every sort, only new ones of the right kind that can open become tasks."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(manager, ann, images=1, labels_per_item=3)
    dataset = await world.dataset({"text": "Hi"}, images=6)
    async with session() as db:
        images = (
            await db.scalars(
                select(Item)
                .where(Item.dataset_id == dataset.id, Item.modality == "image")
                .order_by(Item.id)
            )
        ).all()
        images[0].state, images[1].state = "failed", "processing"
        db.add(Task(project_id=project.id, item_id=images[2].id, labels_wanted=3, open_slots=3))
        await db.commit()

    path = f"/projects/{project.id}/batches"
    body = {"name": "x", "dataset_id": str(dataset.id), "items": {"filter": {}}}
    await ann.post(path, body, expect=403)
    items = {"filter": {"modality": "image"}}  # as the pages in the browser ask
    batch = await _add_batch(manager, project, dataset, items, priority=7)
    assert batch["job"]["state"] == "queued" and batch["progress"]["total"] == 0
    await world.run_jobs()
    job = await _job(batch["job"])
    left_out = {"another_kind": {"text": 1}, "failed": 1, "already_there": 1}
    assert job.result == {"dataset_id": str(dataset.id), "added": 4, **left_out}

    added = await _tasks(project, Task.batch_id == batch["id"])
    assert [t.item_id for t in added] == [images[n].id for n in (1, 3, 4, 5)], "in item order"
    assert {(t.labels_wanted, t.open_slots, t.priority) for t in added} == {(3, 3, 7)}

    await _run_again(batch["job"])
    assert (await _job(batch["job"])).result == job.result, "running again adds nothing"
    [listed] = await manager.get(path)
    assert listed["progress"]["todo"] == 4 and listed["created_by"]["id"] == str(manager.id)
    own = await world.dataset_of(project)
    assert await world.tasks_by_dataset(project.id) == {own.id: 1, dataset.id: 4}


async def test_new_tasks_count_as_soon_as_they_are_added(world: World):
    """Given a project somebody looked at a moment ago, its progress has the new tasks at once."""
    manager = await world.person("manager")
    project = await world.project(manager, images=1)
    path = f"/projects/{project.id}"
    assert (await manager.get(path))["progress"]["todo"] == 1
    await _add_batch(manager, project, await world.dataset(images=6))
    await world.run_jobs()
    assert (await manager.get(path))["progress"]["todo"] == 7


async def test_who_asks_too_early_hears_that_tasks_are_being_added(world: World):
    """Given a new project, asking for work says when to ask again, and at its end it does not."""
    owner = await world.person("owner")
    project = await world.project(owner, images=0)
    await _add_batch(owner, project, await world.dataset(images=1))

    async def ask(for_what: str) -> tuple[int, str | None]:
        path = f"/api/v1/projects/{project.id}/{for_what}"
        answer = await owner.client.post(path, json={})
        return answer.status_code, answer.headers.get("Retry-After")

    assert await ask("next") == (204, "1")
    assert await ask("next-page") == (200, "1")
    await world.run_jobs()
    await _submit(owner, project)
    assert await ask("next") == (204, None)
    assert await ask("next-page") == (200, None)


async def test_a_sample_has_the_size_asked_for_even_when_the_job_starts_over(
    world: World, monkeypatch
):
    """Given a job that dies halfway, its second run completes the sample instead of adding one."""
    monkeypatch.setattr(batches, "_FILL_TOGETHER", 2)
    manager = await world.person("manager")
    project = await world.project(manager, images=0)
    dataset = await world.dataset(images=20)
    batch = await _add_batch(manager, project, dataset, {"filter": {}, "sample": 7})
    add, calls = batches._add_tasks, []

    async def dies_the_third_time(*args):
        calls.append(args)
        if len(calls) == 3:
            raise ConnectionError("the worker lost its database")
        await add(*args)

    monkeypatch.setattr(batches, "_add_tasks", dies_the_third_time)
    await world.run_jobs()
    assert len(await _tasks(project)) == 4 and (await _job(batch["job"])).state == "queued"
    async with session() as db:
        await db.execute(update(Job).where(Job.id == batch["job"]["id"]).values(run_at=func.now()))
        await db.commit()
    await world.run_jobs()
    assert len(await _tasks(project)) == 7
    assert (await _job(batch["job"])).result["added"] == 7


def _question(kind: str) -> dict:
    options = [{"id": "ship", "name": "Ship"}, {"id": "park", "name": "Car park"}]
    return {"id": "shows", "title": "What does it show?", "type": kind, "options": options}


@pytest.mark.parametrize(
    ("kind", "one", "both"), [("select", "ship", None), ("multiselect", ["ship"], ["park", "ship"])]
)
async def test_the_tags_of_items_become_answers_to_start_from(world: World, kind, one, both):
    """Given items with tags, a project suggests what the tags say, also for items added later.

    An item with the tags of two answers gets both, or none where people choose one.
    """
    manager = await world.person("manager")
    dataset = await world.dataset(images=3)
    await _tag(dataset, [["ship", "2024"], ["ship", "car park"], ["2024"]])
    body = {"name": "Air", "modality": "image", "dataset_id": str(dataset.id)}
    body["label_schema"] = {"questions": [_question(kind)]}
    body["workflow"] = {"answers_from_tags": {"ship": "shows:ship", "car park": "shows:park"}}
    made = await manager.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    later = await world.dataset(images=1)
    await _tag(later, [["ship"]])
    body = {"name": "More", "dataset_id": str(later.id), "items": {"filter": {}}}
    batch = await manager.post(f"/projects/{made['id']}/batches", body, expect=201)
    await world.run_jobs()
    await _run_again(batch["job"])

    answers = []
    for _ in range(4):
        space = await manager.post(f"/projects/{made['id']}/next", {})
        found = space["annotations"]
        answers.append([a["data"]["value"] for a in found])
        assert all(a["source"] == "model" for a in found)
        body = {"base_version": space["work"]["version"]}
        await manager.post(f"/tasks/{space['task']['id']}/submit", body)
    assert answers == [[one], [both] if both else [], [], [one]]

    wrong = {"workflow": {"answers_from_tags": {"ship": "shows:boat"}}}
    problem = await manager.patch(f"/projects/{made['id']}", wrong, expect=422)
    assert problem["code"] == "no_such_option"


async def test_the_folders_of_items_become_answers_to_start_from(world: World):
    """Given files that are sorted into folders, a project suggests what their folder says."""
    manager = await world.person("manager")
    dataset = await world.dataset()
    await world.add_files(dataset, {f"train/{k}/1.txt": k.encode() for k in ("cat", "cats", "dog")})
    body = {"name": "Pets", "modality": "text", "dataset_id": str(dataset.id)}
    body["label_schema"] = {"questions": [_question("select")]}
    body["workflow"] = {"answers_from_tags": {"cat/": "shows:ship", "dog/": "shows:park"}}
    made = await manager.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    await world.run_jobs()
    answers = {}
    for _ in range(3):
        space = await manager.post(f"/projects/{made['id']}/next", {})
        answers[space["item"]["key"]] = [a["data"]["value"] for a in space["annotations"]]
        body = {"base_version": space["work"]["version"]}
        await manager.post(f"/tasks/{space['task']['id']}/submit", body)
    assert answers == {
        "train/cat/1.txt": ["ship"],
        "train/cats/1.txt": [],
        "train/dog/1.txt": ["park"],
    }


async def _tag(dataset, tags: list[list[str]]) -> None:
    """Give the items of a dataset their tags, in the order of their names."""
    async with session() as db:
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        for item, its in zip(await db.scalars(items), tags, strict=True):
            item.tags = its
        await db.commit()


async def test_people_can_label_while_a_batch_is_added(world: World, monkeypatch):
    """Given a batch being added, people taking tasks get each one once and none is missed.

    Meanwhile the batch gets another priority and the project another number of labels, which
    must reach the tasks that are being added at that moment too.
    """
    monkeypatch.setattr(batches, "_FILL_TOGETHER", 5)
    monkeypatch.setattr(batches, "EDIT_NOW", 10)
    manager = await world.person("manager")
    people = [await world.person("annotator", f"P{n}") for n in range(6)]
    project = await world.project(manager, *people, images=0)
    dataset = await world.dataset(images=120)
    batch = await _add_batch(manager, project, dataset)
    taken: list[str] = []

    async def label_until_done(person):
        misses = 0
        while misses < 25:
            answer = await person.client.post(f"/api/v1/projects/{project.id}/next", json={})
            if answer.status_code == 204:
                misses += 1
                await asyncio.sleep(0.02)
                continue
            assert answer.status_code == 200, answer.text
            misses, task_id = 0, answer.json()["task"]["id"]
            taken.append(task_id)
            body = {"base_version": 0, "upserts": [box()]}
            await person.post(f"/tasks/{task_id}/submit", body)

    async def change_settings():
        await asyncio.sleep(0.1)
        await manager.patch(f"/batches/{batch['id']}", {"priority": 9})
        workflow = {"labels_per_item": 2}
        await manager.patch(f"/projects/{project.id}", {"workflow": workflow})
        await world.run_jobs()

    await asyncio.gather(world.run_jobs(), change_settings(), *map(label_until_done, people))
    await world.run_jobs()
    tasks = await _tasks(project)
    assert len(tasks) == 120
    done_once = {str(t.id) for t in tasks if t.labels_wanted == 1}
    assert all(t.state == "review" for t in tasks if str(t.id) in done_once)
    counts = Counter(taken)
    for task in tasks:
        assert counts[str(task.id)] <= task.labels_wanted
        if task.state == "todo":
            assert task.priority == 9 and task.labels_wanted == 2
    assert await world.wrong_slots(project.id) == []


async def test_a_new_batch_priority_applies_to_its_open_tasks(world: World, monkeypatch):
    """Given a batch with open and finished tasks, raising it puts the open ones first."""
    manager = await world.person("manager")
    project = await world.project(manager, images=2, review_percent=0)
    dataset = await world.dataset(images=3)
    batch = await _add_batch(manager, project, dataset, priority=1)
    await world.run_jobs()
    finished = await _submit(manager, project)
    changed = await manager.patch(f"/batches/{batch['id']}", {"priority": 5, "name": "Urgent"})
    assert changed["name"] == "Urgent" and changed["priority"] == 5
    priorities = {str(t.id): t.priority for t in await _tasks(project, Task.batch_id.is_not(None))}
    assert priorities.pop(finished) == 1 and set(priorities.values()) == {5}
    assert {t.priority for t in await _tasks(project, Task.batch_id.is_(None))} == {0}

    monkeypatch.setattr(batches, "EDIT_NOW", 1)
    changed = await manager.patch(f"/batches/{batch['id']}", {"priority": -5})
    assert changed["job"]["kind"] == "tasks.edit", "a large batch changes in a job"
    await world.run_jobs()
    space = await manager.post(f"/projects/{project.id}/next", {})
    assert space["task"]["batch_name"] is None, "the batch comes last now"


# --- Another number of labels per item ---------------------------------------------------


@pytest.mark.parametrize("wanted", [1, 2, 5])
async def test_another_number_of_labels_keeps_all_work(world: World, wanted: int):
    """Given tasks at every point of being labeled by three, each follows the new number safely."""
    manager = await world.person("manager", "Max")
    people = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy")]
    project = await world.project(manager, *people, images=6, labels_per_item=3)
    untouched, one_done, two_done, done_and_held, held, reviewed = await _tasks(project)

    async def work_on(task, person, submit=True):
        async with session() as db:
            await db.execute(update(Task).where(Task.id == task.id).values(priority=1))
            await db.commit()
        if submit:
            assert await _submit(person, project) == str(task.id)
        else:
            space = await person.post(f"/projects/{project.id}/next", {})
            assert space["task"]["id"] == str(task.id)
        async with session() as db:
            await db.execute(update(Task).where(Task.id == task.id).values(priority=0))
            await db.commit()

    ann, bob, cy = people
    await work_on(one_done, ann)
    for person in (ann, bob):
        await work_on(two_done, person)
    for person in people:
        await work_on(reviewed, person)
    await work_on(done_and_held, ann)
    await work_on(done_and_held, bob, submit=False)
    await work_on(held, cy, submit=False)

    await manager.patch(f"/projects/{project.id}", {"workflow": {"labels_per_item": wanted}})
    await world.run_jobs()
    after = {t.id: t for t in await _tasks(project)}

    def found(task):
        return after[task.id].state, after[task.id].labels_wanted, after[task.id].open_slots

    assert found(untouched) == ("todo", wanted, wanted)
    assert found(held) == ("todo", wanted, wanted - 1)
    assert found(one_done) == (("review", 1, 1) if wanted == 1 else ("todo", wanted, wanted - 1))
    assert found(two_done) == (("review", 2, 1) if wanted < 3 else ("todo", wanted, wanted - 2))
    assert found(done_and_held) == ("todo", max(wanted, 2), max(wanted, 2) - 2)
    assert found(reviewed) == ("review", 3, 1), "finished work keeps its number"
    shown = (await manager.get(f"/projects/{project.id}"))["progress"]
    assert shown["review"] == sum(t.state == "review" for t in after.values())
    assert await world.wrong_slots(project.id) == []

    # Bob finishes what he holds, which completes the task when enough people labeled it.
    path = f"/tasks/{done_and_held.id}/submit"
    await bob.post(path, {"base_version": 0, "upserts": [box()]})
    [task] = await _tasks(project, Task.id == done_and_held.id)
    assert task.state == ("review" if wanted <= 2 else "todo")
    assert await world.wrong_slots(project.id) == []


async def test_tasks_that_wait_for_more_people_follow_the_setting(world: World):
    """Given a dispute that waits for two more people, asking three or none applies to it."""
    manager = await world.person("manager", "Max")
    people = [await world.person("annotator", n) for n in ("Ann", "Bob")]
    settings = {"labels_per_item": 2, "review_percent": 0, "min_agreement": 0.5}
    project = await world.project(manager, *people, images=2, ask_more=2, **settings)
    for person, x in zip(people, (1, 300), strict=True):
        space = await person.post(f"/projects/{project.id}/next", {})
        save = {"base_version": 0, "upserts": [box(x)]}
        await person.post(f"/tasks/{space['task']['id']}/submit", save)
    for more, found in ((3, ("todo", 5, 3)), (0, ("review", 2, 1)), (2, ("review", 2, 1))):
        await manager.patch(f"/projects/{project.id}", {"workflow": settings | {"ask_more": more}})
        await world.run_jobs()
        task, other = await _tasks(project)
        assert (task.state, task.labels_wanted, task.open_slots) == found
        assert (other.state, other.labels_wanted, other.open_slots) == ("todo", 2, 2)
    history = await manager.get(f"/tasks/{task.id}/history")
    assert [e["action"] for e in history] == ["submit", "submit", "ask_more"]
    # What waits for a reviewer already goes to more people only when somebody says so.
    for fewer_than, n in ((2, 0), (3, 1)):
        waiting = {"states": ["review"], "fewer_people_than": fewer_than}
        path = f"/projects/{project.id}/tasks/count"
        assert (await manager.post(path, {"filter": waiting}))["total"] == n
    answer = await _edit(manager, project, "decide_again", filter=waiting)
    assert answer["changed"] == 1
    task, _ = await _tasks(project)
    assert (task.state, task.labels_wanted, task.open_slots) == ("todo", 4, 2)


async def test_open_slots_stay_right_whatever_people_do(world: World):
    """Given hundreds of random actions, open_slots always equals what the assignments say."""
    choose = random.Random(4)
    manager = await world.person("manager", "Max")
    people = [await world.person("reviewer", f"R{n}") for n in range(5)]
    project = await world.project(manager, *people, images=8, labels_per_item=2)
    path = f"/projects/{project.id}"
    actions = ["assign", "unassign", "reopen", "send_to_review", "accept", "decide_again"]
    for step in range(220):
        person = choose.choice(people)
        what = choose.choices(["annotate", "review", "edit", "workflow", "leave"], [9, 6, 5, 1, 1])
        if what[0] in ("annotate", "review"):
            stage = {"stage": what[0]}
            answer = await person.client.post(f"/api/v1{path}/next", json=stage)
            if answer.status_code == 204:
                continue
            space = answer.json()
            task = f"/tasks/{space['task']['id']}"
            save = {"base_version": space["work"]["version"], "upserts": [box()]}
            end = choose.choice(["finish", "finish", "skip", "release", "keep"])
            if end == "skip":
                await person.post(f"{task}/skip", stage | {"reason": "dark"})
            elif end == "release":
                await person.post(f"{task}/release", stage, expect=204)
            elif end == "finish" and what[0] == "annotate":
                await person.post(f"{task}/submit", save)
            elif end == "finish" and choose.random() < 0.5:
                await person.post(f"{task}/return", {"comment": "no"})
            elif end == "finish":
                await person.post(f"{task}/accept", save)
        elif what[0] == "edit":
            tasks = choose.sample([str(t.id) for t in await _tasks(project)], 3)
            users = [str(p.id) for p in choose.sample(people, 2)]
            stage = choose.choice(["annotate", "review"])
            action = choose.choice(actions)
            await _edit(manager, project, action, task_ids=tasks, user_ids=users, stage=stage)
        elif what[0] == "workflow":
            numbers = {"labels_per_item": choose.randint(1, 4), "ask_more": choose.randint(0, 2)}
            await manager.patch(path, {"workflow": {**numbers, "min_agreement": 0.5}})
            await world.run_jobs()
        else:
            await manager.delete(f"{path}/members/{person.id}")
            await manager.put(f"{path}/members/{person.id}", {})
        assert await world.wrong_slots(project.id) == [], f"after step {step}: {what}"


# --- Editing many tasks ------------------------------------------------------------------


async def test_assigning_spreads_tasks_evenly(world: World):
    """Given ten tasks and three people, each gets three or four, and full tasks are left alone."""
    manager = await world.person("manager")
    people = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy")]
    project = await world.project(*people, images=11)
    await _submit(people[0], project)
    ids = [str(p.id) for p in people]
    answer = await _edit(manager, project, "assign", filter={}, user_ids=ids)
    assert answer == {"matched": 11, "changed": 10, "left": {"review": 1}, "job": None}
    counts = [(await p.get("/me/work"))[0]["in_progress"] for p in people]
    assert sorted(counts) == [3, 3, 4]
    assert (await people[1].get("/me/work"))[0]["to_annotate"] == 0
    again = await _edit(manager, project, "assign", filter={}, user_ids=ids)
    assert again["changed"] == 0, "there is no room left"
    assert await world.wrong_slots(project.id) == []


async def test_assigning_fills_every_place_of_a_task(world: World):
    """Given two labels per item, each task goes to two different people."""
    manager = await world.person("manager")
    people = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy")]
    project = await world.project(*people, images=6, labels_per_item=2)
    ids = [str(p.id) for p in people]
    await _edit(manager, project, "assign", filter={}, user_ids=ids)
    async with session() as db:
        rows = await db.execute(
            select(Assignment.user_id, func.count())
            .where(Assignment.project_id == project.id)
            .group_by(Assignment.user_id)
        )
        assert sorted(n for _, n in rows) == [4, 4, 4]
    assert {t.open_slots for t in await _tasks(project)} == {0}


@pytest.mark.parametrize(("blind_percent", "shown"), [(0, [20]), (100, [])])
async def test_assigned_work_starts_from_suggestions_or_from_what_was_started(
    world: World, blind_percent, shown
):
    """Given suggestions, assigned people see the newest, but keep what they began themselves."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=3, blind_percent=blind_percent)
    begun, suggested, plain = [str(t.id) for t in await _tasks(project)]
    for task_id in (begun, suggested):
        for x in (10, 20):
            await suggest(project, task_id, box(x))
    space = await ann.post(f"/projects/{project.id}/next", {})
    assert space["task"]["id"] == begun
    mine = {"base_version": 0, "deletes": [a["id"] for a in space["annotations"]]}
    await ann.put(f"/tasks/{begun}/annotations", mine | {"upserts": [box(77)]})
    await ann.post(f"/tasks/{begun}/release", expect=204)
    await _edit(manager, project, "assign", filter={}, user_ids=[str(ann.id)])
    for task_id, expected in {suggested: shown, begun: [77], plain: []}.items():
        space = await ann.get(f"/tasks/{task_id}")
        assert space["work"]["state"] == "assigned"
        assert [a["data"]["x"] for a in space["annotations"]] == expected


@pytest.mark.parametrize("now", [200, 1])
async def test_open_tasks_are_given_to_somebody_else_in_one_step(world: World, monkeypatch, now):
    """Given tasks that Ann has, Ben gets them, and what Ann began is kept for her.

    One that Ben has labeled already goes back to the queue. Tasks of others stay where they are.
    """
    monkeypatch.setattr(batches, "EDIT_NOW", now)
    manager = await world.person("manager")
    ann, ben, cy = [await world.person("annotator", n) for n in ("Ann", "Ben", "Cy")]
    project = await world.project(ann, ben, cy, images=4, labels_per_item=2)
    done_by_ben = await _submit(ben, project)
    ids = [str(t.id) for t in await _tasks(project)]
    others = [i for i in ids if i != done_by_ben]
    await _edit(manager, project, "assign", user_ids=[str(cy.id)], task_ids=others[:1])
    await _edit(manager, project, "assign", user_ids=[str(ann.id)], filter={})
    await world.run_jobs()
    begun = await ann.post(f"/tasks/{others[0]}/claim", {})
    saved = {"base_version": begun["work"]["version"], "upserts": [box()]}
    await ann.put(f"/tasks/{others[0]}/annotations", saved)

    to_ben = {"user_ids": [str(ben.id)], "from_user_ids": [str(ann.id)], "filter": {}}
    done = await _edit(manager, project, "give", **to_ben)
    if done["job"]:
        await world.run_jobs()
        done |= (await _job(done["job"])).result
    assert (done["matched"], done["changed"], done["left"]) == (4, 3, {"todo": 1})
    async with session() as db:
        held = select(Assignment.user_id, func.count()).where(
            Assignment.state == "assigned", Assignment.project_id == project.id
        )
        assert dict((await db.execute(held.group_by(Assignment.user_id))).all()) == {
            ben.id: 3,
            cy.id: 1,
        }
        kept = select(Assignment.version).where(
            Assignment.user_id == ann.id, Assignment.task_id == uid(others[0])
        )
        assert await db.scalar(kept) == 1
    assert await world.wrong_slots(project.id) == []


async def test_only_people_who_can_do_the_work_are_assigned(world: World):
    """Given somebody outside the project or without the right, the answer names them."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    bob, stranger = await world.person("annotator", "Bob"), await world.person(None, "Zed")
    project = await world.project(ann, images=2)

    async def problem(*people, **more):
        ids = [str(p.id) for p in people]
        answer = await _edit(manager, project, "assign", 422, filter={}, user_ids=ids, **more)
        return answer["message"]

    assert (await problem(ann, bob)).startswith("Bob cannot annotate in this project")
    assert (await problem(ann, stage="review")).startswith("Ann cannot review")
    assert (await problem(stranger)).startswith("Somebody you chose cannot"), "no names leak"
    assert "at least one person" in await problem()
    assert {t.open_slots for t in await _tasks(project)} == {1}
    await _edit(ann, project, "unassign", 403, filter={})
    await _edit(manager, project, "prioritize", 422, filter={})


async def test_nobody_is_assigned_their_own_labels_to_review(world: World):
    """Given two reviewers of whom one made the labels, the review goes to the other."""
    manager = await world.person("manager")
    ann, rev = await world.person("reviewer", "Ann"), await world.person("reviewer", "Rev")
    project = await world.project(ann, rev, images=1)
    task_id = await _submit(ann, project, box(5))
    ids = [str(ann.id), str(rev.id)]
    review = {"task_ids": [task_id], "stage": "review"}
    alone = await _edit(manager, project, "assign", user_ids=ids[:1], **review)
    assert alone["changed"] == 0
    assert (await _edit(manager, project, "assign", user_ids=ids, **review))["changed"] == 1

    # A second round: what the reviewer starts from are the labels of that round.
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Again"})
    space = await ann.post(f"/projects/{project.id}/next", {})
    redo = {
        "base_version": space["work"]["version"],
        "deletes": [space["annotations"][0]["id"]],
        "upserts": [box(77)],
    }
    await ann.post(f"/tasks/{task_id}/submit", redo)
    await _edit(manager, project, "assign", user_ids=ids, **review)
    space = await rev.get(f"/tasks/{task_id}", params={"stage": "review"})
    assert space["work"]["state"] == "assigned"
    assert [a["data"]["x"] for a in space["annotations"]] == [77]


async def test_each_action_changes_only_the_tasks_it_fits(world: World):
    """Given tasks in different states, every action reports how many matched and changed."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=5)
    done = [await _submit(ann, project) for _ in range(2)]
    everything = {"filter": {}}

    async def states():
        return Counter(t.state for t in await _tasks(project))

    assert (await manager.get(f"/projects/{project.id}"))["progress"]["done"] == 0
    accepted = await _edit(manager, project, "accept", **everything)
    assert (accepted["changed"], accepted["left"]) == (2, {"todo": 3})
    assert await states() == {"done": 2, "todo": 3}
    assert (await manager.get(f"/projects/{project.id}"))["progress"]["done"] == 2, "at once"
    refused = await ann.post(f"/tasks/{done[0]}/take-back", expect=409)
    assert refused["code"] == "task_taken", "the manager has built on it"
    answer = await _edit(manager, project, "send_to_review", task_ids=done[:1])
    assert (answer["matched"], answer["changed"]) == (1, 1)
    assert (await _edit(manager, project, "reopen", **everything))["changed"] == 1
    assert await states() == {"review": 1, "todo": 4}
    [back] = await _tasks(project, Task.round > 1)
    assert (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"] == str(back.id)

    held = await _edit(manager, project, "unassign", user_ids=[str(manager.id)], **everything)
    assert held["changed"] == 0, "somebody else holds it"
    assert (await _edit(manager, project, "unassign", **everything))["changed"] == 1
    offered = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    assert offered != str(back.id), "what a manager took away is not offered again at once"

    assert (await _edit(manager, project, "prioritize", priority=3, **everything))["changed"] == 5
    assert {t.priority for t in await _tasks(project)} == {3}
    assert await world.wrong_slots(project.id) == []
    assert (await _edit(manager, project, "remove", task_ids=done))["changed"] == 2
    async with session() as db:
        assert await db.scalar(select(func.count()).where(Annotation.project_id == project.id)) == 0
        entries = await db.scalars(
            select(AuditEvent.detail)
            .where(AuditEvent.org_id == world.org.id, AuditEvent.action == "tasks.edited")
            .order_by(AuditEvent.id)
        )
    assert [(e["edit"]["action"], e["matched"], e["changed"]) for e in entries] == [
        ("accept", 5, 2),
        ("send_to_review", 1, 1),
        ("reopen", 5, 1),
        ("unassign", 5, 1),
        ("prioritize", 5, 5),
        ("remove", 2, 2),
    ], "the audit log knows how many changed, and nothing of the one that changed none"


async def test_many_tasks_go_back_with_one_reason_to_everybody_or_one_person(world: World):
    """Given tasks in review, their authors get them back with the words of the manager.

    Sent back to one person, tasks they did not label stay, and the others' labels still count.
    """
    manager = await world.person("manager")
    ann, ben = await world.person("annotator", "Ann"), await world.person("annotator", "Ben")
    project = await world.project(ann, ben, images=3)
    first, second = [await _submit(ann, project) for _ in range(2)]
    third = await _submit(ben, project)
    everything = {"filter": {}}
    counts = await manager.post(f"/projects/{project.id}/tasks/count", everything)
    assert [(x["user"]["name"], x["tasks"]) for x in counts["labelers"]] == [("Ann", 2), ("Ben", 1)]
    await _edit(manager, project, "return", 422, **everything)

    to_ben = {"user_ids": [str(ben.id)], "reason": "Look closer"}
    done = await _edit(manager, project, "return", **to_ben, **everything)
    assert (done["changed"], done["left"]) == (1, {"review": 2})
    space = await ben.post(f"/projects/{project.id}/next", {})
    assert (space["task"]["id"], space["returned_because"]) == (third, "Look closer")
    done = await _edit(manager, project, "return", reason="All cars", task_ids=[first, second])
    assert (done["changed"], done["left"]) == (2, {})
    assert {t.state for t in await _tasks(project)} == {"todo"}
    assert await world.wrong_slots(project.id) == []


async def test_a_random_part_of_the_finished_tasks_goes_to_review(world: World):
    """Given 20 finished tasks and 5 to send, 5 of them go, and not always the newest."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=21, review_percent=0)
    done = [await _submit(ann, project) for _ in range(20)]
    answer = await _edit(manager, project, "send_to_review", limit=5, filter={})
    assert (answer["matched"], answer["changed"], answer["left"]) == (5, 5, {})
    sent = {str(t.id) for t in await _tasks(project, Task.state == "review")}
    assert len(sent) == 5 and sent not in ({*done[:5]}, {*done[-5:]})


async def test_skipping_for_everybody_moving_and_known_answers(world: World):
    """Given open and finished tasks, each goes where a manager puts it, with nothing lost."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=5, review_percent=0)
    done = await _submit(ann, project)
    held = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    counts = f"/projects/{project.id}/tasks/count"
    before = await manager.post(counts, {"filter": {}})
    states = {"todo": 4, "review": 0, "done": 1, "skipped": 0, "gold": 0}
    places = {"annotate_places": 3, "labelers": []}
    assert (
        before
        == {"total": 5, "to_annotate": 3, "to_review": 0, "in_hands": 1, "reviews_in_hands": 0}
        | states
        | places
    )
    await ann.post(counts, {"filter": {}}, expect=403)

    await _edit(manager, project, "skip", task_ids=[held], expect=422)
    answer = await _edit(manager, project, "skip", task_ids=[held, done], reason="Too dark")
    assert (answer["matched"], answer["changed"]) == (2, 1), "finished work is not skipped"
    query = f"/projects/{project.id}/tasks/query"
    [row] = (await manager.post(query, {"filter": {"states": ["skipped"]}}))["items"]
    assert (row["id"], row["skip_reason"]) == (held, "Too dark")
    history = await manager.get(f"/tasks/{held}/history")
    assert [(e["action"], e["user"]["id"]) for e in history] == [("set_aside", str(manager.id))]
    assert await world.wrong_slots(project.id) == []
    assert (await _edit(manager, project, "reopen", task_ids=[held]))["changed"] == 1
    assert await world.wrong_slots(project.id) == []

    batch = await world.add(Batch(project_id=project.id, name="Urgent", priority=9))
    empty = await world.add(Batch(project_id=project.id, name="Empty"))
    elsewhere = await world.project(images=1)
    foreign = await world.add(Batch(project_id=elsewhere.id, name="Other"))
    await _edit(manager, project, "move", filter={}, batch_id=str(foreign.id), expect=404)
    moved = await _edit(manager, project, "move", task_ids=[held], batch_id=str(batch.id))
    assert moved["changed"] == 1
    [task] = await _tasks(project, Task.batch_id == batch.id)
    assert (str(task.id), task.priority) == (held, 9)
    await manager.delete(f"/batches/{batch.id}", expect=409)
    await manager.delete(f"/batches/{empty.id}")

    assert (await _edit(manager, project, "make_gold", filter={}))["changed"] == 1
    [task] = await _tasks(project, Task.gold.is_not(None))
    assert str(task.id) == done and task.gold[0]["class_id"] == "car" and task.open_slots == 0
    assert (await manager.post(counts, {"filter": {}}))["gold"] == 1


async def test_tasks_of_another_project_are_never_touched(world: World):
    """Given ids of another project, an edit matches nothing."""
    manager = await world.person("manager")
    mine, other = await world.project(images=1), await world.project(images=1)
    [task] = await _tasks(other)
    answer = await _edit(manager, mine, "remove", task_ids=[str(task.id)])
    assert answer == {"matched": 0, "changed": 0, "left": {}, "job": None}
    assert len(await _tasks(other)) == 1


async def test_large_edits_run_in_a_job_on_what_matched_at_its_start(world: World, monkeypatch):
    """Given many tasks in review, only those there at the start are accepted unseen."""
    monkeypatch.setattr(batches, "EDIT_NOW", 2)
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=6)
    for _ in range(5):
        await _submit(ann, project)
    edit, late = batches._edit, []

    async def one_more_arrives(*args):
        if not late:
            late.append(await _submit(ann, project))
        return await edit(*args)

    answer = await _edit(manager, project, "accept", filter={"states": ["review"]})
    assert (answer["matched"], answer["changed"]) == (5, None)
    monkeypatch.setattr(batches, "_edit", one_more_arrives)
    await world.run_jobs()
    job = await _job(answer["job"])
    assert (job.state, job.result) == ("succeeded", {"matched": 5, "changed": 5, "left": {}})
    waiting = await _tasks(project, Task.state == "review")
    assert [str(t.id) for t in waiting] == late


async def test_large_assignments_stay_even_across_parts(world: World, monkeypatch):
    """Given an assignment done two tasks at a time, everybody still gets the same number."""
    monkeypatch.setattr(batches, "EDIT_NOW", 2)
    manager = await world.person("manager")
    people = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy")]
    project = await world.project(*people, images=9)
    ids = [str(p.id) for p in people]
    await _edit(manager, project, "assign", filter={}, user_ids=ids)
    await world.run_jobs()
    assert [(await p.get("/me/work"))[0]["in_progress"] for p in people] == [3, 3, 3]


async def test_a_manager_can_hand_out_only_some_of_many(world: World, monkeypatch):
    """Given a limit, the next free tasks in the queue are assigned, now or in a job."""
    monkeypatch.setattr(batches, "EDIT_NOW", 2)
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=8)
    await _submit(ann, project)
    urgent = [str(t.id) for t in await _tasks(project)][-1:]
    await _edit(manager, project, "prioritize", task_ids=urgent, priority=5)
    some = {"filter": {}, "user_ids": [str(ann.id)]}
    first = await _edit(manager, project, "assign", limit=1, **some)
    assert first == {"matched": 1, "changed": 1, "left": {}, "job": None}
    assert (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"] == urgent[0]
    assert (await _edit(manager, project, "assign", limit=4, **some))["matched"] == 4
    await world.run_jobs()
    assert (await ann.get("/me/work"))[0]["in_progress"] == 5
    await _edit(manager, project, "remove", filter={}, limit=1, expect=422)


@pytest.mark.parametrize(
    "actions", ["accept send_to_review skip reopen", "accept reopen", "accept make_gold"]
)
async def test_many_tasks_change_in_as_many_statements_as_two(world: World, actions: str):
    """Given six tasks instead of two, no change to them sends more statements."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=10)  # one stays open: the last one sends an event
    first, *tasks = [await _submit(ann, project, box(1)) for _ in range(9)]
    await _edit(manager, project, "accept", task_ids=[first])  # the project learns from it once
    for action in actions.split():
        counts = []
        for some in (tasks[:2], tasks[2:]):
            why = {"reason": "Too dark"} if action == "skip" else {}
            with statements() as sent:
                done = await _edit(manager, project, action, task_ids=some, **why)
            assert done["changed"] == len(some)
            counts.append(len(sent))
        assert counts[0] == counts[1], action
    assert await world.wrong_slots(project.id) == []


# --- What the engine got wrong before bulk edits used it ---------------------------------


async def test_who_gets_a_finished_task_again_reads_what_needs_to_change(world: World):
    """Given finished tasks opened again, one with a reason, only that one says so to its author."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=2, review_percent=0)
    told, untold = [await _submit(ann, project) for _ in range(2)]
    await _edit(manager, project, "reopen", task_ids=[told], reason="All wheels too")
    await _edit(manager, project, "reopen", task_ids=[untold])

    [mine, _] = held = await ann.get("/me/tasks")
    assert [(t["task_id"], t["returned_because"]) for t in held] == [
        (told, "All wheels too"),
        (untold, None),
    ]
    assert mine["returned"]
    space = await ann.get(f"/tasks/{told}")
    assert space["returned_because"] == "All wheels too"
    assert (await ann.get(f"/tasks/{untold}"))["returned_because"] is None
    history = await manager.get(f"/tasks/{told}/history")
    assert [(e["action"], e["comment"]) for e in history][1:] == [("reopen", "All wheels too")]


async def test_corrections_of_a_reviewer_survive_another_review(world: World):
    """Given final labels a reviewer corrected, a second review starts from the corrections."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    rev, second = await world.person("reviewer", "Rev"), await world.person("reviewer", "Sue")
    project = await world.project(ann, rev, second, images=1)
    label = box(1)
    task_id = await _submit(ann, project, label)
    corrected = label | {"data": label["data"] | {"x": 42}}
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/accept", {"base_version": 0, "upserts": [corrected]})

    await _edit(manager, project, "send_to_review", task_ids=[task_id])
    space = await second.post(f"/projects/{project.id}/next", {"stage": "review"})
    assert [a["data"]["x"] for a in space["annotations"]] == [42]
    await second.post(f"/tasks/{task_id}/release", {"stage": "review"}, expect=204)
    await _edit(manager, project, "accept", task_ids=[task_id])
    final = [s for s in await manager.get(f"/tasks/{task_id}/labels") if s["is_final"]]
    assert [a["data"]["x"] for a in final[0]["annotations"]] == [42]

    # Reopening gives the task back to Ann with her own labels, so the history keeps Rev's.
    await _edit(manager, project, "reopen", task_ids=[task_id])
    async with session() as db:
        kept = await db.scalars(
            select(Submission.annotations).where(
                Submission.task_id == task_id, Submission.action == "reopen"
            )
        )
        assert {labels[0]["data"]["x"] for labels in kept} == {1, 42}


async def test_reopening_counts_people_who_still_hold_the_task(world: World):
    """Given a task two people skipped while a third works on it, reopening leaves one place."""
    manager = await world.person("manager")
    ann, bob, cy = [await world.person("annotator", n) for n in ("Ann", "Bob", "Cy")]
    project = await world.project(ann, bob, cy, images=1, labels_per_item=2)
    spaces = [await p.post(f"/projects/{project.id}/next", {}) for p in (ann, bob)]
    task_id = spaces[0]["task"]["id"]
    await ann.post(f"/tasks/{task_id}/skip", {"reason": "dark"})
    await cy.post(f"/projects/{project.id}/next", {})
    await bob.post(f"/tasks/{task_id}/skip", {"reason": "dark"})
    [task] = await _tasks(project)
    assert task.state == "skipped"
    await _edit(manager, project, "reopen", task_ids=[task_id])
    [task] = await _tasks(project)
    assert (task.state, task.open_slots) == ("todo", 1)
    assert await world.wrong_slots(project.id) == []


async def test_a_second_person_labels_what_one_finished(world: World):
    """Given a photo that Ann finished alone, two people per item ask Bob and leave hers alone."""
    manager = await world.person("manager")
    ann, bob = [await world.person("annotator", n) for n in ("Ann", "Bob")]
    project = await world.project(ann, bob, images=1, review_percent=0)
    task_id = await _submit(ann, project, box(1))
    await manager.patch(f"/projects/{project.id}", {"workflow": {"labels_per_item": 2}})
    alone = {"states": ["done"], "min_people": 1, "fewer_people_than": 2}
    assert (await _edit(manager, project, "reopen", filter=alone))["changed"] == 1
    [task] = await _tasks(project)
    assert (task.state, task.labels_wanted, task.open_slots) == ("todo", 2, 1)
    assert await world.wrong_slots(project.id) == []
    await ann.post(f"/projects/{project.id}/next", {}, expect=204)
    assert await _submit(bob, project, box(1)) == task_id
    [task] = await _tasks(project)
    assert (task.state, task.agreement) == ("done", 1)
    counted = await manager.post(f"/projects/{project.id}/tasks/count", {"filter": alone})
    assert counted["total"] == 0


async def test_a_batch_of_a_deleted_project_stops(world: World):
    """Given a project deleted before its batch was added, the job says so and adds nothing."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=2)
    body = {"name": "Cars", "modality": "image", "label_schema": CARS}
    made = await manager.post(f"/orgs/{world.org.id}/projects", body, expect=201)
    path = f"/projects/{made['id']}"
    items = {"name": "b", "dataset_id": str(dataset.id), "items": {"filter": {}}}
    batch = await manager.post(f"{path}/batches", items, expect=201)
    await manager.delete(path, params={"confirm": "Cars"})
    with pytest.raises(batches.Permanent, match="deleted"):
        await batches._add_tasks(batch["id"], dataset.id, [])
    await world.run_jobs()
    async with session() as db:
        assert await db.get(Batch, batch["id"]) is None
        assert await db.scalar(select(func.count()).where(Task.project_id == made["id"])) == 0


async def test_new_tasks_count_as_soon_as_they_are_there(world: World):
    """Given a project somebody just looked at, its progress has the tasks of a new batch."""
    owner = await world.person("owner")
    project, more = await world.project(images=1), await world.dataset(images=3)
    path = f"/projects/{project.id}"
    assert (await owner.get(path))["progress"]["total"] == 1
    body = {"name": "More", "dataset_id": str(more.id), "items": {"filter": {}}}
    await owner.post(f"{path}/batches", body, expect=201)
    await world.run_jobs()
    assert (await owner.get(path))["progress"]["total"] == 4
