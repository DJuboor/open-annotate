"""Maps of datasets: where items lie, choosing them by place, and what is known about them."""

import base64
import io
import uuid
from collections import Counter
from typing import Any

import httpx
import numpy as np
import pytest
from PIL import Image
from sqlalchemy import delete, func, select, update

from openannotate_server import items, maps, queue
from openannotate_server.alike import Way, embedder, reading
from openannotate_server.arrange import ASPECT, NOWHERE, arrange, places_of
from openannotate_server.db import session
from openannotate_server.items import MAP, count_tasks_in
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    DatasetMap,
    Item,
    ItemEmbedding,
    Job,
    MapPoint,
    ModelConnection,
    Project,
    Task,
    new_id,
)
from tests.servers import serve
from tests.test_search import Model, meaning, pretend, recordings
from tests.world import Person, World, bits


async def test_points_choose_items_and_tasks(world: World):
    """Given a map of ten pictures, points 1 and 9 find those two, as items and as tasks."""
    manager = await world.person("manager")
    project = await world.project(images=10)
    dataset = await world.dataset_of(project)
    made, points = await world.map_of(dataset)
    wanted = {"points": {"map_id": str(made.id), "bits": bits(1, 9)}}
    expected = {str(points[1].item_id), str(points[9].item_id)}

    items = await manager.post(f"/datasets/{dataset.id}/items/query", {"filter": wanted})
    assert {i["id"] for i in items["items"]} == expected
    tasks = await manager.post(f"/projects/{project.id}/tasks/query", {"filter": wanted})
    assert {t["item_id"] for t in tasks["items"]} == expected

    # Fewer bits than points mean that the others are not chosen.
    wanted["points"]["bits"] = bits(1, size=1)
    items = await manager.post(f"/datasets/{dataset.id}/items/query", {"filter": wanted})
    assert [i["id"] for i in items["items"]] == [str(points[1].item_id)]


async def test_points_of_another_map_choose_nothing(world: World):
    """Given the map of one dataset, its points find nothing in another."""
    manager = await world.person("manager")
    mapped, other = await world.dataset(images=3), await world.dataset(images=3)
    made, _ = await world.map_of(mapped)
    wanted = {"points": {"map_id": str(made.id), "bits": bits(0, 1, 2)}}
    items = await manager.post(f"/datasets/{other.id}/items/query", {"filter": wanted})
    assert items["items"] == []


# --- Arranging ---------------------------------------------------------------------------


def groups(sizes: list[int], seed: int = 0) -> tuple[np.ndarray, np.ndarray]:
    """Make up vectors in groups of these sizes, and say which group each is in."""
    rng = np.random.default_rng(seed)
    middles = rng.normal(size=(len(sizes), 64))
    group_of = np.repeat(np.arange(len(sizes)), sizes)
    vectors = middles[group_of] + 0.35 * rng.normal(size=(len(group_of), 64))
    return (vectors / np.linalg.norm(vectors, axis=1, keepdims=True)).astype("f4"), group_of


def test_groups_come_out_apart():
    """Given eight groups of very different sizes, the map has these regions and room between."""
    vectors, group_of = groups([600, 400, 300, 200, 150, 100, 80, 60])
    found = arrange(vectors)
    assert len(found.regions) == 8
    for group in range(8):
        regions = found.region_of[group_of == group]
        known = regions[regions != NOWHERE]
        assert len(known) > 0.8 * len(regions) and len(set(known.tolist())) == 1

    assert found.aspect == pytest.approx(ASPECT, rel=0.3)
    places = places_of(found.places, found.aspect)
    middles = np.array(
        [
            np.median(places[group_of == g].real) + 1j * np.median(places[group_of == g].imag)
            for g in range(8)
        ]
    )
    closest = np.abs(places[:, None] - middles).argmin(1)
    assert np.mean(closest == group_of) > 0.9
    # The closest points are of the same group, the nearest first.
    assert found.near.shape == (len(vectors), 15)
    assert np.mean(group_of[found.near] == group_of[:, None]) > 0.99
    for i, region in enumerate(found.regions):
        assert region.count == np.sum(found.region_of == i)
        assert all(found.region_of[n] == i for n in region.examples)


def test_what_is_unlike_everything_is_the_oddest():
    """Given two groups and five items that resemble nothing, these five are the oddest."""
    vectors, _ = groups([300, 300])
    strange = np.random.default_rng(5).normal(size=(5, 64)).astype("f4")
    strange /= np.linalg.norm(strange, axis=1, keepdims=True)
    found = arrange(np.concatenate([vectors, strange]))
    assert set(np.argsort(found.oddness)[-5:].tolist()) == set(range(600, 605))


def test_a_new_map_starts_from_the_old_one():
    """Given a map, the same items give the same one, and a few more leave the others in place."""
    vectors, group_of = groups([400, 300, 200])
    before = arrange(vectors)
    assert np.array_equal(arrange(vectors).places, before.places)

    more, more_of = groups([20, 20, 20], seed=0)
    old = places_of(before.places, before.aspect)
    start = np.concatenate([old, np.full(60, np.nan, np.complex64)])
    after = arrange(np.concatenate([vectors, more]), start)
    places = places_of(after.places, after.aspect)
    assert np.abs(places[:900] - old).max() < 0.05, "in heights of the map"
    middles = np.array([places[:900][group_of == g].mean() for g in range(3)])
    assert np.mean(np.abs(places[900:, None] - middles).argmin(1) == more_of) > 0.9


@pytest.mark.parametrize("count", [0, 1, 2, 3, 12, 30, 31])
def test_few_items(count: int):
    """Given hardly any items, everyone has a place and as many closest ones as there are."""
    found = arrange(groups([count])[0].reshape(count, 64))
    assert found.places.shape == (count, 2)
    assert found.near.shape == (count, min(15, max(count - 1, 0)))
    assert np.isfinite(found.aspect) and found.aspect > 0


def test_each_person_is_a_region():
    """Given recordings of 32 people on two devices, everybody with five or more is a region.

    Where most people have only one, regions are the dense places, as on every other map.
    """
    rng = np.random.default_rng(0)
    sizes = [80, 40, *[20] * 10, *[6] * 18, 4, 3]
    person = np.repeat(np.arange(len(sizes)), sizes)
    device = rng.normal(size=(2, 192))[np.arange(len(person)) % 2]
    voices = rng.normal(size=(len(sizes), 192))[person] + 0.4 * device
    voices += 0.4 * rng.normal(size=voices.shape)
    voices /= np.linalg.norm(voices, axis=1, keepdims=True)
    found = arrange(voices.astype("f4"), same=0.45)
    assert found.are_same and len(found.regions) == 30
    for who, size in enumerate(sizes):
        regions = set(found.region_of[person == who].tolist())
        assert len(regions) == 1 and (regions == {NOWHERE}) == (size < 5)
    strangers = rng.normal(size=(300, 192))
    strangers /= np.linalg.norm(strangers, axis=1, keepdims=True)
    assert not arrange(strangers.astype("f4"), same=0.45).are_same


def test_thousands_of_copies():
    """Given 3,000 times the same vector, there is a map, and nobody lies on top of all others."""
    found = arrange(np.ones((3000, 64), "f4") / 8)
    assert len(np.unique(found.places, axis=0)) > 1000


# --- Making maps -------------------------------------------------------------------------

STREET, KITCHEN = "street car traffic", "kitchen stove pan"
KITCHENS = [f"{KITCHEN} k{i}" for i in range(40)]
STREETS = [f"{STREET} s{i}" for i in range(40)]


class Seeing(Model):
    """A model that looks at pictures: red ones are of kitchens, the others of streets."""

    def __init__(self, browser: httpx.AsyncClient) -> None:
        super().__init__()
        self.browser = browser

    async def see(self, link: str) -> list[float]:
        picture = Image.open(io.BytesIO((await self.browser.get(link)).content)).convert("RGB")
        red, _, blue = picture.getpixel((30, 30))
        return meaning(f"{KITCHEN if red > blue else STREET} {link}")

    async def answer(self, asked: Any) -> Any:
        status, body = await super().answer(asked)
        if asked.path != "/capabilities" and status == 200:
            body["images"] = [await self.see(link) for link in asked.json["images"]]
        return status, body


@pytest.fixture
async def model(world: World):
    """A connected model that says what is similar."""
    server = Seeing(world.client())
    async with serve(server.answer) as url:
        await world.add(ModelConnection(org_id=world.org.id, name="CLIP", kind="http", url=url))
        yield server


@pytest.fixture
def built_in(monkeypatch):
    """Built-in models that know recordings by their metadata. See pretend."""
    pretend(monkeypatch)


async def renewed(world: World, manager: Person, dataset: Dataset) -> dict[str, Any]:
    """Make a map of a dataset now, and return its status."""
    job = await manager.post(f"/datasets/{dataset.id}/map", expect=202)
    assert (await manager.post(f"/datasets/{dataset.id}/map", expect=202))["id"] == job["id"]
    await world.run_jobs()
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert status["map"], status
    return status


def unpack(packed: str, dtype: str = "u1") -> np.ndarray:
    """Read numbers the way the web app does."""
    return np.frombuffer(base64.b64decode(packed), dtype)


async def test_from_uploading_pictures_to_the_map(world: World, model: Seeing):
    """Given uploaded pictures, one map comes by itself, and shows which picture is where."""
    manager = await world.person("manager")
    dataset = await world.dataset()
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert status["map"] is None and "Add some" in status["reason"]
    files = {f"kitchen/{i}.png": png("red", i) for i in range(20)}
    files |= {f"street/{i}.png": png("blue", i) for i in range(20)}
    halves = [dict(list(files.items())[:25]), dict(list(files.items())[25:])]
    for half in halves:
        await world.add_files(dataset, half)
        await world.run_jobs()
    async with session() as db:
        jobs = (await db.scalars(select(Job).where(Job.kind == MAP))).all()
        [job] = [j for j in jobs if j.org_id == world.org.id]
        assert (job.state, job.created_by) == ("queued", None), "it waits for more pictures"
        assert job.priority < -10, "and for all other work, also for what learns while people label"
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert status["job"]["message"], "and says so"
    await manager.post(f"/datasets/{dataset.id}/map", expect=202)
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert status["job"]["state"] == "queued" and status["reason"] is None
    assert status["job"]["message"] is None, "somebody asked for it now"
    async with session() as db:
        assert (await db.get_one(Job, job.id)).priority == 0, "so it is like other work"
    await world.run_jobs()

    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert (status["items"], status["placed"], status["possible"]) == (40, 40, 40)
    assert status["dataset_name"] == "Street" and status["reason"] is None
    made = status["map"]
    assert made["count"] == 40
    response = await manager.client.get(f"/api/v1/dataset-maps/{made['id']}/points")
    assert "immutable" in response.headers["cache-control"]
    points = response.json()
    assert points["count"] == 40 and len(unpack(points["places"], "<u2")) == 80
    assert len(unpack(points["region_of"], "<u2")) == len(unpack(points["oddness"])) == 40

    asked = {"map_id": made["id"], "points": [39, 0, 0, 7]}
    items = await manager.post(f"/datasets/{dataset.id}/map/items", asked)
    known = await world.items_of(dataset)
    assert [i["n"] for i in items] == [39, 0, 7]
    assert all(known[i["key"]].id == uuid.UUID(i["id"]) for i in items)
    assert items[0]["thumb_url"] and items[0]["width"] == 64 and items[0]["task"] is None
    places = unpack(points["places"], "<u2").reshape(-1, 2) / 65535
    everything = {"map_id": made["id"], "points": list(range(40))}
    keys = {
        i["n"]: i["key"]
        for i in await manager.post(f"/datasets/{dataset.id}/map/items", everything)
    }
    sides = [places[[n for n, k in keys.items() if k.startswith(f)]] for f in ("k", "s")]
    apart = np.linalg.norm(sides[0].mean(0) - sides[1].mean(0))
    assert apart > max(side.std(0).max() for side in sides), "each kind has its own side"


def png(color: str, shade: int) -> bytes:
    """Return a picture that differs a little from others of its color."""
    picture, out = Image.new("RGB", (64, 48), color), io.BytesIO()
    picture.putpixel((0, 0), (0, shade, 0))
    picture.save(out, "PNG")
    return out.getvalue()


async def test_renewing_keeps_one_old_map(world: World, model: Seeing):
    """Given a map, new ones replace it, the last one stays, and changed items move."""
    manager = await world.person("manager")
    dataset = await world.dataset(*({"text": t} for t in STREETS + KITCHENS))
    first = await renewed(world, manager, dataset)
    second = await renewed(world, manager, dataset)
    third = await renewed(world, manager, dataset)
    assert len({m["map"]["id"] for m in (first, second, third)}) == 3
    async with session() as db:
        kept = select(DatasetMap.id).where(DatasetMap.dataset_id == dataset.id)
        assert {str(i) for i in await db.scalars(kept)} == {second["map"]["id"], third["map"]["id"]}
        points = select(func.count()).select_from(MapPoint)
        assert await db.scalar(points.where(MapPoint.map_id == uuid.UUID(first["map"]["id"]))) == 0
    gone = {"map_id": first["map"]["id"], "points": [0]}
    problem = await manager.post(f"/datasets/{dataset.id}/map/items", gone, expect=404)
    assert problem["code"] == "map_replaced"

    # A deleted item leaves its point, and nothing is said about it.
    items = await world.items_of(dataset)
    async with session() as db:
        await db.delete(await db.get_one(Item, items["text-0"].id))
        await db.commit()
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert (status["placed"], status["map"]["count"]) == (79, 80)
    every = {"map_id": status["map"]["id"], "filter": {}}
    assert (await manager.post(f"/datasets/{dataset.id}/map/find", every))["count"] == 79


async def test_what_stands_in_the_way_of_a_map(world: World, monkeypatch: pytest.MonkeyPatch):
    """Given no model, the status says what to do, asking for a map fails, and none is made."""
    monkeypatch.setattr(embedder, "is_installed", lambda: False)
    manager = await world.person("manager")
    dataset = await world.dataset({"text": "one"}, {"text": "two"})
    status = await manager.get(f"/datasets/{dataset.id}/map")
    assert "fetch-models" in status["reason"] and status["job"] is None
    problem = await manager.post(f"/datasets/{dataset.id}/map", expect=409)
    assert problem["code"] == "no_embedding_model"
    new = {"items": [{"key": "a", "content": {"text": "three"}}]}
    await manager.post(f"/datasets/{dataset.id}/items", new, expect=201)
    async with session() as db:
        jobs = select(Job).where(Job.kind == MAP, Job.org_id == world.org.id)
        job = (await db.scalars(jobs)).one()
        job.run_at = func.now()
        await db.commit()
    await world.run_jobs()
    async with session() as db:
        assert (await db.get_one(Job, job.id)).state == "succeeded", "nobody asked, so it is quiet"
    assert (await manager.get(f"/datasets/{dataset.id}/map"))["job"] is None


async def test_files_that_were_not_read_are_on_no_map(world: World, built_in):
    """Given only recordings that nobody could open, a map is refused at once."""
    manager = await world.person("manager")
    dataset = await recordings(world, {})
    async with session() as db:
        await db.execute(update(Item).where(Item.dataset_id == dataset.id).values(peaks_key=None))
        await db.commit()
    problem = await manager.post(f"/datasets/{dataset.id}/map", expect=409)
    assert problem["code"] == "nothing_for_a_map" and "were read" in problem["message"]


TALKS = [
    {"voice": f"{who} v{n}", "words": f"{about} w{n}", "sound": f"speech {where}"}
    for n in range(20)
    for who in ("anna soprano", "ben baritone")
    for about in ("stock prices fell", "goal match football")
    for where in ("street car", "office quiet")
]
SILENT = [{"voice": "", "words": "", "sound": f"rain on leaves {n}"} for n in range(20)]


async def test_recordings_have_a_map_for_each_way_to_compare_them(world: World, built_in):
    """Given two people who speak about two things in two places, each map has other regions.

    Nobody speaks in some recordings, so these are only on the map of sounds. Words find what is
    said also on the map of voices, and an item finds others of its voice.
    """
    dataset = await recordings(world, *TALKS, *SILENT)
    manager, path = await world.person("manager"), f"/datasets/{dataset.id}/map"
    first = await renewed(world, manager, dataset)
    assert (first["way"], first["placed"], first["possible"]) == ("voice", 160, 160)
    points = {"voice": 160, "words": 160, "sound": 180}
    assert {w["way"]: w["points"] for w in first["ways"]} == points
    listed = (await manager.post(f"/datasets/{dataset.id}/items/query", {}))["items"]
    assert [i["speech"] for i in listed] == [i["metadata"]["words"] or None for i in listed]

    maps = {way: await manager.get(path, params={"way": way}) for way in points}
    assert maps["voice"]["map"]["id"] == first["map"]["id"]
    for way, field in (("voice", "voice"), ("words", "words"), ("sound", "sound")):
        about = {"map_id": maps[way]["map"]["id"]}
        layer = await manager.get(f"{path}/layer", params=about | {"by": "region"})
        regions = unpack(layer["codes"])
        points_of = {"points": list(range(len(regions)))}
        shown = await manager.post(f"{path}/items", about | points_of)
        known = await world.items_of(dataset)
        of_region: dict[int, set[str]] = {}
        for card in shown:
            assert card["speech"] == (known[card["key"]].meta["words"] or None)
            heard = known[card["key"]].meta[field].rsplit(" ", 1)[0]
            of_region.setdefault(int(regions[card["n"]]), set()).add(heard)
        of_region.pop(255, None)
        assert len(of_region) >= 2, way
        assert all(len(heard) == 1 for heard in of_region.values()), (way, of_region)
    people = [(r["name"], r["count"]) for r in maps["voice"]["map"]["regions"]]
    assert people == [("Voice 1", 80), ("Voice 2", 80)]

    about = {"map_id": first["map"]["id"]}
    said = await manager.post(f"{path}/find", about | {"q": "football goal"})
    every = {"map_id": about["map_id"], "points": said["best"][:20]}
    keys = {c["key"] for c in await manager.post(f"{path}/items", every)}
    assert all("football" in known[key].meta["words"] for key in keys)
    like = await manager.post(f"{path}/find", about | {"like": str(known["0.wav"].id)})
    every = {"map_id": about["map_id"], "points": like["best"][:20]}
    keys = {c["key"] for c in await manager.post(f"{path}/items", every)}
    assert {known[key].meta["voice"].split()[0] for key in keys} == {"anna"}


async def test_where_nobody_speaks_the_map_of_sounds_opens(world: World, built_in):
    """Given recordings without a voice, their sounds are shown, and the others say why not."""
    dataset = await recordings(world, *SILENT)
    manager = await world.person("manager")
    status = await renewed(world, manager, dataset)
    assert (status["way"], status["map"]["count"]) == ("sound", 20)
    voices = await manager.get(f"/datasets/{dataset.id}/map", params={"way": "voice"})
    assert voices["map"] is None and "No voice was found" in voices["reason"]


async def test_old_datasets_get_the_maps_of_new_models(world: World, built_in, monkeypatch):
    """Given datasets from before an upgrade, each gets its maps once, and large ones do not."""
    monkeypatch.setitem(reading.MADE_BY, Way.VOICE, f"built-in-voice-{uuid.uuid4()}")
    no_map, old, served, large = [await recordings(world, *TALKS[:3]) for _ in range(4)]
    for dataset, by in ((old, "built-in-voice-0"), (served, "a server's model")):
        for way in (Way.VOICE, Way.WORDS, Way.SOUND):
            made, _ = await world.map_of(dataset, way=way)
            async with session() as db:
                there = await db.get_one(DatasetMap, made.id)
                there.model = by if way == Way.VOICE else reading.MADE_BY[way]
                await db.commit()
    async with session() as db:
        (await db.get_one(Dataset, large.id)).item_count = items.MAP_BY_ITSELF + 1
        await db.execute(delete(Job).where(Job.org_id == world.org.id))
        await db.commit()
    await world.run_jobs()

    await maps.look_for_models()
    await maps.look_for_models()
    await queue.run_one()
    async with session() as db:
        later = (Job.kind == MAP, Job.priority == items.MAP_LATER)
        jobs = await db.scalars(select(Job).where(*later, Job.org_id == world.org.id))
        found = [uuid.UUID(job.payload["dataset_id"]) for job in jobs]
        await db.execute(delete(Job).where(*later))  # also those of other tests
        await db.commit()
    assert sorted(found) == sorted([no_map.id, old.id])


# --- Layers and finding ------------------------------------------------------------------

ROOMS = {
    "classes": [{"id": "pan", "name": "Pan", "color": "#2563EB", "kinds": ["span"]}],
    "questions": [
        {
            "id": "place",
            "title": "Which place?",
            "type": "select",
            "options": [
                {"id": "kitchen", "name": "Kitchen", "color": "#16A34A"},
                {"id": "street", "name": "Street"},
            ],
        },
        {
            "id": "seen",
            "title": "What is there?",
            "type": "multiselect",
            "options": [{"id": "sink", "name": "Sink"}, {"id": "car", "name": "Car"}],
        },
        {"id": "size", "title": "How large?", "type": "number"},
        {"id": "good", "title": "Is it good?", "type": "boolean"},
        {
            "id": "absent",
            "title": "Looked for in vain",
            "type": "multiselect",
            "options": [{"id": "pan", "name": "Pan"}],
        },
    ],
}


class Rooms:
    """A project of ten kitchens and ten streets on a map, partly labeled by two people.

    Tasks 0 to 4 are done and say kitchen. In 5 to 7 both say kitchen, in 8 and 9 they differ, and
    in 10 and 11 one person said street. The others were only suggested by a model.
    """

    def __init__(self, world: World, project: Project, dataset: Dataset, people: list[Person]):
        self.world, self.project, self.dataset, self.people = world, project, dataset, people
        self.tasks: list[Task] = []
        self.map_id = ""
        self.n: dict[int, int] = {}  # the point of each task

    async def say(self, task: Task, user: Person | None, *labels: dict[str, Any]) -> uuid.UUID:
        """Write down what somebody submitted, or a model suggested."""
        about = {"task_id": task.id, "project_id": self.project.id}
        how = (
            {"stage": "annotate", "user_id": user.id}
            if user
            else {"stage": "suggest", "origin": "guesser"}
        )
        made = await self.world.add(
            Assignment(id=new_id(), **about, **how, state="submitted", version=1)
        )
        for label in labels:
            await self.world.add(Annotation(id=new_id(), assignment_id=made.id, **about, **label))
        return made.id

    def codes(self, layer: dict[str, Any]) -> list[Any]:
        """Return what a layer says about each task."""
        codes = unpack(layer["codes"])
        values = [v["value"] for v in layer["values"]]
        shown = [int(codes[self.n[i]]) for i in range(len(self.tasks))]
        return [None if c == 255 else values[c] if values else c for c in shown]


def answer(question: str, value: Any, **more: Any) -> dict[str, Any]:
    """Return an answer to a question."""
    return {"class_id": question, "kind": "answer", "data": {"value": value}} | more


def place(value: str, **more: Any) -> dict[str, Any]:
    """Return an answer to the first question."""
    return answer("place", value, **more)


def pan() -> dict[str, Any]:
    """Return a mark of a pan."""
    return {"class_id": "pan", "kind": "span", "data": {"start": 0, "end": 3}}


@pytest.fixture
async def rooms(world: World, model: Seeing) -> Rooms:
    """See Rooms."""
    ada, bob = await world.person("reviewer", "Ada"), await world.person("reviewer", "Bob")
    texts = tuple({"text": t} for t in KITCHENS[:10] + STREETS[:10])
    project = await world.project(ada, bob, contents=texts, schema=ROOMS, labels_per_item=2)
    dataset = await world.dataset_of(project)
    made = Rooms(world, project, dataset, [ada, bob])
    async with session() as db:
        rows = await db.execute(
            select(Task, Item.key)
            .join(Item, Item.id == Task.item_id)
            .where(Task.project_id == project.id)
        )
        by_key = {key: task for task, key in rows}
        made.tasks = [by_key[f"text-{i}"] for i in range(20)]
    for i, task in enumerate(made.tasks):
        if i < 5:
            seen = ["sink", "car"] if i % 2 else ["car", "sink"]
            more = [answer("seen", seen), answer("size", i), answer("absent", ["pan"][i % 2 :])]
            final = await made.say(task, ada, place("kitchen"), pan(), pan(), *more)
            change = {"state": "done", "final_assignment_id": final, "annotation_count": 3}
        elif i < 8:
            await made.say(task, ada, place("kitchen"), answer("seen", ["car"]))
            await made.say(task, bob, place("kitchen"))
            change = {"state": "review", "annotation_count": 1}
            change |= {"agreement": 1.0, "least_agreement": 1.0}
        elif i < 10:
            await made.say(task, ada, place("kitchen"))
            await made.say(task, bob, place("street"))
            change = {"state": "review", "annotation_count": 1}
            change |= {"agreement": 0.0, "least_agreement": 0.0}
        elif i < 12:
            await made.say(task, bob, place("street"))
            change = {"annotation_count": 1}
        else:
            sure = {"source": "model", "confidence": i / 20}
            await made.say(task, None, place("street", **sure))
            change = {}
        async with session() as db:
            row = await db.get_one(Task, task.id)
            for name, value in change.items():
                setattr(row, name, value)
            await db.commit()
    async with session() as db:
        for i in range(20):
            item = await db.get_one(Item, made.tasks[i].item_id)
            item.tags = ["all", "rare"] if i < 2 else ["all"]
            item.meta = {"camera": "left" if i < 10 else "right", "speed": i}
            item.signals = {"brightness": i / 20}
            item.key = f"set/{'a' if i < 10 else 'b'}/{i}.txt"
        await db.commit()
    manager = await world.person("manager")
    status = await renewed(world, manager, dataset)
    made.map_id = status["map"]["id"]
    async with session() as db:
        found = select(MapPoint.item_id, MapPoint.n).where(
            MapPoint.map_id == uuid.UUID(made.map_id)
        )
        n_of = dict((await db.execute(found)).all())
    made.n = {i: n_of[t.item_id] for i, t in enumerate(made.tasks)}
    return made


async def test_layers_of_the_work(world: World, rooms: Rooms):
    """Given a partly labeled project, layers say state, agreement, answers, people and objects."""
    ada, _ = rooms.people
    base = f"/projects/{rooms.project.id}/map"
    about = {"map_id": rooms.map_id}
    offered = await ada.get(f"{base}/layers", params=about)
    by = {c["by"]: (c["name"], c["group"]) for c in offered}
    assert {"state", "agreement", "person", "sure:guesser", "objects", "oddness"} <= set(by)
    assert by["answer:place"] == ("Which place?", "Answers")
    assert by["class:pan"] == ("Pan", "Objects")
    assert "answer:good" not in by and "batch" not in by, "nobody answered, and there is none"
    assert "answer:absent" not in by, "it is about the classes"

    async def layer(name: str, who: Person = ada, expect: int = 200) -> dict[str, Any]:
        return await who.get(f"{base}/layer", expect, params=about | {"by": name})

    for name in by:
        assert len(unpack((await layer(name))["codes"])) == 20
    state = await layer("state")
    assert [(v["name"], v["count"], v["differ"]) for v in state["values"]] == [
        ("To label", 10, 0),
        ("In review", 5, 2),
        ("Done", 5, 0),
    ]
    agreement = await layer("agreement")
    assert rooms.codes(agreement) == (
        ["one"] * 5 + ["agree"] * 3 + ["differ"] * 2 + ["one"] * 2 + ["none"] * 8
    )
    # Of two answers that are as frequent, one is shown. What only a model said is not.
    places = await layer("answer:place")
    said = rooms.codes(places)
    assert said[:8] == ["kitchen"] * 8 and said[10:12] == ["street"] * 2
    assert said[8] in ("kitchen", "street") and said[12:] == [None] * 8
    kitchen = next(v for v in places["values"] if v["value"] == "kitchen")
    assert kitchen["name"] == "Kitchen" and kitchen["color"] == "#16A34A"
    assert sum(v["differ"] for v in places["values"]) == 2
    seen = await layer("answer:seen")
    assert [(v["name"], v["count"]) for v in seen["values"]] == [("Car, Sink", 5), ("Car", 3)]
    size = await layer("answer:size")
    assert rooms.codes(size)[0] == 0 and rooms.codes(size)[4] == 254 and size["values"] == []
    person = await layer("person")
    assert {v["name"]: v["count"] for v in person["values"]} == {
        "Ada": 5,
        "Several people": 5,
        "Bob": 2,
    }
    pans = await layer("class:pan")
    assert (pans["low"], pans["high"]) == (0, 2)
    assert rooms.codes(pans) == [254] * 5 + [0] * 7 + [None] * 8
    sure = rooms.codes(await layer("sure:guesser"))
    assert sure[:12] == [None] * 12 and sure[12:] == sorted(sure[12:]) and sure[19] == 254
    assert (await layer("answer:nothing", expect=404))["code"] == "no_such_layer"

    # A reviewer who is to judge without knowing the people does not find them here either.
    async with session() as db:
        project = await db.get_one(Project, rooms.project.id)
        project.workflow = project.workflow | {"blind_review": True}
        await db.commit()
    assert "person" not in {c["by"] for c in await ada.get(f"{base}/layers", params=about)}
    await layer("person", expect=404)
    shown = await ada.post(f"{base}/items", about | {"points": [rooms.n[8]]})
    assert [s["people"] for s in shown[0]["task"]["said"]] == [[], []]


async def test_answers_that_items_do_not_share_are_not_offered(world: World, rooms: Rooms):
    """Given one more answer for each item, all of them different, colors would say nothing."""
    ada, chloe = rooms.people[0], await world.person("annotator", "Chloé")

    async def offered() -> set[str]:
        path = f"/projects/{rooms.project.id}/map/layers"
        return {c["by"] for c in await ada.get(path, params={"map_id": rooms.map_id})}

    assert {"answer:seen", "answer:size"} <= await offered()
    for i, task in enumerate(rooms.tasks):
        await rooms.say(task, chloe, answer("seen", [f"thing-{i}"]), answer("size", i + 0.5))
    assert "answer:seen" not in await offered()
    assert "answer:size" in await offered(), "numbers have an order"


async def test_layers_of_the_items(world: World, rooms: Rooms):
    """Given tags, folders, metadata and measurements, a dataset can be colored by each."""
    viewer = await world.person("viewer")
    base, about = f"/datasets/{rooms.dataset.id}/map", {"map_id": rooms.map_id}
    offered = {c["by"]: c for c in await viewer.get(f"{base}/layers", params=about)}
    ours = f"project:{rooms.project.id}"
    assert {"oddness", "tag", "folder", "metadata:camera", "metadata:speed", ours} <= set(offered)
    assert "signal:brightness" in offered and "kind" not in offered, "they are all texts"
    assert offered[ours]["name"] == "Street signs"

    async def layer(name: str) -> dict[str, Any]:
        return await viewer.get(f"{base}/layer", params=about | {"by": name})

    assert rooms.codes(await layer("folder")) == ["a"] * 10 + ["b"] * 10
    tag = await layer("tag")
    assert rooms.codes(tag) == ["rare"] * 2 + ["all"] * 18, "the rarest gives the color"
    assert [(v["value"], v["count"]) for v in tag["values"]] == [("all", 20), ("rare", 2)]
    also = [bits(rooms.n[0], rooms.n[1], size=3), None]
    assert [v["also"] for v in tag["values"]] == also, "and the others are known too"
    camera = await layer("metadata:camera")
    assert {v["name"]: v["count"] for v in camera["values"]} == {"left": 10, "right": 10}
    assert all(v["differ"] is None for v in camera["values"])
    speed = await layer("metadata:speed")
    assert speed["low"] < 1 and speed["high"] > 18 and speed["values"] == []
    assert rooms.codes(speed) == sorted(rooms.codes(speed))
    assert (await layer("signal:brightness"))["name"] == "Brightness"
    assert {v["name"]: v["count"] for v in (await layer("kind"))["values"]} == {"Texts": 20}
    states = {v["name"]: v["count"] for v in (await layer(ours))["values"]}
    assert states == {"To label": 10, "In review": 5, "Done": 5}
    assert sum(v["count"] for v in (await layer("region"))["values"]) <= 20
    assert max(unpack((await layer("oddness"))["codes"])) <= 254


async def test_many_values_end_in_other(world: World):
    """Given 60 cameras, 40 have their own color and the rest shares one."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=62)
    made, _ = await world.map_of(dataset)
    async with session() as db:
        for i, item in enumerate(
            await db.scalars(select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key))
        ):
            item.meta = {"camera": f"camera {i % 60}"}
        await db.commit()
    asked = {"map_id": str(made.id), "by": "metadata:camera"}
    layer = await manager.get(f"/datasets/{dataset.id}/map/layer", params=asked)
    assert len(layer["values"]) == 41 and layer["values"][0]["count"] == 2
    assert layer["values"][-1] == {
        "value": None,
        "name": "Other",
        "color": None,
        "count": 20,
        "differ": None,
        "also": None,
    }
    assert Counter(unpack(layer["codes"]).tolist())[40] == 20


async def test_a_project_sees_only_its_items(world: World, rooms: Rooms):
    """Given a project with some items of a dataset, nothing is said about the others."""
    ada, _ = rooms.people
    async with session() as db:
        await db.delete(await db.get_one(Task, rooms.tasks[19].id))
        await count_tasks_in(db, rooms.project.id, rooms.dataset.id, -1)
        await db.commit()
    [status] = await ada.get(f"/projects/{rooms.project.id}/maps")
    assert (status["items"], status["map"]["count"]) == (19, 20)
    base, about = f"/projects/{rooms.project.id}/map", {"map_id": rooms.map_id}
    hidden = rooms.n[19]
    for by in ("state", "oddness", "region", "folder", "metadata:camera"):
        layer = await ada.get(f"{base}/layer", params=about | {"by": by})
        assert unpack(layer["codes"])[hidden] == 255, by
        assert sum(v["count"] for v in layer["values"]) <= 19
    shown = await ada.post(f"{base}/items", about | {"points": [hidden, rooms.n[0]]})
    assert [i["n"] for i in shown] == [rooms.n[0]]
    found = await ada.post(f"{base}/find", about | {"q": STREETS[9]})
    assert found["count"] == 19 and hidden not in found["best"]
    assert unpack(found["closeness"])[hidden] == 0
    await ada.post(f"{base}/find", about | {"like": str(rooms.tasks[19].item_id)}, expect=404)
    # The dataset itself is not open to a reviewer, nor are maps of other organizations.
    await ada.get(f"/datasets/{rooms.dataset.id}/map", expect=403)
    async with World(world._app) as other:
        stranger = await other.person("owner")
        project = await other.project(images=1)
        await stranger.get(
            f"/projects/{project.id}/map/layer", 404, params=about | {"by": "oddness"}
        )


async def test_a_map_from_before_the_items_of_a_project_is_not_shown(world: World, rooms: Rooms):
    """Given a project whose items came after the map, it has none until the next one is made."""
    ada, _ = rooms.people
    async with session() as db:
        await db.execute(delete(MapPoint).where(MapPoint.map_id == uuid.UUID(rooms.map_id)))
        await db.commit()
    [status] = await ada.get(f"/projects/{rooms.project.id}/maps")
    assert (status["items"], status["map"]) == (20, None)
    layers = f"/projects/{rooms.project.id}/map/layers"
    assert "objects" not in str(await ada.get(layers, params={"map_id": rooms.map_id}))


async def test_what_people_said_about_items(world: World, rooms: Rooms):
    """Given points, their tasks come with the answers, who gave them and which are final."""
    manager = await world.person("manager")
    asked = {"map_id": rooms.map_id, "points": [rooms.n[8], rooms.n[0], rooms.n[15]]}
    shown = await manager.post(f"/projects/{rooms.project.id}/map/items", asked)
    disputed, done, open_ = (i["task"] for i in shown)
    assert shown[0]["preview"] == KITCHENS[8]
    assert disputed["disputed"] and disputed["agreement"] == 0
    assert {(s["text"], s["count"], s["people"][0]["name"]) for s in disputed["said"]} == {
        ("Kitchen", 1, "Ada"),
        ("Street", 1, "Bob"),
    }
    assert not done["disputed"] and done["state"] == "done"
    said = {s["text"]: s for s in done["said"]}
    assert set(said) == {"Kitchen", "Car, Sink", "0", "2 × Pan"}
    assert all(s["is_final"] for s in done["said"])
    assert said["2 × Pan"]["question_id"] is None
    assert open_["said"] == [], "a model's guess is not what people said"


async def test_regions_are_called_by_their_answers(world: World, model: Seeing):
    """Given groups in which most answers are the same, a project shows these as names.

    The dataset calls them by the words that only one of them has.
    """
    manager = await world.person("manager")
    texts = tuple({"text": t} for t in KITCHENS + STREETS)
    project = await world.project(contents=texts, schema=ROOMS)
    dataset = await world.dataset_of(project)
    made = Rooms(world, project, dataset, [manager])
    await renewed(world, manager, dataset)
    async with session() as db:
        rows = await db.execute(
            select(Task, Item.key)
            .join(Item, Item.id == Task.item_id)
            .where(Task.project_id == project.id)
        )
        tasks = rows.all()
    for task, key in tasks:
        await made.say(task, manager, place("kitchen" if int(key[5:]) < 40 else "street"))
    [status] = await manager.get(f"/projects/{project.id}/maps")
    names = {r["name"] for r in status["map"]["regions"]}
    assert names == {"Kitchen", "Street"}, status
    own = await manager.get(f"/datasets/{dataset.id}/map")
    by_words = {r["name"] for r in own["map"]["regions"]}
    assert len(by_words) == 2 and not by_words & names, by_words

    async with session() as db:
        few = [task.id for task, key in tasks if int(key[5:]) >= 72]
        others = update(Annotation).where(Annotation.task_id.not_in(few))
        others = others.where(Annotation.project_id == project.id)
        await db.execute(others.values(data=place("kitchen")["data"]))
        await db.commit()
    [status] = await manager.get(f"/projects/{project.id}/maps")
    names = {r["name"] for r in status["map"]["regions"]}
    assert names == by_words, "an answer that is usual everywhere sets nothing apart"


async def test_regions_are_called_by_the_objects_in_them(world: World):
    """Given pictures with cars everywhere and boats in one region, that one is called Boat."""
    ada = await world.person("manager")
    looks = {"color": "#0072b2", "kinds": ["bbox"]}
    classes = [{"id": "car", "name": "Car"} | looks, {"id": "boat", "name": "Boat"} | looks]
    project = await world.project(images=30, schema={"classes": classes})
    dataset = await world.dataset_of(project)
    made, points = await world.map_of(dataset)
    said = Rooms(world, project, dataset, [ada])
    box = {"kind": "bbox", "data": {"x": 1, "y": 1, "w": 5, "h": 5}}
    async with session() as db:
        shown = await db.get_one(DatasetMap, made.id)
        about = {"x": 0.5, "y": 0.5, "count": 10, "examples": []}
        shown.regions = [about | {"name": name} for name in ("Cattle", "Farm", None)]
        shown.region_of = np.repeat([0, 1, 2], 10).astype("<u2").tobytes()
        tasks = await db.scalars(select(Task).where(Task.project_id == project.id))
        task_of = {t.item_id: t for t in tasks}
        await db.commit()
    for point in points[:22]:  # of the last region only two are labeled
        there = ["car", "boat", "boat"] if point.n < 9 else ["car"]
        labels = ({"class_id": c} | box for c in there)
        await said.say(task_of[point.item_id], ada, *labels)
    [status] = await ada.get(f"/projects/{project.id}/maps")
    assert [r["name"] for r in status["map"]["regions"]] == ["Boat", "Farm", None]


async def test_finding_points(world: World, rooms: Rooms):
    """Given a filter, words or an example, the matching points and the closest ones are found."""
    manager = await world.person("manager")
    find, about = f"/datasets/{rooms.dataset.id}/map/find", {"map_id": rooms.map_id}
    left = {rooms.n[i] for i in range(10)}

    by_filter = await manager.post(find, about | {"filter": {"metadata": {"camera": "left"}}})
    assert by_filter["count"] == 10 and by_filter["closeness"] is None and by_filter["best"] == []
    assert by_filter["bits"] == bits(*left, size=3)

    by_words = await manager.post(find, about | {"q": KITCHEN})
    assert by_words["bits"] is None and set(by_words["best"][:10]) == left
    closeness = unpack(by_words["closeness"])
    assert closeness[by_words["best"][0]] == 255
    assert min(closeness[list(left)]) >= max(closeness[[n for n in range(20) if n not in left]])

    by_name = await manager.post(find, about | {"q": "A/3.TXT"})  # which shows a kitchen
    assert (by_name["best"][0], by_name["named"], by_name["count"]) == (rooms.n[3], 1, 20)
    closeness = unpack(by_name["closeness"])
    assert [n for n in range(20) if closeness[n] == 255] == [rooms.n[3]]
    assert by_words["named"] == 0

    street = str(rooms.tasks[15].item_id)
    like = await manager.post(find, about | {"like": street})
    assert like["best"][0] == rooms.n[15] and not set(like["best"][:10]) & left

    both = {"filter": {"metadata": {"camera": "left"}}, "like": street}
    found = await manager.post(find, about | both)
    assert found["count"] == 10 and set(found["best"]) == left

    in_project = await manager.post(
        f"/projects/{rooms.project.id}/map/find", about | {"filter": {"states": ["review"]}}
    )
    assert in_project["bits"] == bits(*(rooms.n[i] for i in range(5, 10)), size=3)

    await manager.post(find, about | {"q": "a", "like": street}, expect=422)
    async with session() as db:
        await db.execute(
            update(ItemEmbedding)
            .where(ItemEmbedding.dataset_id == rooms.dataset.id)
            .values(model="another")
        )
        await db.commit()
    problem = await manager.post(find, about | {"like": street}, expect=409)
    assert problem["code"] == "map_outdated"
