"""Finding what looks like a label, in its own recording and in others."""

import json
import uuid
from pathlib import Path

import numpy as np
import pytest
from sqlalchemy import select, update

from openannotate_server import suggestions, work
from openannotate_server.db import session
from openannotate_server.finding import shapes
from openannotate_server.models import Annotation, Item, Project, Task
from openannotate_server.protocol import PredictedLabel
from tests.world import Person, World

EDITOR = Path(__file__).parents[2] / "web/src/editor/series"
FIXTURE = json.loads((EDITOR / "alike.fixture.json").read_text())


@pytest.mark.parametrize("search", FIXTURE["searches"], ids=["moment", "stretch", "at the end"])
def test_the_server_finds_what_the_editor_finds(search):
    """Given what alike.ts found in two channels with holes, the same places come with its scores.

    alike.test.ts checks that the fixture still is what the editor finds.
    """
    given = {str(n): np.array(c, dtype=float) for n, c in enumerate(FIXTURE["channels"])}
    found = shapes.find_alike(given, 4.0, 0, search["from"], search["to"])
    assert found is not None
    _, places, likely = found
    assert likely == search["likely"]
    assert places.at.tolist() == search["at"]
    np.testing.assert_allclose(places.scores, search["scores"], atol=2e-5)


CLASSES = [
    {"id": "fault", "name": "Fault", "color": "#ff0000", "kinds": ["segment"], "moments": True},
    {"id": "beat", "name": "Beat", "color": "#00ff00", "kinds": ["segment"], "moments": True},
    {"id": "slow", "name": "Slow", "color": "#0000ff", "kinds": ["segment"]},
]


def machine(rate: float, faults: tuple[float, ...], channel: str = "Motor") -> bytes:
    """Return a minute of noise as a table, with the same jolt at some seconds."""
    t = np.arange(60 * rate) / rate
    x = 40 + 0.05 * np.random.default_rng(len(faults)).standard_normal(len(t))
    for at in faults:
        x += np.sin((t - at) * 60) * np.exp(-(((t - at) / 0.06) ** 2)) * 3
    return (
        f"time,{channel}\n".encode()
        + "".join(f"{a:.4f},{b:.4f}\n" for a, b in zip(t, x, strict=True)).encode()
    )


async def _workshop(world: World, *people: Person) -> tuple[Project, dict[str, uuid.UUID]]:
    """Create a project with recordings of a machine, and return its tasks by the recording."""
    files = {
        "a.csv": machine(200, (10,)),
        "b.csv": machine(200, (20, 41.5)),
        "slower.csv": machine(125, (30,)),
        "other.csv": machine(200, (15,), "Pump"),
        "quiet.csv": machine(200, ()),
        "mine.csv": machine(200, (5,)),
    }
    dataset = await world.dataset()
    await world.add_files(dataset, files)
    async with session() as db:
        mine = Item.dataset_id == dataset.id
        await db.execute(update(Item).where(mine).values(modality="series"))
        await db.commit()
    await world.run_jobs()
    project = await world.project(*people, images=0, schema={"classes": CLASSES})
    async with session() as db:
        (await db.get_one(Project, project.id)).modality = "series"
        await db.commit()
    items = await world.items_of(dataset)
    return project, {key: (await world.add_task(project, items[key].id)).id for key in files}


async def test_a_fault_is_found_in_the_other_recordings(world: World):
    """Given one fault, its like comes from open recordings with the channel, also at other rates.

    A recording that somebody works on is not searched. What is kept goes besides the suggestions
    that are there, takes the place of another class at the same moment, and can be taken back.
    """
    owner, ada = await world.person(), await world.person("annotator")
    project, tasks = await _workshop(world, owner, ada)
    async with session() as db:
        await db.execute(update(Task).where(Task.id == tasks["mine.csv"]).values(priority=9))
        item = await db.scalar(select(Task.item_id).where(Task.id == tasks["a.csv"]))
        before = [
            PredictedLabel(class_id="beat", kind="segment", data={"start_ms": s, "end_ms": s})
            for s in (20_010, 33_000)
        ]
        origin = "Beats · 2027-01-01 00:00:00 UTC"
        await suggestions.save(db, project.id, "Beats", origin, {tasks["b.csv"]: before})
        await db.commit()
    await ada.post(f"/projects/{project.id}/next", {})
    path = f"/projects/{project.id}/rest"
    assert await owner.get(path) is None
    body = {"item_id": str(item), "class_id": "fault", "start_ms": 10_000, "end_ms": 10_000}
    await owner.post(path, body | {"channels": ["motor "]}, expect=202)
    assert (await owner.get(path))["job"]["state"] == "queued"
    await world.run_jobs()

    found = await owner.get(path)
    assert found["job"]["state"] == "succeeded", found["job"]["error"]
    told = [found[k] for k in ("recordings", "busy", "without", "unread", "likely")]
    assert told == [3, 1, 1, 0, 3]
    places = await owner.get(f"{path}/places?limit=3")
    at = {(p["key"], round(p["start_ms"], -1)) for p in places}
    assert at == {("b.csv", 20_000), ("b.csv", 41_500), ("slower.csv", 30_000)}
    assert all(p["score"] > 0.9 and len(p["picture"]) == 128 for p in places)

    async def suggested() -> dict[str, list[tuple[str, float]]]:
        async with session() as db:
            newest = await work._suggestions(db, tasks.values())
            rows = await db.scalars(
                select(Annotation).where(Annotation.assignment_id.in_(newest.values()))
            )
            names = {id_: key for key, id_ in tasks.items()}
            by: dict[str, list[tuple[str, float]]] = {}
            for row in sorted(rows, key=lambda a: a.data["start_ms"]):
                label = (row.class_id, round(row.data["start_ms"], -1))
                by.setdefault(names[row.task_id], []).append(label)
            return by

    beats = [("beat", 20_010), ("beat", 33_000)]
    both = [("fault", 20_000), ("beat", 33_000), ("fault", 41_500)]
    for taken, without, wanted in (
        (3, [], {"b.csv": both, "slower.csv": [("fault", 30_000)]}),
        (3, [n for n, p in enumerate(places) if p["key"] != "b.csv"], {"b.csv": both}),
        (0, [], {"b.csv": beats}),
    ):
        await owner.post(f"{path}/keep", {"taken": taken, "without": without}, expect=202)
        await world.run_jobs()
        assert await suggested() == wanted
    assert (await owner.get(path))["kept"] is None


async def test_where_nothing_happens_there_is_nothing_to_find(world: World):
    """Given a label on a class that is not there, or a missing channel, it says what is wrong."""
    owner = await world.person()
    project, tasks = await _workshop(world, owner)
    async with session() as db:
        item = await db.scalar(select(Task.item_id).where(Task.id == tasks["a.csv"]))
    path = f"/projects/{project.id}/rest"
    body = {"item_id": str(item), "class_id": "slow", "start_ms": 9_900, "end_ms": 10_100}
    problem = await owner.post(path, body | {"class_id": "x", "channels": ["Motor"]}, expect=422)
    assert "no class 'x'" in problem["message"]
    await owner.post(path, body | {"channels": ["Pump"]}, expect=202)
    await world.run_jobs()
    assert "does not have these channels" in (await owner.get(path))["job"]["error"]
    await owner.post(f"{path}/keep", {"taken": 3}, expect=404)
    # A stretch is as long in every recording.
    await owner.post(path, body | {"channels": ["Motor"], "about": ["Motor"]}, expect=202)
    await world.run_jobs()
    assert (await owner.get(path))["likely"] == 4
    await owner.post(f"{path}/keep", {"taken": 1}, expect=202)
    await world.run_jobs()
    async with session() as db:
        [label] = await db.scalars(select(Annotation).where(Annotation.project_id == project.id))
    assert label.data["channels"] == ["Motor"]
    assert label.data["end_ms"] - label.data["start_ms"] == 200
