"""Making a model from the labels of a project, on a pretended model server."""

import asyncio
from datetime import UTC, datetime

import pytest
from sqlalchemy import select, update

from openannotate_server import training
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    Assignment,
    Job,
    ModelConnection,
    Task,
    new_id,
)
from tests.servers import serve
from tests.test_parts import film
from tests.world import CARS, World, box, connected, uid

SCORE = {"found": 0.8, "right": 0.9, "min_confidence": 0.4, "ap50": 0.7, "ap": 0.5, "classes": []}


@pytest.fixture(autouse=True)
def impatient(monkeypatch):
    monkeypatch.setattr(training, "_ASK_EVERY", 0)


class Trainer:
    """A model server that trains in three answers. Its models find what `says` returns."""

    def __init__(self, says):
        self.says, self.requests, self.gone, self.asked = says, [], [], []
        self.states = ["fetching", "training", "done"]
        self.problem = None

    async def answer(self, call):
        method, *path = call.method, *call.path.strip("/").split("/")
        if path == ["capabilities"]:
            able = {"task": "detect", "modalities": ["image"], "kinds": ["bbox"]}
            models = [able | {"model": "general"}]
            models += [
                able | {"model": r["name"], "id": r["id"], "classes": r["classes"]}
                for r in self.requests
                if r["id"] not in self.gone
            ]
            return 200, {"capabilities": models, "trains": True}
        if path == ["train"]:
            self.requests.append(call.json)
            self.left = list(self.states)
            return 200, {"id": call.json["id"], "state": "fetching"}
        if path[0] == "train" and path[-1] == "stop":
            self.left = ["done"]
        if path[0] == "train":
            state = self.left.pop(0) if len(self.left) > 1 else self.left[0]
            now = {"id": path[1], "state": state, "progress": 0.5, "problem": self.problem}
            return 200, now | ({"score": SCORE} if state == "done" else {})
        if path == ["predict"]:
            self.asked.append(call.json)
            return 200, {"labels": self.says(call.json)}
        if path[-1] == "file":
            return 200, b"PK zip"
        if path[-1] == "find":
            found = {"class": "Car", "confidence": 0.9, "box": [1, 2, 3, 4]}
            return 200, {"width": len(call.body), "height": 1, "objects": [found]}
        if method == "DELETE":
            self.gone.append(path[-1])
            return 204, None
        raise AssertionError(call.path)


def sees_cars(request):
    """Finds the car that everybody marks, and one that is not there."""
    right = {"class_id": "car", "kind": "bbox", "confidence": 0.9}
    right |= {"data": {"x": 10, "y": 10, "w": 50, "h": 40}}
    wrong = right | {"confidence": 0.5, "data": {"x": 300, "y": 300, "w": 50, "h": 40}}
    return [right, wrong]


async def finish(project, count, *labels, skip=0):
    """Make labels final on some tasks, as if somebody had made them."""
    async with session() as db:
        query = select(Task).where(Task.project_id == project.id).order_by(Task.id)
        for task in (await db.scalars(query.offset(skip).limit(count))).all():
            work = {"task_id": task.id, "project_id": project.id}
            done = Assignment(id=new_id(), **work, stage="annotate", state="submitted")
            db.add(done)
            await db.flush()
            db.add_all(
                Annotation(assignment_id=done.id, **work, **{**box(), **label, "id": new_id()})
                for label in labels
            )
            task.state, task.final_assignment_id = "done", done.id
            task.completed_at, task.open_slots = datetime.now(UTC), 0
            task.annotation_count = len(labels)
        await db.commit()


async def connect(owner, world, url):
    body = {"name": "Models", "kind": "http", "url": url, "api_key": "k-1"}
    model = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
    assert (await owner.post(f"/models/{model['id']}/check"))["ok"]
    return model


async def train(world, owner, project, expect="succeeded", **options):
    job = await owner.post(f"/projects/{project.id}/training", options, expect=202)
    await world.run_jobs()
    job = await owner.get(f"/jobs/{job['id']}")
    assert job["state"] == expect, job["error"]
    return job


async def test_labels_become_a_connected_model(world: World):
    """Given finished pictures, one request makes a model that can label the rest."""
    manager = await world.person("manager")
    owner = await world.person()
    project = await world.project(manager, images=60)
    await finish(project, 40, box(), box(class_id="person"), {"attributes": {"crowd": True}})
    await finish(project, 1, box(), box(class_id="person"), skip=40)
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        path = f"/projects/{project.id}/training"
        before = await manager.get(path)
        assert before["possible"] and before["servers"][0]["name"] == "Models"
        assert before["lesson"]["pictures"] + before["lesson"]["checking"] == 41
        assert [c["note"] for c in before["lesson"]["classes"]] == [None, "Few to learn from"]

        await train(world, manager, project)

        [request] = trainer.requests
        examples = request["examples"]
        assert sum(e["checking"] for e in examples) == before["lesson"]["checking"] >= 5
        crowded = next(e for e in examples if e["crowds"])
        assert [x["class_id"] for x in crowded["labels"]] == ["car", "person"]
        assert crowded["item"]["url"].startswith("http") and crowded["item"]["width"] == 640

        now = await manager.get(path)
        [model] = now["models"]
        assert (model["name"], now["now"], now["failed"]) == ("Street signs 1", None, None)
        # It finds every car and no person; half of what it says is wrong.
        score = model["score"]
        assert (score["found"], score["right"], score["min_confidence"]) == (0.5, 0.5, 0.4)
        assert {c["name"]: c["found"] for c in score["classes"]} == {"Car": 1, "Person": 0}
        assert now["worst"] and now["best"]
        assert all(a["model"] == request["id"] for a in trainer.asked)

        # From here on it is like any other model.
        body = {"model_connection_id": model["connection_id"], "prioritize": True}
        await manager.post(f"/projects/{project.id}/suggestions", body, expect=202)
        await world.run_jobs()
        assert (await manager.get(path))["labeling"]["result"]["labeled"] == 19
        events = await owner.get(f"/orgs/{world.org.id}/audit")
        started = next(e for e in events["items"] if e["action"] == "training.started")
        assert started["detail"]["objects"] == 122 and started["detail"]["schema_version"] == 1


async def test_the_next_model_is_compared_on_the_same_pictures(world: World):
    """Given more labels, nothing for checking was ever learned, and both scores are about all."""
    owner = await world.person()
    project = await world.project(owner, images=80)
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        await finish(project, 40, box())
        await train(world, owner, project)
        await finish(project, 40, box(), skip=40)
        trainer.says = lambda _: []
        await train(world, owner, project)

        def ids(request, checking):
            return {e["item"]["id"] for e in request["examples"] if e["checking"] is checking}

        first, second = trainer.requests
        assert not ids(first, False) & ids(second, True)
        new, old = (await owner.get(f"/projects/{project.id}/training"))["models"]
        assert (new["name"], old["name"]) == ("Street signs 2", "Street signs 1")
        assert new["comparable"] and old["comparable"]
        assert new["score"]["pictures"] == old["score"]["pictures"] == len(ids(second, True))
        # The old one had answered some before, and says nothing about the others.
        assert new["score"]["found"] == 0 < old["score"]["found"] < 1
        # The number that only the model server can measure stays with the pictures it was made on.
        assert (new["score"]["ap"], old["score"]["ap"]) == (0.5, None)


async def test_a_model_is_checked_on_what_was_kept_aside_for_it(world: World):
    """Given people who finish and correct pictures while a model learns, it is checked on those
    that the model server checked it on too, with the labels of then."""
    owner = await world.person()
    project = await world.project(owner, images=80)
    await finish(project, 40, box())
    trainer = Trainer(sees_cars)

    async def answer(call):
        if call.path.startswith("/train/") and trainer.left == trainer.states:
            await finish(project, 80)
        return await trainer.answer(call)

    async with serve(answer) as url:
        await connect(owner, world, url)
        await train(world, owner, project)
    [request] = trainer.requests
    kept = sum(e["checking"] for e in request["examples"])
    [model] = (await owner.get(f"/projects/{project.id}/training"))["models"]
    score = model["score"]
    assert (score["pictures"], score["objects"], score["found"]) == (kept, kept, 1)


async def test_a_split_of_an_export_says_what_is_for_checking(world: World):
    """Given an export with a test split, exactly those pictures are for checking."""
    owner = await world.person()
    project = await world.project(owner, images=60)
    await finish(project, 60, box())
    splits = [{"name": "train", "share": 0.5}, {"name": "test", "share": 0.5}]
    body = {"name": "v1", "format": "coco", "options": {"splits": splits, "seed": 3}}
    await owner.post(f"/projects/{project.id}/exports", body, expect=202)
    await world.run_jobs()
    lesson = (await owner.get(f"/projects/{project.id}/training"))["lesson"]
    assert lesson["from_export"]
    assert 20 <= lesson["checking"] <= 40


async def test_videos_are_learned_or_checked_as_a_whole(world: World):
    """Given frames of videos, the score is said to be flattering, and one click makes it fair."""
    owner = await world.person()
    project = await world.project(owner, images=60)
    await film(project, [f"v{i % 6}" for i in range(60)], alike=0.99)
    await finish(project, 60, box())
    path = f"/projects/{project.id}/training"
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        before = (await owner.get(path))["lesson"]
        assert before["keep_together"] is None and before["alike"]["is_much"]
        assert [c["by"] for c in before["choices"]] == ["folder", "metadata:video"]
        assert before["remedy"] == {"by": "folder", "checked": 10, "alike": 0}
        wanted = (await owner.get(f"{path}?keep_together=folder"))["lesson"]
        assert (wanted["keep_together"], wanted["checking"]) == ("folder", 10)

        await train(world, owner, project)
        await train(world, owner, project, keep_together="folder")
        await train(world, owner, project)

        def videos(request, checking):
            found = (e["item"]["url"] for e in request["examples"] if e["checking"] is checking)
            return {int(url[-9:-4]) % 6 for url in found}  # the number of the picture

        alone, together, again = trainer.requests
        assert videos(alone, True) & videos(alone, False)
        assert len(videos(together, True)) == 1 and len(videos(together, False)) == 5
        assert videos(again, True) == videos(together, True), "as the last time"
        newest, second, first = (await owner.get(path))["models"]
        assert first["score"]["alike"]["is_much"] and not newest["score"]["alike"]["is_much"]
        assert [m["comparable"] for m in (newest, second, first)] == [True, True, False]

        apart = await owner.get(f"{path}?keep_together=nothing")
        assert apart["lesson"]["checking"] == before["checking"]
        await film(project, ["only"] * 60)
        body = {"keep_together": "metadata:video"}
        assert (await owner.post(path, body, expect=422))["code"] == "nothing_to_check"


async def test_what_nobody_checked_is_not_wrong(world: World):
    """Given questions about which classes were looked for, the others are unsure."""
    owner = await world.person()
    options = [{"id": "car", "name": "Car"}, {"id": "person", "name": "Person"}]
    asked = [
        {"id": i, "title": i, "type": "multiselect", "options": options}
        for i in ("absent", "not_exhaustive")
    ]
    project = await world.project(owner, images=40, schema=CARS | {"questions": asked})

    def says(question, *classes):
        return {"class_id": question, "kind": "answer", "data": {"value": list(classes)}}

    person = {"class_id": "person"}
    await finish(project, 20, box(), person)
    await finish(project, 10, box(), says("absent", "person"), skip=20)
    await finish(project, 10, box(), says("not_exhaustive", "car"), skip=30)
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        await train(world, owner, project)
    unsure = [tuple(e["unsure"]) for e in trainer.requests[0]["examples"]]
    assert unsure.count(()) == 30
    assert unsure.count(("car", "person")) == 10


async def test_problems_are_said_before_and_after(world: World):
    """Given no server, too few labels, or a server that gives up, the reason is there to read."""
    owner = await world.person()
    project = await world.project(owner, images=40)
    path = f"/projects/{project.id}/training"
    assert (await owner.post(path, {}, expect=422))["code"] == "no_server"
    texts = await world.project(contents=({"text": "Hi"},))
    never = await owner.post(f"/projects/{texts.id}/training", {}, expect=422)
    assert never["code"] == "nothing_to_learn", "a server would not help"
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        assert (await owner.post(path, {}, expect=422))["code"] == "nothing_to_learn"
        await finish(project, 30, box())
        trainer.states, trainer.problem = ["failed"], "The model server has too little memory."
        await train(world, owner, project, expect="failed")
        now = await owner.get(path)
        assert now["failed"]["problem"] == "The model server has too little memory."
        assert now["models"] == []


async def test_a_training_can_be_stopped_or_given_up(world: World, monkeypatch):
    """Given a long training, stopping it keeps the model, and canceling the job removes it."""
    owner = await world.person()
    project = await world.project(owner, images=30)
    await finish(project, 30, box())
    path = f"/projects/{project.id}/training"
    monkeypatch.setattr(training, "_ASK_EVERY", 0.02)
    trainer = Trainer(sees_cars)
    trainer.states = ["training"]
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)

        async def begin():
            job = await owner.post(path, {}, expect=202)
            working = asyncio.create_task(world.run_jobs())
            while (await owner.get(path))["now"]["training"] is None:
                await asyncio.sleep(0.02)
            return job, working

        _, working = await begin()
        assert (await owner.post(path, {}, expect=409))["code"] == "already_running"
        await owner.post(f"{path}/stop", expect=204)
        await working
        assert len((await owner.get(path))["models"]) == 1
        await owner.post(f"{path}/stop", expect=409)

        job, working = await begin()
        await owner.post(f"/jobs/{job['id']}/cancel")
        await working
        now = await owner.get(path)
        assert (len(now["models"]), now["now"], now["failed"]) == (1, None, None)
        assert trainer.gone == [trainer.requests[1]["id"]]


async def test_a_model_is_used_from_elsewhere(world: World):
    """Given a trained model, members ask it about their own pictures and take it with them.

    The list of models says that it was trained here, as disconnecting it deletes it for good.
    """
    owner, lena = await world.person(), await world.person("annotator")
    project = await world.project(owner, images=30)
    await finish(project, 30, box())
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        general = await connect(owner, world, url)
        await train(world, owner, project)
        [model] = (await owner.get(f"/projects/{project.id}/training"))["models"]
        address = f"/models/{model['connection_id']}/find"
        found = await lena.call("POST", address, content=b"12345")
        assert (found["width"], found["objects"][0]["class"]) == (5, "Car")
        problem = await lena.call("POST", f"/models/{general['id']}/find", 422, content=b"1")
        assert problem["code"] == "not_trained_here"

        file = f"/projects/{project.id}/training/{model['id']}/file"
        answer = await owner.client.get(f"/api/v1{file}")
        assert answer.content == b"PK zip"
        assert 'filename="Street-signs-1.zip"' in answer.headers["content-disposition"]

        listed = connected(await owner.get(f"/orgs/{world.org.id}/models"))
        assert {m["id"]: m["trained_here"] for m in listed} == {
            general["id"]: False,
            model["connection_id"]: True,
        }
        await owner.delete(f"/models/{model['connection_id']}")
        await world.run_jobs()
        assert trainer.gone == [model["id"]]
        assert (await owner.get(f"/projects/{project.id}/training"))["models"] == []


async def test_a_model_belongs_to_its_server_when_that_is_connected_again(world: World):
    """Given a server that was disconnected, a model that it trained is still known as trained here,
    without a server. Connected again at another address, the server has it again: the model answers
    there, and is deleted from there."""
    owner = await world.person()
    project = await world.project(owner, images=30)
    await finish(project, 30, box())
    trainer = Trainer(sees_cars)
    models = f"/orgs/{world.org.id}/models"

    async def mine():
        [found] = [m for m in await owner.get(models) if m["trained_here"]]
        return found

    async with serve(trainer.answer) as url:
        server = await connect(owner, world, url)
        await train(world, owner, project)
        assert (await mine())["server_id"] == server["id"]
        await owner.delete(f"/models/{server['id']}")
        assert (await mine())["server_id"] is None
    async with serve(trainer.answer) as url:
        server = await connect(owner, world, url)
        model = await mine()
        assert (model["server_id"], model["url"]) == (server["id"], server["url"])
        assert (await owner.post(f"/models/{model['id']}/check"))["ok"]
        await owner.delete(f"/models/{model['id']}")
        await world.run_jobs()
        assert len(trainer.gone) == 1


async def test_a_trained_model_keeps_what_it_is_at_another_address(world: World):
    """Given a trained model whose address somebody corrects, it is still that model, and not the
    general one of the server."""
    owner = await world.person()
    project = await world.project(owner, images=30)
    await finish(project, 30, box())
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        await train(world, owner, project)
        [model] = [m for m in await owner.get(f"/orgs/{world.org.id}/models") if m["trained_here"]]
        body = {"name": model["name"], "kind": "http", "url": f"{url}/", "api_key": "k-1"}
        await owner.put(f"/models/{model['id']}", body)
        [can] = (await owner.post(f"/models/{model['id']}/check"))["capabilities"]
        assert can["id"] == trainer.requests[0]["id"]


async def test_a_trained_model_is_only_offered_where_its_classes_are(world: World):
    """Given a model for cars, a project about dogs does not get it."""
    owner = await world.person()
    project = await world.project(owner, images=30)
    dogs = {"classes": [{"id": "d", "name": "Dog", "color": "#000000", "kinds": ["bbox"]}]}
    other = await world.project(owner, images=1, schema=dogs)
    await finish(project, 30, box())
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        await train(world, owner, project)
        models = connected((await owner.get(f"/projects/{other.id}/models"))["models"])
        does = {m["name"]: m["does"] for m in models}
        assert does == {"Models": ["Dog"], "Street signs 1": []}
        why = "It knows only Car, and none of its classes is in this project"
        [trained] = [m for m in models if m["name"] == "Street signs 1"]
        assert trained["problem"] == why
        body = {"model_connection_id": trained["id"]}
        problem = await owner.post(f"/projects/{other.id}/suggestions", body, expect=422)
        assert problem["message"].endswith(why)
        mine = {
            m["name"]: m["does"]
            for m in (await owner.get(f"/projects/{project.id}/models"))["models"]
        }
        assert mine["Street signs 1"] == ["Car"], "nobody had marked a person"


async def test_an_interrupted_training_goes_on(world: World):
    """Given a job that ended while the server trained, the next worker does not train again."""
    owner = await world.person()
    project = await world.project(owner, images=30)
    await finish(project, 30, box())
    trainer = Trainer(sees_cars)
    async with serve(trainer.answer) as url:
        await connect(owner, world, url)
        job = await train(world, owner, project)
        async with session() as db:
            again = update(Job).where(Job.id == uid(job["id"]))
            await db.execute(again.values(state="queued", locked_until=None, attempts=0))
            await db.commit()
        await world.run_jobs()
        assert (await owner.get(f"/jobs/{job['id']}"))["state"] == "succeeded"
        assert len(trainer.requests) == 1
        async with session() as db:
            assert (
                len(
                    (await db.scalars(select(ModelConnection).filter_by(org_id=world.org.id))).all()
                )
                == 2
            )
