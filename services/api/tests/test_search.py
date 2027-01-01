"""Search by meaning with a fake model server and with fake built-in models, and duplicates."""

import asyncio
import io
import json
import uuid
import zlib
from importlib.resources import files
from urllib.parse import unquote
from zipfile import ZipFile

import numpy as np
import obstore
import pytest
from PIL import Image, ImageEnhance
from sqlalchemy import select, update

from openannotate_server import search
from openannotate_server.alike import Way, embedder, reading, sound, speech
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.media.images import look_alike_hash, look_of
from openannotate_server.models import Dataset, Item, ItemEmbedding, Job, ModelConnection, Task
from openannotate_server.security import encrypt
from openannotate_server.storage import link_is_valid, own
from tests.servers import Answer, Call, serve
from tests.world import World


def meaning(words: str) -> list[float]:
    """Return a unit vector. Texts that share words are close to each other."""
    vector = np.zeros(768)
    for word in words.lower().split():
        vector += np.random.default_rng(zlib.crc32(word.encode())).normal(size=768)
    return (vector / np.linalg.norm(vector)).tolist()


class Model:
    """A server that speaks the model protocol, and remembers what it was asked."""

    def __init__(self) -> None:
        self.name, self.size, self.error = "clip-1", 768, ""
        self.images: list[str] = []
        self.texts: list[str] = []
        self.keys: set[str | None] = set()

    async def answer(self, asked: Call) -> Answer:
        self.keys.add(asked.headers.get("authorization"))
        if self.error:
            return 400, {"detail": self.error}
        if asked.path == "/capabilities":
            can = {"task": "embed", "modalities": ["image", "text"], "model": self.name}
            return 200, {"protocol": 1, "capabilities": [can]}
        body = asked.json
        assert len(body["images"]) <= 64 and len(body["texts"]) <= 64
        self.images += body["images"]
        self.texts += body["texts"]
        street = meaning("street car")[: self.size]
        images = [None if "broken" in link else street for link in body["images"]]
        texts = [meaning(t)[: self.size] for t in body["texts"]]
        return 200, {"model": self.name, "images": images, "texts": texts}


@pytest.fixture
async def model(world: World):
    """A connected model that makes embeddings."""
    server = Model()
    async with serve(server.answer) as url:
        await world.add(
            ModelConnection(
                org_id=world.org.id, name="CLIP", kind="http", url=url, secret=encrypt("s3cret")
            )
        )
        yield server


def _part(words: str, size: int) -> np.ndarray:
    vector = np.array(meaning(words)[:size], np.float32)
    return vector / np.linalg.norm(vector)


@pytest.fixture
def built_in(monkeypatch):
    """Built-in models that are not read from files. See pretend."""
    pretend(monkeypatch)


def pretend(monkeypatch) -> None:
    """Have built-in models that see every picture as a street, and know texts by their words.

    Who speaks in a recording, what is said and what else one hears is in its metadata.
    """

    def look(file: bytes) -> np.ndarray | None:
        return _part("street", 512) if file.startswith(b"RIFF") else None

    compare = reading.vector_of

    async def vector_of(item: Item, way: Way, *where: object, soon: bool) -> np.ndarray | None:
        if way not in (Way.VOICE, Way.SOUND):
            return await compare(item, way, *where, soon=soon)
        heard = item.meta.get(way)
        return np.array(meaning(heard)) if heard else None

    async def written(item: Item, *_: object, soon: bool) -> str:
        return item.meta["words"]

    async def describe(words: list[str]) -> list[np.ndarray]:
        return [np.array(meaning(w)) for w in words]

    monkeypatch.setattr(reading, "is_installed", lambda way: True)
    monkeypatch.setattr(speech, "is_installed", lambda: True)
    monkeypatch.setattr(reading, "vector_of", vector_of)
    monkeypatch.setattr(reading, "written", written)
    monkeypatch.setattr(sound, "descriptions", describe)
    monkeypatch.setattr(sound, "has_speech", lambda heard: heard @ meaning("speech") > 0.5)
    monkeypatch.setattr(embedder, "_look", look)
    monkeypatch.setattr(embedder, "_describe", lambda words: _part(words, 512))
    monkeypatch.setattr(embedder, "_read", lambda words: _part(words, 256))


async def _index(world: World, dataset: Dataset, expect: str = "succeeded") -> Job:
    manager = await world.person("manager")
    started = await manager.post(f"/datasets/{dataset.id}/index", expect=202)
    again = await manager.post(f"/datasets/{dataset.id}/index", expect=202)
    assert again["id"] == started["id"], "one job at a time is enough"
    await world.run_jobs()
    async with session() as db:
        job = await db.get_one(Job, uuid.UUID(started["id"]))
    assert job.state == expect, job.error
    return job


async def test_searching_texts_and_chats(world: World, model: Model):
    """Given an indexed dataset, a description and an item find what means the same."""
    dataset = await world.dataset(
        {"text": "a cat on a sofa"},
        {"text": "stock prices fell"},
        {
            "messages": [
                {"role": "system", "content": "stock"},
                {"role": "user", "content": "my cat"},
            ]
        },
    )
    other = await world.dataset({"text": "cat cat cat"})
    viewer = await world.person("viewer")
    problem = await viewer.post(f"/datasets/{dataset.id}/search", {"text": "cat"}, expect=409)
    assert problem["code"] == "not_indexed"
    index = f"/datasets/{dataset.id}/index"
    counts = {"model": "CLIP", "indexed": 0, "possible": 3}
    assert await viewer.get(index) == counts | {"ways": [{"way": "words"} | counts]}
    job = await _index(world, dataset)
    assert job.result == {"indexed": 3, "failed": 0, "errors": [], "model": "clip-1"}
    await _index(world, other)
    assert model.keys == {"Bearer s3cret"} and "my cat" in model.texts

    hits = await viewer.post(f"/datasets/{dataset.id}/search", {"text": "cat"})
    assert [h["item"]["key"] for h in hits] == ["chat-2", "text-0", "text-1"]
    assert 1 >= hits[0]["score"] > hits[1]["score"] > hits[2]["score"] >= 0
    assert (await viewer.get(index))["indexed"] == 3
    among = {"text": "cat", "filter": {"modality": "text"}}
    hits_among = await viewer.post(f"/datasets/{dataset.id}/search", among)
    assert [h["item"]["key"] for h in hits_among] == ["text-0", "text-1"]
    assert hits_among[0]["score"] == pytest.approx(hits[1]["score"])
    like = {"item_id": hits[0]["item"]["id"], "limit": 1}
    hits = await viewer.post(f"/datasets/{dataset.id}/search", like)
    assert [h["item"]["key"] for h in hits] == ["text-0"], "an item does not find itself"
    elsewhere = await viewer.post(f"/datasets/{other.id}/search", like)
    assert elsewhere[0]["item"]["preview"] == "cat cat cat"

    assert (await _index(world, dataset)).result["indexed"] == 0, "only new items are embedded"
    model.name = "clip-2"
    problem = await viewer.post(f"/datasets/{dataset.id}/search", {"text": "cat"}, expect=409)
    assert "current model" in problem["message"]
    assert (await _index(world, dataset)).result["indexed"] == 3


RECORDINGS = [
    {"voice": "anna", "words": "the train is late", "sound": "speech"},
    {"voice": "anna", "words": "buy milk and bread", "sound": "speech"},
    {"voice": "ben", "words": "my train was late again", "sound": "speech rain"},
    {"voice": "", "words": "never written down", "sound": "rain"},
]


async def recordings(world: World, *about: dict[str, str], seconds: int = 10) -> Dataset:
    """Add recordings that were read, with what the built-in models will hear in them."""
    dataset = await world.dataset(images=len(about))
    async with session() as db:
        mine = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        for n, (item, heard) in enumerate(zip(await db.scalars(mine), about, strict=True)):
            item.key, item.meta, item.modality = f"{n}.wav", heard, "audio"
            item.duration_ms, item.peaks_key = seconds * 1000, f"{item.id}/peaks"
        (await db.get_one(Dataset, dataset.id)).modalities = {"audio": len(about)}
        await db.commit()
    return dataset


async def test_recordings_are_alike_by_voice_by_words_and_by_sound(world: World, built_in):
    """Given recordings, each way to compare them finds others. What is said is written down."""
    dataset = await recordings(world, *RECORDINGS)
    manager, path = await world.person("manager"), f"/datasets/{dataset.id}"
    job = await _index(world, dataset)
    assert job.result["indexed"] == 12 and job.result["failed"] == 0
    index = await manager.get(f"{path}/index")
    assert [(w["way"], w["indexed"]) for w in index["ways"]] == [
        ("voice", 4),
        ("words", 4),
        ("sound", 4),
    ]
    items = await world.items_of(dataset)

    async def like(n: int, **way: str) -> list[str]:
        body = {"item_id": str(items[f"{n}.wav"].id), "limit": 1} | way
        return [h["item"]["key"] for h in await manager.post(f"{path}/search", body)]

    assert await like(0) == await like(0, way="voice") == ["1.wav"], "the same person"
    assert await like(0, way="words") == ["2.wav"], "both are about the train"
    assert await like(3, way="sound") == ["2.wav"], "it rains in both"
    silent = {"item_id": str(items["3.wav"].id), "way": "voice"}
    problem = await manager.post(f"{path}/search", silent, expect=409)
    assert problem["code"] == "nothing_to_compare" and "Nobody speaks" in problem["message"]

    async def told(words: str, **way: str) -> list[tuple[str, str]]:
        hits = await manager.post(f"{path}/search", {"text": words} | way)
        return [(h["item"]["key"], h["way"]) for h in hits]

    assert (await told("late train"))[:2] == [("0.wav", "words"), ("2.wav", "words")]
    assert (await told("rain"))[0] == ("3.wav", "sound")
    assert len(await told("rain", way="words")) == 3, "there are no words in the fourth"
    await manager.post(f"{path}/search", {"text": "anna", "way": "voice"}, expect=422)

    written = await manager.post(f"{path}/items/query", {"filter": {"q": "train"}})
    assert {i["key"] for i in written["items"]} == {"0.wav", "2.wav"}
    assert (await _index(world, dataset)).result["indexed"] == 0


async def test_what_takes_long_is_read_when_somebody_asks_for_it(world: World, built_in):
    """Given hours of recordings, their words wait until somebody wants to compare these."""
    many = [RECORDINGS[n % 3] for n in range(6)]
    dataset = await recordings(world, *many, seconds=7200)
    async with session() as db:
        # As many as 600 recordings would take.
        db.add_all(
            Item(
                org_id=world.org.id,
                dataset_id=dataset.id,
                key=f"more {n}",
                modality="audio",
                media_type="audio/wav",
                uri=f"{n}.wav",
                state="ready",
                duration_ms=7_200_000,
                peaks_key="peaks",
                meta=RECORDINGS[0],
            )
            for n in range(594)
        )
        await db.commit()
    manager = await world.person("manager")
    await _index(world, dataset)
    counts = {
        w["way"]: w["indexed"] for w in (await manager.get(f"/datasets/{dataset.id}/index"))["ways"]
    }
    assert counts == {"voice": 600, "words": 0, "sound": 600}
    await manager.post(f"/datasets/{dataset.id}/index?way=words", expect=202)
    await world.run_jobs()
    index = await manager.get(f"/datasets/{dataset.id}/index")
    assert index["ways"][1]["indexed"] == 600


async def test_files_that_were_not_read_cannot_be_searched(world: World, built_in):
    """Given only recordings that nobody could open, search and index say so at once."""
    manager = await world.person("manager")
    dataset = await recordings(world, {})
    async with session() as db:
        await db.execute(update(Item).where(Item.dataset_id == dataset.id).values(peaks_key=None))
        await db.commit()
    for path, body in (("search", {"text": "car"}), ("index", None)):
        problem = await manager.post(f"/datasets/{dataset.id}/{path}", body, expect=409)
        assert problem["code"] == "nothing_to_search" and "were read" in problem["message"]


async def test_pictures_are_sent_as_links(world: World, model: Model, monkeypatch):
    """Given images and files with a thumbnail, the model gets links that it can open."""
    monkeypatch.setenv("OA_INTERNAL_URL", "http://app:8080")
    reload()
    dataset = await world.dataset(images=150)
    async with session() as db:
        found = (await db.scalars(select(Item).where(Item.dataset_id == dataset.id))).all()
        found[0].thumb_key = "x/thumb.webp"
        found[1].uri = "https://example.com/broken.jpg"
        found[2].modality, found[2].thumb_key = "video", "x/frame.webp"
        found[3].modality, found[3].thumb_key = "audio", "x/waveform.webp"
        found[4].state = "processing"
        await db.commit()
    try:
        job = await _index(world, dataset)
    finally:
        monkeypatch.undo()
        reload()
    assert (job.result["indexed"], job.result["failed"]) == (147, 1)
    assert job.result["errors"][0]["key"] == found[1].key
    ours = [i for i in model.images if i.startswith("http://app:8080/files/own/x/")]
    assert len(ours) == 2 and len(model.images) == 148
    query = dict(p.split("=") for p in ours[0].partition("?")[2].split("&"))
    key = unquote(ours[0].partition("/files/own/")[2].partition("?")[0])
    assert link_is_valid("GET", "own", key, int(query["e"]), query["s"])


async def test_the_built_in_models_find_pictures_and_texts(world: World, built_in):
    """Given no model server, thumbnails and texts are indexed, and words find both."""
    dataset = await world.dataset({"text": "a cat"}, {"text": "street"}, images=3)
    items = await world.items_of(dataset)
    out = io.BytesIO()
    Image.new("RGB", (8, 8)).save(out, "WEBP")
    async with session() as db:
        for key, content in (("00000.jpg", out.getvalue()), ("00001.jpg", b"cut short")):
            thumb = f"{items[key].id}/thumb.webp"
            await obstore.put_async(own().store, thumb, content)
            (await db.get_one(Item, items[key].id)).thumb_key = thumb
        await db.commit()
    viewer = await world.person("viewer")
    path = f"/datasets/{dataset.id}"
    name = "OpenAnnotate's own model"
    # The third picture has no thumbnail, so there is nothing to look at.
    index = await viewer.get(f"{path}/index")
    assert (index["model"], index["indexed"], index["possible"]) == (name, 0, 4)
    job = await _index(world, dataset)
    assert (job.result["indexed"], job.result["model"]) == (3, embedder.MODEL)
    assert [e["key"] for e in job.result["errors"]] == ["00001.jpg"]
    hits = await viewer.post(f"{path}/search", {"text": "street"})
    assert {h["item"]["key"] for h in hits[:2]} == {"00000.jpg", "text-1"}
    assert hits[1]["score"] == pytest.approx(0.5**0.5, abs=0.01) and hits[2]["score"] < 0.5
    like = {"item_id": str(items["text-1"].id)}
    assert (await viewer.post(f"{path}/search", like))[0]["item"]["key"] == "text-0"


async def test_a_connected_server_wins(world: World, built_in, model: Model):
    """Given both, the server is used, and what the built-in models made is made again."""
    dataset = await world.dataset({"text": "a cat"})
    [item] = (await world.items_of(dataset)).values()
    await world.add(
        ItemEmbedding(
            item_id=item.id,
            dataset_id=dataset.id,
            way=Way.WORDS,
            model=embedder.MODEL,
            embedding=meaning("cat"),
        )
    )
    viewer = await world.person("viewer")
    index = f"/datasets/{dataset.id}/index"
    before = await viewer.get(index)
    assert (before["model"], before["indexed"], before["possible"]) == ("CLIP", 0, 1)
    assert (await _index(world, dataset)).result == {
        "indexed": 1,
        "failed": 0,
        "errors": [],
        "model": "clip-1",
    }
    assert model.texts == ["hello", "a cat"]
    assert (await viewer.get(index))["indexed"] == 1
    async with session() as db:
        server = await search.find_embedder(db, world.org.id, Way.WORDS)
    words = [f"thing {n}" for n in range(100)]  # as many as the names of groups need
    made_by, vectors = await search.description_vectors(server, words)
    assert made_by == "clip-1" and vectors[99] == pytest.approx(np.array(meaning("thing 99")))


async def test_missing_and_failing_models_are_explained(world: World, model: Model, monkeypatch):
    """Given no model, or one that fails, the answer says what to do or what it said."""
    monkeypatch.setattr(embedder, "is_installed", lambda: False)
    dataset = await world.dataset({"text": "hello"})
    await _index(world, dataset)
    manager = await world.person("manager")
    path = f"/datasets/{dataset.id}"
    async with session() as db:
        connection = await db.scalar(
            select(ModelConnection).where(ModelConnection.org_id == world.org.id)
        )
        can = {"task": "embed", "modalities": ["text"], "model": "clip-1"}
        connection.config = {"capabilities": [can]}  # as remembered when it was checked
        await db.commit()
    model.error = "out of memory"
    problem = await manager.post(f"{path}/search", {"text": "a"}, expect=502)
    assert problem["message"].endswith("status 400: out of memory")
    assert "out of memory" in (await _index(world, dataset, "failed")).error
    model.error, model.size = "", 512
    problem = await manager.post(f"{path}/search", {"text": "a"}, expect=502)
    assert "vectors of 512 numbers" in problem["message"]
    async with session() as db:
        await db.delete(await db.get(ModelConnection, connection.id))
        await db.commit()
    for call, body in (("search", {"text": "a"}), ("index", {})):
        problem = await manager.post(f"{path}/{call}", body, expect=409)
        assert "fetch-models" in problem["message"]
        assert "connect it in the settings" in problem["message"]


async def test_a_small_part_of_a_large_index_is_searched_well(world: World, monkeypatch):
    """Given one dataset in twenty, walking the shared index finds what comparing all finds."""
    monkeypatch.setattr(search, "_EXACT_BELOW", 50)
    rng = np.random.default_rng(7)
    small, large = await world.dataset(images=100), await world.dataset(images=1900)
    async with session() as db:
        for dataset in (small, large):
            ids = await db.scalars(select(Item.id).where(Item.dataset_id == dataset.id))
            db.add_all(
                ItemEmbedding(
                    item_id=i, dataset_id=dataset.id, way="look", model="m", embedding=v.tolist()
                )
                for i, v in ((i, rng.normal(size=768)) for i in ids.all())
            )
        await db.commit()
        for _ in range(5):
            wanted = search.Wanted(Way.LOOK, "m", json.dumps(rng.normal(size=768).tolist()))
            walked = await search._through_index(db, small.id, wanted, 20)
            monkeypatch.setattr(search, "_EXACT_BELOW", 10_000)
            exact = await search.nearest(db, small.id, wanted, 20)
            monkeypatch.setattr(search, "_EXACT_BELOW", 50)
            assert len(walked) == 20
            assert len({h.item_id for h in walked} & {h.item_id for h in exact}) >= 18


async def test_two_jobs_save_the_same_vectors(world: World):
    """Given an index and a map that are made of the same pictures at once, neither job fails."""
    dataset = await world.dataset(images=400)
    async with session() as db:
        ids = (await db.scalars(select(Item.id).where(Item.dataset_id == dataset.id))).all()
    orders = (ids, ids[::-1])
    both = (dict.fromkeys(ids, meaning("car")) for ids in orders)
    await asyncio.gather(*(search._save("m", Way.LOOK, vectors) for vectors in both))


def _look(scene: int, copy: int = 0) -> bytes:
    """Return the look of a gray image. Those of one scene are copies with a little noise."""
    areas = np.random.default_rng(scene).integers(20, 235, (4, 4)).repeat(4, 0).repeat(4, 1)
    noise = np.random.default_rng((scene, copy)).integers(-2, 3, areas.shape) if copy else 0
    return (areas + noise).astype(np.uint8).tobytes() + bytes([128] * 32)


def _hash(look: bytes | None) -> int | None:
    return look and look_alike_hash(look)


async def _with_looks(world: World, rows: list[tuple[str | None, bytes | None]]) -> Dataset:
    dataset = await world.dataset(images=len(rows))
    async with session() as db:
        items = await db.scalars(
            select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        )
        for item, (checksum, look) in zip(items.all(), rows, strict=True):
            item.checksum, item.look, item.phash = checksum, look, _hash(look)
        await db.commit()
    return dataset


async def test_duplicates(world: World):
    """Given copies and look-alikes, they are grouped, the largest group first."""
    dataset = await _with_looks(
        world,
        [
            ("a", _look(1)),
            ("b", _look(1, copy=1)),
            ("a", _look(1)),
            ("c", _look(2)),
            ("d", _look(2, copy=1)),
            ("e", _look(3)),
            ("f", _look(1, copy=2)),
            ("g", None),
            ("g", None),
            ("g", None),
            ("h", _look(4)),
            (None, None),
            (None, None),
        ],
    )
    viewer = await world.person("viewer")
    path = f"/datasets/{dataset.id}/duplicates"
    found = await viewer.get(path)
    assert (found["group_count"], found["spare"]) == (4, 6)
    groups = found["groups"]
    told = [(g["exact"], g["count"], [int(i["key"][:5]) for i in g["items"]]) for g in groups]
    assert told == [
        (True, 3, [7, 8, 9]),
        (False, 3, [0, 1, 6]),
        (True, 2, [0, 2]),
        (False, 2, [3, 4]),
    ]
    one = await viewer.get(f"{path}?limit=1")
    assert len(one["groups"]) == 1 and one["group_count"] == 4
    rest = await viewer.get(f"{path}?limit=2&offset=2")
    assert rest["groups"] == groups[2:]
    copies = await viewer.get(f"{path}?exact=true")
    assert [g["count"] for g in copies["groups"]] == [3, 2]
    looks = await viewer.get(f"{path}?exact=false")
    assert [g["count"] for g in looks["groups"]] == [3, 2]


async def test_the_best_duplicate_comes_first(world: World):
    """Given duplicates, one with labels leads its group, then the largest, then the oldest."""
    owner = await world.person()
    project = await world.project(owner, images=6)
    async with session() as db:
        found = await db.scalars(
            select(Task).where(Task.project_id == project.id).order_by(Task.item_id)
        )
        tasks = found.all()
        items = [await db.get_one(Item, t.item_id) for t in tasks]
        first, other = [_look(1), _look(1), _look(1, 1), _look(1, 2)], [_look(2), _look(2, 1)]
        for n, (item, look) in enumerate(zip(items, first + other, strict=True)):
            item.checksum, item.look, item.phash = "aabcde"[n], look, _hash(look)
            item.width = item.height = 200 if n == 5 else 100
        tasks[1].annotation_count = 3
        await db.commit()
        keys, dataset_id = {str(i.id): n for n, i in enumerate(items)}, items[0].dataset_id
    found = await owner.get(f"/datasets/{dataset_id}/duplicates")
    groups = [[keys[i["id"]] for i in g["items"]] for g in found["groups"]]
    assert groups == [[1, 2, 3], [1, 0], [5, 4]]


@pytest.mark.parametrize("together", [2, 100])
async def test_removing_all_duplicates(world: World, monkeypatch, together):
    """Given groups of duplicates, the best of each stays, at once or in a job."""
    monkeypatch.setattr(search, "_EDIT_TOGETHER", together)
    one, copy, other, last = _look(1), _look(1, copy=1), _look(2), _look(3)
    rows = [("a", one), ("b", copy), ("a", one), ("c", other), ("c", other), ("d", last)]
    dataset = await _with_looks(world, rows)
    manager = await world.person("manager")
    path = f"/datasets/{dataset.id}/duplicates/edit"
    marked = await manager.post(path, {"exact": True, "action": "add_tags", "tags": ["copy"]})
    assert marked["count"] == 2
    gone = await manager.post(path, {"action": "delete"})
    assert gone["count"] == 3 and (gone["job"] is None) == (together == 100)
    await world.run_jobs()
    left = await world.items_of(dataset)
    assert sorted(int(k[:5]) for k in left) == [0, 3, 5]
    assert (await manager.post(path, {"action": "delete"}))["count"] == 0


async def test_choosing_which_duplicates_stay(world: World):
    """Given groups of copies, those somebody chose stay, one or several, and else the first."""
    dataset = await _with_looks(world, [(checksum, None) for checksum in "aabbcc"])
    manager = await world.person("manager")
    copies = (await manager.get(f"/datasets/{dataset.id}/duplicates?exact=true"))["groups"]
    ids = {int(i["key"][:5]): i["id"] for g in copies for i in g["items"]}
    choice = {"exact": True, "keep": [_staying(True, ids[1]), _staying(True, ids[2], ids[3])]}
    path = f"/datasets/{dataset.id}/duplicates"
    assert (await manager.post(f"{path}/spare", choice))["count"] == 2
    gone = await manager.post(f"{path}/edit", choice | {"action": "delete"})
    left = await world.items_of(dataset)
    assert gone["count"] == 2 and sorted(int(k[:5]) for k in left) == [1, 2, 3, 4]


def _staying(exact: bool, *ids: str) -> dict:
    return {"exact": exact, "item_ids": ids}


async def test_a_choice_among_copies_and_among_look_alikes(world: World):
    """Given a picture with a copy, and one like it that is better: a choice is about its group.

    Choosing a copy does not let the better one go, and what goes from both groups counts once.
    """
    rows = [("a", _look(1, 1)), ("a", _look(1, 1)), ("b", _look(1))]
    dataset = await _with_looks(world, rows)
    items = [str(item.id) for _, item in sorted((await world.items_of(dataset)).items())]
    async with session() as db:
        await db.execute(update(Item).where(Item.id == items[2]).values(width=9000, height=9000))
        await db.commit()
    manager = await world.person("manager")
    path = f"/datasets/{dataset.id}/duplicates"
    assert (await manager.get(path))["spare"] == 2
    one, copy, better = items
    for keep, count in [
        ([], 2),
        ([_staying(True, one, copy)], 0),
        ([_staying(True, one)], 1),
        ([_staying(True, copy)], 1),
        ([_staying(True, copy), _staying(False, better)], 1),
        ([_staying(False, one)], 2),
    ]:
        assert (await manager.post(f"{path}/spare", {"keep": keep}))["count"] == count, keep
    await manager.post(f"{path}/edit", {"keep": [_staying(True, copy)], "action": "delete"})
    left = await world.items_of(dataset)
    assert sorted(str(i.id) for i in left.values()) == items[1:]


async def test_keeping_all_of_a_group(world: World):
    """Given a pair that looks alike, one of it with a copy: what is kept is not offered again.

    A decision about one group says nothing about the other, and both hold at the same time, also
    when another copy leads its group. A file that comes later brings only its groups back. What
    needs to know which pictures look the same still does.
    """
    rows = [("a", _look(1)), ("a", _look(1)), ("b", _look(1, 1)), ("c", _look(2)), (None, None)]
    dataset = await _with_looks(world, rows)
    items = [str(item.id) for _, item in sorted((await world.items_of(dataset)).items())]
    manager = await world.person("manager")
    path = f"/datasets/{dataset.id}/duplicates"

    async def shown() -> list[tuple[bool, list[int]]]:
        found = await manager.get(path)
        assert found["spare"] == (await manager.post(f"{path}/spare", {}))["count"]
        return [(g["exact"], [items.index(i["id"]) for i in g["items"]]) for g in found["groups"]]

    copies, alike = (True, [0, 1]), (False, [0, 2])
    assert await shown() == [copies, alike]
    first = await manager.post(f"{path}/keep", {"item_ids": [items[0], items[2]]})
    assert await shown() == [copies]
    async with session() as db:
        await db.execute(update(Item).where(Item.id == items[1]).values(width=9000, height=9000))
        await db.commit()
    assert await shown() == [(True, [1, 0])]
    second = await manager.post(f"{path}/keep", {"item_ids": items[:2]})
    assert await shown() == []
    assert (await manager.post(f"{path}/edit", {"action": "delete"}))["count"] == 0
    async with session() as db:
        assert len(await search.same_looking(db, dataset.id)) == 3
        await db.execute(
            update(Item)
            .where(Item.id == items[4])
            .values(look=_look(1, 2), phash=_hash(_look(1, 2)))
        )
        await db.commit()
    assert await shown() == [(False, [1, 2, 4])]
    [group] = (await manager.get(path))["groups"]
    assert group["stay"] == items[1:3], "what was kept stays, and only the new one could go"
    async with session() as db:
        await db.execute(update(Item).where(Item.id == items[4]).values(look=None, phash=None))
        await db.commit()
    await manager.post(f"{path}/unkeep", {"items": second["undo"]}, expect=204)
    assert await shown() == [(True, [1, 0])]
    await manager.post(f"{path}/unkeep", {"items": first["undo"]}, expect=204)
    assert await shown() == [(True, [1, 0]), (False, [1, 2])]


async def test_another_file_under_the_name_of_a_kept_one(world: World):
    """Given two copies that were kept, one gets another file: nobody decided about that one."""
    dataset = await _with_looks(world, [("a", None), ("a", None)])
    items = [str(item.id) for item in (await world.items_of(dataset)).values()]
    manager = await world.person("manager")
    path = f"/datasets/{dataset.id}"
    await manager.post(f"{path}/duplicates/keep", {"item_ids": items})
    for file, groups in [("00000", 0), ("another", 1)]:
        row = {"key": "00000.jpg", "uri": f"https://example.com/{file}.jpg"}
        await manager.post(f"{path}/items", {"items": [row]}, expect=201)
        assert (await manager.get(f"{path}/duplicates"))["group_count"] == groups


async def test_which_items_of_an_upload_were_there_before(world: World):
    """Given five new pictures, two are the same file as an earlier one, and one looks like it.

    The fourth is there twice among the new ones only, which is no news about the upload, but its
    group has files of the upload. Groups of earlier items are left out, also when deleting.
    """
    owner = await world.person("owner")
    looks = [("a", 1, 0), ("b", 2, 0), ("b", 2, 0), ("a", 1, 0), ("a", 1, 0), ("c", 1, 1)]
    looks += [("d", 3, 0), ("d", 3, 0)]
    dataset = await _with_looks(world, [(sum_, _look(n, copy=c)) for sum_, n, c in looks])
    items = [item for _, item in sorted((await world.items_of(dataset)).items())]
    path, since = f"/datasets/{dataset.id}/duplicates", items[3].id
    async with session() as db:
        await db.execute(update(Item).where(Item.id == since).values(state="processing"))
        await db.commit()
    assert (await owner.get(f"{path}/count?since={since}"))["processing"] == 1
    async with session() as db:
        await db.execute(update(Item).where(Item.id == since).values(state="ready"))
        await db.commit()
    counted = await owner.get(f"{path}/count?since={since}")
    assert counted == {"processing": 0, "copies": 2, "alike": 1}
    assert (await owner.get(path))["group_count"] == 4
    shown = await owner.get(f"{path}?since={since}")
    assert [(g["exact"], g["count"]) for g in shown["groups"]] == [(True, 3), (True, 2), (False, 2)]
    done = await owner.post(f"{path}/edit", {"action": "delete", "since": str(since)})
    assert done["count"] == 4
    left = await world.items_of(dataset)
    assert sorted(i.checksum for i in left.values()) == ["a", "b", "b", "d"]


def _alike(looks: list[bytes]) -> list[list[int]]:
    hashes = np.array([look_alike_hash(look) for look in looks], np.int64).astype(np.uint64)
    return search.look_alikes(hashes, np.frombuffer(b"".join(looks), np.uint8).reshape(-1, 288))


def test_look_alikes_are_grouped_by_scene():
    """Given copies of 60 scenes and many empty images, each group holds one scene, oldest first."""
    rng = np.random.default_rng(3)
    scenes = [*rng.integers(1, 61, 900).tolist(), *[0] * 100]
    rng.shuffle(scenes)
    empty = bytes(288)
    groups = _alike([_look(s, copy=n) if s else empty for n, s in enumerate(scenes)])
    assert all(len({scenes[n] for n in group}) == 1 for group in groups)
    assert all(group == sorted(group) for group in groups)
    assert max(groups, key=len) == [n for n, s in enumerate(scenes) if not s]
    assert sum(map(len, groups)) > 0.95 * len(scenes)
    assert _alike([]) == []


def test_only_copies_among_real_photos_look_alike():
    """Given 1,050 aerial photos and 105 smaller copies, those are found and no two photos."""
    with ZipFile(files("openannotate_server") / "samples/aerial/files.zip") as archive:
        names = [n for n in archive.namelist() if n.endswith(".webp")]
        photos = [Image.open(archive.open(name)).convert("RGB") for name in names]
    copies = []
    for photo in photos[::10]:
        file = io.BytesIO()
        ImageEnhance.Brightness(photo.resize((128, 128))).enhance(0.9).save(file, "JPEG")
        copies.append(Image.open(file))
    groups = _alike([look_of(image) for image in photos + copies])
    assert len(photos) == 1050
    assert all(copy == len(photos) + photo / 10 for photo, copy in groups)
    assert len(groups) >= 0.95 * len(copies)
