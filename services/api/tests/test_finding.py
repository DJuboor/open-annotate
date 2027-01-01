"""The built-in finder: names of classes, linking boxes, and finding in pictures and videos."""

import json
from collections.abc import Iterator
from pathlib import Path

import numpy as np
import pytest
from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.finding import detector, finder, names, tracks
from openannotate_server.labels import Kind, LabelSchema, Modality
from openannotate_server.models import Annotation, Item, Job, Project, Task
from tests.sample_files import H264, encoded, ffmpeg, photo
from tests.world import Person, World

SAMPLES = Path(finder.__file__).parents[1] / "samples"
THINGS = json.loads(Path(names.__file__).with_name("names.json").read_text())["things"]
needs_model = pytest.mark.skipif(
    not detector.is_installed(), reason="openannotate-server fetch-models --to .../web/models"
)
ROAD = {
    "classes": [
        {"id": id_, "name": name, "color": "#000000", "kinds": kinds}
        for id_, name, kinds in (
            ("v", "Vehicles", ["bbox"]),
            ("p", "pedestrian", ["bbox", "polygon"]),
            ("x", "Crosswalk", ["bbox"]),
            ("c", "Car", ["polygon"]),
        )
    ]
}


@pytest.mark.parametrize(
    ("name", "some"),
    [
        ("Car", {"Car", "SUV"}),
        ("parked_car", {"Car"}),
        ("Cars & Trucks", {"Car", "Truck"}),
        ("TrafficCone", {"Traffic cone"}),
        ("Fußgänger", {"Person"}),
        ("pedestrians", {"Person"}),
        ("Vehicle", {"Bus", "Motorcycle"}),
        ("Crosswalk", set()),
        ("car door", set()),
        ("back of a car", set()),
        ("no helmet", set()),
        ("Defect", set()),
        ("7", set()),
    ],
)
def test_what_a_class_is_called(name: str, some: set[str]):
    """Given names as people write them, the right things are looked for, or nothing at all."""
    found = {THINGS[place].casefold() for place in names.match(name)}
    assert {s.casefold() for s in some} <= found and bool(found) == bool(some)


def test_a_thing_goes_to_the_narrowest_class():
    """Given Vehicle and Bus, a bus is a Bus and a truck a Vehicle."""
    chosen = names.plan({"all": "Vehicle", "bus": "Bus"})
    kinds = {THINGS[place].casefold(): id_ for place, id_ in chosen.items()}
    assert kinds["bus"] == "bus" and kinds["truck"] == "all"


def _seen(*boxes: tuple[float, float, float]) -> detector.Boxes:
    """Return boxes of 40 x 30 at x and y, with how sure of each."""
    places = np.array([(x, y, 40, 30) for x, y, _ in boxes], float).reshape(-1, 4)
    return detector.Boxes(places, np.array([b[2] for b in boxes]), np.zeros(len(boxes), int))


def test_boxes_become_tracks_with_few_keyframes():
    """Given two cars that pass each other and a doubt, each is one track, and the doubt is none.

    The first is not seen for two seconds while it stands behind something.
    """
    follower = tracks.Follower(10)
    for frame in range(100):
        seen = [(400 - 4 * frame, 200, 0.9)]
        if not 40 <= frame < 58:
            seen.append((50 + 3 * min(frame, 40), 100, 0.8 if frame % 3 else 0.25))
        if 20 <= frame < 24:
            seen.append((500, 20, 0.5))
        follower.add(frame, _seen(*seen))
    found = [tracks.to_track(one, 10, 1, 99, np.array([640, 480] * 2)) for one in follower.finish()]
    assert len(found) == 2
    still, moving = sorted(found, key=lambda t: -len(t["keyframes"]))
    assert moving["end_frame"] == still["end_frame"] == 99
    assert len(moving["keyframes"]) == 2, "an even movement needs no more"
    assert [k["frame"] for k in still["keyframes"] if k.get("hidden")] == [40]
    assert len(still["keyframes"]) <= 6
    assert {k["computed"] for t in found for k in t["keyframes"]} == {"followed"}


async def _sample(world: World, name: str) -> Item:
    """Return a file of a sample project as an item."""
    dataset = await world.dataset()
    await world.add_files(dataset, {Path(name).name: (SAMPLES / name).read_bytes()})
    await world.run_jobs()
    [item] = (await world.items_of(dataset)).values()
    return item


@needs_model
async def test_a_sample_picture(world: World):
    """Given a street with cars and people, both are found, inside of the picture."""
    item = await _sample(world, "street/intersection-taichung.jpg")
    found = await finder.in_picture(item, None, {"c": "Car", "p": "Person"}, 0.4)
    assert sum(label.class_id == "c" for label in found) >= 5
    assert sum(label.class_id == "p" for label in found) >= 2
    for data in (label.data for label in found):
        assert data["x"] >= 0 and data["x"] + data["w"] <= item.width + 0.1


@needs_model
async def test_a_sample_video(world: World):
    """Given ships on a river, some are followed from the first frame to the last."""
    item = await _sample(world, "crossing/ships-on-the-rhine.mp4")
    found = [t.data for t in await finder.in_video(item, None, {"s": "Ship"})]
    last = item.frame_count - 1
    whole = [t for t in found if t["keyframes"][0]["frame"] == 0 and t["end_frame"] == last]
    assert len(whole) >= 2 and len(found) < 25
    assert all(len(t["keyframes"]) < 40 for t in whole)


# --- Over HTTP, with a finder that says where one car is ---------------------------------


@pytest.fixture
def looks(monkeypatch) -> Iterator[list[set[int]]]:
    """Put a finder in place of the real one, and return what it was asked to look for."""
    asked: list[set[int]] = []

    def look(pixels, least, only):
        asked.append(set(only))
        car = THINGS.index("Car")
        return detector.Boxes(np.array([[0.25, 0.5, 0.25, 0.25]]), np.array([0.9]), np.array([car]))

    monkeypatch.setattr(detector, "is_installed", lambda: True)
    monkeypatch.setattr(detector, "look", look)
    yield asked


async def _project(world: World, files: dict[str, bytes], *people: Person) -> Project:
    """Create a project about roads with these files."""
    dataset = await world.dataset()
    await world.add_files(dataset, files)
    await world.run_jobs()
    project = await world.project(*people, images=0, schema=ROAD, labels_per_item=2)
    async with session() as db:
        for item in (await world.items_of(dataset)).values():
            (await db.get_one(Project, project.id)).modality = item.modality
            db.add(Task(project_id=project.id, item_id=item.id, labels_wanted=2, open_slots=2))
        await db.commit()
    return project


def _video(folder: Path) -> bytes:
    source = ("-f", "lavfi", "-i", "testsrc2=size=320x240:rate=20:duration=2")
    ffmpeg(*source, *H264, folder=folder, name="a.mp4")
    return (folder / "a.mp4").read_bytes()


async def test_it_is_always_there(world: World, looks):
    """Given no connected model, the finder is listed, works, and nobody can change it."""
    owner = await world.person()
    [model, _] = await owner.get(f"/orgs/{world.org.id}/models")
    assert (model["kind"], model["url"]) == ("built-in", "")
    project = await _project(world, {"a.jpg": encoded(photo(), "JPEG")}, owner)
    [here] = (await owner.get(f"/projects/{project.id}/models"))["models"]
    assert here["does"] == ["Vehicles", "pedestrian"] and here["left"] == ["Crosswalk", "Car"]
    assert (await owner.post(f"/models/{model['id']}/check"))["ok"]
    mine = {"name": "Mine", "kind": "http", "url": "http://example.com"}
    await owner.put(f"/models/{model['id']}", mine, expect=404)
    await owner.delete(f"/models/{model['id']}", expect=404)
    taken = mine | {"name": model["name"]}
    await owner.post(f"/orgs/{world.org.id}/models", taken, expect=409)
    questions = {"questions": [{"id": "q", "title": "Wet?", "type": "boolean"}]}
    other = await world.project(owner, schema=questions)
    [here] = (await owner.get(f"/projects/{other.id}/models"))["models"]
    assert "only makes boxes" in here["problem"]


async def test_a_picture_is_answered_at_once(world: World, looks):
    """Given a picture, the box is in its pixels, and only known classes are looked for."""
    owner = await world.person()
    project = await _project(world, {"a.jpg": encoded(photo(), "JPEG")}, owner)
    task = (await owner.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    about = await owner.get(f"/tasks/{task}/find")
    assert (about["finds"], about["unknown"]) == (["v", "p"], ["x"])
    assert about["seconds"] is None
    body = {"model_connection_id": about["model_connection_id"], "task": "detect"}
    [label] = (await owner.post(f"/tasks/{task}/predict", body))["annotations"]
    assert label["class_id"] == "v"
    assert label["data"] | {"r": 0} == {"x": 160, "y": 240, "w": 160, "h": 120, "r": 0}
    assert looks == [names.match("Vehicle") | names.match("Person")]
    refused = await owner.post(f"/tasks/{task}/find", expect=422)
    assert refused["code"] == "not_a_video"


async def test_two_people_wait_for_one_job(world: World, looks, tmp_path: Path):
    """Given a video, whoever may label it can ask, and what one person asked is there for all."""
    ada, ben = await world.person("annotator"), await world.person("annotator")
    stranger = await world.person("annotator")
    project = await _project(world, {"a.mp4": _video(tmp_path)}, ada, ben)
    task = (await ada.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    assert (await ben.post(f"/projects/{project.id}/next", {}))["task"]["id"] == task
    path = f"/tasks/{task}/find"
    await stranger.post(path, expect=404)
    before = await ada.get(path)
    assert before["state"] == "none" and 0 < before["seconds"] < 10
    assert (await ada.post(path, expect=202))["state"] == "waiting"
    assert (await ben.post(path, expect=202))["state"] == "waiting"
    await world.run_jobs()
    assert len(looks) == 20, "every second of its 40 frames, once"
    for person in (ada, ben):
        done = await person.post(path, expect=202)
        assert done["state"] == "done"
        [label] = done["annotations"]
        assert (label["class_id"], label["kind"]) == ("v", "bbox")
        assert label["data"]["end_frame"] == 39
        assert [k["computed"] for k in label["data"]["keyframes"]] == ["followed"] * 2
    assert len(looks) == 20
    body = {"model_connection_id": str(finder.ID), "task": "detect"}
    assert (await ada.post(f"/tasks/{task}/predict", body, expect=422))["code"] == "takes_longer"


async def test_looking_can_be_stopped(world: World, looks, tmp_path: Path):
    """Given a job that was stopped, nothing comes of it, and asking again starts another."""
    ada = await world.person("annotator")
    project = await _project(world, {"a.mp4": _video(tmp_path)}, ada)
    task = (await ada.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    path = f"/tasks/{task}/find"
    await ada.post(path, expect=202)
    await ada.delete(path)
    await world.run_jobs()
    assert not looks and (await ada.get(path))["state"] == "none"
    await ada.post(path, expect=202)
    await world.run_jobs()
    assert (await ada.get(path))["state"] == "done"
    async with session() as db:
        jobs = (await db.scalars(select(Job.state).where(Job.project_id == project.id))).all()
    assert sorted(jobs) == ["cancelled", "succeeded"]


async def test_a_class_that_it_does_not_know(world: World, looks, tmp_path: Path):
    """Given only classes that it does not know, it says so and starts nothing."""
    owner = await world.person()
    schema = LabelSchema.model_validate({"classes": ROAD["classes"][2:]})
    assert finder.classes_for(schema) == {}
    project = await world.project(owner, images=1, schema=schema.model_dump(mode="json"))
    [here] = (await owner.get(f"/projects/{project.id}/models"))["models"]
    assert "none of the classes" in here["problem"]
    body = {"model_connection_id": str(finder.ID)}
    await owner.post(f"/projects/{project.id}/suggestions", body, expect=422)


@pytest.mark.parametrize("modality", [Modality.IMAGE, Modality.VIDEO])
async def test_all_items_of_a_project(world: World, looks, tmp_path: Path, modality: Modality):
    """Given a run over a project, its pictures and its videos get suggestions in the background."""
    owner = await world.person()
    is_video = modality == Modality.VIDEO
    data = _video(tmp_path) if is_video else encoded(photo(), "JPEG")
    project = await _project(world, {"a.mp4" if is_video else "a.jpg": data}, owner)
    body = {"model_connection_id": str(finder.ID)}
    job = await owner.post(f"/projects/{project.id}/suggestions", body, expect=202)
    await world.run_jobs()
    result = (await owner.get(f"/jobs/{job['id']}"))["result"]
    assert result["labeled"] == 1 and result["origin"].startswith(finder.NAME)
    async with session() as db:
        query = select(Annotation).join(Task, Task.id == Annotation.task_id)
        [label] = (await db.scalars(query.where(Task.project_id == project.id))).all()
    assert (label.kind, label.class_id) == (Kind.BBOX, "v")
    assert ("keyframes" in label.data) == is_video
