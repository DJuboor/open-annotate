"""Runs of a connected model over what takes long: videos that it follows, recordings, documents."""

import asyncio
from typing import Any

import pytest
from sqlalchemy import select, update

from openannotate_server import net
from openannotate_server.assist import plan_run
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import Annotation, Item, ModelConnection, Project
from tests.servers import serve
from tests.world import Person, World

SHAPES = ["mask", "polygon", "bbox"]
CARS = {
    "classes": [
        {
            "id": "car",
            "name": "Car",
            "words": ["Car", "Sedan"],
            "color": "#000000",
            "kinds": ["polygon", "bbox"],
        },
        {"id": "lane", "name": "Bus lane", "color": "#000000", "kinds": ["polygon"]},
    ]
}


def _can(task: str, *modalities: str, **more: Any) -> dict[str, Any]:
    return {"task": task, "modalities": modalities, "kinds": SHAPES, "model": "fake-1"} | more


# As the included model server answers on a Mac: following is too slow there to be interactive.
ON_A_MAC = [
    _can("segment", "image", "video", interactive=False),
    _can("track", "video", interactive=False),
    _can("detect", "image", "video", interactive=True, at_once=3),
]


@pytest.mark.parametrize("modality", ["image", "video"])
def test_a_run_asks_only_for_what_needs_no_click(modality: str):
    """Given a model that segments and follows as well, a run asks it to find things by name.

    Every wording of a class gets a round of its own.
    """
    model = ModelConnection(
        name="Server", kind="http", url="http://x", config={"capabilities": ON_A_MAC}
    )
    project = Project(name="Cars", modality=modality, instructions="")
    checker = SchemaChecker(LabelSchema.model_validate(CARS))
    calls = plan_run(model, project, checker, {}, 0.3).calls
    assert [(task, [hint.name for hint in hints]) for task, hints in calls] == [
        ("detect", ["Car", "Bus lane"]),
        ("detect", ["Sedan", "Bus lane"]),
    ]


async def _project(
    world: World, owner: Person, modality: str, count: int, schema: dict[str, Any], **item: Any
) -> Project:
    """Create a project about items that have no file, as the fake model does not open any."""
    project = await world.project(owner, images=count, schema=schema)
    dataset = await world.dataset_of(project)
    async with session() as db:
        changed = update(Item).where(Item.dataset_id == dataset.id)
        await db.execute(changed.values(modality=modality, **item))
        (await db.get_one(Project, project.id)).modality = modality
        await db.commit()
    return project


async def _run(owner: Person, world: World, project: Project, url: str) -> dict[str, Any]:
    connection = {"name": "Fake", "kind": "http", "url": url}
    model = await owner.post(f"/orgs/{world.org.id}/models", connection, expect=201)
    body = {"model_connection_id": model["id"]}
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    return await owner.get(f"/jobs/{job['id']}")


async def _labels(project: Project) -> list[Annotation]:
    async with session() as db:
        found = select(Annotation).where(Annotation.project_id == project.id)
        return list(await db.scalars(found.order_by(Annotation.class_id)))


async def test_a_run_follows_what_it_finds_in_a_video(world: World):
    """Given frames with a car and a lane, both become tracks: one in boxes, one in outlines.

    The car is found again by its second wording, which makes no second track of it.
    """
    owner, asked, now = await world.person(), [], [0]
    shape = {"fps": 25, "frame_count": 100, "duration_ms": 4000}
    project = await _project(world, owner, Modality.VIDEO, 1, CARS, **shape)

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"capabilities": ON_A_MAC}
        request = call.json
        frame = request["prompt"]["frame"]
        now[0] += 1
        asked.append((frame, now[0], request["is_run"]))
        await asyncio.sleep(0.01)
        now[0] -= 1
        # Less sure of the car in every other look, and it is a doubt that is seen once.
        sure = 0.2 if frame % 4 else 0.9
        box = {"x": 2 * frame, "y": 100, "w": 50, "h": 40}
        found = [{"class_id": "car", "kind": "bbox", "data": box, "confidence": sure}]
        ring = [[300, 300], [400, 300 + frame], [350, 400]]
        data = {"rings": [ring]}
        found.append({"class_id": "lane", "kind": "polygon", "data": data, "confidence": 0.8})
        if frame == 50:
            lost = {"x": 500, "y": 10, "w": 20, "h": 20}
            found.append({"class_id": "car", "kind": "bbox", "data": lost, "confidence": 0.9})
        return 200, {"labels": found}

    async with serve(answer) as url:
        job = await _run(owner, world, project, url)
    assert job["result"]["labeled"] == 1, job
    assert job["message"] == "1 of 1 tasks labeled"
    assert sorted(frame for frame, *_ in asked) == sorted([*range(0, 100, 2)] * 2), "every 0.1 s"
    assert max(together for _, together, _ in asked) == 3, "as many at once as the model wants"
    assert all(is_run for *_, is_run in asked)
    car, lane = await _labels(project)
    assert (car.class_id, car.kind, lane.class_id, lane.kind) == ("car", "bbox", "lane", "polygon")
    assert [k["frame"] for k in car.data["keyframes"]] == [0, 98], "an even movement needs no more"
    assert car.data["end_frame"] == lane.data["end_frame"] == 99
    rings = [k["shape"]["rings"] for k in lane.data["keyframes"]]
    assert len(rings) == 50 and rings[-1] == [[[300, 300], [400, 398], [350, 400]]]


SPEECH = {"classes": [{"id": "s", "name": "Speech", "color": "#000000", "kinds": ["segment"]}]}
LINES = {"classes": [{"id": "s", "name": "Line", "color": "#000000", "kinds": ["bbox"]}]}


@pytest.mark.parametrize(
    ("modality", "task", "schema", "length"),
    [
        (Modality.AUDIO, "transcribe", SPEECH, {"duration_ms": 3_600_000}),
        (Modality.DOCUMENT, "ocr", LINES, {"page_count": 360}),
    ],
)
async def test_long_items_get_the_time_they_need(
    world: World, monkeypatch, modality: str, task: str, schema: dict[str, Any], length: Any
):
    """Given recordings of an hour, and documents as long, two are asked for at once.

    Each may take five minutes and its length. The second waits for the first, so it may take the
    length of that as well.
    """
    owner, both, limits, client = await world.person(), asyncio.Event(), [], net.client
    project = await _project(world, owner, modality, 2, schema, **length)

    def noted(*, seconds: float = 10):
        limits.append(seconds)
        return client(seconds=seconds)

    monkeypatch.setattr(net, "client", noted)
    asked = []

    async def answer(call):
        if call.path == "/capabilities":
            kinds = schema["classes"][0]["kinds"]
            return 200, {"capabilities": [_can(task, modality, kinds=kinds)]}
        asked.append(call)
        if len(asked) == 2:
            both.set()
        await asyncio.wait_for(both.wait(), 10)
        return 200, {"labels": []}

    async with serve(answer) as url:
        job = await _run(owner, world, project, url)
    assert job["result"]["labeled"] == 2
    assert [s for s in limits if s > 300] == [300 + 3600, 300 + 7200]


async def test_somebody_asks_a_connected_model_about_one_video(world: World):
    """Given an open video, a model finds and follows in it, once for everybody who asks."""
    ada, ben, asked = await world.person("annotator"), await world.person("annotator"), []
    shape = {"fps": 25, "frame_count": 50, "duration_ms": 2000}
    project = await _project(world, ada, Modality.VIDEO, 1, CARS, **shape)

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"capabilities": ON_A_MAC}
        asked.append(call.json["prompt"]["frame"])
        data = {"x": 10, "y": 100, "w": 50, "h": 40}
        return 200, {
            "labels": [{"class_id": "car", "kind": "bbox", "data": data, "confidence": 0.9}]
        }

    async with serve(answer) as url:
        body = {"name": "Fake", "kind": "http", "url": url}
        owner = await world.person()
        model = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
        task = (await ada.post(f"/projects/{project.id}/next", {}))["task"]["id"]
        path = f"/tasks/{task}/find?model_connection_id={model['id']}"
        assert (await ada.get(path))["finds"] == ["car", "lane"]
        assert (await ada.post(path, expect=202))["state"] == "waiting"
        await world.run_jobs()
        done = await ada.post(path, expect=202)
        await world.run_jobs()
    assert sorted(asked) == sorted([*range(0, 50, 2)] * 2), "once for each wording"
    [car] = done["annotations"]
    assert (car["class_id"], car["data"]["end_frame"]) == ("car", 49)
    await ben.get(path, expect=404)
