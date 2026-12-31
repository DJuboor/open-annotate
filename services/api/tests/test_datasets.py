"""Datasets: creating them, finding and changing items, facets and uploads."""

import asyncio
import csv
import io
import uuid
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import func, select, update

from openannotate_server import datasets, listing, storage
from openannotate_server import items as items_module
from openannotate_server.config import reload
from openannotate_server.db import session
from openannotate_server.models import (
    AuditEvent,
    Batch,
    Dataset,
    Item,
    Job,
    ProjectMember,
    Role,
    StorageConnection,
    Task,
)
from tests.world import Person, World


async def _upload(person: Person, dataset_id: object, *names: str) -> list[dict]:
    """Upload small files and return where they went."""
    body = {"files": [{"name": name, "size": 3} for name in names]}
    targets = await person.post(f"/datasets/{dataset_id}/uploads", body, 201)
    for target in targets:
        put = await person.client.put(target["url"], content=b"abc", headers=target["headers"])
        assert put.status_code == 204
    return targets


async def _stored(prefix: object) -> int:
    found = storage.obstore.list(storage.own().store, prefix=f"{prefix}/")
    return len(await found.collect_async())


async def _fill(dataset: Dataset, **columns) -> list[Item]:
    """Set columns of the items of a dataset. Each value is a function of the item's number."""
    async with session() as db:
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        items = list(await db.scalars(items))
        for n, item in enumerate(items):
            for name, value in columns.items():
                setattr(item, name, value(n))
        await db.commit()
    return items


async def test_the_life_of_a_dataset(world: World):
    """Given a manager, a dataset can be made, filled, changed and deleted, and all is recorded."""
    manager, viewer = await world.person("manager"), await world.person("viewer")
    path = f"/orgs/{world.org.id}/datasets"
    made = await manager.post(path, {"name": "Street", "description": "Cars"}, 201)
    assert made["item_count"] == 0 and made["modalities"] == {} and made["covers"] == []
    rows = [
        {"key": "a", "content": {"text": "Hello"}},
        {"key": "b", "content": {"messages": [{"role": "user", "content": "Hi"}]}},
        {"key": "c.jpg", "uri": "https://example.com/c.jpg"},
    ]
    one = f"/datasets/{made['id']}"
    await manager.post(f"{one}/items", {"items": rows}, 201)
    await _fill(await _get(made["id"]), thumb_key=lambda n: f"thumb-{n}" if n == 2 else None)
    [shown] = await viewer.get(path)
    assert shown["item_count"] == 3 and shown["modalities"] == {"chat": 1, "image": 1, "text": 1}
    [cover] = shown["covers"]
    assert cover["modality"] == "image" and "thumb-2" in cover["thumb_url"]

    changed = await manager.patch(one, {"name": "Roads"})
    assert changed["name"] == "Roads" and changed["description"] == "Cars"
    assert (await manager.patch(one, {"description": None}))["description"] is None
    await manager.patch(one, {"name": None}, 422)
    wrong = await manager.delete(one, 422, params={"confirm": "Street"})
    assert "'Roads'" in wrong["message"]
    await manager.delete(one, params={"confirm": "Roads"})
    await viewer.get(one, 404)
    assert await viewer.get(path) == []
    async with session() as db:
        actions = select(AuditEvent.action).where(AuditEvent.org_id == world.org.id)
        actions = list(await db.scalars(actions.order_by(AuditEvent.id)))
    assert actions == ["dataset.created", "dataset.updated", "dataset.updated", "dataset.deleted"]


async def _get(dataset_id: str) -> Dataset:
    async with session() as db:
        return await db.get_one(Dataset, uuid.UUID(dataset_id))


async def test_a_body_that_is_no_json_is_explained(world: World):
    """Given broken JSON, or JSON without its header, the answer says what to change."""
    owner = await world.person()
    path = f"/api/v1/orgs/{world.org.id}/datasets"
    is_json = {"Content-Type": "application/json"}
    broken = await owner.client.post(path, content="{'name': 'x'}", headers=is_json)
    message = (
        "The body is not JSON: Expecting property name enclosed in double quotes, at character 2"
    )
    fields = [{"path": "", "message": message}]
    assert broken.status_code == 422
    assert broken.json() == {"code": "invalid", "message": message, "fields": fields}
    as_form = {"Content-Type": "application/x-www-form-urlencoded"}
    unsaid = await owner.client.post(path, content='{"name": "x"}', headers=as_form)
    assert unsaid.status_code == 422
    assert unsaid.json()["message"] == "Send the header Content-Type: application/json"


async def test_buckets_of_others_cannot_be_used(app, world: World):
    """Given a bucket of another organization, no dataset can be connected to it."""
    owner = await world.person()
    async with World(app) as other:
        theirs = StorageConnection(org_id=other.org.id, name="s", provider="s3", bucket="b")
        body = {"name": "D", "storage_connection_id": str((await world.add(theirs)).id)}
        refused = await owner.post(f"/orgs/{world.org.id}/datasets", body, 422)
        assert refused["code"] == "no_such_storage"
        dataset = await world.dataset()
        await owner.patch(f"/datasets/{dataset.id}", body, 422)


async def test_counts_follow_changes_of_items(world: World):
    """Given a key that comes back as another kind of file, the old kind is counted no more."""
    owner = await world.person()
    dataset = await world.dataset()
    one = f"/datasets/{dataset.id}"
    for uri in ("https://example.com/a.jpg", "https://example.com/a.mp4"):
        await owner.post(f"{one}/items", {"items": [{"key": "a", "uri": uri}]}, 201)
    shown = await owner.get(one)
    assert shown["item_count"] == 1 and shown["modalities"] == {"video": 1}


async def test_adding_at_the_same_time_counts_everything(world: World):
    """Given several requests that add to one dataset at once, none fails or is forgotten."""
    owner = await world.person()
    dataset = await world.dataset()

    async def add(request: int) -> None:
        rows = [{"key": f"{request}-{n}", "content": {"text": "x"}} for n in range(50)]
        await owner.post(f"/datasets/{dataset.id}/items", {"items": rows}, 201)

    await asyncio.gather(*map(add, range(6)))
    shown = await owner.get(f"/datasets/{dataset.id}")
    assert shown["item_count"] == 300 and shown["modalities"] == {"text": 300}


async def test_paging_visits_every_item_once(world: World, monkeypatch):
    """Given more items than fit a page, both orders show all of them without repeating any."""
    monkeypatch.setattr(items_module, "_STRETCH", 2)
    viewer = await world.person("viewer")
    dataset = await world.dataset(images=7)
    values = {0: 0.5, 1: 0.1, 2: 0.9, 3: 0.5, 4: 0.3}
    items = await _fill(dataset, signals=lambda n: {"blur": values[n]} if n in values else {})
    query = f"/datasets/{dataset.id}/items/query"

    seen, after = [], None
    while True:
        page = await viewer.post(query, {"after": after, "limit": 3})
        seen += [i["key"] for i in page["items"]]
        filtered = {"after": after, "limit": 3, "filter": {"modality": "image"}}
        assert await viewer.post(query, filtered) == page
        if not (after := page["next"]):
            break
    newest = sorted(items, key=lambda i: i.id, reverse=True)
    assert seen == [i.key for i in newest]

    for sort, expected in (("blur", [1, 4]), ("-blur", [2])):
        seen = []
        for offset in range(0, 9, 3):
            body = {"sort": sort, "offset": offset, "limit": 3}
            page = await viewer.post(query, body)
            assert (page["next"] is not None) == (offset < 6)
            seen += [int(i["key"][:5]) for i in page["items"]]
        assert sorted(seen) == list(range(7)) and set(seen[5:]) == {5, 6}, "without it: last"
        assert seen[: len(expected)] == expected
    await viewer.post(query, {"sort": "blur", "after": str(items[0].id)}, 422)
    await viewer.post(query, {"offset": 3, "after": str(items[0].id)}, 422)


@pytest.mark.parametrize(
    ("wanted", "found"),
    [
        ({}, {0, 1, 2, 3}),
        ({"q": "0002"}, {2}),
        ({"tags": ["even", "all"]}, {0, 2}),
        ({"without_tags": ["even"]}, {1, 3}),
        ({"modality": "image"}, {0, 1, 2, 3}),
        ({"modality": "video"}, set()),
        ({"state": "failed"}, {3}),
        ({"metadata": {"n": 1}}, {1}),
        ({"metadata": {"n": "1"}}, set()),
        ({"metadata": {"last": True}, "tags": ["all"]}, {3}),
        ({"signals": {"blur": [0.1, 0.2]}}, {1, 2}),
        ({"signals": {"blur": [None, 0.1], "other": [0, None]}}, set()),
        ({"not_in_project": True}, {1, 2, 3}),
        ({"in_project": True}, {0}),
        ({"used": True}, {0}),
        ({"used": False}, {1, 2, 3}),
        ({"metadata": {"n": [0, 2, 9]}}, {0, 2}),
        ({"numbers": {"n": [1, 2]}}, {1, 2}),
        ({"numbers": {"typed": [2.5, None]}}, {2, 3}),
        ({"added_after": "2020-01-01T00:00:00Z"}, {0, 1, 2, 3}),
        ({"added_before": "2020-01-01T00:00:00Z"}, set()),
    ],
)
@pytest.mark.parametrize("stretch", [1, 10_000])
async def test_every_filter(world: World, monkeypatch, wanted, found, stretch):
    """Given four different items, lists and counts agree, whichever way the list is read."""
    monkeypatch.setattr(items_module, "_STRETCH", stretch)
    monkeypatch.setattr(items_module, "_STRETCH_OF_TEXTS", stretch)
    owner = await world.person()
    project = await world.project(owner, images=4)
    async with session() as db:
        first = await db.scalar(
            select(Item).join(Task).where(Task.project_id == project.id).order_by(Item.key)
        )
        dataset = await db.get_one(Dataset, first.dataset_id)
        await db.execute(
            Task.__table__.delete().where(Task.project_id == project.id, Task.item_id != first.id)
        )
        await db.commit()
    await _fill(
        dataset,
        tags=lambda n: ["all", "even"] if n % 2 == 0 else ["all"],
        meta=lambda n: {"n": n, "last": n == 3, "typed": ["007", "x", "2.5", "3"][n]},
        signals=lambda n: {"blur": n / 10},
        state=lambda n: "failed" if n == 3 else "ready",
    )
    if name := next((n for n in wanted if n.endswith("in_project")), None):
        wanted = {name: str(project.id)}
    page = await owner.post(f"/datasets/{dataset.id}/items/query", {"filter": wanted})
    assert {int(i["key"][:5]) for i in page["items"]} == found
    counted = await owner.post(f"/datasets/{dataset.id}/items/count", wanted)
    assert counted["count"] == len(found)


async def test_searching_finds_what_people_can_read(world: World):
    """Given texts and chats, words are found wherever they are said, but field names are not."""
    chat = {
        "messages": [
            {"role": "user", "content": [{"type": "text", "text": 'Say "Grüezi"'}]},
            {"role": "assistant", "content": None, "tool_calls": [
                {"id": "1", "type": "function", "function": {"name": "f", "arguments": "{zürich}"}}
            ]},
        ],
        "responses": [{"id": "a", "content": "Servus"}],
        "reference": "Moin",
    }  # fmt: skip
    viewer = await world.person("viewer")
    dataset = await world.dataset({"text": "The quick\nfox is 100% here"}, chat)

    async def found(words: str) -> list[str]:
        page = await viewer.post(f"/datasets/{dataset.id}/items/query", {"filter": {"q": words}})
        return [i["key"] for i in page["items"]]

    for words in ('"grüezi"', "zürich", "SERVUS", "moin"):
        assert await found(words) == ["chat-1"], words
    for words in ("QUICK", "100%"):
        assert await found(words) == ["text-0"], words
    for words in ("messages", "function", "role", "0_%"):
        assert await found(words) == [], words


async def test_editing_a_few_items(world: World):
    """Given a selection, tags are added and removed at once and stay sorted and unique."""
    manager, viewer = await world.person("manager"), await world.person("viewer")
    dataset = await world.dataset(images=4)
    items = await _fill(dataset, tags=lambda n: ["b"] if n == 0 else [])
    edit = f"/datasets/{dataset.id}/items/edit"
    chosen = {"item_ids": [str(i.id) for i in items[:2]]}
    body = {"items": chosen, "action": "add_tags", "tags": [" c", "a", "a"]}
    await viewer.post(edit, body, 403)
    assert (await manager.post(edit, body))["count"] == 2
    async with session() as db:
        tags = select(Item.tags).where(Item.dataset_id == dataset.id).order_by(Item.key)
        assert list(await db.scalars(tags)) == [["a", "b", "c"], ["a", "c"], [], []]
        body = {"items": {"filter": {"tags": ["a"]}}, "action": "remove_tags", "tags": ["a", "b"]}
        assert (await manager.post(edit, body))["count"] == 2
        assert list(await db.scalars(tags)) == [["c"], ["c"], [], []]
    for bad in ({"action": "add_tags"}, {"action": "delete", "tags": ["a"]}):
        await manager.post(edit, {"items": chosen} | bad, 422)
    sample = {"filter": {}, "sample": 3}
    body = {"items": sample, "action": "add_tags", "tags": ["val"]}
    assert (await manager.post(edit, body))["count"] == 3
    counted = await manager.post(f"/datasets/{dataset.id}/items/count", {"tags": ["val"]})
    assert counted["count"] == 3


async def test_editing_many_items_is_a_job(world: World, monkeypatch):
    """Given a selection too large for a request, a job edits what was there when it was asked."""
    monkeypatch.setattr(datasets, "_AT_ONCE", 3)
    manager = await world.person("manager")
    dataset = await world.dataset(images=11)
    edit = f"/datasets/{dataset.id}/items/edit"
    # The edit changes what its own filter matches, and items arrive before the job runs.
    everything = {"filter": {"without_tags": ["seen"]}}
    body = {"items": everything, "action": "add_tags", "tags": ["seen"]}
    answer = await manager.post(edit, body)
    assert answer["count"] == 11 and answer["job"]["state"] == "queued"
    late = {"items": [{"key": "late", "content": {"text": "x"}}]}
    await manager.post(f"/datasets/{dataset.id}/items", late, 201)
    await world.run_jobs()
    async with session() as db:
        job = await db.get_one(Job, uuid.UUID(answer["job"]["id"]))
        assert job.state == "succeeded" and job.result == {"items": 11}
    count = f"/datasets/{dataset.id}/items/count"
    assert (await manager.post(count, {"tags": ["seen"]}))["count"] == 11

    # A job that starts again after it stopped half way must not draw a second sample.
    sample = {"filter": {"tags": ["seen"]}, "sample": 7}
    answer = await manager.post(edit, {"items": sample, "action": "delete"})
    assert answer["count"] == 7
    real, calls = datasets.delete_items, []

    async def fails_once(*args):
        calls.append(1)
        if len(calls) == 2:
            raise RuntimeError("the worker lost its connection")
        await real(*args)

    monkeypatch.setattr(datasets, "delete_items", fails_once)
    await world.run_jobs()
    async with session() as db:
        await db.execute(update(Job).where(Job.org_id == world.org.id).values(run_at=func.now()))
        await db.commit()
    await world.run_jobs()
    shown = await manager.get(f"/datasets/{dataset.id}")
    assert shown["item_count"] == 5 and shown["modalities"] == {"image": 4, "text": 1}


async def test_setting_metadata_of_many_items(world: World):
    """Given items with metadata, chosen fields change or go, and the others stay."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=3)
    items = await _fill(dataset, meta=lambda n: {"n": n, "site": "A"})
    edit = f"/datasets/{dataset.id}/items/edit"
    chosen = {"item_ids": [str(i.id) for i in items[:2]]}
    body = {"items": chosen, "action": "set_metadata"}
    await manager.post(edit, body, 422)
    await manager.post(edit, body | {"metadata": {"split": "test", "site": None}})
    assert [i.meta for i in await _fill(dataset)] == [
        {"n": 0, "split": "test"},
        {"n": 1, "split": "test"},
        {"n": 2, "site": "A"},
    ]


async def test_an_edit_of_many_items_can_be_taken_back(world: World):
    """Given items of which some had the tag or the value, an undo leaves those as they were."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=3)
    elsewhere = await world.dataset(images=1)
    items = await _fill(
        dataset,
        tags=lambda n: ["old"] if n == 0 else [],
        meta=lambda n: {} if n == 0 else {"site": n},
    )
    path = f"/datasets/{dataset.id}/items"
    edits = [
        {"action": "add_tags", "tags": ["new", "old"]},
        {"action": "remove_tags", "tags": ["old"]},
        {"action": "set_metadata", "metadata": {"site": 1}},
        {"action": "set_metadata", "metadata": {"site": None}},
    ]
    for changed, edit in zip((3, 1, 2, 2), edits, strict=True):
        answer = await manager.post(f"{path}/edit", {"items": {"filter": {}}} | edit)
        assert len(answer["undo"]) == changed
        # Somebody goes on in between, and that stays.
        later = {"items": {"filter": {}}, "action": "add_tags", "tags": [edit["action"]]}
        await manager.post(f"{path}/edit", later)
        await manager.post(
            f"/datasets/{elsewhere.id}/items/restore", {"items": answer["undo"]}, 204
        )
        await manager.post(f"{path}/restore", {"items": answer["undo"]}, 204)
    now = await _fill(dataset)
    done = ["add_tags", "remove_tags", "set_metadata"]
    assert [i.tags for i in now] == [[*done[:1], "old", *done[1:]], done, done]
    assert [i.meta for i in now] == [i.meta for i in items]


async def test_which_items_still_match(world: World):
    """Given selected items, a filter says which are still in the list, and never others."""
    viewer = await world.person("viewer")
    dataset, other = await world.dataset(images=3), await world.dataset(images=1)
    items = await _fill(dataset, tags=lambda n: ["bad"] if n == 0 else [])
    theirs = await _fill(other)
    ids = [str(i.id) for i in (*items[:2], *theirs)]
    body = {"item_ids": ids, "filter": {"without_tags": ["bad"]}}
    assert await viewer.post(f"/datasets/{dataset.id}/items/matching", body) == ids[1:2]


async def test_any_order_and_place(world: World):
    """Given more items than fit on a page, a list can start anywhere, by name or by age."""
    viewer = await world.person("viewer")
    dataset = await world.dataset(images=5)

    async def keys(**more) -> list[int]:
        body = {"limit": 2, "offset": 1} | more
        page = await viewer.post(f"/datasets/{dataset.id}/items/query", body)
        return [int(i["key"][:5]) for i in page["items"]]

    assert await keys() == [3, 2]
    assert await keys(filter={"modality": "image"}) == [3, 2]
    assert await keys(sort="oldest") == [1, 2] and await keys(sort="name") == [1, 2]
    assert await keys(sort="-name", offset=4) == [0]
    await _fill(dataset, meta=lambda n: {} if n == 0 else {"kg": n if n < 4 else "10.5"})
    assert await keys(sort="metadata:kg", offset=0, limit=5) == [1, 2, 3, 4, 0]
    assert await keys(sort="-metadata:kg", offset=0, limit=5) == [4, 3, 2, 1, 0]


async def test_usage_says_what_would_be_lost(world: World):
    """Given items in projects, tasks and labels are counted, and names shown to who sees them.

    Only final labels count, not those of a task that still waits for a review.
    """
    owner = await world.person()
    project = await world.project(owner, images=3)
    async with session() as db:
        tasks = (await db.scalars(select(Task).where(Task.project_id == project.id))).all()
        tasks[0].annotation_count, tasks[0].state = 7, "done"
        tasks[2].annotation_count, tasks[2].state = 5, "review"
        dataset_id = (await db.get_one(Item, tasks[0].item_id)).dataset_id
        await db.commit()
    usage = f"/datasets/{dataset_id}/items/usage"
    lost = await owner.post(usage, {"filter": {}})
    assert lost == {
        "items": 3,
        "kinds": {"image": 3},
        "tasks": 3,
        "worked_on": 2,
        "labels": 7,
        "projects": [{"id": str(project.id), "name": project.name, "items": 3}],
        "tags": [],
        "looks": [],
    }
    lost = await owner.post(usage, {"item_ids": [str(tasks[1].item_id)]})
    assert (lost["items"], lost["tasks"], lost["labels"]) == (1, 1, 0)
    texts = await world.dataset({"text": "Late boat"}, {"text": "Early boat"})
    await _fill(texts, tags=lambda n: ["a", "b"] if n == 0 else ["b"])
    shown = await owner.post(f"/datasets/{texts.id}/items/usage", {"filter": {}})
    assert [look["preview"] for look in shown["looks"]] == ["Late boat", "Early boat"]
    assert shown["tags"] == [["b", 2], ["a", 1]]


async def test_uploads_are_checked_first(world: World):
    """Given a folder that is partly there, only new and changed files need to be sent."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=3)
    await _fill(
        dataset,
        size_bytes=lambda n: 3,
        state=lambda n: "failed" if n == 2 else "ready",
    )
    sizes = {
        "00000.jpg": 3,
        "00001.jpg": 4,
        "00002.jpg": 3,
        "new/a.mp4": 1,
        "a.exe": 1,
        "big.png": 3 * 1024**4,
    }
    body = {"files": [{"name": n, "size": s} for n, s in sizes.items()]}
    found = await manager.post(f"/datasets/{dataset.id}/uploads/check", body)
    assert [f["verdict"] for f in found] == [
        "same",
        "changed",
        "new",
        "new",
        "unsupported",
        "too_large",
    ]
    assert found[3]["modality"] == "video"

    # Before there is a dataset, nothing can be the same.
    fresh = await manager.post(f"/orgs/{world.org.id}/uploads/check", body)
    assert [f["verdict"] for f in fresh] == ["new"] * 4 + ["unsupported", "too_large"]


async def test_deleting_items_removes_tasks_and_files(world: World):
    """Given uploaded items in a project, deleting one takes its task and file, not shared ones."""
    owner = await world.person()
    project = await world.project(owner, images=1)
    dataset = await world.dataset()
    one, two = await _upload(owner, dataset.id, "one.jpg", "two.jpg")
    rows = [
        {"key": "one", "uri": one["uri"]},
        {"key": "two", "uri": two["uri"]},
        {"key": "two again", "uri": two["uri"]},
    ]
    await owner.post(f"/datasets/{dataset.id}/items", {"items": rows}, 201)
    batch = await world.add(Batch(project_id=project.id, name="b", task_count=3))
    items = await _fill(dataset)
    for item in items:
        await world.add_task(project, item.id, batch_id=batch.id)
    chosen = {"item_ids": [str(items[0].id), str(items[1].id)]}
    edit = {"items": chosen, "action": "delete"}
    assert (await owner.post(f"/datasets/{dataset.id}/items/edit", edit))["count"] == 2
    await world.run_jobs()
    async with session() as db:
        tasks = select(func.count()).select_from(Task).where(Task.batch_id == batch.id)
        assert await db.scalar(tasks) == 1
        assert (await db.get_one(Batch, batch.id)).task_count == 1
    assert (await world.tasks_by_dataset(project.id))[dataset.id] == 1
    assert await _stored(f"{world.org.id}/{dataset.id}") == 1, "the last item still uses two.jpg"
    # Adding the key again with another file leaves the old one without a use.
    [new] = await _upload(owner, dataset.id, "two.jpg")
    rows = [{"key": "two again", "uri": new["uri"]}]
    await owner.post(f"/datasets/{dataset.id}/items", {"items": rows}, 201)
    await world.run_jobs()
    assert await _stored(f"{world.org.id}/{dataset.id}") == 1


@pytest.mark.parametrize("sampled", [False, True])
async def test_facets_show_what_is_worth_filtering_by(world: World, monkeypatch, sampled):
    """Given fields with few values, with numbers and with ids, each is offered as it is used."""
    if sampled:
        monkeypatch.setattr(datasets, "_SAMPLE_ABOVE", 50)
        monkeypatch.setattr(datasets, "_SAMPLE_SIZE", 40)
        monkeypatch.setattr(datasets, "_MOST_VALUES", 20)
    viewer = await world.person("viewer")
    dataset = await world.dataset(images=120)
    await _fill(
        dataset,
        tags=lambda n: ["rare"] if n == 7 else ["common"] if n % 2 else [],
        meta=lambda n: {
            "site": "AB"[n % 2],
            "ok": n % 2 == 0,
            "frame": str(n),
            "id": f"x{n}",
            "list": [1],
            "no": None,
        },
        signals=lambda n: {"blur": n / 119, "flat": 1},
    )
    facets = await viewer.get(f"/datasets/{dataset.id}/facets")
    assert facets["tags"] == [["common", 59], ["rare", 1]]
    fields = {f["field"]: dict(map(tuple, f["values"])) for f in facets["metadata"]}
    assert set(fields) == {"id", "ok", "site"} and set(fields["ok"]) == {True, False}
    assert fields["id"] == {}
    [frame] = facets["numbers"]
    assert frame["name"] == "frame" and abs(sum(frame["histogram"]) - 120) <= 10
    blur, flat = facets["signals"]
    assert (blur["name"], len(blur["histogram"])) == ("blur", 20) and flat["low"] == flat["high"]
    for total in (sum(fields["site"].values()), sum(blur["histogram"]), sum(flat["histogram"])):
        assert abs(total - 120) <= 10
    if not sampled:
        assert fields["site"] == {"A": 60, "B": 60} and (blur["low"], blur["high"]) == (0, 1)
        assert blur["histogram"] == [6] * 20
    empty = await world.dataset()
    nothing = {"tags": [], "metadata": [], "numbers": [], "signals": []}
    assert await viewer.get(f"/datasets/{empty.id}/facets") == nothing


async def test_a_small_dataset_offers_its_languages_and_sorts_by_them(world: World):
    """Given 20 comments in 12 languages, each language is offered, and A to Z follows them."""
    viewer = await world.person("viewer")
    dataset = await world.dataset(images=20)
    await _fill(dataset, meta=lambda n: {"language": "abcdefghijkl"[n % 12]} if n else {})
    facets = await viewer.get(f"/datasets/{dataset.id}/facets")
    [language] = facets["metadata"]
    assert len(language["values"]) == 12 and ["b", 2] in language["values"]

    async def ordered(sort: str) -> str:
        page = await viewer.post(f"/datasets/{dataset.id}/items/query", {"sort": sort})
        return "".join(i["metadata"].get("language", "-") for i in page["items"])

    assert await ordered("metadata:language") == "abbccddeeffgghhijkl-"
    assert await ordered("-metadata:language") == "lkjihhggffeeddccbba-"


async def test_uploads_keep_folders_and_unused_files_are_deleted(world: World):
    """Given three uploads of which one becomes an item, the others are deleted later."""
    manager, viewer = await world.person("manager"), await world.person("viewer")
    dataset = await world.dataset()
    await viewer.post(f"/datasets/{dataset.id}/uploads", {"files": [{"name": "a", "size": 1}]}, 403)
    names = ("day 1/cam/ü.jpg", "../..", f"{'x' * 400}.png")
    targets = await _upload(manager, dataset.id, *names)
    assert [t["name"] for t in targets] == list(names)
    assert targets[2]["uri"].endswith("x.png")
    row = {"key": targets[0]["name"], "uri": targets[0]["uri"]}
    await manager.post(f"/datasets/{dataset.id}/items", {"items": [row]}, 201)
    folder = f"{world.org.id}/{dataset.id}"
    assert await _stored(folder) == 3

    importing = {"kind": "import", "payload": {"uri": targets[1]["uri"]}, "org_id": world.org.id}
    importing = await world.add(Job(**importing, run_at=datetime.now(UTC) + timedelta(days=9)))
    clean = select(Job).where(Job.kind == "uploads.clean", Job.state == "queued")
    clean = clean.where(Job.payload["org_id"].astext == str(world.org.id))
    for expected in (3, 1):  # an import that has not finished still needs its file
        async with session() as db:
            job = await db.scalar(clean)
            assert job.run_at > datetime.now(UTC) + timedelta(days=1)
            job.run_at = datetime.now(UTC)
            await db.commit()
        await world.run_jobs()
        assert await _stored(folder) == expected
        async with session() as db:
            (await db.get_one(Job, importing.id)).state = "succeeded"
            await db.commit()
    [item] = (await manager.post(f"/datasets/{dataset.id}/items/query"))["items"]
    detail = await manager.get(f"/items/{item['id']}")
    assert item["key"] == names[0] and (await manager.client.get(detail["url"])).content == b"abc"


async def test_an_interrupted_upload_sends_only_what_is_missing(world: World):
    """Given files that are items already, only new, changed and broken ones get an address."""
    owner, dataset = await world.person(), await world.dataset()
    names = ("same.jpg", "waiting.jpg", "changed.jpg", "broken.jpg")
    sent = await _upload(owner, dataset.id, *names)
    rows = [{"key": t["name"], "uri": t["uri"]} for t in sent]
    await owner.post(f"/datasets/{dataset.id}/items", {"items": rows}, 201)
    async with session() as db:
        for key, columns in {
            "same.jpg": {"size_bytes": 3, "state": "ready"},
            "changed.jpg": {"size_bytes": 4, "state": "ready"},
            "broken.jpg": {"state": "failed"},
        }.items():
            this_one = (Item.dataset_id == dataset.id, Item.key == key)
            await db.execute(update(Item).where(*this_one).values(**columns))
        await db.commit()
    files = [{"name": n, "size": 3} for n in (*names, "new.jpg")]
    path = f"/datasets/{dataset.id}/uploads"
    targets = await owner.post(path, {"files": files, "only_new": True}, 201)
    assert [t["name"] for t in targets] == ["changed.jpg", "broken.jpg", "new.jpg"]
    assert await owner.post(path, {"files": files[:1], "only_new": True}, 201) == []


async def test_files_over_the_limit_are_refused(world: World, monkeypatch):
    """Given a file larger than the installation takes, the answer says how large it may be."""
    monkeypatch.setenv("OA_MAX_UPLOAD_MB", "10")
    reload()
    try:
        owner = await world.person()
        dataset = await world.dataset()
        body = {"files": [{"name": "a.mp4", "size": 11 * 1024**2}]}
        refused = await owner.post(f"/datasets/{dataset.id}/uploads", body, 413)
        assert "a.mp4" in refused["message"] and "10 MB" in refused["message"]
    finally:
        monkeypatch.undo()
        reload()


async def test_an_item_shows_only_projects_the_caller_can_open(world: World):
    """Given an item in two projects, people see those they belong to and managers see both."""
    curator_role = {"key": "curator", "name": "Curator", "permissions": ["data.read"]}
    await world.add(Role(org_id=world.org.id, **curator_role))
    manager, curator = await world.person("manager"), await world.person("curator")
    first, second = await world.project(images=1), await world.project(images=1)
    async with session() as db:
        item_id = await db.scalar(select(Task.item_id).where(Task.project_id == first.id))
        db.add(Task(project_id=second.id, item_id=item_id))
        db.add(ProjectMember(project_id=second.id, user_id=curator.id))
        await db.commit()
    seen = await manager.get(f"/items/{item_id}")
    assert {u["project_id"] for u in seen["uses"]} == {str(first.id), str(second.id)}
    assert seen["url"] == "https://example.com/00000.jpg"
    seen = await curator.get(f"/items/{item_id}")
    assert [u["project_id"] for u in seen["uses"]] == [str(second.id)]
    await curator.patch(f"/items/{item_id}", {"tags": ["x"]}, 404)
    seen = await manager.patch(f"/items/{item_id}", {"tags": ["x", " x "], "metadata": {"a": 1}})
    assert seen["tags"] == ["x"] and seen["metadata"] == {"a": 1}
    seen = await manager.patch(f"/items/{item_id}", {"metadata": {"b": 2}})
    assert seen["tags"] == ["x"] and seen["metadata"] == {"b": 2}


async def test_what_postgres_cannot_store_is_replaced_or_refused(world: World):
    """Given NUL characters, broken text or NaN, rows are added without. Huge keys are refused."""
    owner = await world.person()
    dataset = await world.dataset()
    rows = r"""{"items": [
        {"key": "nul", "content": {"text": "a\u0000b"}},
        {"key": "broken", "content": {"text": "\ud800"}},
        {"key": "nan", "content": {"text": "x"}, "metadata": {"score": NaN}},
        {"key": "tag", "content": {"text": "x"}, "tags": ["LONG"]},
        {"key": "KEY", "content": {"text": "x"}},
        {"key": "good", "content": {"text": "a \\u0000 b"}}
    ]}""".replace("LONG", "t" * 300).replace("KEY", "\U0001f600" * 700)
    path, headers = f"/datasets/{dataset.id}/items", {"Content-Type": "application/json"}
    added = await owner.call("POST", path, 201, content=rows.encode(), headers=headers)
    assert added["created"] == 4 and [e["row"] for e in added["errors"]] == [3, 4]
    items = await world.items_of(dataset)
    texts = {key: item.content["text"] for key, item in items.items()}
    assert texts == {"nul": "a\ufffdb", "broken": "\ufffd", "nan": "x", "good": "a \\u0000 b"}
    assert items["nan"].meta == {"score": None}
    bad = await owner.post(f"{path}/count", {"q": "a\0"}, 422)
    assert "NUL" in bad["message"]


async def test_tags_that_tell_items_apart(world: World):
    """Given items that share a tag, the others are listed, and which come together."""
    manager = await world.person("manager")
    dataset = await world.dataset(images=4)
    async with session() as db:
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        tags = [["ship", "x"], ["ship", "night", "x"], ["park", "x"], ["x"]]
        for item, its in zip(await db.scalars(items), tags, strict=True):
            item.tags = its
        await db.commit()
    found = await manager.post(f"/datasets/{dataset.id}/items/tags", {"filter": {}})
    assert found == {
        "items": 4,
        "tagged": 3,
        "tags": [["ship", 2], ["night", 1], ["park", 1]],
        "together": [["night", "ship"]],
    }


@pytest.mark.parametrize(
    ("names", "folders"),
    [
        (["a/train/cat/1", "a/train/cat/2", "a/val/dog/1", "a/val/dog/2"], ["cat/", "dog/"]),
        (["0/1", "0/2", "1/1", "1/2", "loose"], ["0/", "1/"]),
        (["cat/1", "cat/2", "cat/3", "cat/4"], []),  # all of one kind
        (["train/1", "train/2", "Val/1", "Val/2"], []),
        (["2026-05-01/1", "2026-05-01/2", "2026-05-02/1", "2026-05-02/2"], []),
        (["mia/1", "leo/1", "ada/1", "ada/2"], []),  # one for each patient, more or less
    ],
)
async def test_folders_that_tell_items_apart(world: World, names, folders):
    """Given files without tags, the folders that people sorted them into stand in for these."""
    manager = await world.person("manager")
    dataset = await world.dataset()
    await world.add_files(dataset, {f"{name}.txt": name.encode() for name in names})
    found = await manager.post(f"/datasets/{dataset.id}/items/tags", {"filter": {}})
    assert (found["tags"], found["tagged"]) == ([[f, 2] for f in folders], 2 * len(folders))


async def test_a_list_of_items_opens_in_excel(world: World, monkeypatch):
    """Given tagged items with metadata, a CSV file has a row for each that matches, by name.

    A name that looks like a formula stays text, numbers stay numbers, and fields that only some
    items have are empty for the others.
    """
    monkeypatch.setattr(listing, "_TOGETHER", 2)
    viewer = await world.person("viewer")
    dataset = await world.dataset(images=4)
    async with session() as db:
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        a, b, c, _ = await db.scalars(items)
        a.key, a.tags, a.meta = "=a.jpg", ["harbor", "x"], {"site": "Ålesund", "Name": "A"}
        b.tags, b.meta, b.size_bytes = ["x"], {"lat": "-12.5", "lens": [1, 2]}, 512
        c.tags = ["x"]
        await db.commit()
    path = f"/api/v1/datasets/{dataset.id}/items/list.csv"
    answer = await viewer.client.post(path, json={"filter": {"tags": ["x"]}})
    assert answer.status_code == 200 and answer.content.startswith(b"\xef\xbb\xbf")
    first, *rows = csv.reader(io.StringIO(answer.content.decode("utf-8-sig"), newline=""))
    assert first[:5] == ["Name", "Tags", "Width", "Height", "Size in bytes"]
    assert first[6:] == ["lat", "lens", "Name (metadata)", "site"]
    assert sorted(r[:5] + r[6:] for r in rows) == [
        ["'=a.jpg", "harbor, x", "640", "480", "", "", "", "A", "Ålesund"],
        ["00001.jpg", "x", "640", "480", "512", "-12.5", "1, 2", "", ""],
        ["00002.jpg", "x", "640", "480", "", "", "", "", ""],
    ]
    answer = await viewer.client.post(path, json={"item_ids": [str(b.id)]})
    assert len(answer.content.splitlines()) == 2
