"""A project's own model: learning while people label, and helping them when asked to."""

import asyncio
from datetime import timedelta

import numpy as np
import pytest
from sqlalchemy import func, select

from openannotate_server import learned, learning, work
from openannotate_server.db import session
from openannotate_server.models import Assignment, Job, ModelConnection, Project, Task
from openannotate_server.queue import Running, Temporary
from tests.servers import serve
from tests.world import World, connected, uid

KINDS = ["bird", "cat", "dog"]
ANIMALS = {
    "questions": [
        {
            "id": "animal",
            "title": "Which animal is it?",
            "type": "select",
            "required": True,
            "options": [{"id": k, "name": k.capitalize()} for k in KINDS],
        }
    ]
}


@pytest.fixture(autouse=True)
def impatient(monkeypatch):
    monkeypatch.setattr(learned, "_AFTER", timedelta(0))


async def zoo(world: World, *people, count=200, noise=0.35, schema=ANIMALS):
    """Return a project with pictures of three animals that similar pictures tell apart."""
    project = await world.project(*people, images=count, schema=schema, review_percent=0)
    draw = np.random.default_rng(0)
    vectors = np.repeat(np.eye(3, 30), count, 0)[: 3 * count : 3] * 0
    vectors[np.arange(count), np.arange(count) % 3] = 1
    dataset = await world.dataset_of(project)
    await world.map_of(dataset, vectors=vectors + draw.normal(size=vectors.shape) * noise)
    return project


def animal_on(task) -> str:
    return KINDS[int(task["item_key"].split(".")[0]) % 3]


async def answer(person, project, count, think=animal_on):
    """Take some items, answer them, and return them as they came."""
    page = await person.post(f"/projects/{project.id}/next-page", {"limit": count})
    tasks = []
    for t in page:
        said = [a for a in t["annotations"] if a["class_id"] == "animal"]
        value, changed = think(t), []
        if not said or said[0]["data"]["value"] != value:
            label = {"class_id": "animal", "kind": "answer", "data": {"value": value}}
            changed = [label | {"id": str(learned.new_id())}]
        tasks.append({"task_id": t["task_id"], "base_version": t["version"], "upserts": changed})
    await person.post(f"/projects/{project.id}/answers", {"tasks": tasks})
    return page


async def jobs_of(project, kind=learned.LEARN):
    async with session() as db:
        query = select(func.count(Job.id)).where(Job.project_id == project.id, Job.kind == kind)
        return await db.scalar(query)


async def test_it_learns_while_people_label(world: World):
    """It begins with 50 answers, and each new one is compared before it is learned."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena)
    path = f"/projects/{project.id}/learned"

    await answer(lena, project, 40)
    await world.run_jobs()
    found = await ada.get(path)
    assert (found["finished"], found["learned_from"], found["questions"]) == (40, 0, [])
    assert await jobs_of(project) == 0  # one that had nothing to do leaves no trace

    await answer(lena, project, 40)
    await world.run_jobs()
    found = await ada.get(path)
    [first] = found["questions"]
    assert (found["learned_from"], found["left_out"]) == (80, [])
    assert first["is_better"]
    assert first["right"] >= 0.85 * first["compared"]
    assert [p["answers"] for p in first["curve"]] == [50, 70, 80]
    assert found["rest"] is None  # 80 are too few to promise anything

    await answer(lena, project, 60)
    await world.run_jobs()
    [then] = (await ada.get(path))["questions"]
    assert then["compared"] == 100
    assert sum(p["compared"] for p in then["curve"]) == 80 + 30 + 60
    for mixup in then["mixups"]:
        assert mixup["said"] != mixup["people"]
        assert len(mixup["tasks"]) == min(mixup["count"], 4)


async def test_two_at_a_time_and_twice_in_a_row(world: World):
    """Two jobs for one project do not both learn, and the same answers are not counted twice."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena)
    await answer(lena, project, 80)

    def job(**payload):
        return Running(learned.new_id(), learned.LEARN, payload, world.org.id, project.id, None)

    results = await asyncio.gather(
        learning.learn_again(job()), learning.learn_again(job()), return_exceptions=True
    )
    assert sum(isinstance(r, dict) for r in results) == 1
    assert all(isinstance(r, dict | Temporary | None) for r in results)
    before = await ada.get(f"/projects/{project.id}/learned")
    assert before["learned_from"] == 80
    assert await learning.learn_again(job()) is None
    await learning.learn_again(job(changed=True))
    after = await ada.get(f"/projects/{project.id}/learned")
    assert after["questions"] == before["questions"]


async def test_letting_it_help(world: World):
    """People get its answer when it is sure, and what they saw does not count in its favor."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena)
    await answer(lena, project, 80)
    await world.run_jobs()
    path = f"/projects/{project.id}/learned"
    before = await ada.get(path)
    assert not any(t["annotations"] for t in await answer(lena, project, 5))

    await ada.call("PATCH", path, 204, json={"asks_first": True, "proposes": True})
    await world.run_jobs()
    async with session() as db:
        row = await db.get_one(Project, project.id)
        assert row.workflow["blind_percent"] == 20
        moved = select(Task.id).where(Task.project_id == project.id, Task.priority > 0)
        first = set(await db.scalars(moved))
    assert len(first) == 50

    page = await answer(lena, project, 50)
    assert {uid(t["task_id"]) for t in page} == first
    blind = [t for t in page if work.is_blind(row, uid(t["task_id"]))]
    shown = [t for t in page if t["annotations"]]
    assert blind and shown
    assert not any(t["annotations"] for t in blind)
    assert all(t["annotations"][0]["confidence"] >= learned.SURE for t in shown)
    assert all(t["annotations"][0]["source"] == "model" for t in shown)
    right = sum(t["annotations"][0]["data"]["value"] == animal_on(t) for t in shown)
    assert right > 0.8 * len(shown)

    await world.run_jobs()
    after = await ada.get(path)
    assert after["learned_from"] == 135

    def compared(found):
        return sum(p["compared"] for p in found["questions"][0]["curve"])

    assert compared(after) == compared(before) + 5 + len(blind)

    # Switched off, everybody gets what comes next, and nothing is proposed.
    await ada.call("PATCH", path, 204, json={"asks_first": False, "proposes": False})
    assert not any(t["annotations"] for t in await answer(lena, project, 10))
    async with session() as db:
        assert not (await db.scalars(moved.where(Task.state == "todo"))).all()


async def test_it_finishes_what_it_is_sure_of(world: World):
    """It answers everything as any model does, and nobody sees that before it finishes some."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena, count=400, noise=0.2)
    for _ in range(2):
        await answer(lena, project, 100)
    await world.run_jobs()
    path = f"/projects/{project.id}"
    rest = (await ada.get(f"{path}/learned"))["rest"]
    assert rest["open"] == 200
    assert rest["share"] > 0.9
    assert rest["agreed"] / rest["compared"] > 0.95

    job = await ada.post(f"{path}/learned/suggestions", expect=202)
    await world.run_jobs()
    result = (await ada.get(f"/jobs/{job['id']}"))["result"]
    assert (result["labeled"], result["taken"]) == (200, 0)
    query = {"origin": result["origin"], "goal": 0.95}
    pass_ = await ada.get(f"{path}/first-pass", params=query)
    assert pass_["compared"] == 200  # what it said without the answers it learned from
    assert pass_["best"]["low"] >= 0.95
    assert not any(t["annotations"] for t in await answer(lena, project, 5))
    chosen = {"origin": result["origin"], "min_confidence": pass_["best"]["threshold"]}
    await ada.post(f"{path}/suggestions/accept", chosen, expect=202)
    await world.run_jobs()
    done = await ada.get(f"{path}/first-pass", params=query)
    assert done["finished"] > 100


async def test_a_question_it_cannot_answer(world: World):
    """Given answers that nothing in the items explains, it says so and stays out of the way."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena)
    draw = np.random.default_rng(1)
    for _ in range(2):
        await answer(lena, project, 75, lambda _: str(draw.choice(KINDS, p=[0.1, 0.8, 0.1])))
    await world.run_jobs()
    path = f"/projects/{project.id}/learned"
    found = await ada.get(path)
    assert not found["questions"][0]["is_better"]
    assert found["questions"][0]["usual"] == "Cat"
    assert found["rest"] is None
    await ada.call("PATCH", path, 204, json={"proposes": True})
    await world.run_jobs()
    assert not any(t["annotations"] for t in await answer(lena, project, 30))


async def test_what_it_cannot_learn(world: World):
    """A project without a question about items has nothing to learn, and nothing to switch on."""
    ada = await world.person()
    schema = {"questions": [{"id": "why", "title": "What is odd here?", "type": "text"}]}
    project = await world.project(ada, schema=schema)
    path = f"/projects/{project.id}/learned"
    found = await ada.get(path)
    assert (found["can_learn"], found["left_out"]) == (False, ["What is odd here?"])
    refused = await ada.call("PATCH", path, 422, json={"proposes": True})
    assert refused["code"] == "cannot_learn"
    refused = await ada.post(f"{path}/suggestions", expect=422)
    assert refused["code"] == "cannot_learn", "more answers would not help"


async def test_a_connected_model_learns_along(world: World):
    """It gets every finished item once with its labels, and answers open ones again after that."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena, count=60)
    lessons, is_down = [], False

    async def model(call):
        if call.path == "/capabilities":
            can = {"task": "classify", "modalities": ["image"], "kinds": ["answer"], "model": "zoo"}
            return 200, {"capabilities": [can], "learns": True}
        if call.path == "/learn":
            if is_down:
                return 500, {"detail": "out of memory"}
            lessons.append(call.json)
            return 200, {}
        value = "dog" if lessons else "cat"
        return 200, {"labels": [{"class_id": "animal", "kind": "answer", "data": {"value": value}}]}

    async with serve(model) as url:
        connection = await world.add(
            ModelConnection(org_id=world.org.id, name="Zoo", kind="http", url=url, config={})
        )
        path = f"/projects/{project.id}/learned"
        refused = await ada.call("PATCH", path, 422, json={"pupil_id": str(connection.id)})
        assert refused["code"] == "model_cannot_learn"
        await ada.post(f"/models/{connection.id}/check")
        [offered] = connected((await ada.get(f"/projects/{project.id}/models"))["models"])
        assert offered["learns"]

        await answer(lena, project, 35)
        await ada.call("PATCH", path, 204, json={"pupil_id": str(connection.id)})
        await world.run_jobs()
        examples = [e for lesson in lessons for e in lesson["examples"]]
        assert len(examples) == 35
        assert examples[0]["labels"][0]["data"]["value"] in KINDS
        assert lessons[0]["classes"][0]["options"] == KINDS
        assert (await ada.get(path))["pupil"] == {
            "id": str(connection.id),
            "name": "Zoo",
            "taught": 35,
            "problem": None,
        }
        async with session() as db:
            said = select(func.count(Assignment.id)).where(
                Assignment.project_id == project.id, Assignment.origin.startswith("Zoo")
            )
            assert await db.scalar(said) == 25

        is_down = True
        await answer(lena, project, 3)
        await world.run_jobs()
        pupil = (await ada.get(path))["pupil"]
        assert (pupil["taught"], "out of memory" in pupil["problem"]) == (35, True)
        is_down = False
        await answer(lena, project, 3)
        await world.run_jobs()
        pupil = (await ada.get(path))["pupil"]
        assert (pupil["taught"], pupil["problem"]) == (41, None)

    # Models of other organizations cannot be chosen.
    async with World(world._app) as other:
        eve = await other.person()
        theirs = await other.project(eve, schema=ANIMALS)
        body = {"pupil_id": str(connection.id)}
        await eve.call("PATCH", f"/projects/{theirs.id}/learned", 404, json=body)


async def test_why_nothing_was_learned(world: World):
    """Given 60 answers that are all the same, the page says what is missing."""
    ada, lena = await world.person(), await world.person("annotator")
    project = await zoo(world, lena, count=70)
    await answer(lena, project, 60, lambda _: "cat")
    await world.run_jobs()
    found = await ada.get(f"/projects/{project.id}/learned")
    assert (found["learned_from"], found["questions"]) == (60, [])
    assert "two different ones" in found["problem"]
