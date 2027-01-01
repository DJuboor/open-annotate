"""Trying a label schema on something, and its contents as code."""

import json

import yaml

from openannotate_server.api.ontologies import _templates
from openannotate_server.labels import LabelSchema
from openannotate_server.models import Item
from tests.world import CARS, World


async def test_example_item(world: World):
    """Given data of a kind, the newest item is the example; without any it comes from a sample."""
    ada = await world.person("owner")
    path = f"/orgs/{world.org.id}/example-item?modality="
    sample = await ada.get(f"{path}text")
    assert sample["content"]["text"]
    document = await ada.get(f"{path}document")
    assert (await ada.client.get(document["url"])).content.startswith(b"%PDF")
    await ada.get("/samples/invoices/files/sample.yaml", expect=404)
    scan = await ada.get(f"{path}volume")
    assert scan["frame_count"] == 26
    assert (await ada.client.get(scan["url"])).content.startswith(b"OAVL"), "browsers read the copy"

    dataset = await world.dataset({"text": "one"}, {"text": "two"})
    seen = {(await ada.get(f"{path}text&skip={n}"))["content"]["text"] for n in (0, 1)}
    assert seen == {"one", "two"}
    assert await ada.get(f"{path}audio&dataset_id={dataset.id}") is None


async def test_example_from_a_project(app, world: World):
    """Given a project, the example is one of its items, and never one of another organization."""
    ada = await world.person("owner")
    project = await world.project(contents=({"text": "labeled"},))
    await world.dataset({"text": "newest"})
    path = f"/orgs/{world.org.id}/example-item?modality=text"
    assert (await ada.get(path))["content"]["text"] == "newest"
    example = await ada.get(f"{path}&project_id={project.id}&skip=5")
    assert example["content"]["text"] == "labeled"
    async with World(app) as other:
        theirs = await other.project(contents=({"text": "theirs"},))
        assert await ada.get(f"{path}&project_id={theirs.id}") is None


async def test_example_of_a_choice(world: World):
    """Given a filter, the example is an item that matches it, also when more are left out."""
    ada = await world.person("owner")
    dataset = await world.dataset({"text": "chosen"}, {"text": "newest"})
    path = f"/datasets/{dataset.id}/items/example"
    assert (await ada.post(path, {"q": "chosen"}))["content"]["text"] == "chosen"
    assert (await ada.post(f"{path}?skip=5", {"q": "chosen"}))["content"]["text"] == "chosen"
    assert await ada.post(path, {"q": "nothing"}) is None


async def test_example_of_a_choice_is_a_paper_with_text_before_a_scan(world: World):
    """Given a scan that was added last, the example is the paper before it, and then the scan."""
    ada = await world.person("owner")
    dataset = await world.dataset()
    for key, words in (("paper.pdf", "Total 12.40"), ("scan.pdf", None)):
        kind = {"modality": "document", "media_type": "application/pdf", "file_text": words}
        shared = {"org_id": world.org.id, "dataset_id": dataset.id, "state": "ready"}
        await world.add(Item(key=key, uri=f"https://example.com/{key}", **kind, **shared))
    path = f"/datasets/{dataset.id}/items/example"
    assert (await ada.post(path, {}))["key"] == "paper.pdf"
    assert (await ada.post(f"{path}?skip=1", {}))["key"] == "scan.pdf"


async def test_example_has_the_parts_that_questions_are_about(world: World):
    """Given a chat without responses, a schema that compares two is tried on another one."""
    ada = await world.person("owner")
    path = f"/orgs/{world.org.id}/example-item?modality=chat"
    said = {"messages": [{"role": "user", "content": "Hello"}]}
    answers = [{"id": n, "content": n} for n in ("a", "b")]
    assert len((await ada.get(f"{path}&responses=2"))["content"]["responses"]) >= 2
    await world.dataset(said | {"responses": answers[:1]}, said)
    assert not (await ada.get(path))["content"].get("responses")
    assert len((await ada.get(f"{path}&responses=1"))["content"]["responses"]) == 1
    assert len((await ada.get(f"{path}&responses=2"))["content"]["responses"]) >= 2
    assert (await ada.get(f"{path}&rubric=true"))["key"] == "bike-brake-squeal", "of a sample"
    await world.dataset(said | {"rubric": [{"id": "c1", "criterion": "Says hello"}]}, said)
    assert (await ada.get(f"{path}&rubric=true"))["content"]["rubric"][0]["id"] == "c1"


async def test_code_can_be_read_back(world: World):
    """Given every template, its code as YAML and JSON reads as the same label schema."""
    ada = await world.person("owner")
    for template in _templates():
        schema = template.label_schema
        body = {"name": template.name, "label_schema": schema.model_dump(mode="json")}
        made = await ada.post(f"/orgs/{world.org.id}/ontologies", body, 201)
        for language, parse in (("yaml", yaml.safe_load), ("json", json.loads)):
            answer = await ada.client.get(f"/api/v1/ontologies/{made['id']}/code?format={language}")
            assert "null" not in answer.text and parse(answer.text)
            read = await ada.post("/schema-code", {"text": answer.text})
            assert LabelSchema.model_validate(read["label_schema"]) == schema


async def test_class_lists_of_other_tools(world: World):
    """Given COCO categories or YOLO names, their classes are found with parents and points."""
    ada = await world.person("owner")
    person = {
        "id": 1,
        "name": "person",
        "supercategory": "human",
        "keypoints": ["nose", "left_eye"],
        "skeleton": [[1, 2]],
    }
    coco = json.dumps({"images": [], "categories": [person, {"id": 2, "name": "dog"}]})
    found = (await ada.post("/schema-code", {"text": coco}))["classes"]
    assert found[0] == {
        "name": "person",
        "parent": "human",
        "points": ["nose", "left_eye"],
        "edges": [[0, 1]],
    }
    for text in ("names: [car, bus]", "nc: 2\nnames:\n  0: car\n  1: bus", '["car", "bus"]'):
        found = (await ada.post("/schema-code", {"text": text}))["classes"]
        assert [c["name"] for c in found] == ["car", "bus"]


async def test_code_that_cannot_be_read(world: World):
    """Given text that is no label schema, the answer says where it goes wrong."""
    ada = await world.person("owner")
    problem = await ada.post("/schema-code", {"text": "classes:\n  - id: a\n name: b"}, 422)
    assert "line 3" in problem["message"]
    problem = await ada.post("/schema-code", {"text": json.dumps(CARS | {"clases": []})}, 422)
    assert problem["fields"][0]["path"] == "clases"
    bomb = "a: &a [x,x,x,x,x,x,x,x,x]\n" + "\n".join(
        f"{b}: &{b} [{','.join(f'*{a}' for _ in range(9))}]"
        for a, b in zip("abcdefg", "bcdefgh", strict=True)
    )
    problem = await ada.post("/schema-code", {"text": bomb}, 422)
    assert problem["message"] == "This repeats itself too often to be read"
