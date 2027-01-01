"""Models: connecting them, letting them suggest labels, and asking them from the editor."""

import asyncio
import base64
import io
import json
import uuid
from datetime import UTC, datetime
from types import SimpleNamespace

import numpy as np
import pytest
from PIL import Image
from sqlalchemy import func, select, update

from openannotate_server import assist, geometry, net, suggestions
from openannotate_server.checks import SchemaChecker
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.labels import Kind, LabelSchema
from openannotate_server.models import (
    Assignment,
    Job,
    ModelConnection,
    OntologyVersion,
    Task,
)
from openannotate_server.protocol import ClassHint, PredictedLabel
from tests.servers import serve
from tests.world import CARS, World, box, connected, uid

DETECTOR = {
    "protocol": 1,
    "capabilities": [
        {"task": "detect", "modalities": ["image"], "kinds": ["bbox"], "model": "fake-1"},
        {
            "task": "segment",
            "modalities": ["image"],
            "kinds": ["mask"],
            "interactive": True,
            "model": "fake-1",
        },
    ],
}


@pytest.fixture(autouse=True)
def impatient(monkeypatch):
    monkeypatch.setattr(suggestions, "RETRY_SECONDS", [0.01, 0.01])


def car(confidence=0.9, x=1.0, **more):
    data = {"x": x, "y": 2, "w": 30, "h": 40}
    return {"class_id": "car", "kind": "bbox", "data": data, "confidence": confidence} | more


def detector(predict):
    """A model server that finds what predict returns for a request."""

    async def answer(call):
        if call.path == "/capabilities":
            return 200, DETECTOR
        found = await predict(call.json)
        return found if isinstance(found, tuple) else (200, {"labels": found})

    return serve(answer)


async def _connect(owner, world, url, **more):
    body = {"name": "Fake", "kind": "http", "url": url} | more
    return await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)


async def _suggest(owner, world, project, model, expect_state="succeeded", **more):
    body = {"model_connection_id": model["id"]} | more
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    job = await owner.get(f"/jobs/{job['id']}")
    assert job["state"] == expect_state, job["error"]
    return job


async def _tasks(project):
    async with session() as db:
        return list(
            await db.scalars(select(Task).where(Task.project_id == project.id).order_by(Task.id))
        )


async def _suggested(owner, task):
    return [s for s in await owner.get(f"/tasks/{task.id}/labels") if s["stage"] == "suggest"]


# --- Suggesting in bulk ------------------------------------------------------------------


async def test_people_start_from_suggestions(world: World):
    """Given a model that finds cars, open tasks get its labels, with their origin."""
    owner, asked = await world.person(), []
    project = await world.project(owner, images=2)

    async def predict(request):
        asked.append(request)
        bad = car() | {"class_id": "boat"}
        return [car(0.9, attributes={"occluded": True, "color": "red"}), car(0.2, x=9), bad]

    async with detector(predict) as url:
        model = await _connect(owner, world, url, api_key="k-123")
        job = await _suggest(owner, world, project, model, class_prompts={"car": "a parked car"})
    assert {k: job["result"][k] for k in ("labeled", "labels", "failed", "taken")} == {
        "labeled": 2,
        "labels": 2,
        "failed": 0,
        "taken": 0,
    }
    [first] = {r["task"] for r in asked}
    assert first == "detect" and len(asked) == 2
    hints = {c["id"]: c for c in asked[0]["classes"]}
    assert hints["car"]["name"] == "a parked car" and hints["person"]["name"] == "Person"
    assert asked[0]["item"]["width"] == 640

    space = await owner.post(f"/projects/{project.id}/next", {})
    [label] = space["annotations"]
    assert label["source"] == "model" and label["confidence"] == 0.9
    assert label["attributes"] == {"occluded": True}, "unknown attributes are dropped"
    [made] = await _suggested(owner, (await _tasks(project))[0])
    assert made["origin"].startswith("Fake · 20") and made["user"] is None
    assert made["origin"] == job["result"]["origin"]


async def test_a_new_run_replaces_only_the_same_model(world: World):
    """Given labels of two models and of a person, running one again changes only its own."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    project = await world.project(ann, images=3)
    x = 1.0

    async def predict(_):
        return [car(x=x)]

    async with detector(predict) as url:
        # Similar names, because suggestions are told apart by the name.
        first = await _connect(owner, world, url, name="Fake")
        second = await _connect(owner, world, url, name="Fake · large")
        await _suggest(owner, world, project, first)
        await _suggest(owner, world, project, second)
        space = await ann.post(f"/projects/{project.id}/next", {})
        mine = box(77)
        body = {"base_version": 0, "upserts": [mine]}
        await ann.put(f"/tasks/{space['task']['id']}/annotations", body)
        x = 2.0
        again = await _suggest(owner, world, project, first)
    assert again["result"]["labeled"] == 2, "the task of Ann is left alone"

    async def xs(task):
        found = await _suggested(owner, task)
        return {s["origin"].rsplit(" · ", 1)[0]: s["annotations"][0]["data"]["x"] for s in found}

    tasks = await _tasks(project)
    assert await xs(tasks[0]) == {"Fake": 1, "Fake · large": 1}
    assert await xs(tasks[1]) == await xs(tasks[2]) == {"Fake": 2, "Fake · large": 1}
    space = await ann.get(f"/tasks/{tasks[0].id}")
    assert mine["id"] in {a["id"] for a in space["annotations"]}


async def test_tasks_taken_in_the_meantime_are_left_alone(world: World):
    """Given somebody takes a task while the model looks at it, its answer is thrown away."""
    owner, ann = await world.person(), await world.person("annotator", "Ann")
    project = await world.project(ann, images=1)

    async def predict(_):
        await ann.post(f"/projects/{project.id}/next", {})
        return [car()]

    async with detector(predict) as url:
        job = await _suggest(owner, world, project, await _connect(owner, world, url))
    assert job["result"]["taken"] == 1 and job["result"]["labeled"] == 0
    assert await _suggested(owner, (await _tasks(project))[0]) == []


async def test_a_run_continues_after_a_restart(world: World):
    """Given a worker that dies in the middle, the next one does only what is left."""
    owner, asked, stuck = await world.person(), [], True
    project = await world.project(images=30)

    async def predict(request):
        asked.append(request["item"]["url"])
        if stuck and len(asked) > 10:
            await asyncio.sleep(60)
        return [car()]

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"], "limit": 25}
        job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
        worker = asyncio.create_task(world.run_jobs())
        saved = select(func.count()).where(Assignment.project_id == project.id)
        async with asyncio.timeout(20):
            while True:
                async with session() as db:
                    if await db.scalar(saved) == 10:
                        break
                await asyncio.sleep(0.02)
        worker.cancel()
        await asyncio.gather(worker, return_exceptions=True)
        finished, stuck = set(asked[:10]), False
        asked.clear()
        async with session() as db:  # the lease of the dead worker runs out
            late = (
                update(Job).where(Job.id == uid(job["id"])).values(locked_until=datetime.now(UTC))
            )
            await db.execute(late)
            await db.commit()
        await world.run_jobs()
    done = await owner.get(f"/jobs/{job['id']}")
    assert done["state"] == "succeeded" and done["result"]["labeled"] == 25
    assert done["result"]["labels"] == 25
    assert len(asked) == 15 and not finished & set(asked), "finished tasks are not repeated"
    async with session() as db:
        assert await db.scalar(saved) == 25


async def test_single_failures_are_counted_and_shown(world: World):
    """Given a model that fails at one item and answers nonsense to another, the rest is done."""
    owner = await world.person()
    project = await world.project(images=5)
    answers = {
        "00001": (400, {"detail": "cannot open this image"}),
        "00003": (200, {"labels": [{"class_id": "car", "kind": "bbox", "data": {"x": "left"}}]}),
    }

    async def predict(request):
        name = request["item"]["url"].rsplit("/")[-1].removesuffix(".jpg")
        return answers.get(name, [car()])

    async with detector(predict) as url:
        job = await _suggest(owner, world, project, await _connect(owner, world, url))
    result = job["result"]
    assert result["labeled"] == 3 and result["failed"] == 2
    messages = " ".join(e["message"] for e in result["errors"])
    assert "cannot open this image" in messages and "fits the label schema" in messages


@pytest.mark.parametrize("nonsense", [{"labels": "many"}, {"labels": [{"kind": "x"}]}, ["?"]])
async def test_a_model_that_only_answers_nonsense_stops_the_run(world: World, nonsense):
    """Given nothing but nonsense, the run stops early and fails, with an example."""
    owner, asked = await world.person(), []
    project = await world.project(images=60)

    async def predict(request):
        asked.append(request)
        return 200, nonsense

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        job = await _suggest(owner, world, project, model, "failed")
    assert job["error"].startswith("Stopped after 20 tasks in a row failed")
    assert "protocol" in job["error"] and len(asked) < 40
    assert await _suggested(owner, (await _tasks(project))[0]) == []


async def test_a_model_that_goes_down_stops_the_run(world: World):
    """Given a model that stops answering, the run says so and keeps what it had."""
    owner, asked = await world.person(), []
    project = await world.project(images=30)

    async def predict(request):
        asked.append(request)
        return [car()] if len(asked) <= 5 else (503, {"detail": "out of memory"})

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        job = await _suggest(owner, world, project, model, "failed")
    assert job["error"].startswith("Fake stopped answering") and "out of memory" in job["error"]
    async with session() as db:
        saved = select(func.count()).where(Assignment.project_id == project.id)
        assert await db.scalar(saved) == 5
    problem = await owner.post(
        f"/orgs/{world.org.id}/models",
        {"name": "Fake", "kind": "http", "url": url},
        expect=409,
    )
    assert "already called Fake" in problem["message"]


async def test_a_short_outage_is_waited_out(world: World):
    """Given a model that is overloaded once, the run asks again and nothing fails."""
    owner, asked = await world.person(), []
    project = await world.project(images=4)

    async def predict(request):
        asked.append(request)
        return (429, None) if len(asked) == 2 else [car()]

    async with detector(predict) as url:
        job = await _suggest(owner, world, project, await _connect(owner, world, url))
    assert job["result"]["labeled"] == 4 and job["result"]["failed"] == 0 and len(asked) == 5


async def test_doubtful_items_come_first(world: World):
    """Given prioritize, people get what the model doubts first, within what managers decided.

    Where it found nothing it may have missed something, so that does not come last.
    """
    owner = await world.person()
    project = await world.project(owner, images=5)
    confidences = {"00000": 0.99, "00001": 0.5, "00002": 0.15, "00003": 0.99, "00004": None}

    async def predict(request):
        assert request["min_confidence"] <= 0.1
        confidence = confidences[request["item"]["url"].rsplit("/")[-1].removesuffix(".jpg")]
        return [] if confidence is None else [car(confidence)]

    async with session() as db:
        urgent = (await _tasks(project))[3]
        await db.execute(update(Task).where(Task.id == urgent.id).values(priority=5))
        await db.commit()
    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        for _ in range(2):  # running again replaces the doubt instead of adding to it
            job = await _suggest(owner, world, project, model, prioritize=True)
    assert job["result"]["labels"] == 3, "labels below min_confidence are only used to rank"
    priorities = [round(t.priority, 2) for t in await _tasks(project)]
    assert priorities == [0.02, 1.0, 0.3, 5.02, 0.5]
    order = []
    for _ in range(5):
        space = await owner.post(f"/projects/{project.id}/next", {})
        order.append(space["item"]["key"][:5])
        await owner.post(f"/tasks/{space['task']['id']}/submit", {"base_version": 0})
    assert order == ["00003", "00001", "00004", "00002", "00000"]


async def test_labels_without_a_score_are_kept_and_come_first(world: World):
    """Given a model that gives no score, no limit takes its labels away, and people see them first.

    The sentence that it was asked for names the model that reads sentences in the history.
    """
    owner = await world.person()
    cars = CARS["classes"][0] | {"words": ["the car in front of the house"]}
    project = await world.project(owner, images=2, schema={"classes": [cars]})
    detects = DETECTOR["capabilities"][0] | {"sentences": "reader-1"}

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"protocol": 1, "capabilities": [detects]}
        is_first = "00000" in call.json["item"]["url"]
        return 200, {"labels": [car(0.7 if is_first else None, model="reader-1")]}

    async with serve(answer) as url:
        model = await _connect(owner, world, url)
        job = await _suggest(owner, world, project, model, prioritize=True, min_confidence=0.9)
        runs = await owner.get(f"/projects/{project.id}/suggestions")
    assert job["result"]["labels"] == 1 and runs[0]["version"] == "fake-1, reader-1"
    assert [round(t.priority, 2) for t in await _tasks(project)] == [0.6, 1]


async def test_all_wordings_of_a_class_are_asked(world: World):
    """Given a class with words for models, each is asked, and a thing found twice is kept once."""
    owner, asked = await world.person(), []
    cars = CARS["classes"][0] | {"words": ["van", "small car"], "description": "Not trams."}
    project = await world.project(owner, images=1, schema={"classes": [cars, CARS["classes"][1]]})

    async def predict(request):
        asked.append([(c["id"], c["name"]) for c in request["classes"]])
        if asked[-1][0][1] == "small car":
            return [car(0.8, x=3), car(0.7, x=200), car(0.9) | {"class_id": "person"}]
        return [car(0.6), car(0.5) | {"class_id": "person"}]

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        await _suggest(owner, world, project, model)
        [task] = await _tasks(project)
        [made] = await _suggested(owner, task)
        found = sorted((a["class_id"], a["confidence"]) for a in made["annotations"])
        assert found == [("car", 0.7), ("car", 0.8), ("person", 0.5)]
        await _suggest(owner, world, project, model, class_prompts={"car": "tram"})
        await _suggest(owner, world, project, model, class_prompts={"car": ["bus", "tram"]})
    names = ["van", "small car", "tram", "bus", "tram"]
    assert asked == [[("car", name), ("person", "Person")] for name in names], "one at a time"
    runs = await owner.get(f"/projects/{project.id}/suggestions")
    assert [r["class_prompts"]["car"] for r in runs] == [
        ["bus", "tram"],
        ["tram"],
        ["van", "small car"],
    ]
    assert {(r["model"], r["version"]) for r in runs} == {("Fake", "fake-1")}


def test_a_sound_under_two_wordings_is_one():
    """Given a call found as "Wood Thrush" and a little longer in Latin, the surer one is kept."""

    def call(confidence, start, end):
        place = {"start_ms": start, "end_ms": end}
        given = {"class_id": "thrush", "kind": "segment", "data": place, "confidence": confidence}
        return PredictedLabel.model_validate(given)

    short, whole, next_ = call(0.6, 1000, 3000), call(0.9, 1000, 4000), call(0.5, 3900, 5000)
    assert assist.surest([short, whole, next_], {"thrush"}) == [whole, next_]


async def test_each_class_has_its_own_limit(world: World):
    """Given limits of the project for a model, runs and the editor keep what reaches them."""
    owner, asked = await world.person(), []
    project = await world.project(owner, images=2)

    async def predict(request):
        asked.append(request["min_confidence"])
        people = [car(c, x=100) | {"class_id": "person"} for c in (0.25, 0.35)]
        return [car(0.15), car(0.25, x=300), *people]

    async def kept(task):
        [made] = await _suggested(owner, task)
        return sorted(a["confidence"] for a in made["annotations"])

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"], "limits": {"car": 0.2}}
        await owner.put(f"/projects/{project.id}/words", body, expect=204)
        _first, second = await _tasks(project)
        await _suggest(owner, world, project, model)
        assert asked.pop() == 0.2, "the lowest of them"
        assert await kept(second) == [0.25, 0.35]
        await _suggest(owner, world, project, model, limits={"car": 0.1, "person": 0.2})
        assert await kept(second) == [0.15, 0.25, 0.25, 0.35]
        await _suggest(owner, world, project, model, min_confidence=0.3)
        assert await kept(second) == [0.35], "a number for all wins over the limits of the project"
        space = await owner.post(f"/projects/{project.id}/next", {})
        question = {"model_connection_id": model["id"], "task": "detect"}
        answer = await owner.post(f"/tasks/{space['task']['id']}/predict", question)
    assert sorted(a["confidence"] for a in answer["annotations"]) == [0.25, 0.35]


async def test_a_run_can_be_cancelled_and_is_not_started_twice(world: World):
    """Given a run in progress, a second one is refused, and cancelling stops the first."""
    owner = await world.person()
    project = await world.project(images=200)

    async def predict(_):
        await asyncio.sleep(0.05)
        return [car()]

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"]}
        path = f"/projects/{project.id}/suggestions"
        job = await owner.post(path, body, expect=202)
        assert (await owner.post(path, body, expect=409))["code"] == "already_running"
        worker = asyncio.create_task(world.run_jobs())
        await asyncio.sleep(0.3)
        await owner.post(f"/jobs/{job['id']}/cancel")
        async with asyncio.timeout(5):
            await worker
        async with session() as db:
            saved = await db.scalar(select(func.count()).where(Assignment.project_id == project.id))
        assert saved < 200
        await owner.post(path, body, expect=202)
    async with session() as db:
        await db.execute(update(Job).where(Job.project_id == project.id).values(state="cancelled"))
        await db.commit()


async def test_an_own_model_answers_questions_without_options(world: World):
    """Given a model that says yes or no, many items and the open one get its answers alike."""
    owner = await world.person()
    schema = {
        "questions": [
            {"id": "spam", "title": "Is it spam?", "type": "boolean"},
            {"id": "polite", "title": "Is it polite?", "type": "boolean", "scope": "message"},
        ]
    }
    project = await world.project(owner, contents=({"text": "Buy now"},) * 2, schema=schema)
    can = {"task": "classify", "modalities": ["text"], "kinds": ["answer"], "model": "mine"}

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"protocol": 1, "capabilities": [can]}
        [asked] = call.json["classes"]
        said = {"class_id": asked["id"], "kind": "answer", "data": {"value": True}}
        return 200, {"labels": [said | {"confidence": 0.9}]}

    async with serve(answer) as url:
        model = await _connect(owner, world, url)
        assert (await _suggest(owner, world, project, model))["result"]["labeled"] == 2
        first = (await _tasks(project))[0]
        [made] = await _suggested(owner, first)
        assert made["annotations"][0]["data"] == {"value": True}
        await owner.post(f"/projects/{project.id}/next", {})
        body = {"model_connection_id": model["id"], "task": "classify"}
        [label] = (await owner.post(f"/tasks/{first.id}/predict", body))["annotations"]
    assert label["class_id"] == "spam" and label["data"] == {"value": True}


def test_that_nothing_applies_is_no_suggestion():
    """Given a model that chooses none of the options, people have nothing to check about it."""
    options = [{"id": "false", "name": "Something is false"}, {"id": "rude", "name": "It is rude"}]
    wrong = {"id": "wrong", "title": "What is wrong?", "type": "multiselect", "options": options}
    checker = SchemaChecker(LabelSchema.model_validate({"questions": [wrong]}))

    def fitting(value: list[str]) -> list[list[str]]:
        label = PredictedLabel(class_id="wrong", kind=Kind.ANSWER, data={"value": value})
        return [x.data["value"] for x in assist.fit(checker, [label], [])]

    assert (fitting(["rude"]), fitting([])) == ([["rude"]], [])


async def test_impossible_runs_are_refused_with_a_reason(world: World, app):
    """Given the wrong kind of project, no tasks, or a foreign model, it says what is wrong."""
    owner = await world.person()

    async def predict(_):
        return []

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"]}
        texts = await world.project(contents=({"text": "Hi"},))
        problem = await owner.post(f"/projects/{texts.id}/suggestions", body, expect=422)
        assert "Fake cannot label anything" in problem["message"]
        assert "detect image with bbox" in problem["message"]
        empty = await world.project(images=0)
        problem = await owner.post(f"/projects/{empty.id}/suggestions", body, expect=422)
        assert problem["code"] == "no_tasks"
        async with World(app) as other:
            foreign = await _connect(await other.person(), other, url)
        body = {"model_connection_id": foreign["id"]}
        await owner.post(f"/projects/{empty.id}/suggestions", body, expect=404)


# --- Connections -------------------------------------------------------------------------


async def test_keys_are_encrypted_and_never_returned(world: World):
    """Given a model with a key, only the model sees it, and moving the model needs it again."""
    owner, member, seen = await world.person(), await world.person("annotator"), []

    async def answer(call):
        seen.append(call.headers.get("authorization"))
        return 200, DETECTOR

    path = f"/orgs/{world.org.id}/models"
    async with serve(answer) as url, serve(answer) as elsewhere:
        model = await _connect(owner, world, url, api_key="sk-secret")
        assert model["has_api_key"] and model["capabilities"] == []
        checked = await owner.post(f"/models/{model['id']}/check")
        assert checked["ok"] and set(seen) == {"Bearer sk-secret"}
        assert "sk-secret" not in json.dumps([model, checked, await member.get(path)])
        async with session() as db:
            stored = await db.get_one(ModelConnection, uid(model["id"]))
            assert b"sk-secret" not in stored.secret and "sk-secret" not in str(stored.config)

        moved = {"name": "Fake", "kind": "http", "url": elsewhere}
        problem = await owner.put(f"/models/{model['id']}", moved, expect=422)
        assert problem["code"] == "key_needed"
        renamed = {"name": "Better", "kind": "http", "url": url}
        renamed = await owner.put(f"/models/{model['id']}", renamed)
        assert renamed["has_api_key"] and len(renamed["capabilities"]) == 2
        moved = await owner.put(f"/models/{model['id']}", moved | {"api_key": ""})
        assert not moved["has_api_key"] and moved["capabilities"] == []
        await owner.post(f"/models/{model['id']}/check")
        assert seen[-1] is None
    await member.post(path, {"name": "x", "kind": "http", "url": url}, expect=403)
    await owner.delete(f"/models/{model['id']}")
    assert connected(await owner.get(path)) == []


async def test_checking_explains_what_is_wrong(world: World):
    """Given common mistakes, the check says what to do about each."""
    owner = await world.person()

    async def error(**more):
        model = await _connect(owner, world, name=uuid.uuid4().hex, **more)
        checked = await owner.post(f"/models/{model['id']}/check")
        assert not checked["ok"]
        return checked["error"]

    async def answer(call):
        if call.path == "/v1/models":
            return 200, {"data": [{"id": "qwen3:8b"}, {"id": "gemma3"}]}
        if call.headers.get("authorization") == "Bearer small":
            return 403, {"error": {"message": "This model is not in your plan"}}
        if call.headers.get("authorization") != "Bearer good":
            return 401, {"error": {"message": "Incorrect API key"}}
        if call.path == "/v1/chat/completions":
            return 404, {"error": {"message": f"model {call.json['model']} not found"}}
        return 200, {"hello": "world"}

    async with serve(answer) as url:
        asked = {"url": url, "kind": "openai", "model": "qwen", "api_key": "good"}
        assert "Incorrect API key" in await error(**asked | {"api_key": "bad"})
        refused = await error(**asked | {"api_key": "small"})
        assert "not in your plan" in refused and "key" not in refused
        wrong_name = await error(**asked)
        assert "model qwen not found" in wrong_name and "qwen3:8b, gemma3" in wrong_name
        assert "choose that kind" in await error(url=url, kind="http", api_key="good")
    assert "host.docker.internal" in await error(url=url, kind="http")
    body = {"name": "x", "kind": "openai", "url": url}
    problem = await owner.post(f"/orgs/{world.org.id}/models", body, expect=422)
    assert "which model" in problem["message"]
    body = {"name": "x", "kind": "http", "url": "http://169.254.169.254/"}
    problem = await owner.post(f"/orgs/{world.org.id}/models", body, expect=422)
    assert problem["code"] == "blocked_address"


# --- OpenAI-compatible endpoints ---------------------------------------------------------


def chat_model(reply, *, sees=True, refuses=()):
    """An endpoint with the OpenAI chat API. reply gets the request and returns what to say."""

    async def answer(call):
        body = call.json
        if any(name in body for name in refuses):
            return 400, {"error": {"message": f"Unsupported parameter: {refuses[0]}"}}
        content = body["messages"][-1]["content"]
        has_picture = isinstance(content, list)
        text = content[-1]["text"] if has_picture else content
        if "How many legs" in text:
            said = {"legs": 4}
        elif "Which color" in text:
            if not sees:
                return 400, {"error": {"message": "this model has no eyes"}}
            said = {"left": "green", "right": "yellow"}
        else:
            said = reply(body)
        said = said if isinstance(said, str) else json.dumps(said)
        return 200, {"choices": [{"message": {"content": said}, "finish_reason": "stop"}]}

    return serve(answer)


async def _connect_chat(owner, world, url, **more):
    more = {"kind": "openai", "model": "qwen", "prompt": "Be strict."} | more
    return await _connect(owner, world, url, **more)


async def test_checking_learns_what_an_endpoint_accepts(world: World):
    """Given endpoints with other limits, the check finds out how to ask, and about pictures."""
    owner = await world.person()

    async def check(**limits):
        async with chat_model(lambda _: "", **limits) as url:
            model = await _connect_chat(owner, world, url, name=uuid.uuid4().hex)
            checked = await owner.post(f"/models/{model['id']}/check")
            assert checked["ok"], checked["error"]
        async with session() as db:
            stored = await db.get_one(ModelConnection, uid(model["id"]))
        sees = any("image" in c["modalities"] for c in checked["capabilities"])
        return sees, stored.config["style"]

    assert await check() == (True, {"temperature": 0, "json": "schema"})
    assert await check(sees=False, refuses=["temperature"]) == (False, {"json": "schema"})
    assert await check(refuses=["response_format"]) == (True, {"temperature": 0})


async def test_a_model_that_only_talks_works_for_conversations(world: World):
    """Given a small model that never writes JSON, it is connected, and labels are not its thing."""
    owner = await world.person()

    async def answer(_):
        said = {"message": {"content": "Dogs are nice."}, "finish_reason": "stop"}
        return 200, {"choices": [said]}

    async with serve(answer) as url:
        model = await _connect_chat(owner, world, url)
        checked = await owner.post(f"/models/{model['id']}/check")
    assert checked["ok"], checked["error"]
    assert [c["task"] for c in checked["capabilities"]] == ["reply"]


NEWS = {
    "classes": [{"id": "city", "name": "City", "color": "#112233", "kinds": ["span"]}],
    "questions": [
        {
            "id": "topic",
            "title": "Topic?",
            "type": "select",
            "options": [{"id": "sport", "name": "Sport"}, {"id": "war", "name": "War"}],
            "explain": True,
        }
    ],
}


@pytest.mark.parametrize(
    ("said", "problem"),
    [
        ('<think>Sport?</think>{"mood":\n "good"}', 'schema. The model wrote: {"mood": "good"}'),
        ("I like tennis.", "The answer is not JSON. The model wrote: I like tennis."),
    ],
)
async def test_an_answer_that_fits_nothing_is_shown(world: World, said, problem):
    """Given an answer of another form, whoever runs the model reads how it began."""
    owner = await world.person()
    project = await world.project(owner, contents=({"text": "Tennis"},), schema=NEWS)
    async with chat_model(lambda _: said) as url:
        model = await _connect_chat(owner, world, url)
        job = await _suggest(owner, world, project, model, expect_state="failed")
    assert problem in job["error"]


async def test_a_language_model_labels_text(world: World):
    """Given a text with emoji, quotes become offsets in code points and answers keep reasons."""
    owner, requests = await world.person(), []
    text = "🎾🎾 Tennis in Paris. Paris won."
    project = await world.project(owner, contents=({"text": text},), schema=NEWS)
    async with session() as db:
        stored = await db.get_one(type(project), project.id)
        shown = "![Right: Paris is marked](/api/v1/projects/1/pictures/a.webp)"
        stored.instructions = f"Cities only when a match took place there.\n\n{shown}"
        await db.commit()

    def reply(body):
        requests.append(body)
        answer = {"reason": "It is about tennis", "value": "sport", "confidence": 0.8}
        cities = [{"class": "city", "text": "Paris", "confidence": 0.7}] * 2
        return {"answers": {"topic": answer}, "labels": cities}

    async with chat_model(reply) as url:
        job = await _suggest(owner, world, project, await _connect_chat(owner, world, url))
    assert job["result"]["labels"] == 3
    [request] = requests
    system, asked = (m["content"] for m in request["messages"])
    assert "Be strict." in system and "a match took place there" in system and text in asked
    assert "(Picture: Right: Paris is marked)" in system and "a.webp" not in system
    form = request["response_format"]["json_schema"]
    assert form["strict"] and request["model"] == "qwen"
    values = form["schema"]["properties"]["answers"]["properties"]["topic"]["properties"]
    assert list(values) == ["reason", "value", "confidence"]
    assert values["value"]["enum"] == ["sport", "war"]

    space = await owner.post(f"/projects/{project.id}/next", {})
    by_kind = {}
    for a in space["annotations"]:
        by_kind.setdefault(a["kind"], []).append(a)
    [topic] = by_kind["answer"]
    assert topic["data"] == {"value": "sport", "note": "It is about tennis"}
    spans = sorted(text[a["data"]["start"] : a["data"]["end"]] for a in by_kind["span"])
    assert spans == ["Paris", "Paris"]
    assert len({a["data"]["start"] for a in by_kind["span"]}) == 2


JUDGE = {
    "questions": [
        {"id": "best", "title": "Order them", "type": "ranking"},
        {
            "id": "true",
            "title": "Is it true?",
            "type": "boolean",
            "scope": "response",
            "explain": True,
        },
        {"id": "polite", "title": "Polite?", "type": "rating", "scope": "message"},
        {"id": "relevant", "title": "Relevant?", "type": "boolean", "scope": "context"},
    ]
}
CHAT = {
    "messages": [
        {"role": "user", "content": "Capital of France?"},
        {"role": "assistant", "content": "Which one?"},
        {"role": "user", "content": "Today's."},
    ],
    "responses": [
        {"id": "gpt-9", "content": "Paris", "model": "gpt-9-turbo"},
        {"id": "llama-7", "content": "Lyon", "model": "llama-7"},
    ],
    "context": [{"title": "Atlas", "text": "Paris is the capital."}],
}


async def test_a_judge_answers_for_each_part_without_knowing_the_models(world: World):
    """Given questions about parts of a chat, each part gets its answer; no model name leaks."""
    owner, requests = await world.person(), []
    project = await world.project(owner, contents=(CHAT,), schema=JUDGE)

    def reply(body):
        requests.append(json.dumps(body).lower())
        reason = "The atlas supports response_1, and Response 2 is a guess"
        yes = {"reason": reason, "value": True, "confidence": 0.9}
        paris = 1 if "<response_1>\nParis" in body["messages"][-1]["content"] else 2
        order = [[f"response_{paris}"], [f"response_{3 - paris}"]]
        return {
            "answers": {
                "best": {"value": order, "confidence": 0.8},
                "true__response_1": yes,
                "true__response_2": yes | {"value": False},
                "polite__message_1": {"value": "4", "confidence": 0.6},
                "relevant__context_0": {"value": True, "confidence": 1},
            }
        }

    async with chat_model(reply) as url:
        await _suggest(owner, world, project, await _connect_chat(owner, world, url))
    assert "gpt" not in requests[0] and "llama" not in requests[0]
    space = await owner.post(f"/projects/{project.id}/next", {})
    found = {(a["class_id"], a["data"].get("target")): a["data"] for a in space["annotations"]}
    assert {k: v["value"] for k, v in found.items()} == {
        ("best", None): [["gpt-9"], ["llama-7"]],
        ("true", "responses/gpt-9"): True,
        ("true", "responses/llama-7"): False,
        ("polite", "messages/1"): 4,
        ("relevant", "context/0"): True,
    }
    one, two = ("AB"[space["response_order"].index(r)] for r in ("gpt-9", "llama-7"))
    note = f"The atlas supports {one}, and {two} is a guess"
    assert found["true", "responses/gpt-9"]["note"] == note, "it uses the letters people see"


async def test_a_vision_model_gets_a_small_picture_and_answers_in_original_pixels(world: World):
    """Given a large image, the model gets a scaled copy, and boxes fit the original."""
    owner, pictures = await world.person(), []
    project = await world.project(owner, images=1)
    [task] = await _tasks(project)
    await world.picture(task.item_id, Image.new("RGB", (4000, 2000), "navy"))

    def reply(body):
        url = body["messages"][-1]["content"][0]["image_url"]["url"]
        kind, data = url.split(";base64,")
        assert kind == "data:image/jpeg"
        pictures.append(Image.open(io.BytesIO(base64.b64decode(data))))
        occluded = {"attributes": {"occluded": True}}
        cars = [
            {"class": "car", "box": [100, 250, 300, 750], "confidence": 0.9} | occluded,
            {"class": "car", "box": [100, 250, 3000, 7500], "confidence": 0.9} | occluded,
        ]
        return {"answers": {"blurry": {"value": "no", "confidence": 1}}, "labels": cars}

    async with chat_model(reply) as url:
        await _suggest(owner, world, project, await _connect_chat(owner, world, url))
    assert pictures[0].size == (1536, 768)
    space = await owner.post(f"/projects/{project.id}/next", {})
    found = {a["class_id"]: a for a in space["annotations"]}
    assert found["car"]["data"] == {"x": 400, "y": 500, "w": 800, "h": 1000, "r": 0}
    assert found["car"]["attributes"] == {"occluded": True}
    assert found["blurry"]["data"]["value"] is False


async def test_public_images_are_sent_as_links(world: World, monkeypatch):
    """Given an image and a model on the internet, the model loads the image itself."""
    owner, links = await world.person(), []
    project = await world.project(owner, images=1)

    async def yes(_):
        return True

    monkeypatch.setattr(net, "is_public", yes)

    def reply(body):
        links.append(body["messages"][-1]["content"][0]["image_url"]["url"])
        return {"answers": {}, "labels": []}

    async with chat_model(reply) as url:
        await _suggest(owner, world, project, await _connect_chat(owner, world, url), "failed")
    assert links == ["https://example.com/00000.jpg"]


async def test_a_model_beside_docker_gets_other_links_than_one_in_a_container(monkeypatch):
    """Given an app in Docker, a model on the machine itself gets links to the public address."""
    monkeypatch.setenv("OA_PUBLIC_URL", "http://localhost:8080")
    monkeypatch.setenv("OA_INTERNAL_URL", "http://app:8080")
    reload()
    try:
        beside = assist.openable("/files/a.jpg", "http://host.docker.internal:8009/")
        inside = assist.openable("/files/a.jpg", "http://models:8090/")
    finally:
        monkeypatch.undo()
        reload()
    assert (beside, inside) == ("http://localhost:8080/files/a.jpg", "http://app:8080/files/a.jpg")


# --- Asking from the editor --------------------------------------------------------------


async def test_the_editor_asks_about_the_open_task(world: World, monkeypatch):
    """Given a click, the model gets it in original pixels with a link it can open, and its mask
    comes back in the shape the class uses."""
    monkeypatch.setenv("OA_INTERNAL_URL", "http://api.internal:8080")
    reload()
    ann, owner = await world.person("annotator", "Ann"), await world.person()
    project = await world.project(ann, images=2)
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        classes = [version.label_schema["classes"][0] | {"kinds": ["polygon"]}]
        version.label_schema = {"classes": classes}
        await db.commit()
    space = await ann.post(f"/projects/{project.id}/next", {})
    task_id, asked = space["task"]["id"], []
    await world.picture(uid(space["item"]["id"]), Image.new("RGB", (6, 4), "navy"))

    async def predict(request):
        asked.append(request)
        bitmap = np.zeros((4, 6), bool)
        bitmap[1:3, 1:3] = True
        mask = geometry.encode(bitmap)
        return [{"class_id": "", "kind": "mask", "data": mask, "confidence": 0.9}]

    try:
        async with detector(predict) as url:
            model = await _connect(owner, world, url)
            prompt = {"points": [[1.5, 2, 1]], "box": [1, 1, 2, 2]}
            body = {"model_connection_id": model["id"], "task": "segment", "prompt": prompt}
            answer = await ann.post(f"/tasks/{task_id}/predict", body)
            other = next(t for t in await _tasks(project) if str(t.id) != task_id)
            await ann.post(f"/tasks/{other.id}/predict", body, expect=404)
            problem = await ann.post(
                f"/tasks/{task_id}/predict", body | {"task": "transcribe"}, expect=422
            )
            assert "Fake cannot transcribe image" in problem["message"]
        problem = await ann.post(f"/tasks/{task_id}/predict", body, expect=502)
        assert problem["message"].startswith("Fake: Nothing answers at this address")
    finally:
        monkeypatch.undo()
        reload()
    [label] = answer["annotations"]
    assert label["source"] == "model" and label["class_id"] == "car" and label["kind"] == "polygon"
    assert sorted(map(tuple, label["data"]["rings"][0])) == [(1, 1), (1, 3), (3, 1), (3, 3)]
    [request] = asked
    assert request["prompt"]["points"] == [[1.5, 2, 1]] and request["prompt"]["box"] == [1, 1, 2, 2]
    link = request["item"]["url"]
    assert link.startswith("http://api.internal:8080/files/")
    loaded = await world.client().get(link.removeprefix("http://api.internal:8080"))
    assert loaded.status_code == 200 and loaded.headers["content-type"] == "image/png"
    # What the model says can be saved as it is.
    body = {"base_version": 0, "upserts": answer["annotations"]}
    await ann.put(f"/tasks/{task_id}/annotations", body)


def _heard(*voices: int | None) -> list[PredictedLabel]:
    """Return what a model heard, a second from each voice, without a class."""
    return [
        PredictedLabel(
            class_id="",
            kind="segment",
            data={"start_ms": 1000 * n, "end_ms": 1000 * n + 900, "text": "Yes", "voice": voice},
        )
        for n, voice in enumerate(voices)
    ]


def _people(*ids: str, **more: object) -> SchemaChecker:
    color = {"color": "#0072B2"}
    speakers = [{"id": id_, "name": id_, "kinds": ["segment"], **color, **more} for id_ in ids]
    above = [{"id": "people", "name": "People", "kinds": [], "interchangeable": True, **color}]
    classes = [*(above if more else []), *speakers]
    return SchemaChecker(LabelSchema.model_validate({"classes": classes}))


@pytest.mark.parametrize(
    ("checker", "expected"),
    [
        (_people("agent", "customer"), ["", "", ""]),  # a person has to say who is who
        (_people("one", "two", parent="people"), ["one", "two", ""]),  # only told apart
        (_people("speech", "music"), ["speech"] * 3),
        (_people("anna"), ["anna"] * 3),
    ],
    ids=["names", "numbers", "speech or not", "one class"],
)
def test_nobody_speaks_where_that_is_not_known(checker: SchemaChecker, expected: list[str]):
    """Given two voices and one without a number, each gets a class only when that is certain."""
    hints = [ClassHint(id=c.id, name=c.name, kinds=["segment"]) for c in checker.schema.markable]
    found = assist.fit(checker, _heard(1, 2, None), hints)
    assert [label.class_id for label in found] == expected


def test_who_speaks_has_to_be_said_before_submitting():
    """Given words of somebody unknown, they can be saved, and a task cannot be submitted."""
    checker = _people("agent", "customer")
    [label] = assist.fit(checker, _heard(1), [])
    asked = SimpleNamespace(**label.model_dump() | {"id": uuid.uuid4()})
    assert [p.message for p in checker.missing([asked], None)] == ["Say who speaks here"]
    with pytest.raises(ValueError, match="no class ''"):
        SchemaChecker(LabelSchema.model_validate(CARS)).check(asked)


async def test_the_editor_asks_for_everything_like_a_label(world: World):
    """Given an example, the model gets it and its answers have the one kind that was asked for."""
    ann, owner = await world.person("annotator", "Ann"), await world.person()
    project = await world.project(ann, images=1)
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        first = version.label_schema["classes"][0]
        version.label_schema = {"classes": [first | {"kinds": ["polygon", "bbox"]}]}
        await db.commit()
    space = await ann.post(f"/projects/{project.id}/next", {})
    asked = []

    async def predict(request):
        asked.append(request)
        return [car(0.5), car(0.3, x=50)]

    async with detector(predict) as url:
        model = await _connect(owner, world, url)
        examples = [{"x": 1, "y": 2, "w": 30, "h": 40, "r": 15}]
        body = {"model_connection_id": model["id"], "task": "detect", "class_ids": ["car"]}
        body |= {"kind": "bbox", "min_confidence": 0.25, "prompt": {"examples": examples}}
        answer = await ann.post(f"/tasks/{space['task']['id']}/predict", body)
    assert [a["confidence"] for a in answer["annotations"]] == [0.5, 0.3]
    [request] = asked
    assert request["prompt"]["examples"] == examples and request["min_confidence"] == 0.25
    assert [c["kinds"] for c in request["classes"]] == [["bbox"]]


async def test_asking_a_language_model_in_words(world: World):
    """Given a question in words about a text, the answer comes back as text."""
    owner, asked = await world.person(), []
    project = await world.project(owner, contents=({"text": "Il pleut."},), schema=NEWS)
    space = await owner.post(f"/projects/{project.id}/next", {})

    def reply(body):
        asked.append(body)
        return "It is raining."

    async with chat_model(reply) as url:
        model = await _connect_chat(owner, world, url)
        body = {"model_connection_id": model["id"], "task": "chat"}
        path = f"/tasks/{space['task']['id']}/predict"
        problem = await owner.post(path, body, expect=422)
        assert "write what you want to ask" in problem["message"]
        answer = await owner.post(path, body | {"prompt": {"text": "Translate this"}})
    assert answer["text"] == "It is raining." and answer["annotations"] == []
    said = asked[0]["messages"][-1]["content"]
    assert "Il pleut." in said and said.endswith("Translate this")
    assert "response_format" not in asked[0]


# One grey dot.
PIXEL = (
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAAAAAA6fptVAAAACklEQVR4nGNo"
    "AAAAggCBd81ytgAAAABJRU5ErkJggg=="
)


def _with(kind):
    """A question to which two responses are given, one of which shows something."""
    part = {"type": f"{kind}_url", f"{kind}_url": {"url": PIXEL}}
    return {
        "messages": [{"role": "user", "content": "Draw a dot"}],
        "responses": [
            {"id": "a", "content": [{"type": "text", "text": "Here"}, part]},
            {"id": "b", "content": "I cannot"},
        ],
    }


async def test_pictures_in_chats_are_seen_or_left_out(world: World):
    """Given chats with a picture, a video and words, each model gets only what it can take.

    What is left out is counted, said before a run, and stays with people.
    """
    owner, asked = await world.person(), []
    words = _with("image") | {
        "responses": [{"id": "a", "content": "."}, {"id": "b", "content": "-"}]
    }
    schema = {"questions": [{"id": "better", "title": "Which is better?", "type": "preference"}]}
    contents = (_with("image"), _with("video"), words)
    project = await world.project(owner, contents=contents, schema=schema)
    there = await owner.get(f"/projects/{project.id}/models/items")
    assert (there["open"], there["open_media"]) == (3, {"pictures": 1, "others": 1})

    def reply(body):
        asked.append(body["messages"][-1]["content"])
        return {"answers": {"better": {"value": -1, "confidence": 0.8}}}

    async with chat_model(reply, sees=False) as url:
        blind = await _connect_chat(owner, world, url, name="Blind")
        await owner.post(f"/models/{blind['id']}/check")
        result = (await _suggest(owner, world, project, blind))["result"]
        assert (result["labeled"], result["failed"]) == (1, 0)
        assert result["left_out"] == {"pictures": 1, "videos": 1}
        assert result["orders"] == {"better": [1, 0]}, "it always takes the first"
        assert len(asked) == 2 and all(isinstance(content, str) for content in asked)
        [here] = (await owner.get(f"/projects/{project.id}/models"))["models"][-1:]
        assert here["name"] == "Blind" and not here["sees_pictures"]
        assert here["requests_per_item"] == 2
    asked.clear()
    async with chat_model(reply) as url:
        seeing = await _connect_chat(owner, world, url, name="Seeing")
        await owner.post(f"/models/{seeing['id']}/check")
        result = (await _suggest(owner, world, project, seeing))["result"]
    assert result["labeled"] == 2 and result["left_out"] == {"videos": 1}
    parts = [[p["type"] for p in content] for content in asked if isinstance(content, list)]
    assert parts == [["text", "image_url", "text"]] * 2, "in its place, in both orders"
    assert not any("image_url" in str(c) for c in asked if isinstance(c, str))
