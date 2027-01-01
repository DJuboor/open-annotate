"""Adding items to datasets and finding them again."""

from sqlalchemy import select

from openannotate_server.api.tasks import item_view
from openannotate_server.db import session
from openannotate_server.items import (
    BesideIn,
    ItemFilter,
    ItemIn,
    Selection,
    add_items,
    media_type_of,
    modality_of,
    preview_of,
    reply_of,
    selected,
)
from openannotate_server.models import Dataset, Item, Job
from tests.world import World


async def _find(dataset: Dataset, **wanted) -> set[str]:
    """Return the keys of the items a filter matches."""
    async with session() as db:
        ids = select(Item.key).where(
            Item.id.in_(selected(dataset.id, Selection(filter=ItemFilter(**wanted))))
        )
        return set(await db.scalars(ids))


def test_a_chat_shows_what_is_asked_and_how_the_answer_begins():
    """Given one answer, several or none, a card has the last question and how it is answered."""
    ask = {"role": "user", "content": "And in winter?"}
    before = [{"role": "user", "content": "Hi"}, {"role": "assistant", "content": "Hello"}]
    call = {"role": "assistant", "content": None, "tool_calls": []}
    said = {"role": "assistant", "content": [{"type": "text", "text": "Snow."}]}
    shown = {"messages": [*before, ask, call, said]}
    assert (preview_of(shown), reply_of(shown)) == ("And in winter?", "Snow.")
    two = {"messages": [*before, ask], "responses": [{"content": "Ice"}, {"content": "Rain"}]}
    assert (preview_of(two), reply_of(two)) == ("And in winter?", "Ice")
    assert reply_of({"messages": [*before, ask]}) is None and reply_of({"text": "Ice"}) is None


async def test_a_recording_in_a_list_has_a_link_to_play_it(world: World):
    """Given a recording and a picture, only the recording has one."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=1)
    new = {"items": [{"key": "a.mp3", "uri": "https://example.com/a.mp3"}]}
    await manager.post(f"/datasets/{dataset.id}/items", new, expect=201)
    page = await manager.post(f"/datasets/{dataset.id}/items/query", {})
    links = {item["key"]: item["sound_url"] for item in page["items"]}
    assert links == {"00000.jpg": None, "a.mp3": "https://example.com/a.mp3"}


async def test_adding_twice_updates_and_reports_bad_rows(world: World):
    """Given rows that are new, repeated or wrong, each is added, updated or explained."""
    dataset = await world.dataset()
    upload = f"upload://{world.org.id}/x/cat.jpg"
    rows = [
        ItemIn(key="cat.jpg", uri=upload, metadata={"site": "A"}, tags=["day", " day "]),
        ItemIn(key="hello", content={"text": "Hello there"}),
        ItemIn(key="chat", content={"messages": [{"role": "user", "content": "Hi"}]}),
        ItemIn(key="empty", content={"messages": []}),
        ItemIn(key="theirs.jpg", uri="upload://another-org/x/dog.jpg"),
        ItemIn(key="sneaky.jpg", uri=f"upload://{world.org.id}/../another-org/dog.jpg"),
        ItemIn(key="bucket.jpg", uri="s3://not-connected/dog.jpg"),
        ItemIn(key="notes.xyz", uri="https://example.com/notes.xyz"),
        ItemIn(key="hello", content={"text": "Again"}),
    ]
    async with session() as db:
        dataset = await db.get_one(Dataset, dataset.id)
        added = await add_items(db, dataset, rows)
        await db.commit()
        assert (added.created, added.updated) == (3, 0)
        assert [e.row for e in added.errors] == [3, 4, 5, 6, 7, 8]
        jobs = select(Job).where(Job.org_id == world.org.id, Job.kind == "items.process")
        assert len((await db.scalars(jobs)).all()) == 1

        change = ItemIn(key="cat.jpg", uri=upload, metadata={"camera": 2}, tags=["wet"])
        added = await add_items(db, dataset, [change])
        await db.commit()
        assert (added.created, added.updated) == (0, 1)
        item = await db.scalar(
            select(Item).where(Item.dataset_id == dataset.id, Item.key == "cat.jpg")
        )
        assert item.meta == {"site": "A", "camera": 2} and item.tags == ["day", "wet"]
        await db.refresh(dataset)
        assert dataset.item_count == 3


async def test_what_lies_beside_an_item_fits_its_kind(world: World):
    """Given other scans of a patient, an editor gets them too. What it cannot show is refused."""
    dataset = await world.dataset()
    scan = {"modality": "volume", "uri": f"upload://{world.org.id}/x/a.nii"}
    picture = {"uri": f"upload://{world.org.id}/x/cat.jpg"}
    ct = BesideIn(name="CT", key="ct")
    camera = BesideIn(name="Front", uri=f"upload://{world.org.id}/x/a.mp4")
    rows = [
        ItemIn(key="pet", **scan, beside=[ct, BesideIn(name="MR", key="mr")]),
        ItemIn(key="ct", **scan),
        ItemIn(key="twice", **scan, beside=[ct, ct]),
        ItemIn(key="camera", **scan, beside=[camera]),
        ItemIn(key="cat", **picture, beside=[ct]),
        ItemIn(key="text", content={"text": "Hello"}, beside=[camera]),
    ]
    async with session() as db:
        added = await add_items(db, await db.get_one(Dataset, dataset.id), rows)
        await db.commit()
        assert [e.row for e in added.errors] == [2, 3, 4, 5]
        items = {i.key: i for i in await db.scalars(select(Item)) if i.dataset_id == dataset.id}
        shown = (await item_view(db, items["pet"].id, None)).beside
        assert [(b.name, b.item_id) for b in shown] == [("CT", items["ct"].id), ("MR", None)]
        assert shown[1].error == "mr is not in the dataset"


async def test_filters_combine(world: World):
    """Given items that differ, every condition of a filter narrows the result."""
    dataset = await world.dataset(images=3)
    async with session() as db:
        items = (await db.scalars(select(Item).where(Item.dataset_id == dataset.id))).all()
        for n, item in enumerate(sorted(items, key=lambda i: i.key)):
            item.tags = ["even"] if n % 2 == 0 else ["odd"]
            item.meta = {"site": "A" if n < 2 else "B", "n": n}
            item.signals = {"brightness": n / 10}
        await db.commit()
    every = {"00000.jpg", "00001.jpg", "00002.jpg"}
    assert await _find(dataset) == every
    assert await _find(dataset, q="0001") == {"00001.jpg"}
    assert await _find(dataset, q="%") == set(), "wildcards mean themselves"
    assert await _find(dataset, tags=["even"]) == {"00000.jpg", "00002.jpg"}
    assert await _find(dataset, without_tags=["even"]) == {"00001.jpg"}
    assert await _find(dataset, metadata={"site": "A"}, tags=["even"]) == {"00000.jpg"}
    assert await _find(dataset, signals={"brightness": (0.1, None)}) == every - {"00000.jpg"}


def test_file_types_are_recognized():
    """Given common file names, the kind of item follows from the extension."""
    kinds = {
        n: modality_of(media_type_of(n))
        for n in (
            "a.JPG",
            "a.mp4",
            "a.wav",
            "a.pdf",
            "a.pcd",
            "a.txt",
            "a.jpg?sig=1",
            "a.zip",
            "a.docx",
            "a.exe",
        )
    }
    assert list(kinds.values()) == [
        "image",
        "video",
        "audio",
        "document",
        "pointcloud",
        "text",
        "image",
        "pointcloud",  # the scans of a drive
        "text",
        None,
    ]
