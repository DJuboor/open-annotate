"""Label schemas: saving drafts, publishing versions, deleting, and what each of them records."""

import asyncio

from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.models import (
    AuditEvent,
    Export,
    Ontology,
    OntologyVersion,
    Organization,
    Project,
)
from tests.world import CARS, Person, World

EMPTY = {"classes": [], "questions": [], "relations": [], "part_ms": None, "lanes": []}


async def _create(world: World, person: Person, schema: dict | None = None) -> dict:
    body = {"name": "Cars", "label_schema": schema or CARS}
    return await person.post(f"/orgs/{world.org.id}/ontologies", body, 201)


async def _published(world: World, person: Person, schema: dict | None = None) -> str:
    made = await _create(world, person, schema)
    await person.post(f"/ontologies/{made['id']}/publish", expect=201)
    return made["id"]


def _renamed(name: str) -> dict:
    return CARS | {"classes": [CARS["classes"][0] | {"name": name}, CARS["classes"][1]]}


async def test_draft_becomes_version(world: World):
    """Given a new label schema, its contents are a draft until published, and then version 1."""
    ada = await world.person("manager", "Ada")
    made = await _create(world, ada)
    assert (made["latest_version"], made["has_draft"], made["latest"]) == (0, True, None)
    assert (made["class_count"], made["question_count"], made["project_count"]) == (2, 1, 0)

    version = await ada.post(f"/ontologies/{made['id']}/publish", {"note": "First"}, 201)
    assert (version["version"], version["note"]) == (1, "First")
    assert version["created_by"]["name"] == "Ada"
    detail = await ada.get(f"/ontologies/{made['id']}")
    assert (detail["draft"], detail["has_draft"], detail["latest"]) == (None, False, version)
    problem = await ada.post(f"/ontologies/{made['id']}/publish", expect=409)
    assert problem["code"] == "no_draft"


async def test_published_versions_never_change(world: World):
    """Given two versions, the first still holds what it was published with."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    await ada.patch(path, {"label_schema": _renamed("Automobile")})
    await ada.post(f"{path}/publish", expect=201)
    second, first = await ada.get(f"{path}/versions")
    assert [second["version"], first["version"]] == [2, 1]
    assert second["label_schema"]["classes"][0]["name"] == "Automobile"
    assert first["label_schema"]["classes"][0]["name"] == "Car"


async def test_draft_equal_to_the_latest_version_is_no_draft(world: World):
    """Given a draft that is edited back to the latest version, no draft is left."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    assert (await ada.patch(path, {"label_schema": _renamed("Auto")}))["has_draft"]
    back = await ada.patch(path, {"label_schema": CARS})
    assert (back["has_draft"], back["draft"]) == (False, None)


async def test_discarding_a_draft(world: World):
    """Given a draft, discarding it leaves the latest version; without a version it is refused."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    await ada.patch(path, {"label_schema": _renamed("Auto")})
    await ada.delete(f"{path}/draft")
    detail = await ada.get(path)
    assert not detail["has_draft"]
    assert detail["latest"]["label_schema"]["classes"][0]["name"] == "Car"

    new = await _create(world, ada)
    problem = await ada.delete(f"/ontologies/{new['id']}/draft", expect=409)
    assert problem["code"] == "never_published"


async def test_empty_schema_is_not_published(world: World):
    """Given a draft without classes or questions, publishing says what to add."""
    ada = await world.person("owner")
    made = await ada.post(f"/orgs/{world.org.id}/ontologies", {"name": "New"}, 201)
    assert made["draft"] == EMPTY
    problem = await ada.post(f"/ontologies/{made['id']}/publish", expect=422)
    assert problem["message"] == "Add at least one class or question before publishing"


async def test_racing_publishers_make_one_version(world: World):
    """Given eight people who publish the same draft at once, one does and the others are told."""
    ada = await world.person("owner")
    path = f"/ontologies/{(await _create(world, ada))['id']}"
    answers = await asyncio.gather(
        *(ada.client.post(f"/api/v1{path}/publish", json={}) for _ in range(8))
    )
    assert sorted(a.status_code for a in answers) == [201] + [409] * 7
    assert [v["version"] for v in await ada.get(f"{path}/versions")] == [1]


async def test_publishing_while_somebody_saves_loses_nothing(world: World):
    """Given a save and a publish at once, the saved draft is published or still a draft."""
    ada = await world.person("owner")
    path = f"/ontologies/{(await _create(world, ada))['id']}"
    await asyncio.gather(
        ada.post(f"{path}/publish", expect=201),
        ada.patch(path, {"label_schema": _renamed("Automobile")}),
    )
    detail = await ada.get(path)
    newest = detail["draft"] or detail["latest"]["label_schema"]
    assert newest["classes"][0]["name"] == "Automobile"


async def test_copying_a_version(world: World):
    """Given the contents of a version, creating with them makes an independent copy."""
    ada = await world.person("owner")
    original = await ada.get(f"/ontologies/{await _published(world, ada)}")
    copy = await _create(world, ada, original["latest"]["label_schema"])
    assert copy["id"] != original["id"]
    assert copy["draft"] == original["latest"]["label_schema"]


async def test_problems_are_explained_at_their_field(world: World):
    """Given a draft with mistakes, the answer has a plain message at the path of each."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    car = {"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["bbox"]}
    choice = {"id": "make", "name": "Make", "type": "select"}
    audi = {"id": "audi", "name": "Audi"}
    ask = {"id": "q", "title": "Good?", "type": "boolean"}

    async def explain(**schema: object) -> dict[str, str]:
        problem = await ada.patch(path, {"label_schema": schema}, expect=422)
        return {f["path"].removeprefix("label_schema."): f["message"] for f in problem["fields"]}

    assert await explain(classes=[car | {"name": " ", "color": "red"}]) == {
        "classes.0.name": "Fill in a name",
        "classes.0.color": "Write the color as # and six digits, such as #2563EB",
    }
    assert await explain(classes=[car | {"kinds": []}]) == {
        "classes.0.kinds": "Choose at least one way to mark it",
    }
    auto = car | {"name": "Auto"}
    assert await explain(classes=[car, auto], questions=[ask | {"id": "car"}]) == {
        f"{where}.id": "The id “car” is already taken; "
        "classes, questions and relations each need their own"
        for where in ("classes.1", "questions.0")
    }
    assert await explain(classes=[car | {"attributes": [choice]}]) == {
        "classes.0.attributes.0.options": "Add at least one option to “Make”"
    }
    twice = choice | {"options": [audi, audi | {"name": "Audi AG"}]}
    assert await explain(classes=[car | {"attributes": [twice]}]) == {
        "classes.0.attributes.0.options.1.id": "The id “audi” is already taken; "
        "every id is used once"
    }
    assert await explain(classes=[car, car | {"id": "car_2"}]) == {
        "classes.1.name": "“Car” is there twice; nobody could tell them apart"
    }
    same = choice | {"options": [audi, audi | {"id": "audi_2"}]}
    assert await explain(classes=[car | {"attributes": [same]}]) == {
        "classes.0.attributes.0.options.1.name": "“Audi” is there twice; "
        "nobody could tell them apart"
    }
    odd = choice | {"options": [audi], "default": "bmw"}
    assert await explain(classes=[car | {"attributes": [odd]}]) == {
        "classes.0.attributes.0.default": "The default of “Make” is not a possible value"
    }
    assert await explain(classes=[car | {"kinds": ["keypoints"]}]) == {
        "classes.0.skeleton": "Add the points of “Car”, or remove keypoints"
    }
    loose = {"points": [{"id": "nose", "name": "Nose"}], "edges": [["nose", "ear"]]}
    assert await explain(classes=[car | {"skeleton": loose}]) == {
        "classes.0.skeleton.edges.0": "This line joins “ear”, which is not a point"
    }
    van = car | {"id": "van", "name": "Van", "parent": "car"}
    assert await explain(classes=[car | {"parent": "van"}, van]) == {
        "classes.0.parent": "“Car” cannot belong to itself",
        "classes.1.parent": "“Van” cannot belong to itself",
    }
    assert await explain(classes=[car], relations=[{"id": "r", "name": "On", "source": ["x"]}]) == {
        "relations.0.source": "“On” joins the class “x”, which does not exist"
    }
    assert await explain(questions=[ask | {"type": "rating", "min": 0, "max": 100}]) == {
        "questions.0.max": "“Good?” needs a scale of 2 to 11 whole numbers, such as 1 to 5"
    }
    assert await explain(questions=[ask | {"type": "preference", "max": 5}]) == {
        "questions.0.max": "In “Good?”, a response can be better in 1, 2 or 3 steps"
    }
    assert await explain(questions=[ask | {"scope": "message", "stop_after": ["no"]}]) == {
        "questions.0.stop_after": "“Good?” ends after “no”, which is no answer to it"
    }
    why = {"id": "why", "title": "Why?", "type": "text"}
    assert await explain(
        questions=[
            ask | {"scope": "message", "show_if": {"field": "gone", "any_of": [True]}},
            why | {"show_if": {"field": "q", "any_of": [True]}},
            why | {"id": "w2", "scope": "message", "show_if": {"field": "q", "any_of": ["yes"]}},
            why | {"id": "w3", "show_if": {"field": "w3", "any_of": ["a"]}},
        ]
    ) == {
        "questions.0.show_if.field": "“Good?” depends on “gone”, which is gone",
        "questions.1.show_if.field": "“Why?” can only depend on a question about the whole item "
        "or the same part",
        "questions.2.show_if.any_of": "“Why?” waits for “yes”, which “Good?” cannot be",
        "questions.3.show_if.field": "“Why?” depends on itself, so it would never be shown",
    }
    assert not (await ada.get(path))["has_draft"]


async def test_list_counts(world: World):
    """Given schemas with and without projects, the list shows counts, by name."""
    ada = await world.person("owner")
    project = await world.project()
    await world.project()
    async with session() as db:
        gone = await db.get_one(Project, (await world.project()).id)
        gone.deleted_at = gone.created_at
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        same = await db.get_one(Project, (await world.project()).id)
        same.ontology_version_id = version.id
        (await db.get_one(Ontology, version.ontology_id)).name = "Used twice"
        await db.commit()
    await ada.post(f"/orgs/{world.org.id}/ontologies", {"name": "A new one"}, 201)
    listed = await ada.get(f"/orgs/{world.org.id}/ontologies")
    assert [(o["name"], o["project_count"]) for o in listed] == [
        ("A new one", 0),
        ("Cars", 1),
        ("Cars", 0),
        ("Cars", 0),
        ("Used twice", 2),
    ]
    assert (listed[-1]["class_count"], listed[-1]["question_count"]) == (2, 1)
    assert (listed[0]["class_count"], listed[0]["question_count"]) == (0, 0)
    (used,) = await ada.get(f"/ontologies/{listed[-1]['id']}/versions")
    assert used["project_count"] == 2


async def test_deleting(world: World):
    """Given a schema, it is deleted only when no project labels with it or exported with it."""
    ada = await world.person("owner")
    project = await world.project()
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
    path = f"/ontologies/{version.ontology_id}"
    problem = await ada.delete(path, expect=409)
    assert problem["code"] == "in_use"
    assert "“Street signs” still labels with this schema" in problem["message"]

    # The project moves to another schema, but an export remembers the old one.
    unused = await _published(world, ada)
    async with session() as db:
        other = await db.scalar(
            select(OntologyVersion.id).where(OntologyVersion.ontology_id == unused)
        )
        (await db.get_one(Project, project.id)).ontology_version_id = other
        export = Export(
            project_id=project.id, name="v1", format="coco", ontology_version_id=version.id
        )
        db.add(export)
        await db.commit()
    problem = await ada.delete(path, expect=409)
    assert "“Street signs” has exports made with this schema" in problem["message"]
    async with session() as db:
        await db.delete(await db.get_one(Export, export.id))
        await db.commit()
    await ada.delete(path)
    await ada.get(path, 404)


async def test_changes_are_recorded(world: World):
    """Given a schema that was edited, published and deleted, the audit log says who did what."""
    ada = await world.person("owner", "Ada")
    path = f"/ontologies/{await _published(world, ada)}"
    body = {"name": "Vehicles", "description": "All", "label_schema": _renamed("Auto")}
    await ada.patch(path, body)
    await ada.patch(path, body)  # changes nothing, so it leaves no trace
    cleared = await ada.patch(path, {"description": None})
    assert (cleared["name"], cleared["description"]) == ("Vehicles", None)
    await ada.delete(f"{path}/draft")
    await ada.delete(path)
    async with session() as db:
        log = await db.scalars(
            select(AuditEvent).where(AuditEvent.org_id == world.org.id).order_by(AuditEvent.id)
        )
        events = [(e.action, e.detail) for e in log if e.actor == ada.user.email]
    assert events == [
        ("ontology.created", {"name": "Cars"}),
        ("ontology.published", {"name": "Cars", "version": 1}),
        (
            "ontology.updated",
            {"name": "Vehicles", "changed": ["name", "description", "draft"]},
        ),
        ("ontology.updated", {"name": "Vehicles", "changed": ["description"]}),
        ("ontology.draft_discarded", {"name": "Vehicles"}),
        ("ontology.deleted", {"name": "Vehicles"}),
    ]


async def test_who_may_do_what(world: World):
    """Given a schema, viewers read it, managers change it, and annotators see neither."""
    manager = await world.person("manager")
    path = f"/ontologies/{await _published(world, manager)}"
    viewer, annotator = await world.person("viewer"), await world.person("annotator")
    for address in (path, f"{path}/versions", f"{path}/changes"):
        await viewer.get(address)
        await annotator.get(address, 403)
    await viewer.patch(path, {"name": "Mine"}, 403)
    await viewer.post(f"{path}/publish", expect=403)
    await viewer.delete(path, 403)
    await annotator.get("/schema-templates")
    async with World(world._app) as elsewhere:
        await (await elsewhere.person("owner")).get(path, 404)
        assert isinstance(elsewhere.org, Organization)


async def test_what_people_see_of_a_recording_is_set_for_the_project(world: World):
    """Given two projects with one label schema and a draft, lanes come to one project at once.

    They are the next version, which the other project does not have, and the draft keeps what was
    in it. Nobody loses what was published in between.
    """
    boss, ann = await world.person("manager"), await world.person("annotator")
    project, other = await world.project(ann), await world.project(ann)
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        (await db.get_one(Project, other.id)).ontology_version_id = version.id
        await db.commit()
    path = f"/ontologies/{version.ontology_id}"
    await boss.patch(path, {"label_schema": _renamed("Automobile")})
    source = {"channel": "F4", "minus": ["M1"]}
    lane = {"name": "Frontal", "sources": [source], "high_pass": 0.3, "low_pass": 35, "scale": 75}
    assert await ann.put(f"/projects/{project.id}/lanes", {"lanes": [lane]}, expect=403)
    told = await boss.put(f"/projects/{project.id}/lanes", {"lanes": [lane]})
    assert (told["ontology"]["version"], told["label_schema"]["lanes"][0]["scale"]) == (2, 75)
    again = await boss.put(f"/projects/{project.id}/lanes", {"lanes": [lane]})
    assert again["ontology"]["version"] == 2
    assert (await boss.get(f"/projects/{other.id}"))["label_schema"]["lanes"] == []
    draft = (await boss.get(path))["draft"]
    assert (draft["classes"][0]["name"], draft["lanes"][0]["name"]) == ("Automobile", "Frontal")
    said = await boss.put(f"/projects/{other.id}/lanes", {"lanes": [lane]}, expect=409)
    assert said["code"] == "not_latest_version"
    twice = await boss.put(f"/projects/{project.id}/lanes", {"lanes": [lane, lane]}, expect=422)
    assert "is there twice" in str(twice)


async def test_unfinished_draft_is_kept_with_what_is_wrong(world: World):
    """Given a draft with a mistake, it is saved, says what to correct, and is not published."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    draft = CARS | {
        "classes": [*CARS["classes"], {"id": "x", "name": "", "color": "red", "kinds": []}]
    }
    saved = await ada.patch(path, {"draft": draft})
    assert saved["draft"] == draft
    assert [p["path"] for p in saved["problems"]] == ["classes.2.name", "classes.2.color"]
    for refused in (
        await ada.post(f"{path}/publish", expect=422),
        await ada.get(f"{path}/changes", expect=422),
    ):
        assert (refused["code"], refused["message"][:14]) == ("unfinished", "Fill in a name")

    problem = await ada.patch(path, {"draft": {"classes": [{"nmae": "Car"}]}}, expect=422)
    assert "draft.classes.0.nmae" in {f["path"] for f in problem["fields"]}
    problem = await ada.patch(path, {"draft": {"classes": [{"name": {}}]}}, expect=422)
    assert problem["code"] == "invalid"


async def test_saving_over_somebody_elses_draft_is_refused(world: World):
    """Given two people who start from the same draft, the second save says who was faster."""
    ada, bob = await world.person("owner", "Ada"), await world.person("manager", "Bob")
    made = await _create(world, ada)
    path, start = f"/ontologies/{made['id']}", made["revision"]
    after = await bob.patch(path, {"draft": _renamed("Auto"), "base_revision": start})
    assert (after["changed_by"]["name"], after["revision"] != start) == ("Bob", True)
    for call in (
        ada.patch(path, {"draft": _renamed("Vehicle"), "base_revision": start}, 409),
        ada.post(f"{path}/publish", {"base_revision": start}, 409),
    ):
        problem = await call
        assert problem["code"] == "draft_changed"
        assert problem["message"].startswith("Bob changed")
    kept = await ada.get(path)
    assert (kept["draft"]["classes"][0]["name"], kept["revision"]) == ("Auto", after["revision"])
    version = await ada.post(f"{path}/publish", {"base_revision": kept["revision"]}, 201)
    assert (await ada.get(path))["revision"] == kept["revision"], "publishing changes no contents"
    assert version["version"] == 1


async def test_comparing_two_versions(world: World):
    """Given two versions, they can be compared in both directions while a draft exists."""
    ada = await world.person("owner")
    path = f"/ontologies/{await _published(world, ada)}"
    await ada.patch(path, {"draft": _renamed("Auto")})
    await ada.post(f"{path}/publish", expect=201)
    back = await ada.get(f"{path}/changes?before=2&after=1")
    assert [c["message"] for c in back] == ["Class “Auto” is now called “Car”"]
    await ada.get(f"{path}/changes?before=1&after=7", expect=404)


async def test_list_has_enough_for_a_picture(world: World):
    """Given a large schema, the list holds only its beginning, without what is only a heading."""
    ada = await world.person("owner")
    car = {"id": "car", "name": "Car", "color": "#2563EB", "kinds": ["bbox"], "parent": "things"}
    things = {"id": "things", "name": "Things", "color": "#2563EB", "kinds": []}
    classes = [things, *(car | {"id": f"c{i}", "name": f"Car {i}"} for i in range(300))]
    await _create(world, ada, {"classes": classes})
    listed = (await ada.get(f"/orgs/{world.org.id}/ontologies"))[0]
    assert listed["class_count"] == 300
    assert [c["id"] for c in listed["beginning"]["classes"]] == [f"c{i}" for i in range(8)]


async def test_a_schema_is_found_by_any_of_its_classes(world: World):
    """Given schemas with many classes, words find those that have them all, also far down."""
    ada = await world.person("owner")
    car = {"color": "#2563EB", "kinds": ["bbox"]}
    for name, last in (("Traffic", "Tram_1"), ("Farm", "Tractor")):
        classes = [car | {"id": f"c{i}", "name": f"Car {i}"} for i in range(20)]
        schema = {"classes": [*classes, car | {"id": "x", "name": last}]}
        body = {"name": name, "label_schema": schema}
        await ada.post(f"/orgs/{world.org.id}/ontologies", body, expect=201)

    async def found(words):
        return [o["name"] for o in await ada.get(f"/orgs/{world.org.id}/ontologies?q={words}")]

    assert await found("tram") == ["Traffic"] and await found("farm car") == ["Farm"]
    assert await found("car") == ["Farm", "Traffic"] and await found("_1") == ["Traffic"]
    assert await found("kinds") == [], "only what people wrote is searched"
