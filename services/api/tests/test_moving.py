"""Moving in from other tools: one file becomes a dataset, a label schema and a project."""

import io
import json
import uuid
import zipfile
from typing import Any

import numpy as np
import openpyxl
import tifffile
from PIL import Image
from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.formats.base import ImportItem
from openannotate_server.models import Dataset, Item, Job, Project
from openannotate_server.moving import Media
from tests.test_exports import do_task, download, make, records_of
from tests.world import Person, World, box


def picture(width: int = 200, height: int = 100) -> bytes:
    out = io.BytesIO()
    Image.effect_noise((width, height), 40).convert("RGB").save(out, "JPEG")
    return out.getvalue()


def mosaic() -> bytes:
    """Return a GeoTIFF of 100 pixels in degrees, whose top left corner is at 0° E, 0.001° N."""
    out = io.BytesIO()
    keys = (1, 1, 0, 2, 1024, 0, 1, 2, 2048, 0, 1, 4326)
    tags = [
        (33550, "d", 3, (0.00001, 0.00001, 0), True),
        (33922, "d", 6, (0, 0, 0, 0, 0.001, 0), True),
        (34735, "H", 12, keys, True),
    ]
    pixels = np.random.default_rng(0).integers(0, 255, (100, 100, 3), np.uint8)
    tifffile.imwrite(out, pixels, photometric="rgb", extratags=tags)
    return out.getvalue()


def packed(files: dict[str, Any]) -> bytes:
    """Return a ZIP. What is neither text nor bytes is written as JSON."""
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w") as archive:
        for name, content in files.items():
            is_raw = isinstance(content, str | bytes)
            archive.writestr(name, content if is_raw else json.dumps(content))
    return out.getvalue()


async def look(world: World, person: Person, files: dict[str, Any], **more: Any) -> dict[str, Any]:
    uri = await world.upload("export.zip", packed(files))
    return await person.post(f"/orgs/{world.org.id}/move-in/preview", {"uri": uri} | more)


async def move(
    world: World, person: Person, files: dict[str, Any], state: str = "succeeded", **more: Any
) -> dict[str, Any]:
    """Move in with a ZIP of these files. Returns the result of the job, or its error."""
    uri = await world.upload("export.zip", packed(files))
    body = {"uri": uri, "name": "Moved"} | more
    made = await person.post(f"/orgs/{world.org.id}/move-in", body, expect=202)
    await world.run_jobs()
    async with session() as db:
        job = await db.get_one(Job, uuid.UUID(made["id"]))
    assert job.state == state, job.error
    return job.result or {"error": job.error}


async def everything(world: World, owner: Person, moved: dict[str, Any]) -> dict[str, dict]:
    """Return the records of a project by key, with suggestions where nobody labeled."""
    async with session() as db:
        project = await db.get_one(Project, uuid.UUID(moved["project_id"]))
    options = {"states": ["todo", "review", "done"], "suggestions": True}
    return await records_of(owner, await make(world, owner, project, "openannotate", **options))


BOXES = """<View>
  <Image name="img" value="$image"/>
  <RectangleLabels name="tag" toName="img">
    <Label value="Car" background="#ff0000"/><Label value="Bus" background="blue"/>
  </RectangleLabels>
</View>"""


def region(name: str, **more: Any) -> dict[str, Any]:
    value = {"x": 10, "y": 20, "width": 50, "height": 40, "rotation": 0, "rectanglelabels": [name]}
    size = {"original_width": 200, "original_height": 100, "image_rotation": 0}
    return {"id": "r1", "from_name": "tag", "to_name": "img", "type": "rectanglelabels"} | (
        size | {"value": value} | more
    )


async def test_a_project_of_label_studio_with_boxes(world: World):
    """Given uploads, an address and tasks in every state, each becomes what it was."""
    owner = await world.person("owner")
    tasks = [
        {"id": 1, "data": {"image": "/data/upload/3/1a2b3c4d-one.jpg", "site": "north"}}
        | {"annotations": [{"result": [region("Car")]}]},
        {"id": 2, "data": {"image": "/data/upload/3/1a2b3c4e-two.jpg"}, "annotations": []}
        | {"predictions": [{"score": 0.7, "result": [region("Bus")]}]},
        {"id": 3, "data": {"image": "/data/upload/3/1a2b3c4f-three.jpg"}, "annotations": []},
        {"id": 4, "data": {"image": "/data/upload/3/1a2b3c50-gone.jpg"}}
        | {"annotations": [{"result": [region("Car")]}]},
    ]
    files = {"project.json": tasks, "config.xml": BOXES}
    names = ["media/1a2b3c4d-one.jpg", "media/two.jpg", "media/three.jpg", "media/other.jpg"]
    found = await look(world, owner, files, pictures=names)
    assert (found["format"], found["modality"]) == ("label_studio", "image")
    counts = ("items", "finished", "suggested", "empty_items", "unlisted", "missing", "labels")
    assert [found[c] for c in counts] == [4, 1, 1, 1, 1, 1, 2]
    assert found["missing_examples"] == ["gone.jpg"]
    assert [c["color"] for c in found["label_schema"]["classes"]] == ["#FF0000", "#0000FF"]

    schema = found["label_schema"]
    schema["classes"][0]["name"] = "Automobile"  # what people corrected in the preview
    media = await world.upload("media.zip", packed(dict.fromkeys(names, picture())))
    moved = await move(world, owner, files, media_uris=[media], label_schema=schema)
    assert (moved["items"], moved["finished"], moved["suggested"]) == (4, 1, 1)
    assert "Left out 1 item whose file did not come along" in moved["problems"][0]
    records = await everything(world, owner, moved)
    one = records["one.jpg"]
    assert one["labels"][0]["data"] == {"x": 20, "y": 20, "w": 100, "h": 40, "r": 0}
    assert one["item"]["metadata"] == {"site": "north"} and one["completed_at"]
    assert records["two.jpg"]["labels"][0]["confidence"] == 0.7
    assert not records["two.jpg"]["completed_at"] and records["three.jpg"]["labels"] == []
    project = await owner.get(f"/projects/{moved['project_id']}")
    assert [c["name"] for c in project["label_schema"]["classes"]] == ["Automobile", "Bus"]
    assert (project["progress"]["done"], project["progress"]["total"]) == (1, 4)


async def test_what_people_typed_stays_a_field_to_type_in(world: World):
    """Given an export without its setup, a remark that a few people wrote is no choice, and what
    has only the number of a prediction is named.
    """
    owner = await world.person("owner")
    shared = {"id": "a", "to_name": "image"}
    said = [
        shared | {"from_name": "light", "type": "choices", "value": {"choices": ["Dark"]}},
        shared | {"from_name": "remark", "type": "textarea", "value": {"text": ["Too far away"]}},
    ]
    tasks = [
        {"id": n, "data": {"image": f"/data/upload/3/1a2b3c4d-{n}.jpg"}, "predictions": [50 + n]}
        | {"annotations": [{"result": said}] if n < 4 else []}
        for n in range(1, 6)
    ]
    found = await look(world, owner, {"project.json": tasks}, pictures=["1.jpg"])
    light, remark = found["label_schema"]["questions"]
    assert light["type"] == "select" and [o["name"] for o in light["options"]] == ["Dark"]
    assert remark["type"] == "text"
    left_out = " ".join(found["problems"])
    assert "3 predictions of tasks that people labeled" in left_out
    assert "2 predictions, because the file has only their numbers" in left_out


async def test_a_move_keeps_who_labeled_what(world: World):
    """Given one person for each picture, everybody keeps their labels, and the same is finished.

    The preview says who it knows. Those whom somebody names there are asked for no more later.
    """
    owner = await world.person("owner")
    jo = await world.person("annotator", name="Jo")

    def made(who: Any, *results: Any) -> dict[str, Any]:
        return {"annotations": [{"completed_by": who, "result": list(results)}]}

    whos = (6, 6, 9, {"email": jo.user.email}, 6)
    tasks = [
        {"id": n, "data": {"image": f"/data/upload/3/1a2b3c4d-{n}.jpg"}}
        | made(who, *([region("Car")] if n < 4 else []))
        for n, who in enumerate(whos)
    ]
    # The same picture in two tasks of two people gets the labels of both, as it always did.
    tasks += [tasks[0] | {"id": 7} | made(9, region("Bus"))]
    files = {"project.json": tasks, "config.xml": BOXES}
    files |= {f"media/{n}.jpg": picture() for n in range(5)}
    found = await look(world, owner, files)
    assert [(p["name"], p["items"]) for p in found["people"]] == [
        ("User 6", 2),
        ("User 9", 2),
        (jo.user.email, 1),
    ]
    users = [p["user"] and p["user"]["id"] for p in found["people"]]
    assert users == [None, None, str(jo.id)]
    assert (found["finished"], found["empty_items"]) == (4, 1)

    moved = await move(world, owner, files, people={"User 6": str(jo.id)})
    assert (moved["finished"], moved["people"], moved["labels"]) == (4, 3, 5)
    listed = (await owner.post(f"/projects/{moved['project_id']}/tasks/query", {}))["items"]
    people = {t["item_key"]: [p["user"]["name"] for p in t["people"]] for t in listed}
    assert people == {
        "0.jpg": [],
        "1.jpg": ["Jo"],
        "2.jpg": ["User 9"],
        "3.jpg": ["Jo"],
        "4.jpg": [],
    }
    [first] = [t for t in listed if t["item_key"] == "0.jpg"]
    assert (first["state"], first["annotation_count"]) == ("done", 2)
    # Nobody has to add Jo to the project, who can go on with it at once.
    await jo.get(f"/projects/{moved['project_id']}")
    again = await look(world, owner, files)
    assert again["people"][0]["user"]["id"] == str(jo.id)


async def test_skipped_tasks_move_as_skipped(world: World):
    """Given cancelled annotations, a task that nobody else labeled is skipped, with who and when.

    The predictions of a model for it come along. Labels count more than a skip.
    """
    owner = await world.person("owner")
    skip = {"completed_by": 9, "result": [], "was_cancelled": True, "lead_time": 28.4}
    skip |= {"created_at": "2025-03-04T05:06:07Z"}
    label = {"completed_by": 4, "result": [region("Car")]}
    guess = {"predictions": [{"score": 0.7, "result": [region("Bus")]}]}
    tasks = [
        {"id": n, "data": {"image": f"/data/upload/3/1a2b3c4d-{n}.jpg"}, "annotations": a} | more
        for n, (a, more) in enumerate([([skip], guess), ([skip, label], {}), ([], {})])
    ]
    files = {"project.json": tasks, "config.xml": BOXES}
    files |= {f"media/{n}.jpg": picture() for n in range(3)}
    found = await look(world, owner, files)
    counts = ("finished", "skipped", "suggested", "empty_items", "people_count")
    assert [found[c] for c in counts] == [1, 1, 0, 1, 2]
    moved = await move(world, owner, files)
    assert [moved[c] for c in ("finished", "skipped", "problems")] == [1, 1, []]
    listed = (await owner.post(f"/projects/{moved['project_id']}/tasks/query", {}))["items"]
    tasks = {t["item_key"]: t for t in listed}
    assert [tasks[f"{n}.jpg"]["state"] for n in range(3)] == ["skipped", "done", "todo"]
    history = await owner.get(f"/tasks/{tasks['0.jpg']['id']}/history")
    skipped = [(e["user"]["name"], e["created_at"]) for e in history if e["action"] == "skip"]
    assert skipped == [("User 9", "2025-03-04T05:06:07Z")]
    records = await everything(world, owner, moved)
    assert "0.jpg" not in records


async def test_items_that_several_people_left_empty(world: World):
    """Given a picture that two people labeled, the choice about empty ones holds for the others.

    One whose only shape cannot be read stays to be labeled, whatever was chosen.
    """
    owner = await world.person("owner")

    def task(name: str, *made: tuple[str, list]) -> dict[str, Any]:
        people = [{"completed_by": {"email": who}, "result": result} for who, result in made]
        return {"data": {"image": f"/data/upload/3/{name}.jpg"}, "annotations": people}

    turned = region("Car") | {"image_rotation": 90}
    tasks = [
        task("both", ("ann@x.org", [region("Car")]), ("bo@x.org", [region("Bus")])),
        task("empty", ("ann@x.org", [])),
        task("lost", ("ann@x.org", [turned])),
    ]
    files = {"project.json": tasks, "config.xml": BOXES}
    files |= {f"media/{name}.jpg": picture() for name in ("both", "empty", "lost")}
    found = await look(world, owner, files)
    assert (found["finished"], found["empty_items"], found["shared_items"]) == (1, 2, 1)
    for empty, done in (("todo", {"both.jpg"}), ("done", {"both.jpg", "empty.jpg"})):
        moved = await move(world, owner, files, empty=empty)
        records = await everything(world, owner, moved)
        assert {key for key, r in records.items() if r["completed_at"]} == done
        assert moved["finished"] == len(done)


async def test_tasks_about_the_same_picture_become_one_item(world: World):
    """Given a picture in two tasks, the preview counts one item, as there will be, and says so."""
    owner = await world.person("owner")
    data = {"image": "/data/upload/3/a.jpg"}
    tasks = [
        {"id": 1, "data": data, "annotations": []},
        {"id": 2, "data": data, "annotations": [{"result": [region("Car")]}]},
        {"id": 3, "data": data, "annotations": [{"result": [region("Bus")]}]},
    ]
    files = {"project.json": tasks, "config.xml": BOXES, "media/a.jpg": picture()}
    found = await look(world, owner, files)
    counts = ("items", "finished", "empty_items", "labels")
    assert [found[c] for c in counts] == [1, 1, 0, 2]
    assert [(e["key"], e["labels"]) for e in found["examples"]] == [("a.jpg", 2)]
    note = "Put 2 tasks together with an earlier one about the same file or text"
    moved = await move(world, owner, files)
    assert (moved["items"], moved["finished"], moved["labels"]) == (1, 1, 2)
    assert note in found["problems"] and note in moved["problems"]


async def test_entities_and_comparisons_of_label_studio(world: World):
    """Given texts in fields of any name, they become texts and pairs of responses."""
    owner = await world.person("owner")
    config = """<View><Labels name="label" toName="body"><Label value="PER"/></Labels>
        <Text name="body" value="$article"/></View>"""
    spans = [
        {"from_name": "label", "to_name": "body", "id": "a", "type": "labels"}
        | {"value": {"start": 3, "end": 6, "text": "Ada", "labels": ["PER"]}}
    ]
    data = {"article": "👋 Ada wrote it", "source": "wire"}
    task = {"id": 9, "data": data, "annotations": [{"result": spans}]}
    moved = await move(world, owner, {"tasks.json": [task], "c.xml": config})
    [record] = (await everything(world, owner, moved)).values()
    assert record["item"]["content"] == {"text": "👋 Ada wrote it"}
    assert record["item"]["metadata"] == {"source": "wire"}
    assert record["labels"][0]["data"] == {"start": 2, "end": 5}

    config = """<View><Text name="prompt" value="$prompt"/><Text name="a1" value="$answer1"/>
        <Text name="a2" value="$answer2"/><Pairwise name="better" toName="a1,a2"/></View>"""
    chosen = {"from_name": "better", "to_name": "better", "id": "x", "type": "pairwise"}
    task = {
        "id": 1,
        "data": {"prompt": "Hi", "answer1": "Hello", "answer2": "Go away"},
        "annotations": [{"result": [chosen | {"value": {"selected": "left"}}]}],
    }
    moved = await move(world, owner, {"tasks.json": [task], "c.xml": config})
    [record] = (await everything(world, owner, moved)).values()
    assert record["item"]["content"] == {
        "messages": [{"role": "user", "content": "Hi"}],
        "responses": [
            {"id": "answer1", "content": "Hello"},
            {"id": "answer2", "content": "Go away"},
        ],
    }
    assert record["labels"][0]["data"]["value"] == -2


async def test_a_dataset_of_argilla_with_its_settings(world: World):
    """Given what Dataset.to_disk writes, questions keep their titles, scales and guidelines."""
    owner = await world.person("owner")
    records = [
        {"id": "r1", "fields": {"prompt": "Sky?", "response": "Blue"}, "metadata": {"by": "m1"}}
        | {"responses": {"score": [{"value": 4, "user_id": "u"}]}, "suggestions": {}},
        {"id": "r2", "fields": {"prompt": "Sea?", "response": "Wet"}, "responses": {}}
        | {"suggestions": {"score": {"value": 2, "score": 0.5, "agent": "m"}}},
    ]
    scale = {"type": "rating", "options": [{"value": n} for n in range(1, 8)]}
    asked = {"name": "score", "title": "How good is it?", "required": True, "settings": scale}
    settings = {"guidelines": "Be fair.", "questions": [asked], "fields": []}
    files = {"records.json": records, ".argilla/settings.json": settings}
    files[".argilla/dataset.json"] = {"name": "x"}
    moved = await move(world, owner, files)
    assert (moved["finished"], moved["suggested"], moved["problems"]) == (1, 1, [])
    project = await owner.get(f"/projects/{moved['project_id']}")
    [question] = project["label_schema"]["questions"]
    assert (question["title"], question["max"]) == ("How good is it?", 7)
    assert project["instructions"] == "Be fair."
    found = await everything(world, owner, moved)
    assert found["r1"]["labels"][0]["data"]["value"] == 4
    assert found["r1"]["item"]["metadata"] == {"by": "m1"}


async def test_a_folder_of_yolo_without_any_setup(world: World):
    """Given shares of pictures, boxes come out in pixels, and pictures without labels too."""
    owner = await world.person("owner")
    files = {
        "set/data.yaml": "names: [cat, dog]",
        "set/labels/train/1.txt": "1 0.5 0.5 0.5 0.5\n",
        "set/labels/val/1.txt": "0 0.25 0.5 0.5 1\n",
        "set/images/train/1.jpg": picture(200, 100),
        "set/images/val/1.jpg": picture(400, 200),
        "set/images/val/2.jpg": picture(50, 50),
    }
    found = await look(world, owner, files)
    assert (found["format"], found["items"], found["unlisted"]) == ("yolo", 3, 1)
    moved = await move(world, owner, files, left_out=["cat"])
    assert moved["problems"] == [
        "Left out 1 label called 'cat', as you chose, for example val/1.jpg"
    ]
    records = await everything(world, owner, moved)
    assert sorted(records) == ["train/1.jpg", "val/1.jpg", "val/2.jpg"]
    [label] = records["train/1.jpg"]["labels"]
    assert label["data"] == {"x": 50, "y": 25, "w": 100, "h": 50, "r": 0}
    found = await look(world, owner, {n: f for n, f in files.items() if "yaml" not in n})
    assert "Add data.yaml or classes.txt" in found["problems"][0]


async def test_the_pictures_and_the_table_of_a_contest(world: World):
    """Given a table with ids of pictures and their class, however many classes there are.

    The pictures without a row, which are those to predict, are still to label.
    """
    owner = await world.person("owner")
    rows = [f"{n:03}x,breed {n % 40}" for n in range(80)]
    files = {
        "train.csv": "\n".join(["id,breed", *rows]),
        "sample_submission.csv": "id,breed\nzz9,breed 0\n",
        **{f"train/{n:03}x.jpg": picture(20, 20) + bytes([n]) for n in range(80)},
        "test/zz9.jpg": picture(20, 20),
    }
    found = await look(world, owner, files)
    assert (found["format"], found["items"], found["unlisted"]) == ("classification", 81, 1)
    moved = await move(world, owner, files)
    records = await everything(world, owner, moved)
    assert records["001x.jpg"]["labels"][0]["data"] == {"value": "breed_1"}
    assert (len(records), records["test/zz9.jpg"]["labels"]) == (81, [])
    async with session() as db:
        project = await db.get_one(Project, uuid.UUID(moved["project_id"]))
    [question] = (await owner.get(f"/projects/{project.id}"))["label_schema"]["questions"]
    assert (question["type"], len(question["options"])) == ("select", 40)


async def test_a_table_of_ones_and_zeros_beside_its_pictures(world: World):
    """Given ids and numbers only, the table is no recording, and its question is yes or no."""
    owner = await world.person("owner")
    rows = [f"{n:03},{n % 2}" for n in range(1, 31)]
    pictures = {f"train/{n:03}.jpg": picture(20, 20) + bytes([n]) for n in range(1, 31)}
    files = {"train.csv": "\n".join(["id,has_cactus", *rows]), **pictures}
    moved = await move(world, owner, files)
    records = await everything(world, owner, moved)
    assert [records[f"{n:03}.jpg"]["labels"][0]["data"]["value"] for n in (1, 2)] == [True, False]


async def test_photos_with_masks_are_not_twice_as_many_pictures(world: World):
    """Given a ZIP or two with photos and masks, each photo is an item, and no mask is one."""
    owner = await world.person("owner")
    pixels = np.zeros((100, 200), np.uint8)
    pixels[20:60, 50:150] = 255
    mask = io.BytesIO()
    Image.fromarray(pixels).save(mask, "PNG")
    photos = {f"Pets/images/{n}.jpg": picture() for n in ("a", "b", "c")}
    masks = {f"Pets/masks/{n}.png": mask.getvalue() for n in ("a", "b")}
    together = await move(world, owner, photos | masks)
    media = await world.upload("photos.zip", packed(photos))
    listed = {"pictures-not-masks.txt": "\n".join(photos)}
    apart = await move(world, owner, masks | listed, media_uris=[media])
    names = [*photos, *masks]
    for found in (
        await look(world, owner, photos | masks),
        await look(world, owner, masks | listed, pictures=names),
    ):
        assert (found["format"], found["items"], found["unlisted"]) == ("masks", 3, 1)
        assert [e["key"] for e in found["examples"]] == ["a.jpg", "b.jpg", "c.jpg"]
        assert [c["name"] for c in found["label_schema"]["classes"]] == ["Object"]
    for moved in (together, apart):
        assert (moved["items"], moved["finished"], moved["problems"]) == (3, 2, [])
        records = await everything(world, owner, moved)
        assert {k: len(r["labels"]) for k, r in records.items()} == {
            "a.jpg": 1,
            "b.jpg": 1,
            "c.jpg": 0,
        }


async def test_a_workbook_of_boxes_with_its_pictures(world: World):
    """Given shares in an Excel file alone, with pictures sent apart, boxes come out in pixels."""
    owner = await world.person("owner")
    book = openpyxl.Workbook()
    book.active.append(["ImageID", "LabelName", "XMin", "XMax", "YMin", "YMax", "IsGroupOf"])
    book.active.append(["a", "cat", 0.25, 0.75, 0.5, 0.75, 1])
    out = io.BytesIO()
    book.save(out)
    uri = await world.upload("boxes.xlsx", out.getvalue())
    pictures = await world.upload("files.zip", packed({"photos/a.jpg": picture(200, 100)}))
    body = {"uri": uri, "name": "Moved", "media_uris": [pictures]}
    made = await owner.post(f"/orgs/{world.org.id}/move-in", body, expect=202)
    await world.run_jobs()
    async with session() as db:
        job = await db.get_one(Job, uuid.UUID(made["id"]))
    assert job.state == "succeeded" and job.result["items"] == 1, job.error
    records = await everything(world, owner, job.result)
    [label] = records["a.jpg"]["labels"]
    assert label["data"] == {"x": 50, "y": 50, "w": 100, "h": 25, "r": 0}
    assert label["attributes"] == {"crowd": True}


async def test_an_image_folder_with_numbers_for_labels(world: World):
    """Given numbers in place of names, they are options that get names in the preview."""
    owner = await world.person("owner")
    rows = [{"file_name": f"{n}.jpg", "label": n, "by": "Ada"} for n in (0, 1)]
    files = {f"set/train/{n}.jpg": picture() for n in (0, 1)}
    files["set/train/metadata.jsonl"] = "".join(json.dumps(row) + "\n" for row in rows)
    found = await look(world, owner, files)
    assert (found["format"], found["items"], found["finished"]) == ("imagefolder", 2, 2)
    [question] = found["label_schema"]["questions"]
    assert (question["type"], [o["name"] for o in question["options"]]) == ("select", ["0", "1"])
    [sound, ill] = question["options"]
    sound["name"], ill["name"] = "Healthy", "Leaf rust"
    moved = await move(world, owner, files, label_schema=found["label_schema"])
    records = await everything(world, owner, moved)
    assert records["set/train/1.jpg"]["item"]["metadata"]["by"] == "Ada"
    [label] = records["set/train/1.jpg"]["labels"]
    assert label["data"] == {"value": ill["id"]}


async def test_a_folder_for_each_class_there_and_back(world: World):
    """Given sorted photos, their folders are answers. An export has the files in such folders."""
    owner = await world.person("owner")
    kinds = ("rose", "tulip")
    files = {f"flowers/train/{kind}/{n}.jpg": picture() for kind in kinds for n in (1, 2)}
    names = [*files, "flowers/test/9.jpg"]
    files |= {"flowers/test/9.jpg": picture(), "flowers/LICENSE.txt": "CC BY"}
    found = await look(world, owner, files)
    counts = ("format", "items", "finished", "empty_items", "problems")
    assert [found[c] for c in counts] == ["class_folders", 5, 4, 1, []]
    [question] = found["label_schema"]["questions"]
    assert (question["title"], [o["name"] for o in question["options"]]) == ("Class", [*kinds])
    # A browser reads the names first, and sends the photos when somebody goes on.
    uri = await world.upload("files.txt", "\n".join(names))
    path = f"/orgs/{world.org.id}/move-in/preview"
    listed = await owner.post(path, {"uri": uri, "pictures": names})
    assert [listed[c] for c in counts] == [found[c] for c in counts]

    question["options"][0]["name"] = "Wild rose"
    moved = await move(world, owner, files, label_schema=found["label_schema"])
    async with session() as db:
        project = await db.get_one(Project, uuid.UUID(moved["project_id"]))
    export = await make(world, owner, project, "class_folders", include_media=True)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    placed = [
        f"train/{folder}/flowers__train__{kind}__{n}.jpg"
        for folder, kind in zip(("Wild rose", "tulip"), kinds, strict=True)
        for n in (1, 2)
    ]
    assert sorted(archive.namelist()) == sorted(["README.txt", "files.txt", *placed])
    assert archive.read(placed[3]) == files["flowers/train/tulip/2.jpg"]
    assert "ImageFolder" in archive.read("README.txt").decode()


async def test_a_folder_of_coco_with_results_of_a_model(world: World):
    """Given both, people's labels are finished, results are suggestions, the rest is to label."""
    owner = await world.person("owner")
    outline = {"segmentation": [[10, 10, 50, 10, 50, 50]], "bbox": [10, 10, 40, 40]}
    truth = {
        "images": [{"id": n, "file_name": f"00000{n}.jpg"} for n in (1, 2)],
        "categories": [{"id": 1, "name": "cat"}, {"id": 5, "name": "dog"}],
        "annotations": [
            {"id": 1, "image_id": 1, "category_id": 1, **outline, "iscrowd": 1},
            {"id": 2, "image_id": 1, "category_id": 1, **outline},
        ],
    }
    result = {"category_id": 5, "bbox": [1, 2, 30, 40], "score": 0.7}
    files = {f"coco/images/00000{n}.jpg": picture() for n in (1, 2, 3, 4)}
    files |= {"coco/train.json": truth, "predictions.json": [result | {"image_id": 3}]}
    found = await look(world, owner, files)
    counts = ("items", "finished", "checked", "suggested", "empty_items", "unlisted", "labels")
    assert [found[c] for c in counts] == [4, 1, 1, 1, 0, 1, 3] and found["problems"] == []
    for each in found["label_schema"]["classes"]:
        assert each["kinds"] == ["polygon", "bbox"]
        assert [a["id"] for a in each["attributes"]] == ["crowd"]

    moved = await move(world, owner, files)
    assert (moved["finished"], moved["suggested"], moved["problems"]) == (2, 1, [])
    records = await everything(world, owner, moved)
    done = {key for key, record in records.items() if record["completed_at"]}
    assert done == {"000001.jpg", "000002.jpg"} and set(records) - done == {
        "000003.jpg",
        "000004.jpg",
    }
    assert [x["kind"] for x in records["000001.jpg"]["labels"]] == ["polygon", "polygon"]
    [box_] = records["000003.jpg"]["labels"]
    assert (box_["kind"], box_["class_id"], box_["confidence"]) == ("bbox", "dog", 0.7)

    # The numbers of the classes are still known when only results come later.
    uri = await world.upload("p.json", json.dumps([result | {"image_id": 4}]))
    path = f"/projects/{moved['project_id']}/label-imports/preview"
    later = await owner.post(path, {"uri": uri})
    assert (later["annotations"], later["names"][0]["id"]) == (1, "dog")
    assert "train.json" in later["numbers_from"]


async def test_pictures_without_labels_in_a_folder_of_yolo(world: World):
    """Given an empty text file, somebody looked. The choice is about pictures without a file."""
    owner = await world.person("owner")
    files = {"data.yaml": "names: [cat]", "labels/1.txt": "0 0.5 0.5 0.5 0.5\n", "labels/2.txt": ""}
    files |= {f"images/{n}.jpg": picture() for n in (1, 2, 3)}
    found = await look(world, owner, files)
    assert [found[c] for c in ("finished", "checked", "empty_items", "unlisted")] == [1, 1, 0, 1]
    for empty, finished in (("todo", 2), ("done", 3)):
        moved = await move(world, owner, files, empty=empty)
        assert moved["finished"] == finished
        records = await everything(world, owner, moved)
        assert sum(bool(r["completed_at"]) for r in records.values()) == finished


async def test_people_go_on_with_the_labels_of_a_folder(world: World):
    """Given labels that are only a start, nothing is finished and people begin with them.

    What a model found in the same picture is left out, and one that was checked is still to label.
    """
    owner = await world.person("owner")
    truth = {
        "images": [{"id": n, "file_name": f"{n}.jpg"} for n in (1, 2)],
        "categories": [{"id": 1, "name": "cat"}],
        "annotations": [{"id": 1, "image_id": 1, "category_id": 1, "bbox": [10, 10, 40, 40]}],
    }
    result = [
        {"image_id": n, "category_id": 1, "bbox": [1, 2, 30, 40], "score": 0.7} for n in (1, 3)
    ]
    files = {f"images/{n}.jpg": picture() for n in (1, 2, 3)}
    files |= {"train.json": truth, "predictions.json": result}
    moved = await move(world, owner, files, labeled="todo")
    assert (moved["finished"], moved["suggested"]) == (0, 2)
    assert moved["problems"] == [
        "Left out 1 label of a model, because people start from those of people, for example 1.jpg"
    ]
    records = await everything(world, owner, moved)
    assert not any(r["completed_at"] for r in records.values())
    boxes = {key: [x["data"]["x"] for x in r["labels"]] for key, r in records.items()}
    assert boxes == {"1.jpg": [10], "2.jpg": [], "3.jpg": [1]}
    people = [owner, await world.person(name="Bo"), await world.person(name="Kim")]
    starts = [await p.post(f"/projects/{moved['project_id']}/next") for p in people]
    assert sorted(len(s["annotations"]) for s in starts) == [0, 1, 1]


async def test_a_layer_of_a_map_beside_the_mosaic(world: World):
    """Given a mosaic, a photo and roofs with a name of their own, the mosaic gets its roofs.

    Their few columns become attributes: a choice, and numbers and dates to type in.
    """
    owner = await world.person("owner")
    corners = [[0.0004, 0.0002], [0.0006, 0.0002], [0.0006, 0.0004], [0.0004, 0.0004]]
    roof = {"type": "Polygon", "coordinates": [[*corners, corners[0]]]}
    about = [
        {"number": f"R-{n}", "material": "tile" if n % 2 else "metal", "seen": "2025-11-20"}
        for n in range(6)
    ]
    features = [{"type": "Feature", "properties": p, "geometry": roof} for p in about]
    files = {
        "roofs 2025.geojson": {"type": "FeatureCollection", "features": features},
        "town.tif": mosaic(),
        "photos/DJI_1.jpg": picture(),
    }
    found = await look(world, owner, files)
    counts = ("items", "labels", "at_places", "missing", "finished", "unlisted")
    assert [found[c] for c in counts] == [2, 6, 6, 0, 0, 2]
    [roofs] = found["label_schema"]["classes"]
    assert roofs["name"] == "roofs 2025" and found["counts"] == [{"id": roofs["id"], "count": 6}]
    assert [a["type"] for a in roofs["attributes"]] == ["text", "select", "text"]
    moved = await move(world, owner, files)
    assert (moved["items"], moved["finished"], moved["labels"]) == (2, 1, 6)
    assert moved["problems"] == []
    records = await everything(world, owner, moved)
    assert records["photos/DJI_1.jpg"]["labels"] == []
    roof = records["town.tif"]["labels"][0]
    [ring] = roof["data"]["rings"]
    assert np.round(sorted(ring), 3).tolist() == [[40, 60], [40, 80], [60, 60], [60, 80]]
    assert roof["attributes"]["number"] == "R-0" and roof["attributes"]["seen"] == "2025-11-20"


async def test_videos_that_come_with_their_frames(world: World):
    """Given a project of CVAT with its pictures, the labels say that it is about videos."""
    owner = await world.person("owner")
    shape = '<box frame="{}" outside="0" xtl="1" ytl="2" xbr="30" ybr="40" occluded="0"/>'
    track = f'<track label="car" task_id="7">{shape.format(0)}{shape.format(5)}</track>'
    task = "<task><id>7</id><name>crossing</name><source>crossing.mp4</source></task>"
    about = f"<meta><project><tasks>{task}</tasks></project></meta>"
    files = {f"images/frame_00000{n}.PNG": picture() for n in range(3)}
    files |= {"annotations.xml": f"<annotations>{about}{track}</annotations>", "crossing.mp4": b"-"}
    found = await look(world, owner, files)
    assert [found[c] for c in ("modality", "items", "labels", "unlisted")] == ["video", 1, 1, 0]
    assert found["problems"] == [
        "Left out 3 files of the kind image. The project is for video only"
    ]


async def test_labels_beyond_the_edge_move_whole(world: World):
    """Given a box that leaves its picture, its class is allowed to, and other classes are not."""
    owner = await world.person("owner")
    files = {
        "set/data.yaml": "names: [cat, dog]",
        "set/labels/train/1.txt": "1 1 0.5 0.5 0.5\n0 0.5 0.5 0.5 0.5\n",
        "set/images/train/1.jpg": picture(200, 100),
    }
    assert (await look(world, owner, files))["problems"] == []
    moved = await move(world, owner, files)
    assert moved["problems"] == []
    [record] = (await everything(world, owner, moved)).values()
    assert record["labels"][0]["data"] == {"x": 150, "y": 25, "w": 100, "h": 50, "r": 0}
    project = await owner.get(f"/projects/{moved['project_id']}")
    classes = project["label_schema"]["classes"]
    assert {c["name"]: c["beyond_edges"] for c in classes} == {"cat": False, "dog": True}


async def test_an_export_of_ours_moves_to_another_organization(world: World):
    """Given an export with files, everything comes back the same, ids and schema included."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    async with session() as db:
        item = await db.scalar(select(Item).join(Dataset).where(Dataset.org_id == world.org.id))
    await world.picture(item.id, Image.new("RGB", (640, 480), "white"))
    await do_task(owner, project, box())
    export = await make(world, owner, project, "openannotate", include_media=True)
    archive = zipfile.ZipFile(io.BytesIO(await download(owner, export)))
    files = {name: archive.read(name) for name in archive.namelist()}
    moved = await move(world, owner, files)
    before, after = await records_of(owner, export), await everything(world, owner, moved)
    [old], [new] = before.values(), after.values()
    assert new["labels"] == old["labels"] and new["key"] == old["key"]
    made = await owner.get(f"/projects/{moved['project_id']}")
    assert made["label_schema"] == (await owner.get(f"/projects/{project.id}"))["label_schema"]


async def test_preferences_of_a_training_file_keep_their_strength(world: World):
    """Given pairs of TRL with a strength, the project asks which is better and has the answers."""
    owner = await world.person("owner")
    pairs = [
        {"prompt": f"Question {n}", "chosen": "Good", "rejected": "Bad", "strength": n}
        for n in (1, 2, 3)
    ]
    found = await look(world, owner, {"pairs.json": pairs})
    assert found["format"] == "trl_preference"
    moved = await move(world, owner, {"pairs.json": pairs})
    project = await owner.get(f"/projects/{moved['project_id']}")
    assert [q["type"] for q in project["label_schema"]["questions"]] == ["preference"]
    records = (await everything(world, owner, moved)).values()
    assert sorted(r["labels"][0]["data"]["value"] for r in records) == [-3, -2, -1]


async def test_nothing_is_left_behind_when_no_file_can_be_used(world: World):
    """Given labels without their pictures, the message says so, and there is no project."""
    owner = await world.person("owner")
    coco = {
        "images": [{"id": 1, "file_name": "a.jpg", "width": 9, "height": 9}],
        "annotations": [],
        "categories": [{"id": 1, "name": "cat"}],
    }
    failed = await move(world, owner, {"coco.json": coco}, state="failed")
    assert "about, none came" in failed["error"] and "a.jpg" in failed["error"]
    failed = await move(world, owner, {"coco.json": coco, "a.jpg": b"no picture"}, state="failed")
    assert "could not be opened, for example a.jpg" in failed["error"]
    assert await owner.get(f"/orgs/{world.org.id}/datasets") == []
    reviewer = await world.person("reviewer", "Rae")
    path = f"/orgs/{world.org.id}/move-in"
    await reviewer.post(path, {"uri": "upload://x/y", "name": "x"}, expect=403)
    await owner.post(path, {"uri": f"upload://{uuid.uuid4()}/y", "name": "x"}, expect=422)
    gone = await owner.post(path, {"uri": f"upload://{world.org.id}/y", "name": "x"}, expect=404)
    assert gone["message"] == "This upload is gone. Upload the file again"


async def test_an_export_of_labelbox_with_its_pictures(world: World):
    """Given an export with the labels of two people and the pictures beside it, the project has
    both opinions, and answers about a box are its attributes, with several options where the file
    lists several."""
    owner = await world.person("owner")
    colors = {"name": "Colors", "checklist_answers": [{"name": "Black"}, {"name": "White"}]}
    cat = {"feature_id": "f1", "name": "Cat", "annotation_kind": "ImageBoundingBox"}
    cat |= {"classifications": [colors]}
    cat |= {"bounding_box": {"left": 10, "top": 20, "width": 50, "height": 40}}
    labels = [
        {"label_details": {"created_by": who}, "annotations": {"objects": [cat]}}
        for who in ("ann@example.com", "ben@example.com")
    ]
    row = {
        "data_row": {"id": "d", "external_id": "a.png", "row_data": "https://example.com/x?key=1"},
        "media_attributes": {"width": 200, "height": 100, "mime_type": "image/png"},
        "projects": {"p": {"name": "Pets", "labels": labels}},
    }
    files = {"pets/export.ndjson": row, "pets/a.png": picture()}
    found = await look(world, owner, files)
    assert (found["format"], found["people_count"], found["files_found"]) == ("labelbox", 2, 1)
    [colors] = found["label_schema"]["classes"][0]["attributes"]
    assert colors["type"] == "multiselect"
    moved = await move(world, owner, files)
    assert (moved["finished"], moved["people"], moved["problems"]) == (1, 2, [])
    [label] = (await everything(world, owner, moved))["a.png"]["labels"]
    assert label["attributes"] == {"colors": ["black", "white"]}


async def test_pictures_in_a_bucket_that_is_not_connected(world: World):
    """Given a manifest of Ground Truth alone, the message says what to do, and no empty dataset
    stays. With the pictures, items are called the same as in the bucket."""
    owner = await world.person("owner")
    about = {"type": "groundtruth/image-classification", "class-name": "cat"}
    about |= {"human-annotated": "yes"}
    row = {"source-ref": "s3://pets/raw/a.png", "animal": 0, "animal-metadata": about}
    failed = await move(world, owner, {"output.manifest": row}, state="failed")
    assert failed["error"].endswith("drop the files themselves together with the labels")
    assert await owner.get(f"/orgs/{world.org.id}/datasets") == []
    moved = await move(world, owner, {"output.manifest": row, "photos/a.png": picture()})
    assert list(await everything(world, owner, moved)) == ["pets/raw/a.png"]


def test_a_number_after_the_name_belongs_to_the_file():
    """Given our export of items with the same name, each finds its own file."""
    media = Media(["media/a.pdf", "media/a.pdf (2).pdf"])
    found = [media.find(ImportItem(key, [])) for key in ("a.pdf", "a.pdf (2)", "other/a.pdf")]
    assert found == ["media/a.pdf", "media/a.pdf (2).pdf", "media/a.pdf"]


async def test_subtitles_leave_the_name_of_their_recording_alone(world: World):
    """Given subtitles with a language in their name, the recording is called as its file is."""
    owner = await world.person("owner")
    subtitles = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000\nHello\n"
    found = await look(world, owner, {"calls/a.wav": b"1", "calls/a.en.vtt": subtitles})
    assert [one["key"] for one in found["examples"]] == ["calls/a.wav"]
    found = await look(world, owner, {"site.v2.wav": b"1", "site.v2.vtt": subtitles})
    assert [one["key"] for one in found["examples"]] == ["site.v2.wav"]
