"""Words for models: trying them on items of a project, and keeping them with its classes."""

import uuid

from sqlalchemy import select

from openannotate_server.db import session
from openannotate_server.finding import detector, finder
from openannotate_server.models import Ontology, OntologyVersion, Task
from tests.servers import serve
from tests.test_assist import DETECTOR
from tests.world import World, box


def finder_of(places):
    """A model server that finds a thing for each name that it gets, where places says."""

    async def answer(call):
        if call.path == "/capabilities":
            return 200, DETECTOR
        labels = [
            {"class_id": c["id"], "kind": "bbox", "data": box, "confidence": sure}
            for c in call.json["classes"]
            for box, sure in places.get(c["name"], [])
        ]
        return 200, {"labels": labels}

    return serve(answer)


async def _connect(owner, world, url):
    body = {"name": "Fake", "kind": "http", "url": url}
    model = await owner.post(f"/orgs/{world.org.id}/models", body, expect=201)
    await owner.post(f"/models/{model['id']}/check")
    return model


async def _schema(project_id, owner):
    return (await owner.get(f"/projects/{project_id}"))["label_schema"]


async def test_words_are_tried_on_finished_pictures_first(world: World):
    """Given one finished picture of four, it comes first with what people marked in it."""
    owner = await world.person()
    project = await world.project(owner, images=4, review_percent=0)
    space = await owner.post(f"/projects/{project.id}/next", {})
    crowd = box(200) | {"kind": "polygon", "data": {"rings": [[[5, 5], [25, 5], [25, 45]]]}}
    body = {"base_version": 0, "upserts": [box(), crowd]}
    await owner.post(f"/tasks/{space['task']['id']}/submit", body)

    found = (await owner.get(f"/projects/{project.id}/words/pictures"))["pictures"]
    assert len(found) == 4 and [p["is_finished"] for p in found] == [True, False, False, False]
    assert found[0]["task_id"] == space["task"]["id"]
    assert sorted(m["box"] for m in found[0]["marked"]) == [[5, 5, 20, 40], [10, 10, 50, 40]]
    assert found[1]["marked"] == [] and (found[0]["width"], found[0]["height"]) == (640, 480)


async def test_a_model_is_asked_for_typed_words(world: World):
    """Given two wordings, each thing says which of them it was found for, and nothing is saved."""
    owner = await world.person()
    project = await world.project(owner, images=1)
    here = {"x": 1, "y": 2, "w": 30, "h": 40}
    async with finder_of({"van": [(here, 0.9), (here | {"x": 50}, 0.15)], "bus": []}) as url:
        model = await _connect(owner, world, url)
        async with session() as db:
            task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
        body = {"model_connection_id": model["id"], "words": ["bus", "van"]}
        answer = await owner.post(f"/tasks/{task_id}/words", body)
    assert answer["found"] == [
        {"n": 1, "box": [1, 2, 30, 40], "span": None, "confidence": 0.9, "model": "fake-1"},
        {"n": 1, "box": [50, 2, 30, 40], "span": None, "confidence": 0.15, "model": "fake-1"},
    ]
    assert answer["unknown"] == [] and await owner.get(f"/tasks/{task_id}/labels") == []


async def test_what_was_found_says_which_model_found_it(world: World):
    """Given a server with two models, each thing says which found it, and which gave no score."""
    owner = await world.person()
    project = await world.project(owner, images=1)
    place = {"x": 1, "y": 2, "w": 30, "h": 40}
    detects = DETECTOR["capabilities"][0] | {"sentences": "reader-1"}

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"protocol": 1, "capabilities": [detects]}
        name, sentence = call.json["classes"]
        label = {"kind": "bbox", "data": place}
        read = label | {"class_id": sentence["id"], "model": "reader-1"}
        return 200, {"labels": [label | {"class_id": name["id"], "confidence": 0.4}, read]}

    async with serve(answer) as url:
        model = await _connect(owner, world, url)
        models = (await owner.get(f"/projects/{project.id}/models"))["models"]
        assert next(m for m in models if m["id"] == model["id"])["sentences"] == "reader-1"
        async with session() as db:
            task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
        words = ["bus", "the person holding an umbrella"]
        body = {"model_connection_id": model["id"], "words": words}
        found = (await owner.post(f"/tasks/{task_id}/words", body))["found"]
    assert [(f["n"], f["confidence"], f["model"]) for f in found] == [
        (0, 0.4, "fake-1"),
        (1, None, "reader-1"),
    ]


async def test_the_built_in_finder_says_which_words_it_does_not_know(world: World, monkeypatch):
    """Given only a word that it does not know, it says so and does not look at the picture."""
    monkeypatch.setattr(detector, "is_installed", lambda: True)
    monkeypatch.setattr(detector, "look", lambda *_: 1 / 0)
    owner = await world.person()
    project = await world.project(owner, images=1)
    async with session() as db:
        task_id = await db.scalar(select(Task.id).where(Task.project_id == project.id))
    body = {"model_connection_id": str(finder.ID), "words": ["zzyzx"]}
    answer = await owner.post(f"/tasks/{task_id}/words", body)
    assert answer == {"found": [], "unknown": [0]}


async def test_words_are_kept_with_the_classes(world: World):
    """Given words for a class and a new class, the project labels with a version that has them.

    A draft that somebody works on gets them too, so that publishing it does not take them away.
    """
    owner = await world.person()
    project = await world.project(owner, images=1)
    path = f"/projects/{project.id}/words"
    async with session() as db:
        version = await db.get_one(OntologyVersion, project.ontology_version_id)
        ontology = await db.get_one(Ontology, version.ontology_id)
        first = version.label_schema["classes"][0]
        ontology.draft = {"classes": [first | {"name": "Auto"}]}
        await db.commit()
    async with finder_of({}) as url:
        model = await _connect(owner, world, url)
        mine = {"model_connection_id": model["id"], "limits": {"car": 0.45}}
        words = [
            {"class_id": "car", "words": ["car", "van"]},
            {"class_id": "pigeon", "name": "Pigeon", "words": []},
        ]
        await owner.put(path, mine | {"classes": words}, expect=204)
        schema = await _schema(project.id, owner)
        assert [(c["id"], c["words"]) for c in schema["classes"]] == [
            ("car", ["car", "van"]),
            ("person", []),
            ("pigeon", []),
        ]
        assert schema["classes"][2]["kinds"] == ["bbox"] and schema["classes"][2]["color"]
        workflow = (await owner.get(f"/projects/{project.id}"))["workflow"]
        assert workflow["limits"] == {model["id"]: {"car": 0.45}}
        draft = (await owner.get(f"/ontologies/{ontology.id}"))["draft"]
        assert [(c["name"], c.get("words")) for c in draft["classes"]] == [
            ("Auto", ["car", "van"]),
            ("Pigeon", []),
        ]
        again = {"class_id": "car", "words": ["Van", "van"]}
        problem = await owner.put(path, mine | {"classes": [again]}, expect=422)
        assert problem["message"] == "“Car” has the same words for models twice"

        # The same words again make no new version.
        await owner.put(path, mine | {"classes": words[:1]}, expect=204)
        assert (await owner.get(f"/ontologies/{ontology.id}"))["latest_version"] == 2
        await owner.post(f"/ontologies/{ontology.id}/publish", {}, expect=201)
        other = {"class_id": "car", "words": ["bus"]}
        problem = await owner.put(path, mine | {"classes": [other]}, expect=409)
        assert problem["code"] == "newer_version"


async def test_words_travel_with_a_label_schema(world: World):
    """Given a schema with words, a copy made from its contents has them, and an export too."""
    owner = await world.person()
    car = {"id": "car", "name": "Car", "kinds": ["bbox"], "words": ["van"]}
    body = {"name": "Copied", "label_schema": {"classes": [car]}}
    made = await owner.post(f"/orgs/{world.org.id}/ontologies", body, expect=201)
    assert made["draft"]["classes"][0]["words"] == ["van"]


NAMES = {
    "task": "detect",
    "modalities": ["text", "chat"],
    "kinds": ["span"],
    "interactive": True,
    "model": "names",
}
WHO = "People by name, without their titles."
PEOPLE = {"classes": [{"id": "person", "name": "Person", "kinds": ["span"], "description": WHO}]}


def reader_of(names, asked):
    """A model server that finds each name where it stands first, in all texts of an item."""

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"protocol": 1, "capabilities": [NAMES]}
        asked.append(call.json)
        content, labels = call.json["item"]["content"], []
        texts = {f"messages/{n}": m["content"] for n, m in enumerate(content.get("messages", []))}
        for target, text in (texts or {None: content.get("text")}).items():
            for c in call.json["classes"]:
                name, sure = names.get(c["name"], ("?", 0))
                if name in text:
                    data = {"start": text.index(name), "end": text.index(name) + len(name)}
                    data |= {"target": target} if target else {}
                    found = {"class_id": c["id"], "kind": "span", "data": data}
                    labels.append(found | {"confidence": sure})
        return 200, {"labels": labels}

    return serve(answer)


async def test_words_are_tried_on_texts(world: World):
    """Given a finished text with an emoji, what people marked and what a model finds fit it."""
    owner = await world.person()
    texts = [{"text": "😀 Zo\u00eb met Ada."}, {"text": "Nobody."}]
    project = await world.project(owner, contents=texts, schema=PEOPLE, review_percent=0)
    task = (await owner.post(f"/projects/{project.id}/next", {}))["task"]
    place = {"start": 2, "end": 5, "target": None}
    zoe = {"id": str(uuid.uuid4()), "class_id": "person", "kind": "span", "data": place}
    await owner.post(f"/tasks/{task['id']}/submit", {"base_version": 0, "upserts": [zoe]})

    shown = (await owner.get(f"/projects/{project.id}/words/texts"))["texts"]
    assert [one["is_finished"] for one in shown] == [True, False]
    assert shown[0]["parts"] == [{"target": None, "name": None, "text": texts[0]["text"]}]
    assert shown[0]["marked"] == [{"class_id": "person", "span": place}]
    refused = await owner.get(f"/projects/{project.id}/words/pictures", expect=422)
    assert refused["code"] == "wrong_modality"

    asked = []
    async with reader_of({"Human": ("Ada", 0.8)}, asked) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"], "words": ["Person", "Human"]}
        body["class_ids"] = ["person", "person"]
        answer = await owner.post(f"/tasks/{shown[0]['task_id']}/words", body)
        known = (await owner.get(f"/projects/{project.id}/models"))["models"]
        mine = {"model_connection_id": model["id"], "limits": {}}
        new = {"class_id": "place", "name": "Place", "words": ["City"]}
        await owner.put(f"/projects/{project.id}/words", mine | {"classes": [new]}, expect=204)
    found = {"n": 1, "box": None, "span": {"start": 10, "end": 13, "target": None}}
    assert answer["found"] == [found | {"confidence": 0.8, "model": "names"}]
    assert asked[0]["classes"][0]["kinds"] == ["span"]
    assert [c["description"] for c in asked[0]["classes"]] == [WHO, WHO]
    assert [m["takes_words"] for m in known if m["name"] == "Fake"] == [True]
    assert (await _schema(project.id, owner))["classes"][1]["kinds"] == ["span"]


async def test_words_are_tried_on_chats(world: World):
    """Given a chat, each message is a text of its own, and what is found says in which."""
    owner = await world.person()
    messages = [
        {"role": "user", "content": "Who was Ada?"},
        {"role": "assistant", "content": "Ada Lovelace wrote programs."},
    ]
    chat = {"messages": messages, "responses": []}
    project = await world.project(owner, contents=[chat], schema=PEOPLE)
    [shown] = (await owner.get(f"/projects/{project.id}/words/texts"))["texts"]
    assert [(p["target"], p["name"]) for p in shown["parts"]] == [
        ("messages/0", "user"),
        ("messages/1", "assistant"),
    ]
    async with reader_of({"Person": ("Ada", 0.8)}, []) as url:
        model = await _connect(owner, world, url)
        body = {"model_connection_id": model["id"], "words": ["Person"]}
        found = (await owner.post(f"/tasks/{shown['task_id']}/words", body))["found"]
    assert [one["span"] for one in found] == [
        {"start": 8, "end": 11, "target": "messages/0"},
        {"start": 0, "end": 3, "target": "messages/1"},
    ]
