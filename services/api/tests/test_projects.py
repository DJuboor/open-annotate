"""Projects, their people, their label schema, and what waits for each person."""

import copy
import uuid
from datetime import UTC, datetime, timedelta
from typing import Any

import pytest
from sqlalchemy import func, select, update

from openannotate_server.access import BUILT_IN_ROLES, P, who_can
from openannotate_server.api import projects
from openannotate_server.db import session
from openannotate_server.models import (
    Annotation,
    ApiKey,
    Assignment,
    AuditEvent,
    Batch,
    Item,
    Ontology,
    OntologyVersion,
    Project,
    ProjectMember,
    Role,
    Task,
    new_id,
)
from openannotate_server.security import hash_token
from tests.world import CARS, World, box, statements, uid


async def _create(person, world: World, expect: int = 201, **body):
    body = {"name": "Cars", "modality": "image", "label_schema": CARS} | body
    return await person.post(f"/orgs/{world.org.id}/projects", body, expect=expect)


async def _label(person, project_id, *boxes) -> str:
    space = await person.post(f"/projects/{project_id}/next", {})
    task_id = space["task"]["id"]
    body = {"base_version": space["work"]["version"], "upserts": list(boxes) or [box()]}
    assert (await person.post(f"/tasks/{task_id}/submit", body))["problems"] == []
    return task_id


async def _task(task_id: str) -> Task:
    async with session() as db:
        return await db.get_one(Task, uuid.UUID(task_id))


async def _actions(world: World) -> list[str]:
    async with session() as db:
        query = select(AuditEvent.action).where(AuditEvent.org_id == world.org.id)
        return list(await db.scalars(query.order_by(AuditEvent.id)))


# --- Creating and listing ----------------------------------------------------------------


async def test_a_project_is_created_with_its_schema_and_items(world: World):
    """Given a schema and a dataset, one request makes a project that is ready to label."""
    owner = await world.person("owner")
    dataset = await world.dataset(images=6)
    async with session() as db:
        await db.execute(
            update(Item).where(Item.dataset_id == dataset.id).values(thumb_key="t/x.webp")
        )
        await db.commit()
    made = await _create(owner, world, dataset_id=str(dataset.id), workflow={"labels_per_item": 2})
    assert made["ontology"]["version"] == made["ontology"]["latest_version"] == 1
    assert made["ontology"]["name"] == "Cars"
    assert made["label_schema"]["classes"][0]["id"] == "car"
    assert set(made["permissions"]) == set(BUILT_IN_ROLES["owner"])
    assert made["role"] == "owner" and made["member_count"] == 1

    [batch] = await owner.get(f"/projects/{made['id']}/batches")
    assert batch["name"] == "Street" and batch["job"]["state"] == "queued"
    await world.run_jobs()
    [batch] = await owner.get(f"/projects/{made['id']}/batches")
    assert batch["job"]["state"] == "succeeded" and batch["progress"]["todo"] == 6
    async with session() as db:
        tasks = (await db.scalars(select(Task).where(Task.project_id == made["id"]))).all()
    assert {(t.labels_wanted, t.open_slots) for t in tasks} == {(2, 2)}
    covers = (await owner.get(f"/projects/{made['id']}"))["covers"]
    assert len(covers) == 5 and all("x%2Ewebp" in c["thumb_url"] for c in covers)
    assert await _actions(world) == ["ontology.published", "project.created"]


async def test_a_project_of_texts_shows_how_they_begin(world: World):
    """There are no pictures of texts, so lists get the first words of the first ones."""
    owner = await world.person("owner")
    project = await world.project(contents=({"text": "The harbor was closed."}, {"text": "Later"}))
    covers = (await owner.get(f"/projects/{project.id}"))["covers"]
    assert [(c["preview"], c["thumb_url"]) for c in covers] == [
        ("The harbor was closed.", None),
        ("Later", None),
    ]


async def test_a_project_starts_with_the_chosen_items_and_people(world: World):
    """Given a part of a dataset and two people, only those are in the new project."""
    owner = await world.person("owner")
    ann, bo = await world.person("annotator", "Ann"), await world.person("annotator", "Bo")
    dataset = await world.dataset(images=6)
    members = [{"user_id": str(ann.id)}, {"user_id": str(bo.id), "role": "reviewer"}]
    chosen = {"dataset_id": str(dataset.id), "items": {"filter": {"q": "00003"}}}
    made = await _create(owner, world, members=members, **chosen)
    await world.run_jobs()
    assert made["member_count"] == 3
    people = await owner.get(f"/projects/{made['id']}/members")
    roles = {p["user"]["name"]: p["role"] for p in people}
    assert roles == {"Ada": None, "Ann": None, "Bo": "reviewer"}
    count = await owner.post(f"/projects/{made['id']}/tasks/count", {"filter": {}})
    assert count["total"] == 1
    await _create(owner, world, members=[{"user_id": str(uuid.uuid4())}], expect=404)


async def test_invited_people_are_in_a_new_project(world: World):
    """Given two invitations, one accepted meanwhile, both people find the project they were for."""
    owner = await world.person("owner")
    emails = ["tom@example.com", "lea@example.com", "nobody@example.com"]
    body = {"emails": emails[:2], "role": "annotator"}
    made = await owner.post(f"/orgs/{world.org.id}/invitations", body, expect=201)
    tom, lea = (f"/invitations/{i['link'].rpartition('/')[2]}/accept" for i in made)
    account = {"name": "New", "password": "correct horse battery"}
    here = world.visitor()
    await here.post(tom, account)
    dataset = await world.dataset(images=2)
    project = await _create(owner, world, dataset_id=str(dataset.id), invited=emails)
    await world.run_jobs()
    assert project["member_count"] == 2, "the owner and who has accepted"
    [pending] = await owner.get(f"/orgs/{world.org.id}/invitations")
    assert (pending["email"], pending["project_ids"]) == ("lea@example.com", [project["id"]])
    later = world.visitor()
    await later.post(lea, account)
    for person in (here, later):
        assert (await person.post(f"/projects/{project['id']}/next"))["task"]["id"]


async def test_mistakes_when_creating_are_explained(world: World, app):
    """Given ids of others, no usable items, or no right to make a schema, nothing is created."""
    owner = await world.person("owner")
    await _create(owner, world, 422, label_schema=None)
    texts = await world.dataset({"text": "Hello"})
    problem = await _create(owner, world, 422, dataset_id=str(texts.id))
    assert problem["message"] == "The dataset “Street” has no image items. Add some to it first"
    async with World(app) as other:
        theirs = await other.project()
        async with session() as db:
            item = await db.scalar(
                select(Item).join(Task, Task.item_id == Item.id).where(Task.project_id == theirs.id)
            )
        version = str(theirs.ontology_version_id)
        await _create(owner, world, 404, label_schema=None, ontology_version_id=version)
        await _create(owner, world, 404, dataset_id=str(item.dataset_id))

    key = f"maker-{world.org.slug}"
    await world.add(
        Role(org_id=world.org.id, key=key, name="Maker", permissions=[P.PROJECT_CREATE])
    )
    maker = await world.person(key)
    assert "Choose an existing" in (await _create(maker, world, 403))["message"]
    assert await owner.get(f"/orgs/{world.org.id}/projects") == []


async def test_classes_have_to_fit_the_data(world: World):
    """Given only classes that nobody could mark, there is no project. One that fits is enough."""
    owner = await world.person("owner")
    problem = await _create(owner, world, 422, modality="text")
    assert problem["message"] == (
        "Texts are marked with span. The class “Car” has only bbox, polygon"
    )
    assert await owner.get(f"/orgs/{world.org.id}/projects") == []
    name = {"id": "name", "name": "Name", "color": "#000000", "kinds": ["span"]}
    await _create(owner, world, modality="text", label_schema={"classes": [*CARS["classes"], name]})
    questions = {"classes": [], "questions": CARS["questions"]}
    await _create(owner, world, modality="audio", label_schema=questions)


async def test_people_see_the_projects_they_may_open(world: World):
    """Given projects with different people, the list shows each person theirs and their role."""
    owner, ann = await world.person("owner"), await world.person("annotator", "Ann")
    path = f"/orgs/{world.org.id}/projects"
    first, second, third = [await _create(owner, world, name=n) for n in ("A", "B", "C")]
    await owner.put(f"/projects/{first['id']}/members/{ann.id}", {})
    await owner.put(f"/projects/{second['id']}/members/{ann.id}", {"role": "reviewer"})

    assert [p["name"] for p in await owner.get(path)] == ["C", "B", "A"]
    seen = await ann.get(path)
    assert [(p["name"], p["role"]) for p in seen] == [("B", "reviewer"), ("A", "annotator")]
    assert P.TASK_REVIEW in (await ann.get(f"/projects/{second['id']}"))["permissions"]
    assert P.TASK_REVIEW not in (await ann.get(f"/projects/{first['id']}"))["permissions"]
    await ann.get(f"/projects/{third['id']}", expect=404)

    await owner.patch(f"/projects/{first['id']}", {"archived": True})
    assert [p["name"] for p in await ann.get(path)] == ["B"]
    assert [p["name"] for p in await ann.get(path, params={"archived": True})] == ["A"]


async def test_lists_take_the_same_number_of_queries_however_long(world: World):
    """Given more projects and batches, their lists do not send more statements."""
    owner = await world.person("owner")

    async def needed(path: str) -> int:
        async with session() as db:
            await db.execute(update(Project).values(stats_at=None))
            await db.commit()
        with statements() as sent:
            await owner.get(path)
        return len(sent)

    dataset = await world.dataset(images=2)
    project = await _create(owner, world, dataset_id=str(dataset.id))
    paths = [
        f"/orgs/{world.org.id}/projects",
        "/me/work",
        f"/projects/{project['id']}/batches",
        f"/projects/{project['id']}/members",
    ]
    before = [await needed(p) for p in paths]
    for n in range(4):
        await _create(owner, world, name=f"P{n}", dataset_id=str(dataset.id))
        await world.add(Batch(project_id=project["id"], name=f"b{n}", created_by=owner.id))
        someone = await world.person("annotator")
        await owner.put(f"/projects/{project['id']}/members/{someone.id}", {})
    assert [await needed(p) for p in paths] == before


# --- Changing and deleting ---------------------------------------------------------------


async def test_settings_change_only_where_asked_and_are_recorded(world: World):
    """Given a change to some fields, others stay, and the audit log says what changed."""
    owner, ann = await world.person("owner"), await world.person("annotator", "Ann")
    project = await _create(owner, world, description="Old", instructions="Be careful")
    path = f"/projects/{project['id']}"
    await owner.put(f"{path}/members/{ann.id}", {})
    await ann.patch(path, {"name": "Mine"}, expect=403)

    workflow = project["workflow"] | {"review_percent": 20}
    changed = await owner.patch(path, {"name": "New", "description": None, "workflow": workflow})
    assert changed["name"] == "New" and changed["description"] is None
    assert changed["instructions"] == "Be careful"
    assert changed["workflow"]["review_percent"] == 20
    async with session() as db:
        entry = await db.scalar(
            select(AuditEvent)
            .where(AuditEvent.org_id == world.org.id, AuditEvent.action == "project.updated")
            .order_by(AuditEvent.id.desc())
        )
    assert entry.detail["changed"]["workflow"] == {"review_percent": [10, 20]}
    assert entry.detail["changed"]["name"] == ["Cars", "New"]


async def test_settings_that_are_left_out_stay(world: World):
    """Given a change to one setting, the others keep the values that somebody chose."""
    owner = await world.person("owner")
    chosen = {"review_percent": 0, "gold_percent": 10, "allow_skip": False, "blind_review": True}
    project = await _create(owner, world, workflow=chosen)
    path = f"/projects/{project['id']}"
    changed = await owner.patch(path, {"workflow": {"labels_per_item": 2}})
    assert changed["workflow"] == project["workflow"] | {"labels_per_item": 2}


async def test_deleting_a_project_needs_its_exact_name(world: World):
    """Given another name, nothing happens. Given the right one, the project and its work go."""
    manager = await world.person("manager")
    project = await world.project(manager, images=2)
    await _label(manager, project.id)
    path = f"/projects/{project.id}"
    problem = await manager.delete(path, 422, params={"confirm": "street signs"})
    assert "Street signs" in problem["message"]
    await manager.delete(path, params={"confirm": "Street signs"})
    await manager.get(path, expect=404)
    await world.run_jobs()
    async with session() as db:
        assert await db.get(Project, project.id) is None
        kept = select(func.count()).select_from(Item).where(Item.org_id == world.org.id)
        assert await db.scalar(kept) == 2, "the dataset stays"
    assert "project.deleted" in await _actions(world)


async def test_a_project_takes_its_datasets_along_when_asked(world: World):
    """Given one dataset of its own and one that another project labels too, only its own goes.

    A manager of the project who may not delete data is not offered it, and it stays.
    """
    owner, helper = await world.person("owner"), await world.person("annotator")
    project = await world.project(owner, images=2)
    path = f"/projects/{project.id}"
    shared = await world.dataset(images=1)
    async with session() as db:
        item_id = await db.scalar(select(Item.id).where(Item.dataset_id == shared.id))
    other = await world.project(owner, images=1)
    for one in (project, other):
        await world.add_task(one, item_id)
    await owner.put(f"{path}/members/{helper.id}", {"role": "manager"})
    assert await helper.get(f"{path}/own-datasets") == []
    own = await world.dataset_of(project)
    [offered] = await owner.get(f"{path}/own-datasets")
    assert offered == {"id": str(own.id), "name": "Street", "item_count": 2}
    await owner.delete(path, params={"confirm": project.name, "with_datasets": True})
    await world.run_jobs()
    left = {d["id"] for d in await owner.get(f"/orgs/{world.org.id}/datasets")}
    assert str(own.id) not in left and str(shared.id) in left


# --- Another version of the label schema -------------------------------------------------


async def _publish(world: World, project: Project, version: int, schema: dict) -> OntologyVersion:
    async with session() as db:
        old = await db.get_one(OntologyVersion, project.ontology_version_id)
    return await world.add(
        OntologyVersion(ontology_id=old.ontology_id, version=version, label_schema=schema)
    )


async def test_moving_to_a_version_warns_about_labels_that_do_not_fit(world: World):
    """Given a version without a class in use, the first try says how many labels it affects."""
    manager = await world.person("manager")
    project = await world.project(manager, images=3)
    boxes = [box(1), box(2), box(3, class_id="person")]
    for _ in range(2):  # the same ids in two tasks are not the same labels
        await _label(manager, project.id, *boxes)
    path = f"/projects/{project.id}/ontology"

    wider = copy.deepcopy(CARS)
    wider["classes"].append({"id": "bus", "name": "Bus", "color": "#000000", "kinds": ["bbox"]})
    wider["classes"][0]["name"] = "Automobile"
    second = await _publish(world, project, 2, wider)
    moved = await manager.post(f"{path}/{second.id}")
    assert moved["ontology"]["version"] == 2

    narrower = copy.deepcopy(CARS)
    del narrower["classes"][0]
    third = await _publish(world, project, 3, narrower)
    preview = await manager.get(f"{path}/{third.id}")
    assert (preview["version"], preview["misfits"]) == (3, 4)
    breaking = [(c["kind"], c["label_count"]) for c in preview["changes"] if c["breaking"]]
    assert breaking == [("class.removed", 4), ("class.removed", 0)], "nobody marked a bus"
    problem = await manager.post(f"{path}/{third.id}", expect=409)
    assert problem["code"] == "labels_do_not_fit"
    assert problem["message"].startswith("4 labels do not fit version 3. Class “Automobile”")
    assert (await manager.get(f"/projects/{project.id}"))["ontology"]["version"] == 2
    moved = await manager.post(f"{path}/{third.id}", params={"confirm": True})
    assert moved["ontology"]["version"] == 3
    assert [c["id"] for c in moved["label_schema"]["classes"]] == ["person"]

    other = await world.add(Ontology(org_id=world.org.id, name="Other", latest_version=1))
    foreign = await world.add(OntologyVersion(ontology_id=other.id, version=1, label_schema=CARS))
    problem = await manager.post(f"{path}/{foreign.id}", expect=404)
    assert problem["message"].startswith("That is not a version of “Cars”")


async def test_all_projects_move_to_a_version_together(world: World):
    """Given projects at two versions, one answer moves all, and one that cannot is named."""
    manager = await world.person("manager")
    schema = copy.deepcopy(CARS)
    schema["classes"].append(schema["classes"][0] | {"id": "van", "name": "Van"})
    first = await world.project(manager, images=1, schema=schema)
    second, third, archived = [await world.project(manager, images=1) for _ in range(3)]
    renamed = copy.deepcopy(schema)
    renamed["classes"][2]["name"] = "Delivery van"
    middle = await _publish(world, first, 2, renamed)
    async with session() as db:
        ids = [second.id, third.id, archived.id]
        await db.execute(
            update(Project)
            .where(Project.id.in_(ids))
            .values(ontology_version_id=first.ontology_version_id)
        )
        await db.execute(
            update(Project).where(Project.id == second.id).values(ontology_version_id=middle.id)
        )
        await db.execute(
            update(Project).where(Project.id == archived.id).values(archived_at=func.now())
        )
        await db.commit()
    for project in (first, second, third):
        await _label(manager, project.id, box(1, class_id="van"), box(2))
    narrower = copy.deepcopy(schema)
    del narrower["classes"][2]
    last = await _publish(world, first, 3, narrower)

    path = f"/ontologies/{last.ontology_id}/versions/{last.id}/projects"
    preview = await manager.get(path)
    [gone] = [c for c in preview["changes"] if c["breaking"]]
    assert (gone["label_count"], preview["misfits"]) == (3, 3)
    assert [t["id"] for t in gone["takers"]] == ["car", "person"]
    problem = await manager.post(path, expect=409)
    assert problem["code"] == "labels_do_not_fit"
    assert problem["message"].startswith("3 labels do not fit version 3. Class “")
    annotator = await world.person("viewer")
    assert (await annotator.post(path, expect=409))["code"] == "nothing_to_move"

    moves = {"moves": ["classes/van:car"]}
    job = await manager.post(path, params=moves, expect=202)
    async with session() as db:  # somebody puts one away before its turn
        await db.execute(
            update(Project).where(Project.id == third.id).values(archived_at=func.now())
        )
        await db.commit()
    await world.run_jobs()
    result = (await manager.get(f"/jobs/{job['id']}"))["result"]
    why = "Somebody archived it in the meantime"
    assert result == {"moved": 2, "failed": [{"id": str(third.id), "why": why}]}
    async with session() as db:
        at = select(Project.id).where(Project.ontology_version_id == last.id)
        assert set(await db.scalars(at)) == {first.id, second.id}
        labels = select(Annotation.class_id).where(Annotation.project_id.in_([first.id, second.id]))
        assert sorted(await db.scalars(labels)) == ["car"] * 4
        told = select(AuditEvent.detail).where(AuditEvent.action == "project.schema_changed")
        versions = [
            d["versions"] for d in await db.scalars(told.where(AuditEvent.org_id == world.org.id))
        ]
    assert sorted(versions) == [[1, 3], [2, 3]]


async def test_labels_of_a_class_that_is_gone_go_to_another(world: World):
    """Given two classes to merge, all labels of one become the other, and done stays done."""
    manager, rev = await world.person("manager"), await world.person("reviewer", "Rev")
    schema = copy.deepcopy(CARS)
    bbox = {"color": "#000000", "kinds": ["bbox"]}
    schema["classes"] += [
        {"id": "donut", "name": "Donut", "color": "#000000", "kinds": ["bbox", "polygon"]},
        {"id": "cake", "name": "Cake", **bbox},
        {"id": "word", "name": "Word", "color": "#000000", "kinds": ["span"]},
    ]
    schema["relations"] = [{"id": "on", "name": "On", "source": ["donut", "cake"]}]
    project = await world.project(manager, rev, images=3, schema=schema, review_percent=0)
    finished = await _label(manager, project.id, box(1, class_id="donut"), box(2))
    known = await _label(manager, project.id, box(3, class_id="donut"))
    await manager.put(f"/tasks/{known}/gold", {}, expect=204)
    opened = (await manager.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    upper, lower = box(4, class_id="donut"), box(5, class_id="person")
    ends = {"source": upper["id"], "target": lower["id"]}
    link = {"id": str(uuid.uuid4()), "class_id": "on", "kind": "relation", "data": ends}
    body = {"base_version": 0, "upserts": [upper, lower, link]}
    await manager.put(f"/tasks/{opened}/annotations", body)

    merged = copy.deepcopy(schema)
    del merged["classes"][2]
    merged["relations"][0]["source"] = ["cake"]
    version = await _publish(world, project, 2, merged)
    path = f"/projects/{project.id}/ontology/{version.id}"
    preview = await manager.get(path)
    [gone] = [c for c in preview["changes"] if c["takers"]]
    assert (gone["path"], gone["label_count"], preview["misfits"]) == ("classes/donut", 3, 4)
    names = [t["name"] for t in gone["takers"]]
    assert names == ["Car", "Person", "Cake"], "boxes cannot be words"
    moves = {"moves": ["classes/donut:cake"]}
    assert (await manager.get(path, params=moves))["misfits"] == 0
    wrong = await manager.post(path, params={"moves": ["classes/donut:word"]}, expect=422)
    assert wrong["code"] == "labels_cannot_move"

    before = (await _task(finished)).completed_at
    moved = await manager.post(path, params=moves)
    assert moved["ontology"]["version"] == 2
    task = await _task(finished)
    assert (task.state, task.completed_at) == ("done", before)
    assert [a["class_id"] for a in (await _task(known)).gold] == ["cake"]
    async with session() as db:
        labels = select(Annotation.class_id).where(Annotation.project_id == project.id)
        found = sorted(await db.scalars(labels))
    assert found == ["cake", "cake", "cake", "car", "on", "person"]
    space = await manager.post(f"/tasks/{opened}/submit", {"base_version": 1})
    assert space["problems"] == []


async def test_a_class_that_is_split_gives_its_labels_to_a_new_one(world: World):
    """Given an attribute that nobody ticked, a new class without it can take the labels."""
    manager = await world.person("manager")
    schema = copy.deepcopy(CARS)
    schema["classes"][0]["attributes"][0]["per_frame"] = True
    schema["classes"].append(schema["classes"][0] | {"id": "bus", "name": "Bus"})
    project = await world.project(manager, images=2, schema=schema, review_percent=0)
    shape, no = {"x": 1, "y": 1, "w": 5, "h": 5}, {"occluded": False}
    frames = [{"frame": 0, "shape": shape, "attributes": no}, {"frame": 9, "shape": shape}]
    hidden = box(3, class_id="bus", attributes={"occluded": True})
    labels = box(1, attributes=no, data={"keyframes": frames}), box(2, attributes=no), hidden
    task_id = await _label(manager, project.id, *labels)
    await manager.put(f"/tasks/{task_id}/gold", {}, expect=204)

    split = copy.deepcopy(schema)
    van = {"id": "van", "name": "Van", "color": "#000000", "kinds": ["bbox"]}
    split["classes"] = [split["classes"][1], van]
    version = await _publish(world, project, 2, split)
    path = f"/projects/{project.id}/ontology/{version.id}"
    changes = (await manager.get(path))["changes"]
    takers = {c["path"]: [t["id"] for t in c["takers"]] for c in changes if c["breaking"]}
    assert takers == {"classes/car": ["person", "van"], "classes/bus": []}
    await manager.post(path, params={"moves": ["classes/car:van"], "confirm": True})
    async with session() as db:
        query = select(Annotation).where(Annotation.project_id == project.id)
        found = list(await db.scalars(query.order_by(Annotation.class_id, Annotation.id)))
    told = [(a.class_id, a.attributes) for a in found]
    assert told == [("bus", {"occluded": True}), ("van", {}), ("van", {})]
    [track] = [a.data["keyframes"] for a in found if "keyframes" in a.data]
    assert [f.get("attributes") for f in track] == [{}, None]
    known = [(a["class_id"], a["attributes"]) for a in (await _task(task_id)).gold]
    assert sorted(known, key=str) == sorted(told, key=str)


async def test_answers_and_attributes_that_are_gone_become_others(world: World):
    """Given options to merge, answers change, along tracks too, and no choice is there twice."""
    manager = await world.person("manager")
    schema = copy.deepcopy(CARS)
    options = [{"id": i, "name": i.title()} for i in ("bill", "refund", "other")]
    topic = {"id": "topic", "title": "Topic?", "type": "multiselect", "options": options}
    schema["questions"].append(topic)
    turn = [{"id": i, "name": i.title()} for i in ("left", "right", "around")]
    schema["classes"][0]["attributes"].append(
        {"id": "turn", "name": "Turn", "type": "select", "options": turn, "per_frame": True}
    )
    project = await world.project(manager, images=1, schema=schema, review_percent=0)
    shape = {"x": 1, "y": 1, "w": 5, "h": 5}
    frames = [
        {"frame": 0, "shape": shape, "attributes": {"turn": "around"}},
        {"frame": 9, "shape": shape},
    ]
    track = box(attributes={"turn": "around", "occluded": True}, data={"keyframes": frames})
    said = {"value": ["refund", "other", "bill"]}
    answer = {"id": str(uuid.uuid4()), "class_id": "topic", "kind": "answer", "data": said}
    task_id = await _label(manager, project.id, track, answer)

    fewer = copy.deepcopy(schema)
    del fewer["questions"][1]["options"][1], fewer["classes"][0]["attributes"][1]["options"][2]
    version = await _publish(world, project, 2, fewer)
    path = f"/projects/{project.id}/ontology/{version.id}"
    refund, around = "questions/topic/options/refund", "classes/car/attributes/turn/options/around"
    preview = await manager.get(path)
    offered = {c["path"]: [t["id"] for t in c["takers"]] for c in preview["changes"]}
    assert offered == {refund: ["bill", "other"], around: ["left", "right"]}
    assert preview["misfits"] == 2
    assert (await manager.get(path, params={"moves": [f"{refund}:bill"]}))["misfits"] == 1
    await manager.post(path, params={"moves": [f"{refund}:bill", f"{around}:left"]})
    labels = {a["class_id"]: a for a in (await manager.get(f"/tasks/{task_id}"))["annotations"]}
    assert labels["topic"]["data"]["value"] == ["bill", "other"]
    assert labels["car"]["attributes"] == {"turn": "left", "occluded": True}
    assert labels["car"]["data"]["keyframes"][0]["attributes"] == {"turn": "left"}


async def test_what_was_finished_before_a_class_existed_can_be_found(world: World):
    """Given a class that was added later, the project counts what was finished without it."""
    manager = await world.person("manager")
    project = await world.project(manager, images=3, review_percent=0)
    path = f"/projects/{project.id}/ontology"
    first = await _label(manager, project.id)
    assert await manager.get(path) == {"added": [], "finished_before": 0}
    wider = copy.deepcopy(CARS)
    wider["classes"].append({"id": "bus", "name": "Bus", "color": "#000000", "kinds": ["bbox"]})
    await manager.post(f"{path}/{(await _publish(world, project, 2, wider)).id}")
    await _label(manager, project.id)
    assert await manager.get(path) == {"added": ["Bus"], "finished_before": 1}
    query = {"filter": {"before_schema_change": True}}
    page = await manager.post(f"/projects/{project.id}/tasks/query", query)
    assert [t["id"] for t in page["items"]] == [first]


async def test_a_label_that_several_changes_affect_counts_once(world: World):
    """Given a label two changes break and a reviewer corrected, it is one label in the warning."""
    manager, rev = await world.person("manager"), await world.person("reviewer", "Rev")
    schema = copy.deepcopy(CARS)
    options = [{"id": "vw", "name": "VW"}, {"id": "kia", "name": "Kia"}]
    make = {"id": "make", "name": "Make", "type": "select", "options": options}
    schema["classes"][0]["attributes"].append(make)
    project = await world.project(manager, rev, images=1, schema=schema)
    first, second = box(1, attributes={"make": "kia", "occluded": True}), box(2)
    await _label(manager, project.id, first, second)
    space = await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    first["data"] = {"x": 5, "y": 5, "w": 9, "h": 9}
    corrected = {"stage": "review", "base_version": 0, "upserts": [first]}
    await rev.put(f"/tasks/{space['task']['id']}/annotations", corrected)

    narrower = copy.deepcopy(schema)
    del narrower["classes"][0]["attributes"][0]
    narrower["classes"][0]["attributes"][0]["options"].pop()
    version = await _publish(world, project, 2, narrower)
    problem = await manager.post(f"/projects/{project.id}/ontology/{version.id}", expect=409)
    assert problem["message"].startswith("1 label does not fit version 2. Attribute “Occluded”")


# --- Members -----------------------------------------------------------------------------


async def test_adding_people_and_giving_them_roles(world: World, app):
    """Given people inside and outside the organization, only sensible roles are accepted."""
    manager, ann = await world.person("manager", "Max"), await world.person("annotator", "Ann")
    viewer = await world.person("viewer", "Vera")
    project = await world.project(manager)
    path = f"/projects/{project.id}/members"
    await ann.get(f"/projects/{project.id}", expect=404)
    added = await manager.put(f"{path}/{ann.id}", {"role": "reviewer"})
    assert (added["role"], added["org_role"]) == ("reviewer", "annotator")
    assert (await ann.get(f"/projects/{project.id}"))["role"] == "reviewer"
    assert (await manager.put(f"{path}/{ann.id}", {"role": None}))["role"] is None
    assert [m["user"]["name"] for m in await manager.get(path)] == ["Ann", "Max"]

    async with World(app) as other:
        stranger = await other.person("annotator")
        problem = await manager.put(f"{path}/{stranger.id}", {}, expect=404)
        assert "Invite them" in problem["message"]
    await manager.put(f"{path}/{ann.id}", {"role": "wizard"}, expect=422)
    await manager.put(f"{path}/{ann.id}", {"role": "owner"}, expect=403)
    problem = await manager.put(f"{path}/{viewer.id}", {"role": "annotator"}, expect=409)
    assert "covers every project" in problem["message"]
    await ann.put(f"{path}/{ann.id}", {"role": "manager"}, expect=403)


async def test_adding_many_people_at_once(world: World):
    """Given two people, one already in the project, both are in it after one request.

    Whoever is there keeps their role, and the log has one entry about the one who is new.
    """
    manager, ann = await world.person("owner", "Max"), await world.person("annotator", "Ann")
    bob, viewer = await world.person("annotator", "Bob"), await world.person("viewer", "Vera")
    project = await world.project(ann)
    path, both = f"/projects/{project.id}/members", [str(ann.id), str(bob.id)]
    await manager.post(path, {"user_ids": both, "role": "reviewer"}, expect=204)
    roles = {m["user"]["name"]: m["role"] for m in await manager.get(path)}
    assert roles == {"Ann": None, "Bob": "reviewer"}
    log = await manager.get(f"/orgs/{world.org.id}/audit", params={"action": "project.member_set"})
    assert [e["detail"] for e in log["items"]] == [{"emails": [bob.user.email], "role": "reviewer"}]
    for wrong, status in ((str(new_id()), 404), (str(viewer.id), 409)):
        await manager.post(path, {"user_ids": [wrong], "role": "reviewer"}, expect=status)


async def test_work_of_somebody_who_leaves_returns_to_the_queue(world: World):
    """Given labels and an open task, removing their author keeps the first and frees the other."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    bob = await world.person("annotator", "Bob")
    project = await world.project(manager, ann, bob, images=2)
    await _label(ann, project.id)
    open_task = (await ann.post(f"/projects/{project.id}/next", {}))["task"]["id"]
    assert await bob.post(f"/projects/{project.id}/next", {}, expect=204) is None

    await manager.delete(f"/projects/{project.id}/members/{ann.id}")
    await manager.delete(f"/projects/{project.id}/members/{ann.id}", expect=404)
    await ann.post(f"/projects/{project.id}/next", {}, expect=404)
    assert (await bob.post(f"/projects/{project.id}/next", {}))["task"]["id"] == open_task
    async with session() as db:
        kept = select(func.count()).select_from(Annotation)
        assert await db.scalar(kept.where(Annotation.project_id == project.id)) == 1
    assert await world.wrong_slots(project.id) == []

    # A role that cannot label frees the work just the same.
    await manager.put(f"/projects/{project.id}/members/{bob.id}", {"role": "viewer"})
    space = await manager.post(f"/projects/{project.id}/next", {})
    assert space["task"]["id"] == open_task
    assert await world.wrong_slots(project.id) == []


async def test_open_work_of_somebody_who_leaves_goes_to_a_colleague_where_they_can_do_it(
    world: World,
):
    """Given Ann with tasks in two projects and Bob in one of them, he gets only those there."""
    owner, ann = await world.person("owner"), await world.person("annotator", "Ann")
    bob, cy = await world.person("annotator", "Bob"), await world.person("viewer", "Cy")
    shared = await world.project(ann, bob, cy, images=2)
    other = await world.project(ann, images=1)
    give = {"action": "assign", "user_ids": [str(ann.id)], "filter": {}}
    for project in (shared, other):
        await owner.post(f"/projects/{project.id}/tasks/edit", give)

    here = f"/orgs/{world.org.id}/members/{ann.id}"
    found = await owner.get(f"{here}/open-work")
    assert {p["project_id"]: p["tasks"] for p in found["projects"]} == {
        str(shared.id): 2,
        str(other.id): 1,
    }
    can = {p["user"]["name"]: sum(x["tasks"] for x in p["projects"]) for p in found["people"]}
    assert can.pop("Bob") == 2 and "Cy" not in can and set(can.values()) == {3}
    found = await owner.get(f"/projects/{other.id}/members/{ann.id}/open-work")
    assert [p["tasks"] for p in found["projects"]] == [1]
    assert "Bob" not in {p["user"]["name"] for p in found["people"]}

    await bob.get(f"{here}/open-work", expect=403)
    await owner.delete(f"{here}?give_to={uuid.uuid4()}", expect=404)
    await owner.delete(f"{here}?give_to={bob.id}")
    async with session() as db:
        is_open = (Assignment.user_id == bob.id, Assignment.state == "assigned")
        mine = select(Assignment.project_id).where(*is_open)
        assert set(await db.scalars(mine)) == {shared.id}
        event = await db.scalar(
            select(AuditEvent).where(
                AuditEvent.org_id == world.org.id, AuditEvent.action == "member.removed"
            )
        )
    assert (event.detail["given_tasks"], event.detail["returned_tasks"]) == (2, 1)
    assert await world.wrong_slots(shared.id) == await world.wrong_slots(other.id) == []


async def test_looking_at_many_people_follows_the_rule_for_one(world: World):
    """Given every mix of roles, who_can agrees with the permissions each person really has."""
    owner = await world.person("owner")
    project = await world.project()
    key = f"lead-{world.org.slug}"
    permissions = [P.PROJECTS_ALL, P.TASK_REVIEW, P.PROJECT_READ]
    await world.add(Role(org_id=world.org.id, key=key, name="Lead", permissions=permissions))
    people = [owner]
    for role in ("annotator", "reviewer", "viewer", key):
        people += [await world.person(role) for _ in range(3)]
        await world.add(ProjectMember(project_id=project.id, user_id=people[-1].id))
        await world.add(ProjectMember(project_id=project.id, user_id=people[-2].id, role=key))
    really: dict[P, set] = {P.TASK_REVIEW: set(), P.TASK_ANNOTATE: set()}
    for person in people:
        answer = await person.client.get(f"/api/v1/projects/{project.id}")
        for permission, who in really.items():
            if answer.status_code == 200 and permission in answer.json()["permissions"]:
                who.add(person.id)
    async with session() as db:
        for permission, who in really.items():
            assert await who_can(db, project, [p.id for p in people], permission) == who


# --- My work -----------------------------------------------------------------------------


async def test_my_work_counts_what_i_would_really_get(world: World, app):
    """Given work in several states, each person sees what waits for them and nothing else."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    rev, viewer = await world.person("reviewer", "Rev"), await world.person("viewer")
    project = await world.project(ann, rev, images=5, labels_per_item=2)
    unseen = await world.project(images=1)

    async def mine(person, **params):
        rows = await person.get("/me/work", params=params)
        return next(r for r in rows if r["project_id"] == str(project.id))

    assert await viewer.get("/me/work") == []
    assert [w["project_id"] for w in await ann.get("/me/work")] == [str(project.id)]
    both = {w["project_id"] for w in await manager.get("/me/work")}
    assert both == {str(project.id), str(unseen.id)}

    first = await _label(ann, project.id)
    await ann.post(f"/projects/{project.id}/next", {})
    row = await mine(ann)
    assert (row["to_annotate"], row["in_progress"], row["submitted_today"]) == (4, 1, 1)
    assert row["can_annotate"] and not row["can_review"] and row["to_review"] == 0
    assert (await mine(rev))["to_annotate"] == 5

    # Both label the first task, so it waits for a review, but not by one of them.
    assert await _label(rev, project.id) == first
    assert (await mine(rev))["to_review"] == 0
    assert (await mine(manager))["to_review"] == 1
    await manager.post(f"/projects/{project.id}/next", {"stage": "review"})
    await manager.post(f"/tasks/{first}/return", {"comment": "Again"})
    assert (await mine(ann))["returned"] == 1

    soon = "2030-01-01T00:00:00Z"
    for due_at, state in ((soon, "todo"), ("2029-01-01T00:00:00Z", "done")):
        batch = await world.add(Batch(id=new_id(), project_id=project.id, name="b"))
        await manager.patch(f"/batches/{batch.id}", {"due_at": due_at})
        async with session() as db:
            task_id = await db.scalar(
                select(Task.id).where(Task.project_id == project.id, Task.batch_id.is_(None))
            )
            task = await db.get_one(Task, task_id)
            task.batch_id, task.state, task.open_slots = batch.id, state, 0
            await db.commit()
    assert (await mine(ann))["due_at"] == soon, "a finished batch is not due"

    await manager.patch(f"/projects/{project.id}", {"archived": True})
    assert await ann.get("/me/work") == []


async def test_a_project_is_due_when_the_last_of_its_work_is(world: World):
    """Given batches due on two days, both are said. With one that has no date, only the first."""
    boss = await world.person("manager")
    project = await world.project(images=3)
    first, last = "2030-01-01T00:00:00Z", "2030-02-01T00:00:00Z"
    batches = [
        await world.add(Batch(id=new_id(), project_id=project.id, name="b", due_at=due_at))
        for due_at in (datetime.fromisoformat(first), datetime.fromisoformat(last), None)
    ]

    async def due(count: int) -> tuple[str, str | None]:
        """Put the tasks into the first batches, and return what the list says."""
        async with session() as db:
            tasks = await db.scalars(select(Task).where(Task.project_id == project.id))
            for n, task in enumerate(tasks):
                task.batch_id = batches[n % count].id
            await db.commit()
        [row] = await boss.get(f"/orgs/{world.org.id}/projects")
        return row["due_at"], row["all_due_at"]

    assert await due(2) == (first, last)
    assert await due(3) == (first, None)


async def test_a_task_that_was_submitted_twice_counts_once_today(world: World):
    """Given a task that came back and was submitted again, a person finished one task today."""
    ann, rev = await world.person("annotator"), await world.person("reviewer")
    project = await world.project(ann, rev, images=2)
    task_id = await _label(ann, project.id)
    await rev.post(f"/projects/{project.id}/next", {"stage": "review"})
    await rev.post(f"/tasks/{task_id}/return", {"comment": "Again"})
    assert await _label(ann, project.id) == task_id
    [row] = await ann.get("/me/work")
    assert row["submitted_today"] == 1


async def test_my_work_shows_what_comes_next(world: World):
    """Given images for two people each, it shows those that are left, and reviews first."""
    ann, bob = await world.person("annotator"), await world.person("annotator")
    rev = await world.person("reviewer")
    project = await world.project(ann, bob, rev, images=2, labels_per_item=2)
    async with session() as db:
        mine = Item.id.in_(select(Task.item_id).where(Task.project_id == project.id))
        await db.execute(update(Item).where(mine).values(thumb_key=Item.key))
        await db.commit()

    async def up_next(person):
        [row] = await person.get("/me/work")
        return [look["thumb_url"].split("?")[0].split("/")[-1] for look in row["up_next"]]

    both = await up_next(ann)
    assert len(both) == 2 and both == await up_next(rev)
    await _label(ann, project.id)
    assert await up_next(ann) == both[1:], "somebody else has to label the first one too"
    assert await up_next(bob) == both
    await _label(bob, project.id)
    assert await up_next(rev) == both[:1], "a review comes before new labels"


async def test_a_key_shows_the_work_of_its_organization_only(world: World, app):
    """Given somebody in two organizations, a key and the org_id filter each show one."""
    ann = await world.person("annotator", "Ann")
    here = await world.project(ann)
    async with World(app) as other:
        from openannotate_server.models import Membership

        await world.add(Membership(org_id=other.org.id, user_id=ann.id, role="annotator"))
        there = await other.project(ann)
        assert len(await ann.get("/me/work")) == 2
        [row] = await ann.get("/me/work", params={"org_id": str(other.org.id)})
        assert row["project_id"] == str(there.id)
        token = f"oa_{new_id()}"
        await world.add(
            ApiKey(
                org_id=world.org.id,
                name="k",
                prefix="oa_",
                token_hash=hash_token(token),
                user_id=ann.id,
            )
        )
        answer = await world.client().get(
            "/api/v1/me/work", headers={"Authorization": f"Bearer {token}"}
        )
        assert [r["project_id"] for r in answer.json()] == [str(here.id)]


# --- The task list -----------------------------------------------------------------------


async def test_the_task_list_pages_and_filters(world: World):
    """Given labeled and open tasks, pages follow each other and filters find what they name."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(manager, ann, images=7)
    path = f"/projects/{project.id}/tasks/query"
    seen, after = [], None
    while True:
        page = await manager.post(path, {"limit": 3, "after": after})
        seen += [t["id"] for t in page["items"]]
        after = page["next"]
        if after is None:
            break
    assert len(seen) == 7 and seen == sorted(seen, reverse=True)

    car = await _label(ann, project.id, box(1), box(2))
    person = await _label(manager, project.id, box(class_id="person"))

    async def found(**filters):
        return [t["id"] for t in (await manager.post(path, {"filter": filters}))["items"]]

    assert await found(class_id="car") == [car]
    assert await found(class_id="person", user_id=str(ann.id)) == []
    assert await found(user_id=str(manager.id)) == [person]
    assert set(await found(states=["review"])) == {car, person}
    assert len(await found(unassigned=True)) == 5
    assert await found(q="0006") == [seen[0]]
    [row] = (await manager.post(path, {"filter": {"class_id": "car"}}))["items"]
    assert row["annotation_count"] == 2 and row["people"][0]["user"]["name"] == "Ann"

    [listed] = await manager.get(f"/orgs/{world.org.id}/projects")
    assert {p["name"] for p in listed["people"]} == {"Ada", "Ann"} and listed["last_activity_at"]
    [listed] = await ann.get(f"/orgs/{world.org.id}/projects")
    assert listed["people"] == [] and listed["people_count"] == 0, "that is nobody's business"
    await ann.post(path, {}, expect=403)
    async with session() as db:
        assert (
            await db.scalar(select(func.count()).where(Assignment.project_id == project.id)) == 2
        ), "looking at the list takes nothing"


async def test_tasks_are_found_by_what_their_items_say_and_what_people_wrote(world: World):
    """Given a word in a text and in what people wrote, their tasks are found.

    What a model suggested, and the id of an option that somebody chose, are not such words.
    """
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    options = [{"id": "kyoto", "name": "City"}, {"id": "other", "name": "Other"}]
    fields = [{"id": "value", "name": "Value", "type": "text"}]
    fields.append({"id": "kind", "name": "Kind", "type": "select", "options": options})
    marked = {"id": "place", "name": "Place", "color": "#2563EB", "kinds": ["span"]}
    questions = [
        {"id": "summary", "title": "Summary", "type": "text"},
        {"id": "clear", "title": "Clear?", "type": "boolean", "explain": True},
    ]
    schema = {"classes": [marked | {"attributes": fields}], "questions": questions}
    texts = ({"text": f"Text {n}" + (" about Kyoto" if n == 5 else "")} for n in range(6))
    project = await world.project(manager, ann, contents=tuple(texts), schema=schema)
    path = f"/projects/{project.id}/tasks/query"
    page = await manager.post(path, {"order": "queue"})
    ids = {t["preview"][:6]: t["id"] for t in page["items"]}

    def span(**attributes) -> dict[str, Any]:
        label = {"id": str(new_id()), "class_id": "place", "kind": "span"}
        return label | {"data": {"start": 0, "end": 4}, "attributes": attributes}

    def said(question: str, **data) -> dict[str, Any]:
        return {"id": str(new_id()), "class_id": question, "kind": "answer", "data": data}

    wrote = [
        await _label(ann, project.id, span(value="KYOTO station")),
        await _label(ann, project.id, said("summary", value="On Kyoto")),
        await _label(ann, project.id, said("clear", value=False, note="Is it Kyoto?")),
    ]
    await _label(ann, project.id, span(kind="kyoto"))
    async with session() as db:
        common = {"project_id": project.id, "task_id": uid(ids["Text 4"])}
        made = Assignment(**common, stage="suggest", state="submitted", origin="M", version=1)
        db.add(made)
        await db.flush()
        db.add(Annotation(assignment_id=made.id, **common, **said("summary", value="Kyoto")))
        await db.commit()

    for order in ("newest", "queue"):
        body = {"filter": {"q": "kyoto"}, "order": order}
        found = [t["id"] for t in (await manager.post(path, body))["items"]]
        assert set(found) == {*wrote, ids["Text 5"]} and len(found) == 4, order
    counted = await manager.post(f"/projects/{project.id}/tasks/count", {"filter": {"q": "kyoto"}})
    assert counted["total"] == 4


async def test_transcripts_are_found(world: World):
    """Given a segment with its transcript, a word of it finds the task."""
    viewer = await world.person("viewer")
    talk = {"id": "speaker", "name": "Speaker", "color": "#2563EB", "kinds": ["segment"]}
    project = await world.project(viewer, schema={"classes": [talk]})
    data = {"start_ms": 0, "end_ms": 900, "text": "Guten Morgen"}
    await world.labels(project, {"class_id": "speaker", "kind": "segment", "data": data})
    page = await viewer.post(f"/projects/{project.id}/tasks/query", {"filter": {"q": "morgen"}})
    assert len(page["items"]) == 1


async def test_pages_of_a_common_and_of_a_rare_word_follow_each_other(world: World, monkeypatch):
    """Given a word in every second text, all pages together hold each task once, in order."""
    monkeypatch.setattr(projects, "_STRETCH", 4)
    viewer = await world.person("viewer")
    texts = ({"text": "often" if n % 2 else "rare" if n == 0 else "-"} for n in range(12))
    project = await world.project(viewer, contents=tuple(texts))

    async def found(word: str) -> list[str]:
        seen, body = [], {"filter": {"q": word}, "limit": 2}
        while True:
            page = await viewer.post(f"/projects/{project.id}/tasks/query", body)
            seen += [t["id"] for t in page["items"]]
            if not (after := page["next"]):
                return seen
            body["after"] = after

    often = await found("often")
    assert len(often) == 6 and often == sorted(set(often), reverse=True)
    assert len(await found("rare")) == 1


async def test_tasks_are_filtered_by_the_metadata_of_their_items(world: World):
    """Given comments in three languages, tasks of one are found and given to somebody.

    The project says which languages there are, and between which numbers the stars lie.
    """
    manager, omar = await world.person("manager"), await world.person("annotator", "Omar")
    project = await world.project(manager, omar, images=15)
    dataset = await world.dataset_of(project)
    async with session() as db:
        for item in await db.scalars(select(Item).where(Item.dataset_id == dataset.id)):
            n = int(item.key[:5])
            item.meta = {"language": ("ar", "ja", "de")[n % 3], "stars": n}
        await db.commit()
    facets = await manager.get(f"/projects/{project.id}/facets")
    [language], [stars] = facets["metadata"], facets["numbers"]
    assert sorted(language["values"]) == [["ar", 5], ["de", 5], ["ja", 5]]
    assert (stars["name"], stars["low"], stars["high"]) == ("stars", 0, 14)

    async def count(**filters) -> int:
        path = f"/projects/{project.id}/tasks/count"
        return (await manager.post(path, {"filter": filters}))["total"]

    assert await count(metadata={"language": ["ar", "ja"]}) == 10
    assert await count(metadata={"language": "ar"}, numbers={"stars": [3, 9]}) == 3
    assert await count(metadata={"language": "ar"}, states=["done"]) == 0
    given = {"filter": {"metadata": {"language": "ar"}}, "action": "assign"}
    given["user_ids"] = [str(omar.id)]
    assert (await manager.post(f"/projects/{project.id}/tasks/edit", given))["changed"] == 5
    assert await count(user_id=str(omar.id), in_hands=True, metadata={"language": "ar"}) == 5


async def test_tasks_are_filtered_by_the_tags_of_their_items(world: World):
    """Given pictures with one tag, two or none, tasks are found by tag and get one answer."""
    manager = await world.person("manager")
    project = await world.project(manager, images=4)
    dataset = await world.dataset_of(project)
    async with session() as db:
        tags = [["ship"], ["ship", "night"], ["night"], []]
        items = select(Item).where(Item.dataset_id == dataset.id).order_by(Item.key)
        for item, its in zip(await db.scalars(items), tags, strict=True):
            item.tags = its
        await db.commit()
    facets = await manager.get(f"/projects/{project.id}/facets")
    assert facets["tags"] == [["night", 2], ["ship", 2]]

    async def count(**filters) -> int:
        path = f"/projects/{project.id}/tasks/count"
        return (await manager.post(path, {"filter": filters}))["total"]

    assert await count(tags=["ship"]) == 2 and await count(tags=["ship", "night"]) == 1
    assert await count(without_tags=["night"]) == 2
    assert await count(tags=["ship"], without_tags=["night"]) == 1


async def test_the_task_list_goes_by_the_number_of_labels(world: World):
    """Given tasks with 0, 2, 1, 2 and 0 labels, pages of two go from most to fewest, and back."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(manager, ann, images=5)
    for n in (2, 1, 2):
        await _label(ann, project.id, *(box(i) for i in range(n)))

    async def counts(order: str) -> list[int]:
        seen, body = [], {"order": order, "limit": 2}
        while True:
            page = await manager.post(f"/projects/{project.id}/tasks/query", body)
            seen += [(t["id"], t["annotation_count"]) for t in page["items"]]
            if page["next"] is None:
                assert len(dict(seen)) == 5, "each task comes once"
                return [n for _, n in seen]
            body["after"] = page["next"]

    assert await counts("most_labels") == [2, 2, 1, 0, 0]
    assert await counts("fewest_labels") == [0, 0, 1, 2, 2]


async def test_labels_are_found_before_they_are_final_and_apart_from_suggestions(world: World):
    """Given blurry said by a person and by a model, answer and label find the person's task only.

    One of two people has answered it, so it is not finished. What the model said is a suggestion.
    """
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    project = await world.project(manager, ann, images=3, labels_per_item=2)
    answer = {"class_id": "blurry", "kind": "answer", "data": {"value": True}}
    detail = f"/projects/{project.id}"
    assert not (await manager.get(detail))["has_suggestions"]
    said = await _label(ann, project.id, {"id": str(new_id()), **answer})
    async with session() as db:
        tasks = (await db.scalars(select(Task.id).where(Task.project_id == project.id))).all()
        suggested = next(str(t) for t in tasks if str(t) != said)
        for task_id in (said, suggested):
            common = {"project_id": project.id, "task_id": uid(task_id)}
            made = Assignment(**common, stage="suggest", state="submitted", origin="M", version=1)
            db.add(made)
            await db.flush()
            db.add(Annotation(assignment_id=made.id, id=new_id(), **common, **answer))
        await db.commit()

    async def found(**filters):
        filters = {"filter": filters}
        rows = (await manager.post(f"{detail}/tasks/query", filters))["items"]
        counted = await manager.post(f"{detail}/tasks/count", filters)
        assert counted["total"] == len(rows)
        return [t["id"] for t in rows]

    assert await found(answers=["blurry:true"]) == [said]
    assert await found(answers=["blurry:false"]) == []
    assert await found(class_id="blurry") == [said]
    assert await found(suggested_class_id="blurry") == [suggested]
    assert (await manager.get(detail))["has_suggestions"]


async def test_what_needs_attention_can_be_found_in_the_task_list(world: World):
    """Given work sent back twice, a skip, a comment and forgotten work, a manager sees each.

    A task that the manager opened again was not sent back.
    """
    manager, ann = await world.person("manager", "Max"), await world.person("annotator", "Ann")
    project = await world.project(ann, images=3)
    for _ in range(2):
        task_id = await _label(ann, project.id, box())
        await manager.post(f"/tasks/{task_id}/claim", {"stage": "review"})
        await manager.post(f"/tasks/{task_id}/return", {"comment": "One car is missing"})
    skipped = (await ann.post(f"/projects/{project.id}/next", {"skip_task_id": task_id}))["task"]
    await ann.post(f"/tasks/{skipped['id']}/skip", {"reason": "Too dark"})
    await manager.post(f"/tasks/{task_id}/comments", {"body": "Which car?"}, expect=201)
    async with session() as db:
        long_ago = datetime.now(UTC) - timedelta(days=5)
        of_task = Assignment.task_id == task_id
        await db.execute(update(Assignment).where(of_task).values(updated_at=long_ago))
        await db.commit()

    found = await manager.get(f"/projects/{project.id}/attention")
    assert (found["returned_often"], found["skipped"]) == (1, 1)
    assert (found["conversations"], found["unanswered"]) == (1, 1)
    assert found["skip_reasons"] == [{"reason": "Too dark", "count": 1}]
    assert found["latest"][0]["task_id"] == task_id and not found["latest"][0]["answered"]
    [holding] = found["held_up"]
    assert holding["user"]["name"] == "Ann" and (holding["tasks"], holding["returned"]) == (1, 1)
    await ann.get(f"/projects/{project.id}/attention", expect=403)

    async def listed(**filters):
        path = f"/projects/{project.id}/tasks/query"
        return [t["id"] for t in (await manager.post(path, {"filter": filters}))["items"]]

    assert await listed(task_id=skipped["id"]) == [skipped["id"]]
    assert await listed(min_returns=2) == [task_id] and await listed(min_returns=3) == []
    again = {"filter": {"task_id": skipped["id"]}, "action": "reopen"}
    await manager.post(f"/projects/{project.id}/tasks/edit", again)
    assert await listed(min_returns=1) == [task_id] == await listed(returned=True)
    rows = (await manager.post(f"/projects/{project.id}/tasks/query", {}))["items"]
    assert sorted((t["round"], t["returns"]) for t in rows) == [(1, 0), (2, 0), (3, 2)]
    assert await listed(in_hands=True, user_id=str(ann.id)) == [task_id]
    people = await manager.get(f"/projects/{project.id}/members")
    assert [p["open_tasks"] for p in people] == [1]
    async with session() as db:
        await db.execute(update(Task).where(Task.id == uid(task_id)).values(gold=[]))
        await db.commit()
    found = await manager.get(f"/projects/{project.id}/attention")
    assert found["held_up"] == [], "nobody waits for a task with a known answer"


async def test_tasks_are_found_by_when_they_were_finished(world: World):
    """Given tasks finished on Monday, Tuesday and never, a time has those from its start on."""
    boss = await world.person("manager")
    project = await world.project(boss, images=3, review_percent=0)
    done = [await _label(boss, project.id) for _ in range(2)]
    monday, tuesday = datetime(2026, 12, 21, tzinfo=UTC), datetime(2026, 12, 22, tzinfo=UTC)
    async with session() as db:
        for task_id, day in zip(done, (monday, tuesday), strict=True):
            await db.execute(update(Task).where(Task.id == uid(task_id)).values(completed_at=day))
        await db.commit()

    async def listed(**filters):
        path = f"/projects/{project.id}/tasks/query"
        return {t["id"] for t in (await boss.post(path, {"filter": filters}))["items"]}

    since, until = {"finished_since": str(monday)}, {"finished_until": str(tuesday)}
    assert await listed(**since) == set(done)
    assert await listed(**until) == {done[0]}
    assert await listed(**since, **until) == {done[0]}


async def test_a_project_tells_what_came_into_its_dataset_later(world: World):
    """Given a project of a whole dataset and one of a sample, only the first misses new items."""
    manager = await world.person("manager")
    dataset = await world.dataset({"text": "Where is my parcel?"}, {"text": "It broke."})

    async def project_of(name: str, **items: Any) -> str:
        body = {
            "name": name,
            "modality": "text",
            "label_schema": {"questions": [{"id": "q", "title": "Clear?", "type": "boolean"}]},
            "dataset_id": str(dataset.id),
            "items": {"filter": {"modality": "text"}} | items,
        }
        made = await manager.post(f"/orgs/{world.org.id}/projects", body, expect=201)
        await world.run_jobs()
        return f"/projects/{made['id']}"

    whole, sample = await project_of("Whole"), await project_of("Sample", sample=1)
    new = [{"key": f"late-{i}", "content": {"text": f"Late {i}"}} for i in range(3)]
    await manager.post(f"/datasets/{dataset.id}/items", {"items": new}, expect=201)
    [arrived] = (await manager.get(f"{whole}/attention"))["arrived"]
    assert arrived == {"dataset_id": str(dataset.id), "name": dataset.name, "count": 3}
    assert (await manager.get(f"{sample}/attention"))["arrived"] == []

    everything = {"filter": {"not_in_project": whole.rpartition("/")[2]}}
    more = {"name": "More", "dataset_id": str(dataset.id), "items": everything}
    await manager.post(f"{whole}/batches", more, expect=201)
    await world.run_jobs()
    assert (await manager.get(f"{whole}/attention"))["arrived"] == []


@pytest.mark.parametrize(("role", "is_blind"), [("reviewer", True), ("guest", False)])
async def test_some_do_not_learn_who_made_the_labels(world: World, role: str, is_blind: bool):
    """Given blind review, reviewers are not told who worked on a task, and guests never are.

    A manager is, in lists, labels and history.
    """
    manager, ann = await world.person("manager", "Max"), await world.person("annotator", "Ann")
    rita = await world.person(role, "Rita")
    project = await world.project(ann, rita, images=1, blind_review=is_blind)
    task_id = await _label(ann, project.id, box())
    comments = f"/tasks/{task_id}/comments"
    await manager.post(comments, {"body": "Which car?"}, expect=201)

    async def names(person) -> set[str]:
        told = []
        for how in ("query", "read"):
            [row] = (await person.post(f"/projects/{project.id}/tasks/{how}", {}))["items"]
            told += [p["user"] for p in row["people"]]
        for part in ("labels", "history"):
            told += [x["user"] for x in await person.get(f"/tasks/{task_id}/{part}")]
        told += [x["user"] for x in (await person.get(f"/tasks/{task_id}"))["others"]]
        return {user["name"] for user in told if user}

    assert await names(rita) == set() and await names(manager) == {"Ann"}
    mine = await rita.post(comments, {"body": "The left one"}, expect=201)
    assert mine["author"]["name"] == "Rita"
    said = await ann.post(comments, {"body": "It is a van"}, expect=201)
    for person, author in ((rita, None), (manager, "Ann")):
        looked = (await person.get(f"/tasks/{task_id}"))["comments"]
        assert looked == await person.get(comments)
        looked.append(await person.patch(f"/comments/{said['id']}", {"resolved": True}))
        found = [(c["author"] or {"name": None})["name"] for c in looked]
        assert found == ["Max", "Rita", author, author]
        [answer] = await person.get("/me/answers")
        assert (answer["answered_by"] or {"name": None})["name"] == author
    await ann.get(comments, expect=404)


async def test_programs_read_tasks_with_contents_and_final_labels(world: World):
    """Given one finished and one open text, each comes with its text, and one with its label."""
    manager, ann = await world.person("manager"), await world.person("annotator", "Ann")
    texts = ({"text": "Where is my parcel?"}, {"text": "Thanks"})
    project = await world.project(manager, ann, contents=texts, review_percent=0)
    answer = {"id": str(new_id()), "class_id": "blurry", "kind": "answer", "data": {"value": True}}
    done = await _label(ann, project.id, answer)

    path = f"/projects/{project.id}/tasks/read"
    tasks = (await manager.post(path, {}))["items"]
    assert sorted(t["content"]["text"] for t in tasks) == ["Thanks", "Where is my parcel?"]
    labels = {t["id"]: [x["data"] for x in t["labels"]] for t in tasks}
    assert labels.pop(done) == [{"value": True}]
    assert list(labels.values()) == [[]], "nobody finished the other one"
    await ann.post(path, {}, expect=403)


async def test_a_program_reads_open_tasks_as_people_get_them(world: World):
    """Given tasks of which one is urgent and one has suggestions, a program gets the others in
    the order of the queue, page by page.
    """
    owner = await world.person("owner")
    project = await world.project(owner, images=4)
    path = f"/projects/{project.id}/tasks"
    tasks = (await owner.post(f"{path}/query", {}))["items"][::-1]  # it lists the newest first
    first, second, third, urgent = (t["id"] for t in tasks)
    edit = {"action": "prioritize", "priority": 5, "task_ids": [urgent]}
    await owner.post(f"{path}/edit", edit)
    async with session() as db:
        shared = {"project_id": project.id, "stage": "suggest", "state": "submitted"}
        db.add(Assignment(**shared, task_id=uuid.UUID(second), origin="my-agent"))
        await db.commit()
    body = {"order": "queue", "filter": {"without_origin": "my-agent"}, "limit": 2}
    page = await owner.post(f"{path}/read", body)
    assert [t["id"] for t in page["items"]] == [urgent, first]
    rest = await owner.post(f"{path}/read", body | {"after": page["next"]})
    assert ([t["id"] for t in rest["items"]], rest["next"]) == ([third], None)
