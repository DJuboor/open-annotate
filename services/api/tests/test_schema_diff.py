"""What changes between two label schemas, and how many labels each change affects."""

import uuid
from collections.abc import Callable
from copy import deepcopy
from types import SimpleNamespace
from typing import Any

import pytest

from openannotate_server import schema_diff
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.labels import (
    Attribute,
    LabelSchema,
    ObjectClass,
    Option,
    Question,
    RelationType,
    Skeleton,
    SkeletonPoint,
)
from openannotate_server.models import OntologyVersion
from tests.world import Person, World, box


def _option(option_id: str) -> dict[str, Any]:
    return {"id": option_id, "name": option_id.title()}


SCHEMA: dict[str, Any] = {
    "classes": [
        {
            "id": "car",
            "name": "Car",
            "color": "#2563EB",
            "kinds": ["bbox", "polygon"],
            "attributes": [
                {
                    "id": "make",
                    "name": "Make",
                    "type": "select",
                    "options": [_option("audi"), _option("bmw")],
                },
                {
                    "id": "damage",
                    "name": "Damage",
                    "type": "multiselect",
                    "options": [_option("dent"), _option("rust")],
                },
                {"id": "plate", "name": "Plate", "type": "text"},
            ],
        },
        {
            "id": "person",
            "name": "Person",
            "color": "#F97316",
            "kinds": ["keypoints"],
            "skeleton": {
                "points": [_option("nose"), _option("knee")],
                "edges": [["nose", "knee"]],
            },
        },
        {"id": "living", "name": "Living", "color": "#16A34A", "kinds": []},
        {"id": "dog", "name": "Dog", "color": "#9333EA", "kinds": ["bbox"], "parent": "living"},
    ],
    "questions": [
        {"id": "quality", "title": "Quality", "type": "rating", "required": True},
        {
            "id": "weather",
            "title": "Weather",
            "type": "select",
            "options": [_option("sun"), _option("rain")],
        },
        {"id": "count", "title": "Count", "type": "number"},
        {"id": "better", "title": "Better", "type": "preference"},
    ],
    "relations": [{"id": "drives", "name": "Drives", "source": ["person"], "target": ["car"]}],
}


def _answer(question: str, value: Any, **more: Any) -> dict[str, Any]:
    return {"class_id": question, "kind": "answer", "data": {"value": value, **more}}


def _pose(*points: str) -> dict[str, Any]:
    data = {"points": {p: [1, 1, 2] for p in points}}
    return {"class_id": "person", "kind": "keypoints", "data": data}


CAR, ANA = uuid.uuid4(), uuid.uuid4()
SQUARE = {"x": 1, "y": 1, "w": 5, "h": 5}
TRACK = {
    "keyframes": [
        {"frame": 0, "shape": SQUARE, "attributes": {"make": "audi"}},
        {"frame": 9, "shape": SQUARE, "attributes": {"make": "bmw"}},
    ]
}
LABELS = [
    box() | {"id": CAR, "attributes": {"make": "audi", "damage": ["dent", "rust"]}},
    box() | {"id": uuid.uuid4(), "attributes": {"make": "audi", "plate": ""}},
    box() | {"id": uuid.uuid4(), "attributes": {"make": "bmw", "damage": [], "plate": "X 1"}},
    box() | {"id": uuid.uuid4(), "data": TRACK},
    {
        "class_id": "car",
        "kind": "polygon",
        "data": {"rings": [[[0, 0], [5, 0], [5, 5]]]},
        "attributes": {"damage": ["rust"]},
    },
    _pose("nose", "knee") | {"id": ANA},
    _pose("nose"),
    {"class_id": "drives", "kind": "relation", "data": {"source": str(ANA), "target": str(CAR)}},
    _answer("quality", 1),
    _answer("quality", 3, note="Fine"),
    _answer("quality", 5),
    _answer("weather", "sun"),
    _answer("weather", "rain"),
    _answer("count", 2.5),
    _answer("better", 0),
    _answer("better", 3),
]

Edit = Callable[[dict[str, Any]], None]


def _set(*path: str | int, **fields: Any) -> Edit:
    def edit(schema: dict[str, Any]) -> None:
        target: Any = schema
        for step in path:
            target = target[step]
        target.update(fields)

    return edit


def _drop(*path: str | int) -> Edit:
    def edit(schema: dict[str, Any]) -> None:
        target: Any = schema
        for step in path[:-1]:
            target = target[step]
        del target[path[-1]]

    return edit


def _append(*path: str | int, thing: Any) -> Edit:
    def edit(schema: dict[str, Any]) -> None:
        target: Any = schema
        for step in path:
            target = target[step]
        target.append(thing)

    return edit


def _reverse(*path: str | int) -> Edit:
    def edit(schema: dict[str, Any]) -> None:
        target: Any = schema
        for step in path:
            target = target[step]
        target.reverse()

    return edit


def _remove_car(schema: dict[str, Any]) -> None:
    del schema["classes"][0]
    schema["relations"][0]["target"] = []


CAR_ATTRIBUTES = ("classes", 0, "attributes")
MAKE = (*CAR_ATTRIBUTES, 0)
DAMAGE = (*CAR_ATTRIBUTES, 1)
PLATE = (*CAR_ATTRIBUTES, 2)
QUALITY, WEATHER, COUNT, BETTER = (("questions", i) for i in range(4))
VAN = {"id": "van", "name": "Van", "color": "#000000", "kinds": ["bbox"]}
NEEDED = {"id": "side", "name": "Side", "type": "boolean", "required": True}
IF_AUDI = {"field": "make", "any_of": ["audi"]}
IF_SUN = {"field": "weather", "any_of": ["sun"]}

# What is edited, the change that must be reported, whether it breaks labels, and how many.
CASES: list[tuple[Edit, str, bool, int]] = [
    (_append("classes", thing=VAN), "class.added classes/van", False, 0),
    (_remove_car, "class.removed classes/car", True, 5),
    (_set("classes", 0, name="Auto"), "class.renamed classes/car", False, 5),
    (_set("classes", 0, color="#000000"), "class.changed classes/car", False, 5),
    (_set("classes", 0, parent="person"), "class.changed classes/car", False, 5),
    (_reverse("classes"), "class.reordered classes", False, 0),
    (_drop("classes", 0, "kinds", 1), "class.kind_removed classes/car/kinds/polygon", True, 1),
    (_append("classes", 0, "kinds", thing="mask"), "class.kind_added classes/car/kinds/mask", 0, 0),
    (_reverse("classes", 0, "kinds"), "class.changed classes/car", False, 5),
    (
        _append(*CAR_ATTRIBUTES, thing=NEEDED | {"required": False}),
        "attribute.added classes/car/attributes/side",
        False,
        0,
    ),
    (
        _append(*CAR_ATTRIBUTES, thing=NEEDED),
        "attribute.required classes/car/attributes/side",
        True,
        5,
    ),
    (_drop(*MAKE), "attribute.removed classes/car/attributes/make", True, 4),
    (_drop(*PLATE), "attribute.removed classes/car/attributes/plate", True, 2),
    (_set(*MAKE, name="Brand"), "attribute.renamed classes/car/attributes/make", False, 4),
    (_set(*PLATE, required=True), "attribute.required classes/car/attributes/plate", True, 4),
    (_set(*DAMAGE, required=True), "attribute.required classes/car/attributes/damage", True, 3),
    (
        _set(*PLATE, required=True, show_if=IF_AUDI),
        "attribute.required classes/car/attributes/plate",
        True,
        2,
    ),
    (_set(*PLATE, show_if=IF_AUDI), "attribute.changed classes/car/attributes/plate", False, 5),
    (_set(*MAKE, default="audi"), "attribute.changed classes/car/attributes/make", False, 5),
    (_set(*PLATE, second_text=True), "attribute.changed classes/car/attributes/plate", False, 5),
    (_set(*MAKE, per_frame=True), "attribute.changed classes/car/attributes/make", False, 5),
    (
        _set(*MAKE, type="multiselect"),
        "attribute.type_changed classes/car/attributes/make",
        True,
        4,
    ),
    (_set(*MAKE, type="text"), "attribute.type_changed classes/car/attributes/make", False, 4),
    (_drop(*MAKE, "options", 0), "option.removed classes/car/attributes/make/options/audi", 1, 3),
    (
        _drop(*DAMAGE, "options", 1),
        "option.removed classes/car/attributes/damage/options/rust",
        1,
        2,
    ),
    (
        _set(*DAMAGE, "options", 1, alone=True),
        "option.alone classes/car/attributes/damage/options/rust",
        True,
        1,
    ),
    (
        _set(*MAKE, "options", 1, name="B.M.W."),
        "option.renamed classes/car/attributes/make/options/bmw",
        False,
        2,
    ),
    (
        _set(*MAKE, "options", 1, color="#000000"),
        "option.changed classes/car/attributes/make/options/bmw",
        False,
        5,
    ),
    (
        _append(*MAKE, "options", thing=_option("vw")),
        "option.added classes/car/attributes/make/options/vw",
        False,
        0,
    ),
    (_reverse(*MAKE, "options"), "option.reordered classes/car/attributes/make/options", 0, 0),
    (
        _append("classes", 1, "skeleton", "points", thing=_option("ear")),
        "point.added classes/person/skeleton/points/ear",
        False,
        0,
    ),
    (
        _set("classes", 1, skeleton={"points": [_option("nose")]}),
        "point.removed classes/person/skeleton/points/knee",
        True,
        1,
    ),
    (
        _set("classes", 1, "skeleton", "points", 1, name="Left knee"),
        "point.renamed classes/person/skeleton/points/knee",
        False,
        1,
    ),
    (
        _set("classes", 1, "skeleton", edges=[]),
        "skeleton.changed classes/person/skeleton/edges",
        False,
        2,
    ),
    (
        _append("questions", thing={"id": "new", "title": "New", "type": "boolean"}),
        "question.added questions/new",
        False,
        0,
    ),
    (_drop(*QUALITY), "question.removed questions/quality", True, 3),
    (_set(*QUALITY, title="How good?"), "question.renamed questions/quality", False, 3),
    (_set(*QUALITY, help="Look closely"), "question.changed questions/quality", False, 3),
    (_set(*QUALITY, weight=2), "question.changed questions/quality", False, 3),
    (_set(*QUALITY, group="Looks"), "question.changed questions/quality", False, 3),
    (_set("classes", 0, description="Four wheels"), "class.changed classes/car", False, 5),
    (_set("classes", 0, snaps=False), "class.changed classes/car", False, 5),
    (_set("classes", 0, beyond_edges=True), "class.changed classes/car", False, 5),
    (_set("classes", 0, words=["van"]), "class.words_changed classes/car/words", False, 0),
    (_set("classes", 0, moments=True), "class.changed classes/car", False, 5),
    (_set("classes", 0, bands=True), "class.changed classes/car", False, 5),
    (_set("classes", 2, interchangeable=True), "class.changed classes/living", False, 0),
    (
        _set("classes", 1, "skeleton", "points", 0, color="#000000"),
        "point.changed classes/person/skeleton/points/nose",
        False,
        2,
    ),
    (
        _set("classes", 1, "skeleton", "points", 0, y=0.25),
        "point.changed classes/person/skeleton/points/nose",
        False,
        2,
    ),
    (_set("relations", 0, color="#000000"), "relation.changed relations/drives", False, 1),
    (_set(*QUALITY, required=False), "question.optional questions/quality", False, 3),
    (_set(*QUALITY, explain=True), "question.reason_required questions/quality", True, 2),
    (_set(*QUALITY, max=4), "question.scale_narrowed questions/quality", True, 1),
    (_set(*QUALITY, min=2, max=4), "question.scale_narrowed questions/quality", True, 2),
    (_set(*QUALITY, max=7), "question.scale_widened questions/quality", False, 3),
    (_set(*QUALITY, type="number"), "question.type_changed questions/quality", False, 3),
    (_set(*QUALITY, type="number", max=2), "question.scale_narrowed questions/quality", True, 2),
    (_set(*QUALITY, type="text"), "question.type_changed questions/quality", True, 3),
    (_set(*QUALITY, scope="message"), "question.scope_changed questions/quality", True, 3),
    (_set(*QUALITY, scope="message", stop_after=[1]), "question.changed questions/quality", 0, 3),
    (
        _set(*QUALITY, scope="criterion", show_points=True),
        "question.changed questions/quality",
        False,
        3,
    ),
    (_set(*BETTER, tie=False), "question.tie_changed questions/better", True, 1),
    (_set(*BETTER, max=1), "question.scale_narrowed questions/better", True, 1),
    (_set(*COUNT, max=2), "question.scale_narrowed questions/count", True, 1),
    (_set(*COUNT, required=True), "question.required questions/count", True, 0),
    (_set(*COUNT, show_if=IF_SUN), "question.changed questions/count", False, 1),
    (_drop(*WEATHER, "options", 0), "option.removed questions/weather/options/sun", True, 1),
    (_drop("relations", 0), "relation.removed relations/drives", True, 1),
    (_set("relations", 0, name="Steers"), "relation.renamed relations/drives", False, 1),
    (_set("relations", 0, means="same"), "relation.changed relations/drives", False, 1),
    (
        _set("relations", 0, required=True),
        "relation.required relations/drives/source/person",
        True,
        1,
    ),
    (_set("relations", 0, target=["person"]), "relation.narrowed relations/drives/target", 1, 1),
    (_set(part_ms=30_000), "schema.part_changed part_ms", False, 0),
    (
        _set(lanes=[{"name": "x", "sources": [{"channel": "x"}]}]),
        "schema.lanes_changed lanes",
        0,
        0,
    ),
    (_set("relations", 0, target=[]), "relation.changed relations/drives", False, 1),
    (_set("relations", 0, target=["car", "person"]), "relation.changed relations/drives", 0, 1),
]


async def _changes(world: World, ada: Person, edit: Edit) -> tuple[list[dict], dict]:
    """Label with SCHEMA, edit it, and return what the API says about the draft."""
    project = await world.project(schema=SCHEMA)
    await world.labels(project, *LABELS)
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
    edited = deepcopy(SCHEMA)
    edit(edited)
    path = f"/ontologies/{version.ontology_id}"
    await ada.patch(path, {"label_schema": edited})
    return await ada.get(f"{path}/changes"), edited


def _no_longer_fit(schema: dict[str, Any]) -> int:
    """Count the labels that a schema refuses or finds incomplete, with the real checks."""
    checker = SchemaChecker(LabelSchema.model_validate(schema))
    rows = [SimpleNamespace(**{"id": uuid.uuid4(), "attributes": {}} | label) for label in LABELS]
    objects = [row for row in rows if row.kind != "answer"]
    wrong = 0
    for row in rows:
        try:
            checker.check(row)
        except ValueError:
            wrong += 1
            continue
        wrong += any(
            m.annotation_id == row.id or "reason" in m.message
            for m in checker.missing([*objects, row], None)
        )
    return wrong


@pytest.mark.parametrize(
    ("edit", "expected", "breaking", "count"), CASES, ids=[c[1] for c in CASES]
)
async def test_change_is_found_and_counted(
    world: World, edit: Edit, expected: str, breaking: bool, count: int
):
    """Given one edit, it is reported with the exact number of labels, as the checks see them."""
    changes, edited = await _changes(world, await world.person("owner"), edit)
    found = {f"{c['kind']} {c['path']}": c for c in changes}
    assert expected in found, list(found)
    change = found[expected]
    assert (change["breaking"], change["label_count"], change["exact"]) == (breaking, count, True)
    refused = sum(c["label_count"] for c in changes if c["breaking"])
    assert refused == _no_longer_fit(edited)


def test_every_field_is_compared():
    """Given a field of any part of a schema, some case above edits it, or it is named here.

    A new field makes this fail until schema_diff.py reports it.
    """
    known: dict[type, set[str]] = {
        ObjectClass: {
            *("id", "name", "color", "kinds", "parent", "description", "attributes", "skeleton"),
            *("interchangeable", "snaps", "beyond_edges", "moments", "words", "part_ms"),
            *("bands", "within", "fills"),
        },
        Attribute: {
            *("id", "name", "type", "options", "required", "default", "per_frame", "show_if"),
            "second_text",
        },
        Option: {"id", "name", "color", "description", "alone"},
        Skeleton: {"points", "edges"},
        SkeletonPoint: {"id", "name", "color", "x", "y"},
        Question: {
            *("id", "title", "type", "scope", "options", "min", "max", "required", "help"),
            *("group", "weight", "explain", "show_if", "tie", "stop_after", "rewrites"),
            "show_points",
        },
        RelationType: {"id", "name", "color", "source", "target", "means", "required"},
        LabelSchema: {"classes", "questions", "relations", "part_ms", "lanes"},
    }
    assert {model: set(model.model_fields) for model in known} == known


def test_parts_are_said_once_when_every_class_says_them_for_itself():
    """Given parts for all classes that move to the classes, nothing else is new.

    When a class has no parts any more, its own line says so.
    """
    classes = [
        {"id": i, "name": i, "color": "#000000", "kinds": ["segment"]} for i in ("n2", "rem")
    ]
    old = LabelSchema.model_validate({"classes": classes, "part_ms": 30_000})
    same = LabelSchema.model_validate({"classes": [c | {"part_ms": 30_000} for c in classes]})
    assert [c.kind for c in schema_diff.compare(old, same)] == ["schema.part_changed"]
    less = LabelSchema.model_validate({"classes": [classes[0] | {"part_ms": 30_000}, classes[1]]})
    [change] = schema_diff.compare(same, less)
    assert change.path == "classes/rem/part_ms"
    assert change.message == (
        "“rem” is marked in stretches of any length, and not in parts of 30 s"
    )


def test_what_a_class_lies_in_is_compared():
    """Given words that lie in sentences now, and then fill them, each change is named."""
    classes = [
        {"id": i, "name": i, "color": "#000000", "kinds": ["segment"]} for i in ("line", "word")
    ]
    free, held, filled = (
        LabelSchema.model_validate({"classes": [classes[0], classes[1] | more]})
        for more in ({}, {"within": "line"}, {"within": "line", "fills": True})
    )
    [change] = schema_diff.compare(free, held)
    assert (change.path, change.breaking) == ("classes/word", False)
    assert change.message == "“word”: the class that it lies in changed"
    [change] = schema_diff.compare(held, filled)
    assert change.message == "“word”: the choice whether it fills what it lies in changed"


async def test_message_is_for_people(world: World):
    """Given a removed option, the message names it the way people see it."""
    changes, _ = await _changes(world, await world.person(), _drop(*MAKE, "options", 0))
    assert [c["message"] for c in changes] == ["Option “Audi” of “Make” of “Car” was removed"]


async def test_large_classes_are_counted_whole(world: World, monkeypatch: pytest.MonkeyPatch):
    """Given more labels than are worth reading, the count is that of the class and says so."""
    monkeypatch.setattr(schema_diff, "EXACT_LIMIT", 4)

    def edit(schema: dict[str, Any]) -> None:
        _drop(*MAKE)(schema)
        _set(*QUALITY, max=4)(schema)

    changes, _ = await _changes(world, await world.person(), edit)
    counts = {c["kind"]: (c["label_count"], c["exact"]) for c in changes}
    assert counts == {
        "attribute.removed": (5, False),
        "question.scale_narrowed": (1, True),
    }


async def test_only_projects_with_this_schema_count(world: World):
    """Given the same class in another schema's project, its labels are not counted."""
    other = await world.project(schema=SCHEMA)
    await world.labels(other, *LABELS)
    changes, _ = await _changes(world, await world.person(), _set("classes", 0, name="Auto"))
    assert [c["label_count"] for c in changes] == [5]


async def test_first_version_only_adds(world: World):
    """Given a schema that was never published, everything in it is new."""
    ada = await world.person()
    body = {"name": "Cars", "label_schema": SCHEMA}
    made = await ada.post(f"/orgs/{world.org.id}/ontologies", body, 201)
    changes = await ada.get(f"/ontologies/{made['id']}/changes")
    assert {c["kind"] for c in changes if not c["breaking"]} == {
        "class.added",
        "question.added",
        "relation.added",
    }
    assert sum(c["label_count"] for c in changes) == 0
