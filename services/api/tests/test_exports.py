"""Exports of a project, made by the job and downloaded through the API."""

import hashlib
import io
import json
import uuid
import zipfile
from typing import Any

import openpyxl
import pytest
from sqlalchemy import func, select, update

from openannotate_server import exports
from openannotate_server.db import session
from openannotate_server.exports import ExportOptions, split_of
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import ExportLabel
from openannotate_server.labels import Kind, Modality
from openannotate_server.models import (
    AuditEvent,
    Batch,
    Export,
    Item,
    Project,
    Task,
    Webhook,
    WebhookDelivery,
    new_id,
)
from openannotate_server.queue import Running
from openannotate_server.voxels import Origin
from tests.formats_help import record, write
from tests.test_quality import answer
from tests.world import CARS, Person, World, box


async def do_task(person: Person, project: Project, *labels: dict[str, Any]) -> str:
    """Take the next task and submit it with these labels. Returns the key of its item."""
    space = await person.post(f"/projects/{project.id}/next")
    body = {"base_version": space["work"]["version"], "upserts": list(labels)}
    await person.post(f"/tasks/{space['task']['id']}/submit", body)
    return space["item"]["key"]


async def make(world: World, person: Person, project: Project, format_id: str, **options) -> dict:
    """Create an export, run its job, and return it as the API shows it."""
    body = {"name": "First try", "format": format_id, "options": options}
    made = await person.post(f"/projects/{project.id}/exports", body, expect=202)
    assert made["job"]["state"] == "queued" and made["url"] is None
    await world.run_jobs()
    done = await person.get(f"/exports/{made['id']}")
    assert done["job"]["state"] == "succeeded", done["job"]["error"]
    return done


async def download(person: Person, export: dict) -> bytes:
    response = await person.client.get(export["url"], follow_redirects=True)
    assert response.status_code == 200, response.text
    return response.content


async def records_of(person: Person, export: dict) -> dict[str, dict]:
    """Return the lines of an export in our own format, by key."""
    archive = zipfile.ZipFile(io.BytesIO(await download(person, export)))
    lines = map(json.loads, archive.read("labels.jsonl").splitlines())
    return {line["key"]: line for line in lines}


async def test_an_export_from_creating_to_deleting(world: World):
    """Given finished tasks, the ZIP has their labels and files, and its whole life is on record."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3, review_percent=0)
    hook = Webhook(
        org_id=world.org.id, url="https://x.example", secret=b"", events=["export.ready"]
    )
    await world.add(hook)
    uri = await world.upload("0.jpg", b"the first picture")
    async with session() as db:
        query = select(Item).where(Item.org_id == world.org.id).order_by(Item.key).limit(2)
        first, second = await db.scalars(query)
        first.uri = uri
        second.uri = f"upload://{world.org.id}/gone.jpg"
        await db.commit()
    await do_task(owner, project, box(), box(x=64, y=48, class_id="person"))
    await do_task(owner, project, box())

    export = await make(world, owner, project, "coco", include_media=True, canary=True)
    assert (export["task_count"], export["annotation_count"]) == (2, 3)
    assert export["warnings"] == ["Files that could not be read are missing (1): images/00001.jpg"]
    response = await owner.client.get(export["url"], follow_redirects=True)
    assert response.url.path.endswith("/Street-signs-First-try.zip")
    content = response.content
    assert len(content) == export["size_bytes"]
    assert hashlib.sha256(content).hexdigest() == export["checksum"]
    archive = zipfile.ZipFile(io.BytesIO(content))
    assert archive.testzip() is None
    assert sorted(archive.namelist()) == [
        "README.txt",
        "annotations/instances.json",
        "images/00000.jpg",
    ]
    assert archive.read("images/00000.jpg") == b"the first picture"
    assert all(i.date_time[0] >= 2026 for i in archive.infolist()), "1980 is what ZIP begins with"
    coco = json.loads(archive.read("annotations/instances.json"))
    assert [i["file_name"] for i in coco["images"]] == ["00000.jpg", "00001.jpg"]
    assert [a["bbox"] for a in coco["annotations"]][1] == [64, 48, 50, 40]
    assert export["canary"] and coco["images"][0]["canary"] == export["canary"]
    readme = archive.read("README.txt").decode()
    for part in ("2 items with 3 marks", "EXIF", "pycocotools", export["canary"], "missing"):
        assert part in readme

    [listed] = await owner.get(f"/projects/{project.id}/exports")
    assert listed["id"] == export["id"] and listed["created_by"]["id"] == str(owner.id)
    await owner.delete(f"/exports/{export['id']}")
    await owner.get(f"/exports/{export['id']}", expect=404)
    async with session() as db:
        events = await db.scalars(
            select(AuditEvent).where(AuditEvent.org_id == world.org.id).order_by(AuditEvent.id)
        )
        said = [(e.action, e.detail["project"], e.detail["tasks"]) for e in events]
        assert said == [
            ("export.created", project.name, None),
            ("export.downloaded", project.name, 2),
            ("export.deleted", project.name, 2),
        ]
        [sent] = await db.scalars(
            select(WebhookDelivery).where(WebhookDelivery.webhook_id == hook.id)
        )
        assert sent.payload["export_id"] == export["id"] and sent.payload["annotation_count"] == 3


async def test_photos_of_an_iphone_come_out_as_jpeg(world: World):
    """Given a HEIC photo, files in the export are what training code opens, and named like it."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    seen = await world.upload("view.jpg", b"the same as a JPEG")
    original = await world.upload("IMG_2053.HEIC", b"the original")
    async with session() as db:
        item = await db.scalar(select(Item).where(Item.org_id == world.org.id))
        item.key, item.media_type = "IMG_2053.HEIC", "image/heic"
        item.uri, item.view_key = original, seen.removeprefix("upload://")
        await db.commit()
    await do_task(owner, project, box())
    names = {}
    for with_files in (True, False):
        export = await make(world, owner, project, "coco", include_media=with_files)
        archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
        coco = json.loads(archive.read("annotations/instances.json"))
        names[with_files] = coco["images"][0]["file_name"]
        if with_files:
            assert archive.read("images/IMG_2053.jpg") == b"the same as a JPEG"
    assert names == {True: "IMG_2053.jpg", False: "IMG_2053.HEIC"}


async def test_deleting_an_export_removes_its_file(world: World):
    """Given a link somebody kept, it leads nowhere once the export was deleted."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    await do_task(owner, project, box())
    export = await make(world, owner, project, "csv")
    response = await owner.client.get(export["url"])
    link = response.headers["location"]
    assert (await world.client().get(link)).status_code == 200, "the link itself needs no session"
    await owner.delete(f"/exports/{export['id']}")
    assert (await world.client().get(link)).status_code == 404


async def test_final_labels_are_those_of_the_reviewer(world: World):
    """Given one task a reviewer changed and one they accepted, both exports are what they saw."""
    owner = await world.person("owner")
    ada, bob = await world.person("annotator", "Ada"), await world.person("reviewer", "Bob")
    project = await world.project(ada, bob, images=2)
    mine, kept = box(), box(x=100)
    changed = await do_task(ada, project, mine)
    accepted = await do_task(ada, project, kept)
    for edit in ([mine | {"class_id": "person"}], []):
        space = await bob.post(f"/projects/{project.id}/next", {"stage": "review"})
        body = {"stage": "review", "base_version": space["work"]["version"], "upserts": edit}
        await bob.post(f"/tasks/{space['task']['id']}/accept", body)
    export = await make(world, owner, project, "openannotate", all_labels=True)
    records = await records_of(owner, export)
    [label] = records[changed]["labels"]
    assert (label["id"], label["class_id"]) == (mine["id"], "person")
    assert [x["id"] for x in records[accepted]["labels"]] == [kept["id"]]
    sets = records[changed]["label_sets"]
    assert [(s["stage"], s["user"], s["is_final"]) for s in sets] == [
        ("annotate", ada.user.email, False),
        ("review", bob.user.email, True),
    ]
    assert sets[0]["labels"][0]["class_id"] == "car", "what the first person said is kept"


async def test_label_studio_gets_what_everybody_said_when_asked(world: World):
    """Given one who labeled and one who skipped, both are in it, or it says that they are not."""
    owner = await world.person("owner")
    ada, bob = await world.person("annotator", "Ada"), await world.person("annotator", "Bob")
    project = await world.project(ada, bob, images=1, labels_per_item=2)
    space = await bob.post(f"/projects/{project.id}/next", {})
    await bob.post(f"/tasks/{space['task']['id']}/skip", {"reason": "Too dark"})
    await do_task(ada, project, box())
    states = ["done", "todo", "skipped"]
    export = await make(world, owner, project, "label_studio", all_labels=True, states=states)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    [task] = json.loads(archive.read("tasks.json"))
    said = {a["completed_by"]["email"]: a for a in task["annotations"]}
    assert {who: a["was_cancelled"] for who, a in said.items()} == {
        ada.user.email: False,
        bob.user.email: True,
    }
    readme = archive.read("README.txt").decode()
    assert "Invite the people who labeled" in readme and "1 item with 1 mark," in readme
    assert not [w for w in export["warnings"] if w.startswith("Found no finished labels")]
    export = await make(world, owner, project, "label_studio", states=states)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    [task] = json.loads(archive.read("tasks.json"))
    assert ["completed_by" in a for a in task["annotations"]] == [False]
    [forgotten] = [w for w in export["warnings"] if w.startswith("Left out who labeled")]
    assert forgotten.startswith("Left out who labeled 1 item, and second opinions")


async def test_only_the_states_that_were_asked_for(world: World):
    """Given tasks in every state, only finished ones are exported unless others are asked for."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    under_review = await do_task(owner, project, box(), box(x=99))
    async with session() as db:
        gold = await db.scalar(
            select(Task).where(Task.project_id == project.id, Task.state == "todo").limit(1)
        )
    answer = {"annotations": [box(class_id="person")]}
    await owner.put(f"/tasks/{gold.id}/gold", answer, expect=204)
    assert (await make(world, owner, project, "csv"))["task_count"] == 0
    export = await make(world, owner, project, "openannotate", states=["review"])
    records = await records_of(owner, export)
    assert list(records) == [under_review] and len(records[under_review]["labels"]) == 2
    assert export["warnings"] == [
        "Took what a person submitted last for 1 item without a final decision"
    ]
    export = await make(world, owner, project, "openannotate", states=["todo"])
    assert export["task_count"] == 1  # known answers stay out unless somebody asks for them
    export = await make(world, owner, project, "openannotate", states=["todo"], gold=True)
    records = await records_of(owner, export)
    assert sorted(len(r["labels"]) for r in records.values()) == [0, 1]
    assert export["warnings"] == ["Found no finished labels for 1 item"]


async def test_what_was_finished_since_the_last_export(world: World):
    """Given one task finished before an export and one after it, the next has only the new one."""
    owner = await world.person("owner")
    project = await world.project(owner, images=2, review_percent=0)
    await do_task(owner, project, box())
    first = await make(world, owner, project, "csv")
    new = await do_task(owner, project, box())
    since = {"finished_since": first["created_at"]}
    export = await make(world, owner, project, "openannotate", **since)
    assert list(await records_of(owner, export)) == [new]
    said = zipfile.ZipFile(io.BytesIO(await download(owner, export))).read("README.txt").decode()
    assert "whose final labels are newer than the export First try of 20" in said


async def test_a_delivery_of_some_classes_and_days(world: World):
    """Given cars, a person and a link between them, an export of cars has nothing of the rest.

    An image with only a person stays as an empty one. Work after the last day stays away.
    """
    owner = await world.person("owner")
    schema = CARS | {
        "relations": [
            {"id": "drives", "name": "Drives", "source": ["person"]},
            {"id": "behind", "name": "Is behind", "source": ["car", "person"], "target": ["car"]},
        ]
    }
    project = await world.project(owner, images=3, review_percent=0, schema=schema)
    front, back, driver = box(), box(80), box(20, class_id="person")

    def link(class_id: str, source: dict, target: dict) -> dict[str, Any]:
        data = {"source": source["id"], "target": target["id"]}
        return {"id": str(uuid.uuid4()), "class_id": class_id, "kind": "relation", "data": data}

    links = [link("behind", back, front), link("behind", driver, front)]
    full = await do_task(owner, project, front, back, driver, *links)
    empty = await do_task(owner, project, box(class_id="person"))
    await do_task(owner, project, box())
    async with session() as db:
        last = await db.scalar(select(func.max(Task.completed_at)))

    chosen = {"classes": ["car"], "finished_until": last.isoformat()}
    path = f"/projects/{project.id}/exports"
    body = {"format": "coco", "options": chosen}
    preview = await owner.post(f"{path}/preview", body)
    assert (preview["items"], preview["labels"], preview["empty"]) == (2, 2, 1)

    export = await make(world, owner, project, "openannotate", **chosen)
    assert (export["task_count"], export["annotation_count"]) == (2, 3)
    assert export["options"]["classes"] == ["car"]
    records = await records_of(owner, export)
    assert {k: [x["class_id"] for x in r["labels"]] for k, r in records.items()} == {
        full: ["car", "car", "behind"],
        empty: [],
    }
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    written = json.loads(archive.read("schema.json"))
    assert [c["id"] for c in written["classes"]] == ["car"]
    assert [(r["id"], r["source"]) for r in written["relations"]] == [("behind", ["car"])]
    assert "only the labels of these classes: Car" in archive.read("README.txt").decode()

    coco = await make(world, owner, project, "coco", **chosen)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, coco)))
    file = next(json.loads(archive.read(n)) for n in archive.namelist() if n.endswith(".json"))
    assert ([c["name"] for c in file["categories"]], len(file["images"])) == (["Car"], 2)

    body["options"] = {"classes": ["person", "bus"]}
    refused = await owner.post(f"{path}/preview", body, expect=422)
    assert refused["message"] == "This project has no class bus. Choose from car, person"


async def test_a_preview_says_what_a_format_loses_and_shows_its_files(world: World):
    """Given a turned box, a preview names the loss and shows the file, and makes no export."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    turned = box() | {"data": {"x": 1, "y": 2, "w": 30, "h": 40, "r": 30}}
    await do_task(owner, project, turned)
    options = {"states": ["review", "todo"], "splits": [{"name": "train", "share": 1}]}
    path = f"/projects/{project.id}/exports/preview"
    found = await owner.post(path, {"format": "voc", "options": options})
    assert (found["items"], found["checked"], found["labels"]) == (3, 3, 1)
    assert "Rotation was dropped from 1 box" in found["warnings"]
    assert found["splits"] == {"train": 3}
    assert "<annotation>" in found["files"][0]["text"]
    async with session() as db:
        await db.execute(update(Item).values(size_bytes=1000))
        await db.commit()
    with_files = options | {"include_media": True}
    larger = await owner.post(path, {"format": "voc", "options": with_files})
    assert 0 < found["bytes"] < larger["bytes"] - 2500  # the time in the archive moves it a little
    assert (larger["media_bytes"], larger["media_is_here"]) == (3000, False)
    async with session() as db:
        mine = Item.id.in_(select(Task.item_id).where(Task.project_id == project.id))
        await db.execute(update(Item).where(mine).values(uri=func.concat("upload://a/", Item.key)))
        await db.commit()
    assert (await owner.post(path, {"format": "voc", "options": options}))["media_is_here"]
    assert await owner.get(f"/projects/{project.id}/exports") == []


async def test_labels_are_counted_as_they_are_in_the_file(world: World):
    """Given two boxes and an answer, page, list and README count them apart, and only what is in
    the file: COCO has no place for the answer, and ours has.
    """
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    await do_task(owner, project, box(), box(), answer(False))
    options = {"states": ["review"]}
    path = f"/projects/{project.id}/exports/preview"
    found = await owner.post(path, {"format": "coco", "options": options})
    ours = await make(world, owner, project, "openannotate", **options)
    assert (ours["annotation_count"], ours["answer_count"]) == (3, 1)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, ours)))
    assert "1 item with 2 marks and 1 answer," in archive.read("README.txt").decode()
    export = await make(world, owner, project, "coco", **options)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    [name] = [n for n in archive.namelist() if n.endswith(".json")]
    assert len(json.loads(archive.read(name))["annotations"]) == 2
    assert (found["labels"], export["annotation_count"]) == (2, 2)
    assert (found["answers"], export["answer_count"]) == (0, 0)
    assert "with 2 marks," in archive.read("README.txt").decode()
    assert "Left out 1 answer, which this format has no place for" in export["warnings"]


async def test_a_preview_shows_the_table_of_answers_first(world: World):
    """Given an answered image with tags, the preview begins with the first rows of the workbook."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    async with session() as db:
        item = await db.scalar(select(Item).join(Task).where(Task.project_id == project.id))
        item.tags = ["harbor", "night"]
        await db.commit()
    await do_task(owner, project, answer(False))
    body = {"format": "classification", "options": {"states": ["review"]}}
    first, *others = (await owner.post(f"/projects/{project.id}/exports/preview", body))["files"]
    assert first["name"] == "answers.xlsx"
    assert first["rows"][1][0] == "00000.jpg" and "No" in first["rows"][1]
    assert "Tags" in first["rows"][0] and "harbor, night" in first["rows"][1]
    assert [f["name"].rpartition(".")[2] for f in others] == ["jsonl", "csv"]
    assert "harbor|night" in others[1]["text"]


async def test_an_export_says_what_the_names_of_its_folders_mean(world: World):
    """Given a question in Japanese, whose id says nothing, README.txt has it in full.

    Options are named where their id is another word. Our own format has schema.json for that.
    """
    owner = await world.person("owner")
    options = [{"id": "option_1", "name": "良い"}, {"id": "bad", "name": "Bad"}]
    question = {"id": "id_2", "title": "気分", "type": "select", "options": options}
    project = await world.project(owner, images=1, schema={"questions": [question]})
    await do_task(owner, project, answer("option_1", "id_2"))
    said = {}
    for name in ("classification", "openannotate"):
        export = await make(world, owner, project, name, states=["review"])
        archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
        said[name] = archive.read("README.txt").decode()
    assert "\nid_2: 気分\n    option_1: 良い\n" in said["classification"]
    assert "bad:" not in said["classification"] and "気分" not in said["openannotate"]


async def test_suggestions_come_along_where_nobody_labeled(world: World):
    """Given a suggestion for every item and one that a person corrected, theirs is kept."""
    owner = await world.person("owner")
    project = await world.project(owner, images=2)
    rows = "image,class,x,y,width,height\n00000.jpg,car,1,1,9,9\n00001.jpg,car,1,1,9,9\n"
    body = {"uri": await world.upload("a.csv", rows), "format": "csv", "origin": "detector"}
    await owner.post(f"/projects/{project.id}/label-imports", body, expect=202)
    await world.run_jobs()
    done = await do_task(owner, project, box(x=77))
    states = ["todo", "review"]
    export = await make(world, owner, project, "openannotate", states=states, suggestions=True)
    records = await records_of(owner, export)
    found = {key: [x["data"]["x"] for x in r["labels"]] for key, r in records.items()}
    assert 77 in found.pop(done)
    assert list(found.values()) == [[1]]


async def test_an_export_is_one_moment_in_time(world: World, monkeypatch):
    """Given a task that is finished while an export is made, the export does not have it."""
    monkeypatch.setattr(exports, "_TASKS", 1)
    owner = await world.person("owner")
    project = await world.project(owner, images=3, review_percent=0)
    await do_task(owner, project, box())
    await do_task(owner, project, box())
    report = Running.progress

    async def finish_another(self: Running, *args: Any) -> None:
        async with session() as db:
            tasks = update(Task).where(Task.project_id == project.id)
            await db.execute(tasks.values(state="done", annotation_count=50))
            await db.commit()
        await report(self, *args)

    monkeypatch.setattr(Running, "progress", finish_another)
    assert (await make(world, owner, project, "csv"))["task_count"] == 2


def test_splits_follow_their_shares_and_never_move():
    """Given many keys, splits have about their share, and only the seed changes who is where."""
    shares = [
        {"name": "train", "share": 0.7},
        {"name": "val", "share": 0.2},
        {"name": "test", "share": 0.1},
    ]
    options = ExportOptions.model_validate({"splits": shares})
    keys = [f"{i}.jpg" for i in range(10_000)]
    found = [split_of(options, k) for k in keys]
    assert found.count("train") == pytest.approx(7000, abs=200)
    assert found.count("test") == pytest.approx(1000, abs=150)
    assert [split_of(options, k) for k in keys[:100]] == found[:100]
    other = options.model_copy(update={"seed": 1})
    assert [split_of(other, k) for k in keys] != found


async def test_two_items_with_one_name_get_two_files(world: World):
    """Given the same file name in two datasets, labels do not overwrite each other."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    other = await world.dataset(images=1)
    async with session() as db:
        item_id = await db.scalar(select(Item.id).where(Item.dataset_id == other.id))
    await world.add_task(project, item_id)
    await do_task(owner, project, box(x=1))
    await do_task(owner, project, box(x=2))
    export = await make(world, owner, project, "yolo")
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    names = [n for n in archive.namelist() if n.startswith("labels/")]
    assert names == ["labels/train/00000.txt", "labels/train/00000-2.txt"]
    assert "Renamed 1 file because another has the same name" in export["warnings"]


async def test_what_cannot_be_exported_is_refused_at_once(world: World):
    """Given options that make no sense, creating the export explains which."""
    owner, annotator = await world.person("owner"), await world.person("annotator")
    project = await world.project(annotator, images=1)
    elsewhere = await world.add(Batch(project_id=(await world.project()).id, name="b"))
    path = f"/projects/{project.id}/exports"
    halves = [{"name": "train", "share": 0.5}, {"name": "val", "share": 0.4}]
    for format_id, options, words in [
        ("mot", {}, "classification (Table of answers: Excel, CSV and JSON Lines), coco ("),
        ("nothing", {}, "nothing cannot export"),
        ("coco", {"all_labels": True}, "COCO JSON has one set of labels"),
        ("coco", {"splits": halves}, "add up to 0.9, not to 1"),
        ("coco", {"batch_ids": [str(elsewhere.id)]}, "not in this project"),
    ]:
        body = {"name": "x", "format": format_id, "options": options}
        problem = await owner.post(path, body, expect=422)
        assert words in problem["message"]
    await annotator.post(path, {"name": "x", "format": "coco"}, expect=403)


@pytest.mark.parametrize("wanted", ["csv", "Excel", "xlsx"])
async def test_a_kind_of_file_is_enough_where_one_format_writes_it(world: World, wanted: str):
    """Given a project with texts, asking for a table gives the format that writes one."""
    owner = await world.person("owner")
    project = await world.project(owner, contents=({"text": "Hello"},))
    body = {"name": "x", "format": wanted}
    made = await owner.post(f"/projects/{project.id}/exports", body, expect=202)
    assert made["format"] == "classification"


async def test_an_export_that_is_deleted_while_it_is_made_leaves_nothing(world: World, monkeypatch):
    """Given an export deleted before its job ends, no file stays behind."""
    import obstore

    from openannotate_server.storage import own

    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    await do_task(owner, project, box())
    made = await owner.post(f"/projects/{project.id}/exports", {"name": "x", "format": "csv"}, 202)
    upload = obstore.put_async

    async def delete_first(*args: Any, **kwargs: Any) -> Any:
        async with session() as db:
            await db.delete(await db.get_one(Export, uuid.UUID(made["id"])))
            await db.commit()
        return await upload(*args, **kwargs)

    monkeypatch.setattr(exports.obstore, "put_async", delete_first)
    await world.run_jobs()
    prefix = f"{world.org.id}/{project.id}/"
    assert [f async for f in obstore.list(own().store, prefix=prefix)] == []


async def test_formats_are_listed_with_what_they_can_do(world: World):
    """Given the list of formats, ours comes first and is the lossless one."""
    owner = await world.person("owner")
    found = {f["id"]: f for f in await owner.get("/formats")}
    assert next(iter(found)) == "openannotate" and found["openannotate"]["lossless"]
    both = {
        "openannotate",
        "coco",
        "yolo",
        "voc",
        "labelme",
        "cvat",
        "csv",
        "mot",
        "davis",
        "kitti",
        "masks",
        "imagefolder",
        "classification",
    }
    assert all(found[f]["can_export"] and found[f]["can_import"] for f in both)
    assert not found["via"]["can_export"]


FACTS: dict[str, dict[str, Any]] = {
    "image": {"width": 640, "height": 480},
    "document": {"width": 612, "height": 792, "page_count": 2},
    "video": {"width": 640, "height": 480, "duration_ms": 1000, "fps": 25.0, "frame_count": 25},
    "audio": {"duration_ms": 1000},
    "text": {"content": {"text": "Nobody marked anything."}},
    "chat": {
        "content": {
            "messages": [{"role": "user", "content": "Hi"}],
            "responses": [{"id": "a", "content": "Hello"}, {"id": "b", "content": "Hey"}],
        }
    },
    "pointcloud": {},
    "series": {
        "series": {
            "axis": {"kind": "time", "name": "t", "unit": "s", "ms": 1000, "start": 0},
            "channels": [{"name": "x", "unit": "mV", "clock": 0}],
            "clocks": [{"count": 100, "step": 10, "gap": None}],
            "length": 1000,
            "reversed": False,
        }
    },
    "volume": {
        "width": 48,
        "height": 40,
        "frame_count": 6,
        "origin": Origin(width=48, height=40, slices=6),
    },
}


@pytest.mark.parametrize(
    "format_id", [f.id for f in FORMATS.values() if f.writer and Modality.CHAT in f.modalities]
)
def test_every_format_takes_answers_about_criteria(format_id: str):
    """Given a response that was judged by the criteria of its prompt, no format fails."""
    met = {"id": "met", "title": "Does it?", "type": "boolean", "scope": "criterion"}
    chat = {
        "messages": [{"role": "user", "content": "Hi"}],
        "responses": [{"id": "a", "content": "Hello"}],
        "rubric": [{"id": "c1", "criterion": "Greets back", "points": 2}],
    }
    about = {"value": True, "target": "responses/a/criteria/c1"}
    label = ExportLabel(new_id(), "met", Kind.ANSWER, about)
    written = write(format_id, {"questions": [met]}, record("chat", label, content=chat))
    if format_id == "classification":
        [sheet] = openpyxl.load_workbook(written.folder / "answers.xlsx").worksheets[:1]
        said = {str(cell) for row in sheet.values for cell in row}
        assert "Response A, criterion “Greets back”" in said


async def test_pairs_that_few_agree_on_stay_out(world: World):
    """Given two people who agree about one pair and not about another, the votes go into the file.

    With a choice, only the pair on which both agree is there, and a question that cannot say that
    neither is good enough is refused.
    """
    owner, ann = await world.person(), await world.person("annotator")
    chat = {
        "messages": [{"role": "user", "content": "Hi"}],
        "responses": [{"id": "a", "content": "Hello"}, {"id": "b", "content": "No"}],
    }
    better = {"id": "better", "title": "Better?", "type": "preference", "required": True}
    rules = {"labels_per_item": 2, "review_percent": 0}
    project = await world.project(
        ann, contents=(chat, chat), schema={"questions": [better]}, **rules
    )

    def prefers(value: int) -> dict[str, Any]:
        about = {"class_id": "better", "kind": "answer", "data": {"value": value}}
        return {"id": str(new_id())} | about

    for person, values in ((owner, (-1, -2)), (ann, (-3, 1))):
        for value in values:
            await do_task(person, project, prefers(value))

    async def votes(**options: Any) -> list[tuple[int, int]]:
        made = await make(world, owner, project, "trl_preference", **options)
        with zipfile.ZipFile(io.BytesIO(await download(owner, made))) as archive:
            lines = archive.read("jsonl/train.jsonl").splitlines()
        rows = [json.loads(line) for line in lines]
        return sorted((r["votes_chosen"], r["votes_rejected"]) for r in rows)

    assert await votes() == [(1, 1), (2, 0)]
    assert await votes(min_votes=2) == [(2, 0)]
    body = {"name": "x", "format": "trl_preference", "options": {"leave_out_if": "better"}}
    refused = await owner.post(f"/projects/{project.id}/exports", body, expect=422)
    assert "no yes or no question" in refused["message"]


@pytest.mark.parametrize("format_id", [f.id for f in FORMATS.values() if f.writer])
def test_every_format_takes_items_without_labels(format_id: str):
    """Given items on which nobody found anything to label, no format fails."""
    schema = {
        "classes": [{"id": "car", "name": "Car", "color": "#111111", "kinds": ["bbox", "span"]}],
        "questions": [{"id": "better", "title": "Which is better?", "type": "preference"}],
    }
    for modality in FORMATS[format_id].modalities:
        write(format_id, schema, record(modality, **FACTS[modality]))
