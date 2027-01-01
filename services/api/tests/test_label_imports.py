"""Imports of labels made elsewhere, sent through the API and run by the job."""

import copy
import csv
import gzip
import io
import json
import tarfile
import uuid
import zipfile
from typing import Any

import numpy as np
import pytest
from PIL import Image
from sqlalchemy import select, update

from openannotate_server import geometry, label_imports
from openannotate_server.checks import SchemaChecker, value_problem
from openannotate_server.db import session
from openannotate_server.formats import FORMATS
from openannotate_server.formats.base import ImportItem, ImportLabel, Source
from openannotate_server.formats.recognize import recognize
from openannotate_server.label_imports import Fitter, Problems, Target
from openannotate_server.labels import Attribute, Kind, LabelSchema, Modality
from openannotate_server.models import (
    Item,
    Job,
    Ontology,
    OntologyVersion,
    Project,
    Submission,
    Task,
    new_id,
)
from tests.test_exports import do_task, download, make, records_of
from tests.test_moving import packed
from tests.world import CARS, Person, World, box


def table(*rows: tuple[Any, ...]) -> str:
    """Return a CSV file of boxes: key, class, x, y, width, height and more columns."""
    file = io.StringIO()
    writer = csv.writer(file)
    writer.writerow(["image", "class", "x", "y", "width", "height", "confidence", "attributes"])
    writer.writerows(row + ("",) * (8 - len(row)) for row in rows)
    return file.getvalue()


async def bring_in(
    world: World,
    person: Person,
    project: Project,
    content: str | bytes,
    name: str = "labels.csv",
    state: str = "succeeded",
    **options: Any,
) -> dict[str, Any]:
    """Import a file and return the finished job."""
    body = {"uri": await world.upload(name, content), "format": "csv"} | options
    job = await person.post(f"/projects/{project.id}/label-imports", body, expect=202)
    await world.run_jobs()
    async with session() as db:
        done = await db.get_one(Job, uuid.UUID(job["id"]))
    assert done.state == state, done.error
    return {"result": done.result, "error": done.error}


async def labels_by_key(world: World, owner: Person, project: Project) -> dict[str, list[dict]]:
    export = await make(world, owner, project, "openannotate")
    return {k: r["labels"] for k, r in (await records_of(owner, export)).items()}


async def rename(project: Project, *names: tuple[str, str]) -> None:
    """Give the items of a project, in order, other keys and uris."""
    async with session() as db:
        query = select(Item).join(Task, Task.item_id == Item.id)
        query = query.where(Task.project_id == project.id).order_by(Item.key)
        for item, (key, uri) in zip(await db.scalars(query), names, strict=True):
            item.key, item.uri = key, uri
        await db.commit()


async def test_items_are_found_by_key_file_name_or_uri(world: World):
    """Given files that call images differently, labels go to the only image they can mean."""
    owner = await world.person("owner")
    project = await world.project(owner, images=5)
    await rename(
        project,
        ("day/a.jpg", "https://example.com/day/a.jpg"),
        ("day/b.jpg", "https://example.com/day/b.jpg"),
        ("night/b.jpg", "https://example.com/night/b.jpg"),
        ("c.jpg", "s3://bucket/x/1.jpg"),
        ("same/d.jpg", "https://example.com/same/d.jpg"),
    )
    size = ("Car", 1, 2, 30, 40)
    content = table(
        ("day/a.jpg", *size),
        ("/home/me/set/night/b.jpg", *size),
        ("b.jpg", *size),
        ("s3://bucket/x/1.jpg", *size),
        ("D:\\out\\d.png", *size),
        ("nowhere.jpg", *size),
    )
    job = await bring_in(world, owner, project, content, use_as="final")
    result = job["result"]
    assert (result["rows"], result["matched_items"], result["annotations"]) == (6, 4, 4)
    assert result["problems"] == [
        "Found several items for 1 row, for example b.jpg",
        "Found no item of this project for 1 row, for example nowhere.jpg",
    ]
    found = await labels_by_key(world, owner, project)
    assert sorted(found) == ["c.jpg", "day/a.jpg", "night/b.jpg", "same/d.jpg"]


async def test_an_item_with_another_name_is_found_by_its_address(world: World):
    """Given a data row of Labelbox whose name is not that of the item, its address finds it."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    address = "https://example.com/day/1.jpg"
    await rename(project, ("day/1.jpg", address))
    where = {"left": 1, "top": 2, "width": 30, "height": 40}
    car = {"feature_id": "f", "name": "Car", "bounding_box": where}
    row = {
        "data_row": {"id": "d", "external_id": "Gate, morning", "row_data": address},
        "projects": {"p": {"name": "Gate", "labels": [{"annotations": {"objects": [car]}}]}},
    }
    job = await bring_in(
        world, owner, project, json.dumps(row), "row.json", use_as="final", format="labelbox"
    )
    assert (job["result"]["matched_items"], job["result"]["annotations"]) == (1, 1)


async def test_suggestions_are_offered_and_replaced(world: World):
    """Given two runs of a model, whoever opens the task starts from the second one."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    first = table(("00000.jpg", "CAR", 1, 2, 30, 40, 0.4), ("00000.jpg", "Person", 5, 5, 9, 9))
    second = table(("00000.jpg", "auto", 10, 20, 30, 40, 0.9, '{"Occluded": "yes"}'))
    await bring_in(world, owner, project, first, origin="detector")
    await bring_in(world, owner, project, second, origin="detector", class_map={"Auto": "car"})
    space = await owner.post(f"/projects/{project.id}/next")
    [label] = space["annotations"]
    assert label["data"] == {"x": 10, "y": 20, "w": 30, "h": 40, "r": 0}
    assert (label["class_id"], label["confidence"]) == ("car", 0.9)
    assert (label["source"], label["attributes"]) == ("model", {"occluded": True})
    assert space["suggested_by"] == "detector"

    # A third run does not pull the suggestions from under somebody who is looking at them.
    await bring_in(world, owner, project, first, origin="detector")
    again = await owner.get(f"/tasks/{space['task']['id']}")
    assert [x["id"] for x in again["annotations"]] == [label["id"]]


async def suggest_answers(world: World, owner: Person, project: Project, key: str, **said: Any):
    """Suggest answers of an assistant for one item, each with the reason it gives."""
    labels = [
        {"class_id": q, "kind": "answer", "data": {"value": value, "note": "It says so"}}
        for q, value in said.items()
    ]
    line = json.dumps({"key": key, "labels": labels})
    more = {"format": "openannotate", "origin": "my-agent"}
    await bring_in(world, owner, project, line, "answers.jsonl", **more)


async def test_the_reason_of_a_model_does_not_become_that_of_a_person(world: World):
    """Given suggested answers with reasons, accepted as they are, the work of the person has only
    the reason that they were asked for. The suggestion keeps both.
    """
    owner = await world.person("owner")
    schema = copy.deepcopy(CARS)
    schema["questions"].append(
        {"id": "dark", "title": "Is it dark?", "type": "boolean", "explain": True}
    )
    project = await world.project(owner, images=1, schema=schema, review_percent=0)
    await suggest_answers(world, owner, project, "00000.jpg", blurry=True, dark=False)
    space = await owner.post(f"/projects/{project.id}/next")
    assert space["suggested_by"] == "my-agent"
    task = f"/tasks/{space['task']['id']}"
    assert (await owner.post(f"{task}/submit", {"base_version": 0}))["state"] == "done"
    reasons = {
        said["stage"]: {x["class_id"]: x["data"].get("note") for x in said["annotations"]}
        for said in (await owner.get(task))["others"]
    }
    assert reasons["suggest"] == {"blurry": "It says so", "dark": "It says so"}
    assert reasons["annotate"] == {"blurry": None, "dark": "It says so"}


async def test_suggestions_reach_a_task_that_was_only_looked_at(world: World):
    """Given suggestions for tasks that somebody opened, only the one without work starts anew.

    What is on a screen at that time is what gets saved, until the task is opened again.
    """
    owner = await world.person("owner")
    project = await world.project(owner, images=2, review_percent=0)
    first = await owner.post(f"/projects/{project.id}/next")
    looked = f"/tasks/{first['task']['id']}"
    await suggest_answers(world, owner, project, first["item"]["key"], blurry=True)
    assert (await owner.get(looked))["annotations"] == [], "nothing changes below their hands"
    [now] = (await owner.post(f"{looked}/claim", {}))["annotations"]
    assert now["data"]["value"] is True

    # Another window still shows the empty task, so its save must not bring in what it did not have.
    body = {"base_version": 0, "based_on": None, "upserts": [box()]}
    await owner.put(f"{looked}/annotations", body)
    assert [x["kind"] for x in (await owner.get(looked))["annotations"]] == ["bbox"]
    await suggest_answers(world, owner, project, first["item"]["key"], blurry=False)
    kept = (await owner.post(f"{looked}/claim", {}))["annotations"]
    assert [x["kind"] for x in kept] == ["bbox"], "work is never replaced"


async def test_what_was_submitted_unchanged_is_work(world: World):
    """Given suggestions that a person accepted and took back, newer ones do not replace them."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1, review_percent=0)
    await suggest_answers(world, owner, project, "00000.jpg", blurry=True)
    space = await owner.post(f"/projects/{project.id}/next")
    task = f"/tasks/{space['task']['id']}"
    await owner.post(f"{task}/submit", {"base_version": 0})
    await owner.post(f"{task}/take-back", {})
    await suggest_answers(world, owner, project, "00000.jpg", blurry=False)
    [label] = (await owner.post(f"{task}/claim", {}))["annotations"]
    assert label["data"]["value"] is True


async def test_what_a_source_doubts_most_is_labeled_first(world: World):
    """Given doubts of a model, its tasks come in that order, after what a manager put in front."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    edit = {"action": "prioritize", "priority": 1, "filter": {"q": "00000"}}
    await owner.post(f"/projects/{project.id}/tasks/edit", edit)
    sure, unsure = ("00001.jpg", "car", 1, 2, 30, 40, 0.97), ("00002.jpg", "car", 1, 2, 30, 40, 0.5)
    urgent = ("00000.jpg", "car", 1, 2, 30, 40, 1)
    await bring_in(world, owner, project, table(urgent, sure, unsure), prioritize=True)
    async with session() as db:
        found = select(Item.key).join(Task, Task.item_id == Item.id)
        found = found.where(Task.project_id == project.id).order_by(Task.priority.desc())
        assert list(await db.scalars(found)) == ["00000.jpg", "00002.jpg", "00001.jpg"]


async def test_final_labels_finish_tasks_but_keep_what_people_finished(world: World):
    """Given one task done by a person, an import finishes the others, and again when repeated."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3, review_percent=0)
    mine = box()
    done = await do_task(owner, project, mine)
    keys = [f"0000{i}.jpg" for i in range(3)]
    await bring_in(
        world, owner, project, table(*((k, "car", 1, 1, 9, 9) for k in keys)), use_as="final"
    )
    content = table(*((k, "car", 2, 2, 9, 9) for k in keys))
    body = {"uri": await world.upload("labels.csv", content), "format": "csv", "use_as": "final"}
    found = await owner.post(f"/projects/{project.id}/label-imports/preview", body)
    job = await bring_in(world, owner, project, content, use_as="final")
    assert (found["changes"], found["problems"]) == (2, job["result"]["problems"])
    assert job["result"]["annotations"] == 2
    assert job["result"]["problems"] == [
        f"Left 1 task unchanged: already finished or in review, for example {done}"
    ]
    found = await labels_by_key(world, owner, project)
    assert [x["id"] for x in found.pop(done)] == [mine["id"]]
    assert [[x["data"]["x"] for x in labels] for labels in found.values()] == [[2], [2]]
    async with session() as db:
        tasks = await db.scalars(select(Task).where(Task.project_id == project.id))
        assert {(t.state, t.open_slots, t.annotation_count) for t in tasks} == {("done", 0, 1)}
        actions = select(Submission.action).where(Submission.project_id == project.id)
        assert sorted(await db.scalars(actions)) == ["bring_in"] * 4 + ["submit"]


async def test_gold_answers_measure_people(world: World):
    """Given known answers in a file, whoever labels that image is scored against them."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    content = table(("00000.jpg", "car", 10, 20, 50, 40))
    await bring_in(world, owner, project, content, use_as="gold")
    async with session() as db:
        task = await db.scalar(select(Task).where(Task.project_id == project.id))
    assert (task.state, task.open_slots) == ("todo", 0)
    [answer] = task.gold
    assert uuid.UUID(answer.pop("id"))
    assert answer == {
        "class_id": "car",
        "kind": "bbox",
        "data": {"x": 10, "y": 20, "w": 50, "h": 40, "r": 0},
        "attributes": {},
    }


async def test_a_known_answer_must_be_complete(world: World):
    """Given known answers without what is required, those tasks stay as they are.

    Whoever gives what is required would be compared with nothing.
    """
    schema = copy.deepcopy(CARS)
    schema["classes"][0]["attributes"][0]["required"] = True
    owner = await world.person("owner")
    project = await world.project(owner, images=2, schema=schema)
    size = ("car", 10, 20, 50, 40, "")
    content = table(("00000.jpg", *size), ("00001.jpg", *size, '{"occluded": true}'))
    said = [
        "Left 1 task unchanged, because a known answer must be complete: Car needs Occluded, "
        "for example 00000.jpg"
    ]
    body = {"uri": await world.upload("labels.csv", content), "format": "csv", "use_as": "gold"}
    shown = await owner.post(f"/projects/{project.id}/label-imports/preview", body)
    assert (shown["annotations"], shown["problems"]) == (1, said)
    result = (await bring_in(world, owner, project, content, use_as="gold"))["result"]
    assert (result["annotations"], result["problems"]) == (1, said)
    async with session() as db:
        query = select(Item.key, Task.gold.is_not(None), Task.open_slots)
        query = query.join(Task, Task.item_id == Item.id).order_by(Item.key)
        query = query.where(Task.project_id == project.id)
        rows = [tuple(row) for row in await db.execute(query)]
    assert rows == [("00000.jpg", False, 1), ("00001.jpg", True, 0)]


async def test_relative_boxes_get_the_size_of_the_image(world: World):
    """Given YOLO lines, boxes are in pixels, except where the size is not known."""
    owner = await world.person("owner")
    project = await world.project(owner, images=2)
    async with session() as db:
        await db.execute(
            update(Item)
            .where(Item.org_id == world.org.id, Item.key == "00001.jpg")
            .values(width=None, height=None)
        )
        await db.commit()
    archive = zip_of(
        {
            "data.yaml": "names: [person, car]",
            "labels/00000.txt": "1 0.5 0.5 0.25 0.5",
            "labels/00001.txt": "1 0.5 0.5 0.25 0.5",
        }
    )
    job = await bring_in(world, owner, project, archive, "y.zip", format="yolo", use_as="final")
    assert job["result"]["problems"] == [
        "Left out 1 label, because the size of the image is not known yet, for example 00001.jpg",
        "Left 1 task unchanged: no label in the file fits, for example 00001.jpg",
    ]
    found = await labels_by_key(world, owner, project)
    assert found["00000.jpg"][0]["data"] == {"x": 240, "y": 120, "w": 160, "h": 240, "r": 0}


async def test_boxes_are_cut_at_the_edge_unless_their_class_may_leave(world: World):
    """Given boxes that leave a picture of 640 by 480, a preview and the import say they are cut."""
    owner = await world.person("owner")
    beyond = copy.deepcopy(CARS)
    beyond["classes"][1]["beyond_edges"] = True
    project = await world.project(owner, images=1, schema=beyond)
    content = table(
        ("00000.jpg", "car", 600, -10, 100, 50),
        ("00000.jpg", "car", 700, 10, 20, 20),
        ("00000.jpg", "person", 600, -10, 100, 50),
    )
    said = [
        "Cut 1 label at the edge of the picture, as their class does not go beyond it, for "
        "example 00000.jpg",
        "Left out 1 label: nothing of it is in the picture, for example 00000.jpg",
    ]
    look = {"uri": await world.upload("labels.csv", content), "format": "csv"}
    found = await owner.post(f"/projects/{project.id}/label-imports/preview", look)
    assert found["problems"] == said
    job = await bring_in(world, owner, project, content, use_as="final")
    assert job["result"]["problems"] == said
    [car, person] = (await labels_by_key(world, owner, project))["00000.jpg"]
    assert car["data"] == {"x": 600, "y": 0, "w": 40, "h": 40, "r": 0}
    assert person["data"] == {"x": 600, "y": -10, "w": 100, "h": 50, "r": 0}


async def test_kitti_gives_scans_cuboids_and_pictures_boxes(world: World):
    """Given a file of KITTI, a project with scans gets the cuboid and one with pictures the box."""
    owner = await world.person("owner")
    archive = zip_of(
        {
            "label_2/00000.txt": "Car 0.25 2 0 10 20 50 40 1.5 2 4 -5 1.25 10 -1.5708",
            "calib/00000.txt": "P2: 1 0 0 0 0 1 0 0 0 0 1 0\nR0_rect: 1 0 0 0 1 0 0 0 1\n"
            "Tr_velo_to_cam: 0 -1 0 0 0 0 -1 0 1 0 0 0",
        }
    )
    options = {"format": "auto", "use_as": "final", "add_classes": True}
    found = {}
    for modality in ("pointcloud", "image"):
        project = await world.project(owner, images=1, schema={"classes": []})
        async with session() as db:
            (await db.get_one(Project, project.id)).modality = modality
            await db.commit()
        await bring_in(world, owner, project, archive, "k.zip", **options)
        [found[modality]] = (await labels_by_key(world, owner, project))["00000.jpg"]
    assert found["pointcloud"]["data"]["center"] == pytest.approx([10, 5, -0.5])
    assert found["pointcloud"]["data"]["size"] == [4, 2, 1.5]
    assert found["image"]["data"] == {"x": 10, "y": 20, "w": 40, "h": 20, "r": 0}
    assert found["image"]["attributes"] == {"truncated": 0.25, "occluded": 2}


def zip_of(files: dict[str, str]) -> bytes:
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w") as archive:
        for name, content in files.items():
            archive.writestr(name, content)
    return file.getvalue()


VOC = """<annotation><filename>00000.jpg</filename><size><width>640</width><height>480</height>
<depth>3</depth></size><object><name>Car</name><bndbox><xmin>10</xmin><ymin>20</ymin><xmax>40</xmax>
<ymax>60</ymax></bndbox></object></annotation>"""
LINE = {"key": "00000.jpg", "labels": [box()]}


@pytest.mark.parametrize(
    ("format_id", "name", "files"),
    [
        (
            "coco",
            "results.json",
            [{"image_id": 0, "category_id": 1, "bbox": [1, 2, 3, 4], "score": 0.9}],
        ),
        (
            "yolo",
            "yolo.zip",
            {"data.yaml": "names: [Car]", "labels/train/00000.txt": "0 0.5 0.5 0.2 0.2"},
        ),
        ("voc", "voc.zip", {"Annotations/00000.xml": VOC}),
        ("openannotate", "labels.jsonl", LINE),
    ],
)
async def test_the_format_is_found_out_when_nobody_names_it(
    world: World, format_id: str, name: str, files: Any
):
    """Given a file and no format, its labels come in and the result says how it was read."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    content = zip_of(files) if name.endswith(".zip") else json.dumps(files)
    body = {"uri": await world.upload(name, content), "origin": "elsewhere"}
    job = await owner.post(f"/projects/{project.id}/label-imports", body, expect=202)
    await world.run_jobs()
    async with session() as db:
        done = await db.get_one(Job, uuid.UUID(job["id"]))
    assert done.state == "succeeded", done.error
    assert (done.result["format"], done.result["annotations"]) == (format_id, 1)


async def test_labels_that_do_not_fit_are_counted_with_examples(world: World):
    """Given labels of wrong classes, shapes and values, each reason is told with its count."""
    owner = await world.person("owner")
    project = await world.project(owner, images=4)
    rows = [(f"0000{i}.jpg", "tree", 1, 1, 5, 5) for i in range(4)]
    rows += [
        ("00000.jpg", "car", 1, 1, 0, 5),
        ("00001.jpg", "car", 1, 1, 5, 5, 7, '{"occluded": "maybe"}'),
    ]
    result = (await bring_in(world, owner, project, table(*rows)))["result"]
    assert result["annotations"] == 1 and result["unknown_classes"] == ["tree"]
    problems = result["problems"]
    assert (
        "Left out 4 labels: the label schema has no class 'tree', "
        "for example 00000.jpg, 00001.jpg, 00002.jpg"
    ) in problems
    assert any(p.startswith("Left out 1 label: ") and "00000.jpg" in p for p in problems)
    assert any(p.startswith("Dropped 'Occluded' from 1 label") for p in problems)
    assert "Ignored a confidence outside 0 to 1 of 1 label, for example 00001.jpg" in problems


async def test_labels_that_all_do_not_fit_finish_nothing(world: World):
    """Given a picture whose only label has an unknown class, it is still to do.

    One without labels is finished, as there is nothing in it. So is that picture, once its class
    was left out by choice.
    """
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    box_of = {"id": 1, "image_id": 0, "category_id": 1, "bbox": [5, 5, 4, 4]}
    coco = {
        "images": [
            {"id": i, "file_name": f"0000{i}.jpg", "width": 640, "height": 480} for i in range(3)
        ],
        "annotations": [box_of, box_of | {"id": 2, "image_id": 1, "category_id": 2}],
        "categories": [{"id": 1, "name": "tree"}, {"id": 2, "name": "car"}],
    }
    body = {"uri": await world.upload("c.json", json.dumps(coco)), "use_as": "final"}
    path = f"/projects/{project.id}/label-imports"
    assert (await owner.post(f"{path}/preview", body))["changes"] == 2
    made = await owner.post(path, body, expect=202)
    await world.run_jobs()
    problems = (await owner.get(f"/jobs/{made['id']}"))["result"]["problems"]
    assert "Left 1 task unchanged: no label in the file fits, for example 00000.jpg" in problems
    assert set(await labels_by_key(world, owner, project)) == {"00001.jpg", "00002.jpg"}

    left_out = body | {"class_map": {"tree": ""}}
    assert (await owner.post(f"{path}/preview", left_out))["changes"] == 3


async def test_unknown_classes_can_be_added(world: World):
    """Given a new class with attributes, the project moves to a schema that has it."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    coco = {
        "images": [{"id": 1, "file_name": "00000.jpg", "width": 640, "height": 480}],
        "annotations": [
            {
                "id": 1,
                "image_id": 1,
                "category_id": 1,
                "keypoints": [5, 5, 2, 9, 9, 1],
                "bbox": [5, 5, 4, 4],
                "attributes": {"breed": "poodle", "age": 3},
            },
            {"id": 2, "image_id": 1, "category_id": 2, "bbox": [5, 5, 4, 4]},
        ],
        "categories": [
            {"id": 1, "name": "Dog", "keypoints": ["nose", "tail"], "skeleton": [[1, 2]]},
            {"id": 2, "name": "car"},
        ],
    }
    options = {"format": "coco", "name": "c.json", "use_as": "final", "add_classes": True}
    job = await bring_in(world, owner, project, json.dumps(coco), **options)
    assert job["result"]["annotations"] == 2 and job["result"]["unknown_classes"] == ["Dog"]
    async with session() as db:
        moved = await db.get_one(Project, project.id)
        version = await db.get_one(OntologyVersion, moved.ontology_version_id)
    dog = version.label_schema["classes"][-1]
    assert version.version == 2 and dog["name"] == "Dog"
    assert dog["skeleton"]["edges"] == [["nose", "tail"]]
    assert {a["id"]: a["type"] for a in dog["attributes"]} == {"breed": "select", "age": "number"}
    labels = (await labels_by_key(world, owner, project))["00000.jpg"]
    [found] = [x for x in labels if x["class_id"] == "dog"]
    assert found["attributes"] == {"breed": "poodle", "age": 3} and "bbox" in dog["kinds"]
    assert found["data"] == {"points": {"nose": [5, 5, 2], "tail": [9, 9, 1]}}


async def test_classes_are_not_added_to_an_old_schema(world: World):
    """Given a project on an older version of its schema, adding classes is refused at once."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    body = {"uri": await world.upload("a.csv", table()), "format": "csv", "add_classes": True}
    path = f"/projects/{project.id}/label-imports"
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        newer = version.label_schema
    async with session() as db:
        await db.execute(
            update(Ontology).where(Ontology.id == version.ontology_id).values(latest_version=2)
        )
        db.add(OntologyVersion(ontology_id=version.ontology_id, version=2, label_schema=newer))
        await db.commit()
    problem = await owner.post(path, body, expect=409)
    assert "Move the project to it" in problem["message"]


async def test_a_preview_reads_the_first_part_and_changes_nothing(world: World, monkeypatch):
    """Given a long file, a preview counts what is in its first rows and says there is more."""
    monkeypatch.setattr(label_imports, "_PREVIEW_ITEMS", 2)
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    rows = [("00000.jpg", "car", 1, 1, 5, 5), ("x.jpg", "car", 1, 1, 5, 5)]
    body = {
        "uri": await world.upload("a.csv", table(*rows, ("00002.jpg", "tree", 1, 1, 5, 5))),
        "format": "csv",
        "use_as": "final",
    }
    path = f"/projects/{project.id}/label-imports/preview"
    found = await owner.post(path, body)
    assert (found["rows"], found["matched_items"], found["annotations"]) == (2, 1, 1)
    assert not found["complete"] and found["unknown_classes"] == []
    [example] = found["examples"]
    assert [x["data"]["w"] for x in example["labels"]] == [5] and found["changes"] == 1
    assert found["problems"] == ["Found no item of this project for 1 row, for example x.jpg"]
    assert await labels_by_key(world, owner, project) == {}
    bad = await owner.post(path, body | {"format": "coco"}, expect=422)
    assert "could not be read as COCO JSON" in bad["message"]
    await owner.post(path, body | {"uri": "s3://other/a.csv"}, expect=422)
    await owner.post(path, body | {"uri": f"upload://{world.org.id}/no.csv"}, expect=404)
    elsewhere = f"upload://{uuid.uuid4()}/a.csv"
    await owner.post(path, body | {"uri": elsewhere}, expect=422)


async def test_a_preview_says_which_tasks_would_change(world: World):
    """Given a task that somebody finished, finished labels leave it alone, suggestions do not."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    await do_task(owner, project, box())
    rows = [(f"0000{i}.jpg", "car", 1, 1, 5, 5) for i in range(3)]
    body = {"uri": await world.upload("a.csv", table(*rows)), "format": "csv"}
    path = f"/projects/{project.id}/label-imports/preview"
    assert (await owner.post(path, body | {"use_as": "final"}))["changes"] == 2
    assert (await owner.post(path, body | {"use_as": "suggestions"}))["changes"] == 3


async def test_results_of_a_coco_model(world: World):
    """Given what models write, a list without images, names come from it or the file next to it."""
    owner = await world.person("owner")
    project = await world.project(owner, images=2)
    first, second = "00000.jpg", "00001.jpg"
    path = f"/projects/{project.id}/label-imports/preview"
    result = {"category_id": 3, "bbox": [1, 2, 30, 40], "score": 0.9}
    rows = [result | {"image_id": "00000"}, result | {"image_id": 7, "file_name": second}]
    uri = await world.upload("predictions.json", json.dumps(rows))
    found = await owner.post(path, {"uri": uri, "class_map": {"3": "car"}})
    assert (found["format"], found["matched_items"], found["annotations"]) == ("coco", 2, 2)

    numbers = json.dumps([result | {"image_id": 7}])
    alone = await owner.post(path, {"uri": await world.upload("p.json", numbers)})
    assert alone["matched_items"] == 0 and "with only a number" in alone["problems"][0]
    truth = {"images": [{"id": 7, "file_name": first}], "categories": [{"id": 3, "name": "car"}]}
    both = io.BytesIO()
    with zipfile.ZipFile(both, "w") as archive:
        archive.writestr("p.json", numbers)
        archive.writestr("val.json", json.dumps(truth | {"annotations": []}))
    found = await owner.post(path, {"uri": await world.upload("both.zip", both.getvalue())})
    assert (found["rows"], found["annotations"]) == (1, 1)


async def test_results_of_a_coco_model_go_in_alone(world: World):
    """Given only numbers, images are found by theirs, and classes by the COCO file from before."""
    owner = await world.person("owner")
    project = await world.project(owner, images=4)
    names = ["000000000007.jpg", "a/00012.jpg", "b/012.jpg", "x.jpg"]
    await rename(project, *((name, f"https://example.com/{name}") for name in names))
    found = {"bbox": [1, 2, 30, 40], "score": 0.9}

    async def look(*numbers: tuple[int, int], **more: Any) -> dict[str, Any]:
        rows = [found | {"image_id": i, "category_id": c} for i, c in numbers]
        uri = await world.upload("results.json", json.dumps(rows))
        return await owner.post(
            f"/projects/{project.id}/label-imports/preview", {"uri": uri} | more
        )

    # Nothing else is known, so it was trained on what we export. That counts from 1.
    ours = await look((7, 2), (12, 2))
    assert (ours["matched_items"], ours["annotations"]) == (1, 1)
    assert "Found several items for 1 row, for example 12" in ours["problems"]
    [name] = ours["names"]
    assert (name["name"], name["called"], name["id"]) == ("2", "Person", "person")
    assert ours["numbers_from"].endswith("our own COCO export")
    from_zero = await look((7, 0), (7, 1))
    assert (from_zero["annotations"], from_zero["numbers_from"]) == (0, None)

    truth = {
        "images": [{"id": 1, "file_name": "x.jpg"}],
        "categories": [
            {"id": 64, "name": "Person"},
            {"id": 2, "name": "Car"},
            {"id": 46, "name": "bed"},
        ],
        "annotations": [{"id": 1, "image_id": 1, "category_id": 2, "bbox": [1, 2, 3, 4]}],
    }
    coco = {"format": "coco", "use_as": "final"}
    await bring_in(world, owner, project, json.dumps(truth), "train.json", **coco)
    rows = json.dumps([found | {"image_id": 7, "category_id": 64}])
    result = (await bring_in(world, owner, project, rows, "p.json", format="coco"))["result"]
    assert (result["matched_items"], result["annotations"]) == (1, 1)
    assert result["problems"] == [result["numbers_from"]] and "train.json" in result["problems"][0]
    changed = await look((7, 2), (7, 64), class_map={"64": "car"})
    assert {n["name"]: n["id"] for n in changed["names"]} == {"2": "car", "64": "car"}
    [gone] = (await look((7, 46)))["names"]  # a class that this project does not have
    assert (gone["name"], gone["called"], gone["id"]) == ("46", "bed", None)


async def test_results_of_yolo_have_the_numbers_of_our_export(world: World):
    """Given predictions without the names of their classes, which YOLO counts from 0."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    files = packed({"labels/00000.txt": "1 0.5 0.5 0.2 0.2 0.9\n"})
    body = {"uri": await world.upload("predict.zip", files)}
    found = await owner.post(f"/projects/{project.id}/label-imports/preview", body)
    assert found["numbers_from"].endswith("our own YOLO export")
    done = await bring_in(world, owner, project, files, "predict.zip", format="yolo")
    assert done["result"]["annotations"] == 1
    [found] = (await owner.post(f"/projects/{project.id}/next"))["annotations"]
    assert (found["class_id"], found["confidence"]) == ("person", 0.9)


async def test_labels_of_people_and_results_of_a_model_in_one_file(world: World):
    """Given both, finished labels brings in both as what they are, suggestions only the results."""
    owner = await world.person("owner")
    project = await world.project(owner, images=3)
    truth = {
        "images": [{"id": n, "file_name": f"0000{n}.jpg"} for n in range(3)],
        "categories": [{"id": 1, "name": "car"}],
        "annotations": [
            {"id": n, "image_id": n, "category_id": 1, "bbox": [1, 2, 3, 4]} for n in (0, 1)
        ],
    }
    result = {"category_id": 1, "bbox": [5, 5, 9, 9], "score": 0.5}
    file = io.BytesIO()
    with zipfile.ZipFile(file, "w") as archive:
        archive.writestr("train.json", json.dumps(truth))
        archive.writestr("p.json", json.dumps([result | {"image_id": n} for n in (1, 2)]))
    path = f"/projects/{project.id}/label-imports/preview"
    body = {"uri": await world.upload("both.zip", file.getvalue()), "skip_empty": True}
    only = await owner.post(path, body)
    assert (only["annotations"], only["changes"], only["suggested_items"]) == (2, 2, 2)
    assert "Left out the labels of people in 2 items" in only["problems"][0]
    both = await owner.post(path, body | {"use_as": "final"})
    counts = [both[k] for k in ("annotations", "finished", "suggested_items", "changes")]
    assert counts == [4, 2, 2, 3] and both["problems"] == []

    options = {"format": "coco", "use_as": "final", "skip_empty": True}
    done = (await bring_in(world, owner, project, file.getvalue(), "both.zip", **options))["result"]
    assert (done["annotations"], done["finished"], done["suggested_items"]) == (4, 2, 2)
    assert set(await labels_by_key(world, owner, project)) == {"00000.jpg", "00001.jpg"}
    space = await owner.post(f"/projects/{project.id}/next")
    assert [x["confidence"] for x in space["annotations"]] == [0.5]


async def test_boxes_in_shares_are_noticed(world: World):
    """Given only boxes from 0 to 1 in a format of pixels, the result asks what they are."""
    owner = await world.person("owner")
    project = await world.project(owner, images=2)
    shares = [(0, [0.1, 0.2, 0.3, 0.4]), (1, [0, 0, 1, 1])]
    options = {"name": "shares.json", "format": "coco"}
    coco = {
        "images": [{"id": n, "file_name": f"0000{n}.jpg"} for n, _ in shares],
        "categories": [{"id": 1, "name": "car"}],
        "annotations": [{"image_id": n, "category_id": 1, "bbox": b} for n, b in shares],
    }
    result = (await bring_in(world, owner, project, json.dumps(coco), **options))["result"]
    said = "2 boxes are smaller than a pixel. Are they shares from 0 to 1?"
    assert result["problems"] == [said] and result["annotations"] == 2
    coco["annotations"].append({"image_id": 0, "category_id": 1, "bbox": [1, 1, 30, 30]})
    more = await bring_in(world, owner, project, json.dumps(coco), **options)
    assert more["result"]["problems"] == []


async def test_a_preview_matches_names_and_answers_and_takes_corrections(world: World):
    """Given predictions with other names, a preview says what fits, and maps change it."""
    owner = await world.person("owner")
    options = [{"id": "good", "name": "Positive"}, {"id": "bad", "name": "Negative"}]
    question = {"id": "tone", "title": "Tone", "type": "select", "options": options}
    contents = ({"text": "Fine."}, {"text": "Awful."}, {"text": "Hm."})
    project = await world.project(owner, contents=contents, schema={"questions": [question]})
    rows = [("Fine.", ["positive"]), ("Awful.", ["NEG"]), ("Hm.", [])]
    lines = "\n".join(json.dumps({"text": t, "label": label}) for t, label in rows)
    body = {"uri": await world.upload("a.jsonl", lines), "use_as": "final"}
    path = f"/projects/{project.id}/label-imports/preview"
    found = await owner.post(path, body)
    assert (found["format"], found["labels"], found["annotations"]) == ("doccano", 2, 1)
    assert (found["matched_items"], found["empty_items"]) == (3, 1)
    [name] = found["names"]
    assert (name["name"], name["what"], name["id"]) == ("label", "question", "tone")
    assert name["is_guess"]
    assert {v["value"]: v["id"] for v in name["values"]} == {"positive": "good", "NEG": None}
    assert (
        "Left out 1 label: “Tone”: 'NEG' is not one of its options, for example"
        in (found["problems"][0])
    )

    maps = {"class_map": {"label": "tone"}, "value_map": {"label": {"NEG": "bad"}}}
    found = await owner.post(path, body | maps)
    assert (found["annotations"], found["problems"]) == (2, [])
    left_out = await owner.post(path, body | {"class_map": {"label": ""}})
    assert left_out["annotations"] == 0 and left_out["names"][0]["left_out"]
    assert "as you chose" in left_out["problems"][0]

    await owner.post(path.removesuffix("/preview"), body | maps | {"skip_empty": True}, expect=202)
    await world.run_jobs()
    done = {
        k: x[0]["data"]["value"] for k, x in (await labels_by_key(world, owner, project)).items()
    }
    assert sorted(done.values()) == ["bad", "good"]  # the third is still to label


async def test_a_spreadsheet_answers_the_questions_of_a_project(world: World):
    """Given columns called like its questions, their cells are answers, and one is found by fit.

    Other columns say nothing here, and an item that nobody answered for stays as it was.
    """
    owner = await world.person("owner")
    options = [{"id": "a", "name": "Cat"}, {"id": "b", "name": "Dog"}]
    schema = {
        "questions": [
            {"id": "wet", "title": "Is it wet?", "type": "boolean"},
            {"id": "look", "title": "Quality of the photo", "type": "rating"},
            {"id": "animal", "title": "Animal", "type": "select", "options": options},
        ]
    }
    project = await world.project(owner, images=3, schema=schema)
    sheet = (
        "Photo;Camera;is it wet?;Quality of the photo;species label\n"
        "00000.jpg;north;yes;4;cat\n00001.jpg;south;no;5;DOG\n00002.jpg;south;;;\n"
    )
    options = {"format": "auto", "use_as": "final"}
    done = await bring_in(world, owner, project, sheet, "checks.csv", **options)
    assert done["result"]["labels"] == 6
    found = {
        key: {x["class_id"]: x["data"]["value"] for x in labels}
        for key, labels in (await labels_by_key(world, owner, project)).items()
    }
    assert found == {
        "00000.jpg": {"wet": True, "look": 4, "animal": "a"},
        "00001.jpg": {"wet": False, "look": 5, "animal": "b"},
    }


async def test_a_compressed_file_is_opened_first(world: World):
    """Given answers in a .gz file they are read, and a TAR archive says how to go on."""
    owner = await world.person("owner")
    question = {"id": "wet", "title": "Is it wet?", "type": "boolean"}
    project = await world.project(owner, images=1, schema={"questions": [question]})
    small = gzip.compress(b"photo,is it wet?\n00000.jpg,yes\n")
    options = {"format": "auto", "use_as": "final"}
    done = await bring_in(world, owner, project, small, "checks.csv.gz", **options)
    assert done["result"]["labels"] == 1
    out = io.BytesIO()
    with tarfile.open(fileobj=out, mode="w") as archive:
        archive.addfile(tarfile.TarInfo("checks.csv"))
    body = {"uri": await world.upload("checks.tar", out.getvalue()), **options}
    problem = await owner.post(f"/projects/{project.id}/label-imports/preview", body, expect=422)
    assert "This is a TAR archive. Unpack it" in problem["message"]


async def test_an_export_of_ours_comes_back_the_same(world: World):
    """Given everything about labels in one project, another gets them with the same ids."""
    owner = await world.person("owner")
    first = await world.project(owner, images=2, review_percent=0)
    labels = [box(attributes={"occluded": True}), box(x=9, class_id="person", source="model")]
    key = await do_task(owner, first, *labels)
    export = await make(world, owner, first, "openannotate")
    content = await download(owner, export)
    second = await world.project(owner, images=2)
    job = await bring_in(
        world, owner, second, content, "x.zip", format="openannotate", use_as="final"
    )
    assert job["result"]["problems"] == []
    before = (await labels_by_key(world, owner, first))[key]
    assert (await labels_by_key(world, owner, second))[key] == before and len(before) == 2


def mask_of(values: list[int], width: int = 640, height: int = 480) -> bytes:
    """Return a picture with a column of the same width for each of these numbers."""
    pixels = np.repeat(np.array([values], np.uint8), width // len(values), axis=1)
    out = io.BytesIO()
    Image.fromarray(np.repeat(pixels, height, axis=0)).save(out, "PNG")
    return out.getvalue()


async def test_masks_find_their_pictures_and_the_shapes_of_classes(world: World):
    """Given masks of other sizes and names, they fit their pictures, as outlines where a class
    has only those. One with other proportions is left out.
    """
    kinds = {"cat": ["mask"], "dog": ["polygon"]}
    classes = [{"id": c, "name": c, "color": "#2563EB", "kinds": k} for c, k in kinds.items()]
    owner = await world.person("owner")
    project = await world.project(owner, images=3, schema={"classes": classes})
    await rename(
        project,
        ("aachen_1_leftImg8bit.png", "https://example.com/1.png"),
        ("cat1.jpg", "https://example.com/2.jpg"),
        ("cat2.jpg", "https://example.com/3.jpg"),
    )
    masks = {
        "cat1_jpg.rf.0a1b2c_mask.png": mask_of([0, 1, 2, 0], 320, 240),
        "cat2_mask.png": mask_of([0, 1, 2, 0], 480, 480),
        "aachen_1_mask.png": mask_of([0, 1, 1, 1]),
        "classes.txt": "background\ncat\ndog\n",
    }
    options = {"format": "auto", "use_as": "final"}
    done = await bring_in(world, owner, project, packed(masks), "masks.zip", **options)
    assert done["result"]["format"] == "masks" and done["result"]["matched_items"] == 3
    said = " ".join(done["result"]["problems"])
    assert "Left out 2 labels, because the image has another shape than the file says" in said
    assert "Turned 1 mask into polygons, which the class needs" in said
    found = await labels_by_key(world, owner, project)
    assert set(found) == {"aachen_1_leftImg8bit.png", "cat1.jpg"}
    cat, dog = sorted(found["cat1.jpg"], key=lambda x: x["class_id"])
    assert cat["data"] == geometry.encode(np.repeat([[0, 1, 0, 0]], 160, 1).repeat(480, 0))
    assert sorted(dog["data"]["rings"][0]) == [[320, 0], [320, 480], [480, 0], [480, 480]]


async def test_boxes_of_tables_become_tables(world: World):
    """Given boxes around tables for a class with rows and columns, each is a table of one cell."""
    table = {"id": "table", "name": "Table", "color": "#2563EB", "kinds": ["table"]}
    owner = await world.person("owner")
    project = await world.project(owner, images=1, schema={"classes": [table]})
    await rename(project, ("page.png", "https://example.com/1.png"))
    boxes = b"image,class,x,y,w,h\npage.png,Table,10,20,300,40\n"
    done = await bring_in(world, owner, project, boxes, "b.csv", format="auto", use_as="final")
    told = "Turned 1 box into tables, which the class needs, for example page.png"
    assert told in done["result"]["problems"]
    [label] = (await labels_by_key(world, owner, project))["page.png"]
    size = {"x": 10, "y": 20, "w": 300, "h": 40}
    assert label["kind"] == "table" and label["data"].items() >= size.items()
    assert [(c["row"], c["column"]) for c in label["data"]["cells"]] == [(0, 0)]


async def test_our_image_folder_for_hugging_face_comes_back(world: World):
    """Given its ZIP as people download it, boxes and answers go to the same images."""
    owner = await world.person("owner")
    question = {"id": "sharp", "title": "Is it sharp?", "type": "boolean"}
    schema = CARS | {"questions": [question]}
    options = {"schema": schema, "images": 2, "review_percent": 0}
    first, second = [await world.project(owner, **options) for _ in range(2)]
    answer = {"id": str(new_id()), "class_id": "sharp", "kind": "answer", "data": {"value": False}}
    key = await do_task(owner, first, box(), answer)
    content = await download(owner, await make(world, owner, first, "imagefolder"))
    options = {"name": "x.zip", "format": "auto", "use_as": "final"}
    result = (await bring_in(world, owner, second, content, **options))["result"]
    assert (result["format"], result["problems"]) == ("imagefolder", [])
    before, after = [(await labels_by_key(world, owner, p))[key] for p in (first, second)]
    said = [{x["class_id"]: x["data"] for x in labels} for labels in (before, after)]
    assert said[0] == said[1] and len(after) == 2


async def test_folders_for_classes_are_answers_for_items_that_are_here(world: World):
    """Given the list of an export, whose names have the folders of items in them, all are found."""
    owner = await world.person("owner")
    options = [{"id": "ok", "name": "Healthy"}, {"id": "ill", "name": "Rust"}]
    question = {"id": "state", "title": "State", "type": "select", "options": options}
    project = await world.project(owner, images=4, schema={"questions": [question]})
    keys = [f"{day}/{n}.jpg" for day in ("mon", "tue") for n in (1, 2)]
    await rename(project, *((key, f"https://example.com/{key}") for key in keys))
    folders = ("Healthy", "Rust", "Rust", "Healthy")
    listed = [
        f"train/{folder}/{key.replace('/', '__')}"
        for folder, key in zip(folders, keys, strict=True)
    ]
    options = {"name": "files.txt", "format": "auto", "use_as": "final"}
    result = (await bring_in(world, owner, project, "\n".join(listed), **options))["result"]
    assert (result["format"], result["matched_items"]) == ("class_folders", 4)
    found = await labels_by_key(world, owner, project)
    said = [found[key][0]["data"]["value"] for key in keys]
    assert said == ["ok", "ill", "ill", "ok"]


async def test_a_file_that_matches_nothing_fails_with_an_example(world: World):
    """Given labels of other images, the job says so instead of succeeding with nothing."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    content = table(("other.jpg", "car", 1, 1, 5, 5))
    job = await bring_in(world, owner, project, content, state="failed")
    assert job["error"].startswith("Nothing was imported. None of its 1 items is in this project")
    broken = table(("00000.jpg", "car", 1, 1, 5, 5), ("00000.jpg", "car", 1, "one", 5, 5))
    job = await bring_in(world, owner, project, broken, use_as="final", state="failed")
    assert "line 3" in job["error"]
    assert await labels_by_key(world, owner, project) == {}


def test_a_list_where_one_choice_belongs_is_a_problem_not_a_crash():
    """Given a value of the wrong type for a select, checking it says so."""
    options = [{"id": "red", "name": "Red"}]
    color = Attribute(id="color", name="Color", type="select", options=options)
    assert value_problem(color, "red") is None
    assert value_problem(color, ["red"])
    assert value_problem(color.model_copy(update={"type": "multiselect"}), [["red"]])


async def test_text_goes_out_as_doccano_and_comes_back(world: World):
    """Given labels on a text that was sent and one that was uploaded, both survive the trip."""
    schema = {
        "classes": [{"id": "per", "name": "Person", "color": "#2563EB", "kinds": ["span"]}],
        "questions": [
            {
                "id": "mood",
                "title": "Mood",
                "type": "select",
                "options": [{"id": "good", "name": "Very good"}, {"id": "bad", "name": "Bad"}],
            }
        ],
    }
    owner = await world.person("owner")
    ann, bob = "\N{WAVING HAND SIGN} Ann", "\N{WAVING HAND SIGN} Bob"
    first = await world.project(owner, contents=({"text": ann},), schema=schema, review_percent=0)
    uploads = await world.dataset()
    await world.add_files(uploads, {"bob.txt": bob.encode("utf-16")})
    await world.run_jobs()
    [item] = (await world.items_of(uploads)).values()
    await world.add_task(first, item.id)
    name = {"class_id": "per", "kind": "span", "data": {"start": 2, "end": 5}}
    mood = {"class_id": "mood", "kind": "answer", "data": {"value": "good"}}
    for _ in range(2):
        labels = [x | {"id": str(uuid.uuid4())} for x in (name, mood)]
        await do_task(owner, first, *labels)
    content = await download(owner, await make(world, owner, first, "doccano"))

    second = await world.project(owner, contents=({"text": ann}, {"text": bob}), schema=schema)
    job = await bring_in(world, owner, second, content, "x.zip", format="doccano", use_as="final")
    assert job["result"]["problems"] == []
    found = await labels_by_key(world, owner, second)
    assert sorted(found) == ["text-0", "text-1"], "the second is found by what it says"
    for labels in found.values():
        kept = [{k: x[k] for k in name} for x in labels]
        assert sorted(kept, key=lambda x: x["kind"]) == [mood, name]


@pytest.mark.parametrize("format_id", ["doccano", "prodigy"])
async def test_a_chat_goes_out_as_texts_and_comes_back(world: World, format_id: str):
    """Given a chat with labels in two messages and an answer, all return to where they were."""
    schema = {
        "classes": [{"id": "per", "name": "Person", "color": "#2563EB", "kinds": ["span"]}],
        "questions": [
            {
                "id": "mood",
                "title": "Mood",
                "type": "select",
                "options": [{"id": "good", "name": "Very good"}, {"id": "bad", "name": "Bad"}],
            }
        ],
    }
    owner = await world.person("owner")
    messages = [{"role": "user", "content": "I am Ann"}, {"role": "assistant", "content": "Hi Ann"}]
    chat = {"messages": messages}
    first, second = [
        await world.project(owner, contents=(chat,), schema=schema, review_percent=0)
        for _ in range(2)
    ]
    labels = [
        {"class_id": "per", "kind": "span", "data": {"start": a, "end": a + 3, "target": part}}
        for a, part in ((5, "messages/0"), (3, "messages/1"))
    ]
    labels.append({"class_id": "mood", "kind": "answer", "data": {"value": "good"}})
    await do_task(owner, first, *(x | {"id": str(uuid.uuid4())} for x in labels))
    content = await download(owner, await make(world, owner, first, format_id))
    job = await bring_in(world, owner, second, content, "x.zip", format=format_id, use_as="final")
    assert (job["result"]["rows"], job["result"]["problems"]) == (1, [])
    [found] = (await labels_by_key(world, owner, second)).values()
    kept = [{k: x[k] for k in ("class_id", "kind", "data")} for x in found]
    assert sorted(kept, key=str) == sorted(labels, key=str)


def test_problems_name_an_item_from_an_archive_by_the_end_of_its_path():
    """Given an item called by the archive and folders it was in, a sentence stays short."""
    problems = Problems()
    problems.note("Left out {n labels}", "task_77_annotations_2026_12_09_cvat 1.1/images/4100.jpg")
    problems.note("Left out {n labels}", "val/1.jpg")
    assert problems.sentences() == ["Left out 2 labels, for example …/4100.jpg, val/1.jpg"]


def test_every_format_that_can_be_read_is_recognized(tmp_path):
    """Given a file in none of them, the answer names each format that has a reader."""
    (tmp_path / "notes.json").write_text("{}")
    with pytest.raises(ValueError, match="in none of the formats") as refused:
        recognize(Source(tmp_path / "notes.json", "notes.json"))
    readable = [f.name for f in FORMATS.values() if f.reader]
    assert [name for name in readable if name not in str(refused.value)] == []


async def test_labels_without_a_name_are_about_the_only_one_there_is(world: World):
    """Given boxes without a class, or numbers in place of options, one class or question is meant.

    Which option a number is stays for people to say.
    """
    owner = await world.person("owner")
    options = [{"id": "a", "name": "Ripe"}, {"id": "b", "name": "Green"}]
    head = {"id": "head", "name": "Wheat head", "color": "#2563EB", "kinds": ["bbox"]}
    question = {"id": "state", "title": "State", "type": "select", "options": options}
    project = await world.project(
        owner, images=1, schema={"classes": [head], "questions": [question]}
    )
    path = f"/projects/{project.id}/label-imports/preview"
    boxes = await world.upload("a.csv", "image_id,x,y,width,height\n00000.jpg,1,2,30,40\n")
    [name] = (found := await owner.post(path, {"uri": boxes}))["names"]
    assert (name["name"], name["id"], name["is_guess"]) == ("Object", "head", True)
    assert (found["annotations"], found["problems"]) == (1, [])
    numbers = await world.upload("b.csv", "image,label\n00000.jpg,1\n")
    [name] = (await owner.post(path, {"uri": numbers}))["names"]
    assert (name["id"], name["is_guess"]) == ("state", True)
    assert name["values"] == [{"value": "1", "count": 1, "id": None}]
    maps = {"value_map": {"label": {"1": "b"}}}
    assert (await owner.post(path, {"uri": numbers} | maps))["annotations"] == 1


def test_a_table_without_labels_says_what_it_needs(tmp_path):
    """Given a table that names files and no labels, the answer is about its columns."""
    (tmp_path / "photos.csv").write_text("file,width\n1.jpg,640\n2.jpg,800\n")
    with pytest.raises(ValueError, match=r"No labels were found in this table\. One column has to"):
        recognize(Source(tmp_path / "photos.csv", "photos.csv"), [Modality.IMAGE])


@pytest.mark.parametrize("content", [b"- start: 12.5\n  label: Normal\n", bytes(range(256)), b""])
def test_a_file_of_another_kind_is_not_taken_for_heartbeats(tmp_path, content: bytes):
    """Given text or something else beside a recording, it is in no format, not full of beats."""
    (tmp_path / "events.yaml").write_bytes(content)
    with pytest.raises(ValueError, match=r"in none of the formats .* WFDB annotations"):
        recognize(Source(tmp_path / "events.yaml", "events.yaml"), [Modality.SERIES])


async def test_tasks_of_label_studio_are_imported(world: World):
    """Given an export of Label Studio, names become ids, and what was changed is reported."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    size = {"original_width": 640, "original_height": 480, "image_rotation": 0}
    box_, round_ = (
        size | {"id": f"r{n}", "type": kind, "from_name": "label", "to_name": "image", "value": v}
        for n, (kind, v) in enumerate(
            [
                ("rectanglelabels", {"x": 10, "y": 25, "width": 50, "height": 50, "rotation": 0}),
                ("ellipselabels", {"x": 50, "y": 50, "radiusX": 5, "radiusY": 5, "rotation": 0}),
            ]
        )
    )
    box_["value"]["rectanglelabels"], round_["value"]["ellipselabels"] = ["Car"], ["car"]
    asked = {"id": "q", "type": "choices", "from_name": "blurry", "to_name": "image"}
    asked["value"] = {"choices": ["Yes"]}
    task = {
        "id": 1,
        "data": {"image": "https://example.com/00000.jpg"},
        "annotations": [{"id": 1, "result": [box_, round_, asked]}],
    }
    options = {"format": "label_studio", "name": "tasks.json", "use_as": "final"}
    job = await bring_in(world, owner, project, json.dumps([task]), **options)
    assert job["result"]["annotations"] == 3
    assert job["result"]["problems"] == ["Ellipses became polygons"]
    labels = {x["kind"]: x for x in (await labels_by_key(world, owner, project))["00000.jpg"]}
    assert labels["bbox"]["data"] == {"x": 64, "y": 120, "w": 320, "h": 240, "r": 0}
    assert labels["bbox"]["class_id"] == labels["polygon"]["class_id"] == "car"
    assert labels["answer"]["class_id"] == "blurry" and labels["answer"]["data"]["value"] is True


async def test_labels_on_words_find_their_place_in_the_text(world: World):
    """Given CoNLL with spaces that the text does not have, labels are moved, never misplaced."""
    schema = {"classes": [{"id": "org", "name": "Org", "color": "#2563EB", "kinds": ["span"]}]}
    owner = await world.person("owner")
    contents = ({"text": "Ann joined \n Acme."}, {"text": "Something else"})
    project = await world.project(owner, contents=contents, schema=schema)
    file = "".join(f"# id = text-{n}\nAnn\tO\njoined\tO\nAcme\tB-Org\n.\tO\n\n" for n in (0, 1))
    job = await bring_in(world, owner, project, file, "model.conll", format="auto", use_as="final")
    assert job["result"]["format"] == "conll"
    assert job["result"]["problems"] == [
        "Left out 1 label: the item has another text than the file, for example text-1",
        "Left 1 task unchanged: no label in the file fits, for example text-1",
    ]
    found = await labels_by_key(world, owner, project)
    assert [x["data"] for x in found["text-0"]] == [{"start": 13, "end": 17}]


def test_boxes_on_a_stretched_picture_of_a_page_fit_the_page():
    """Given a page drawn as a square, as in DocLayNet, boxes are placed in points on page 0."""
    schema = {"classes": [{"id": "text", "name": "Text", "color": "#2563EB", "kinds": ["bbox"]}]}
    fitter = Fitter(
        SchemaChecker(LabelSchema.model_validate(schema)), {}, Problems(), is_suggestion=False
    )
    data = {"x": 100.0, "y": 100.0, "w": 500.0, "h": 50.0}
    item = ImportItem("a.png", [ImportLabel("Text", Kind.BBOX, data)], size=(1000, 1000))
    [found] = fitter.fit(item, Target(uuid.uuid4(), "a.pdf", 600, 800, "document"))
    assert found.data == {"x": 60, "y": 80, "w": 300, "h": 40, "r": 0, "page": 0}
    assert not fitter.fit(item, Target(uuid.uuid4(), "a.jpg", 600, 800, "image"))


async def test_tracks_may_be_off_by_some_pixels(world: World):
    """Given a tracker whose boxes shake, a pixel leaves two keyframes, and says so."""
    owner = await world.person("owner")
    project = await world.project(owner, images=1)
    async with session() as db:
        is_its = Item.id.in_(select(Task.item_id).where(Task.project_id == project.id))
        about = {"modality": "video", "media_type": "video/mp4", "fps": 25, "frame_count": 25}
        await db.execute(update(Item).where(is_its).values(key="street.mp4", **about))
        is_it = Project.id == project.id
        await db.execute(update(Project).where(is_it).values(modality="video"))
        await db.commit()
    shake = [0, 0.4, -0.3, 0.35, -0.4]
    # The class has no attribute for how much of it is in sight.
    lines = [f"{n + 1},1,{101 + 5 * n + shake[n % 5]},21,30,60,1,1,0.{n + 10}" for n in range(25)]
    body = {
        "uri": await world.upload("street.txt", "\n".join(lines)),
        "format": "mot",
        "class_map": {"Pedestrian": "car"},
    }
    path = f"/projects/{project.id}/label-imports/preview"
    exact = await owner.post(path, body)
    assert exact["annotations"] == 1 and exact["positions"] == exact["kept_positions"] > 20
    close = await owner.post(path, body | {"pixels_off": 1})
    assert (close["positions"], close["kept_positions"]) == (exact["positions"], 2)

    job = await bring_in(world, owner, project, "", **body, pixels_off=1)
    assert job["result"]["kept_positions"] == 2
    lost = "Dropped 'visibility' from 1 label: Car has no such attribute, for example street.mp4"
    assert job["result"]["problems"] == [lost], "once, however many frames it is in"
    [label] = (await owner.post(f"/projects/{project.id}/next"))["annotations"]
    for n in range(25):
        found = geometry.shape_at(label["data"], n)
        assert found and abs(found[0]["x"] - (100 + 5 * n + shake[n % 5])) <= 1.01
