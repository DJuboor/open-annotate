"""Pages that a model takes apart: the blocks become labels of the project, and get their text."""

import uuid
from itertools import pairwise
from pathlib import Path
from typing import Any

import pytest
import yaml
from sqlalchemy import select

import openannotate_server
from openannotate_server import page_words, reading
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.labels import LabelSchema, Modality
from openannotate_server.models import Annotation, Item, Project
from openannotate_server.protocol import ClassHint, PredictedLabel, PredictResponse
from tests.sample_files import pdf
from tests.servers import serve
from tests.world import Person, World

TEMPLATES = Path(openannotate_server.__file__).parent / "templates"
LAYOUT = yaml.safe_load((TEMPLATES / "document-layout.yaml").read_text())["label_schema"]
KNOWN = {
    "doc_title": "Title",
    "paragraph_title": "Section header",
    "text": "Text",
    "table": "Table",
    "figure_title": "Caption",
    "number": "Page number",
    "seal": "Seal",
}
HINTS = [ClassHint(id=id_, name=name, kinds=["bbox"]) for id_, name in KNOWN.items()]


def _block(id_: str, class_id: str, sure: float = 0.9, page: int = 0, **attributes: str) -> Any:
    place = {"x": 10, "y": 10 + 50 * int(id_), "w": 200, "h": 40, "page": page}
    label = {"id": id_, "class_id": class_id, "kind": "bbox", "data": place}
    return label | {"confidence": sure, "attributes": attributes}


def _read(block: dict[str, Any]) -> dict[str, Any]:
    """What the model reads in a block: of a table its cells, of everything else its text."""
    if block["kind"] == "bbox":
        return _block("0", "", 0.6, text=f"{block['holds']} read") | {"id": block["id"]}
    place = {side: block[side] for side in ("x", "y", "w", "h", "page")}
    cells = [{"row": 0, "column": n, "text": text} for n, text in enumerate(("Bird", "Seen"))]
    data = place | {"row_lines": [], "column_lines": [90.5], "cells": cells}
    return _block("0", "", 0.6) | {"id": block["id"], "kind": "table", "data": data}


def _texts(label: Any) -> list[str]:
    return [cell["text"] for cell in label["data"]["cells"]]


def _pairs(means: str, *ids: str) -> list[dict[str, str]]:
    return [{"means": means, "source": a, "target": b} for a, b in pairwise(ids)]


# A page with a title, a table under its caption, something that is hardly there, and a list.
PAGE = {
    "labels": [
        _block("0", "doc_title", text="On birds"),
        _block("1", "figure_title", text="Table 1"),
        _block("2", "table"),
        _block("3", "text", 0.2, text="a stain"),
        _block("4", "text", text="1. Swallows"),
        _block("5", "text"),
        _block("6", "number", text="7"),
    ],
    "relations": [
        *_pairs("order", "0", "1", "2", "3", "4", "5"),
        *_pairs("describes", "1", "2"),
    ],
}


def test_blocks_become_the_classes_that_are_called_alike():
    """Given the names of a model and of a project, each block becomes what people call the same.

    What somebody decided counts more, and a class that is gone is guessed again.
    """
    schema = LabelSchema.model_validate(LAYOUT)
    guessed = reading.classes_for(schema, HINTS, {})
    assert guessed == {
        "doc_title": "title",
        "paragraph_title": "section_header",
        "text": "text",
        "table": "table",
        "figure_title": "caption",
        "number": "page_footer",
        "seal": None,
        "list_item": "list_item",
    }
    decided = reading.classes_for(schema, HINTS, {"seal": "picture", "text": None, "table": "gone"})
    assert (decided["seal"], decided["text"], decided["table"]) == ("picture", None, "table")
    receipt = {"classes": [{"id": "t", "name": "Title", "color": "#000000", "kinds": ["bbox"]}]}
    fields = reading.classes_for(LabelSchema.model_validate(receipt), HINTS, {})
    assert not reading.is_about_pages(fields, {})
    assert reading.is_about_pages(fields, {"doc_title": "t"})


def test_the_order_goes_on_where_a_block_is_left_out():
    """Given a block that the model is not sure of, the one before is followed by the one after."""
    checker = SchemaChecker(LabelSchema.model_validate(LAYOUT))
    blocks = reading.classes_for(checker.schema, HINTS, {})
    found = PredictResponse.model_validate(PAGE)
    least = dict.fromkeys(checker.classes, 0.3)
    labels, relations = reading.as_labels(checker, blocks, found, least)
    assert [x.class_id for x in labels] == [
        *("title", "caption", "table", "list_item", "text", "page_footer")
    ]
    ids = {x.id: n for n, x in enumerate(labels)}
    joined = {(r.means, ids[r.source], ids[r.target]) for r in relations}
    chain = {("order", n, n + 1) for n in range(4)}
    assert joined == chain | {("describes", 1, 2)}


def test_a_paragraph_goes_on_around_what_stands_at_the_edges_of_a_page():
    """Given half a sentence, a footnote and a table, the next page's small letter is its end."""
    checker = SchemaChecker(LabelSchema.model_validate(LAYOUT))
    blocks = {
        "text": "text",
        "table": "table",
        "footnote": "footnote",
        "display_formula": "formula",
    }
    said = [
        ("text", 0, "They return in spring."),
        ("text", 0, "The swallows, which"),
        ("footnote", 0, "* Hirundo."),
        ("table", 1, ""),
        ("text", 1, "fly far, sleep in"),
        ("text", 2, "Reeds are their home"),
        ("formula", 3, "x"),
        ("text", 3, "where x is a number"),
    ]
    labels = [
        PredictedLabel(
            id=str(n),
            class_id=class_id,
            kind="bbox",
            data={"page": page},
            attributes={"text": text},
        )
        for n, (class_id, page, text) in enumerate(said)
    ]
    found = reading.over_pages(checker, blocks, labels)
    assert [(r.means, r.source, r.target) for r in found] == [("same", "1", "4")]


@pytest.fixture
async def project(world: World) -> tuple[Person, Project, Item]:
    """A project about the layout of a document of two pages, of which the second has no text."""
    owner = await world.person()
    dataset = await world.dataset()
    item = (await world.add_files(dataset, {"a.pdf": pdf(["On birds"], [])}))["a.pdf"]
    await world.run_jobs()
    made = await world.project(owner, images=0, schema=LAYOUT)
    async with session() as db:
        (await db.get_one(Project, made.id)).modality = Modality.DOCUMENT
        await db.commit()
    await world.add_task(made, item.id)
    return owner, made, item


def _can(task: str, **more: Any) -> dict[str, Any]:
    able = {"task": task, "modalities": ["document"], "kinds": ["bbox"], "model": f"{task}-1"}
    return able | {"interactive": True} | more


ABLE = [_can("layout", classes=[h.model_dump() for h in HINTS]), _can("read"), _can("ocr")]


def _server(asked: list[dict[str, Any]], able: list[dict[str, Any]] = ABLE):
    """A model server that finds PAGE on every page, and reads what it is shown."""

    async def answer(call):
        if call.path == "/capabilities":
            return 200, {"capabilities": able}
        if call.path != "/predict":
            return 404, None
        asked.append(call.json)
        prompt = call.json["prompt"]
        if call.json["task"] == "layout":
            return 200, PAGE
        if call.json["task"] == "ocr":
            word = {"kind": "bbox", "class_id": "", "confidence": 0.9}
            place = {"x": 10, "y": 20, "w": 30, "h": 12, "page": prompt["page"]}
            return 200, {"labels": [word | {"data": place, "attributes": {"text": "swallow"}}]}
        return 200, {"labels": [_read(block) for block in prompt["blocks"]]}

    return serve(answer)


async def _connect(world: World, owner: Person, url: str) -> str:
    connection = {"name": "Reader", "kind": "http", "url": url}
    model = await owner.post(f"/orgs/{world.org.id}/models", connection, expect=201)
    await owner.post(f"/models/{model['id']}/check")
    return model["id"]


async def test_a_run_takes_pages_apart_and_reads_what_has_no_text(world: World, project):
    """Given a model that finds and reads blocks, a run saves them with text, order and captions.

    The class for tables takes labels with rows and columns, so it gets those and not a text.
    """
    owner, made, _ = project
    asked: list[dict[str, Any]] = []
    async with _server(asked) as url:
        model = await _connect(world, owner, url)
        blocks = await owner.get(f"/projects/{made.id}/blocks")
        assert {b["id"]: b["class_id"] for b in blocks}["paragraph_title"] == "section_header"
        workflow = {"blocks": {"number": None}}
        await owner.patch(f"/projects/{made.id}", {"workflow": workflow})
        body = {"model_connection_id": model}
        await owner.post(f"/projects/{made.id}/suggestions", body, expect=202)
        await world.run_jobs()
    assert [(a["task"], a["is_run"]) for a in asked if a["task"] != "ocr"] == [
        ("layout", True),
        ("read", True),
    ]
    holds = [b["holds"] for b in asked[-1]["prompt"]["blocks"]]
    assert holds == ["table", "text"]
    async with session() as db:
        rows = list(await db.scalars(select(Annotation).where(Annotation.project_id == made.id)))
    boxes = {x.id: x for x in rows if x.kind != "relation"}
    said = {x.class_id: (x.attributes.get("text"), x.confidence) for x in boxes.values()}
    assert said == {
        "title": ("On birds", 0.9),
        "caption": ("Table 1", 0.9),
        "table": (None, 0.6),  # as sure as what is written in it
        "list_item": ("1. Swallows", 0.9),
        "text": ("text read", 0.6),
    }
    [table] = [x for x in boxes.values() if x.kind == "table"]
    assert [cell["text"] for cell in table.data["cells"]] == ["Bird", "Seen"]
    assert (table.data["column_lines"], table.data["w"]) == ([90.5], 200)
    links = [
        (x.class_id, boxes[_id(x, "source")].class_id, boxes[_id(x, "target")].class_id)
        for x in rows
        if x.kind == "relation"
    ]
    assert sorted(links) == [
        ("describes", "caption", "table"),
        ("read_next", "caption", "table"),
        ("read_next", "list_item", "text"),
        ("read_next", "table", "list_item"),
        ("read_next", "title", "caption"),
    ]


def _id(link: Annotation, end: str) -> uuid.UUID:
    return uuid.UUID(link.data[end])


async def test_in_the_editor_blocks_come_first_and_their_text_when_asked(world: World, project):
    """Given an open task, layout answers without reading, and read returns what is in the boxes."""
    owner, made, _ = project
    asked: list[dict[str, Any]] = []
    async with _server(asked) as url:
        body = {"model_connection_id": await _connect(world, owner, url)}
        task = (await owner.post(f"/projects/{made.id}/next", {}))["task"]["id"]
        found = await owner.post(
            f"/tasks/{task}/predict", body | {"task": "layout", "prompt": {"page": 1}}
        )
        assert [a["task"] for a in asked] == ["layout"]
        [table] = [x for x in found["annotations"] if x["class_id"] == "table"]
        place = {side: table["data"][side] for side in ("page", "x", "y", "w", "h")}
        assert (table["kind"], len(table["data"]["cells"])) == ("table", 1)  # until it is read
        box = {"id": table["id"], "class_id": "table", "kind": "table"} | place
        other = {"id": str(uuid.uuid4()), "class_id": "text"} | place
        read = await owner.post(
            f"/tasks/{task}/predict", body | {"task": "read", "boxes": [box, other]}
        )
    [label, text] = read["annotations"]
    assert (label["id"], _texts(label)) == (table["id"], ["Bird", "Seen"])
    assert (text["id"], text["attributes"]) == (other["id"], {"text": "text read"})


async def test_a_class_with_boxes_gets_the_text_of_a_table():
    """Given a class for tables that takes boxes with a text, as before, its text is filled in."""
    fields = [{"id": "text", "name": "Text", "type": "text"}]
    box = {"id": "table", "name": "Table", "color": "#009E73", "kinds": ["bbox"]}
    schema = LabelSchema.model_validate({"classes": [box | {"attributes": fields}]})
    checker = SchemaChecker(schema)
    blocks = reading.classes_for(schema, HINTS, {})
    labels, _ = reading.as_labels(
        checker, blocks, PredictResponse.model_validate(PAGE), {"table": 0.4}
    )

    async def ask(some):
        found = [_read(block.model_dump()) for block in some]
        return PredictResponse.model_validate({"labels": found})

    await reading.read_texts(checker, blocks, labels, {"table": 0.4}, ask)
    [table] = labels
    assert (table.kind, table.attributes) == ("bbox", {"text": "table read"})


def test_a_project_about_something_else_still_gets_its_tables():
    """Given an invoice with line items, tables become those, and no other block is asked for."""
    invoice = yaml.safe_load((TEMPLATES / "invoice-fields.yaml").read_text())["label_schema"]
    schema = LabelSchema.model_validate(invoice)
    assert reading.wanted(schema, HINTS, {}) == {"table": "line_items"}
    layout = reading.wanted(LabelSchema.model_validate(LAYOUT), HINTS, {})
    assert (layout["table"], layout["text"]) == ("table", "text")


async def test_words_of_a_scan_are_found_once_and_kept(world: World, project):
    """Given a page without text, its words are found when asked for, kept, and not asked again."""
    owner, made, item = project
    asked: list[dict[str, Any]] = []
    async with _server(asked) as url:
        await _connect(world, owner, url)
        task = (await owner.post(f"/projects/{made.id}/next", {}))["task"]["id"]
        words = [await owner.post(f"/tasks/{task}/pages/1/words") for _ in range(2)]
    assert words == [[[10, 20, 30, 12, "swallow", False, 0]]] * 2
    assert [(a["task"], a["prompt"]["words"]) for a in asked] == [("ocr", True)]
    async with session() as db:
        now = await db.get_one(Item, item.id)
        assert await page_words.of(now) == {"1": words[0]}
    await owner.post(f"/tasks/{task}/pages/2/words", expect=404)


async def test_a_scan_gets_its_words_when_it_is_added(world: World):
    """Given a connected model server, a new scan has words, and is found by them."""
    owner = await world.person()
    dataset = await world.dataset()
    asked: list[dict[str, Any]] = []
    async with _server(asked) as url:
        await _connect(world, owner, url)
        items = await world.add_files(dataset, {"scan.pdf": pdf([], []), "a.pdf": pdf(["On"])})
        await world.run_jobs()
    async with session() as db:
        scan = await db.scalar(select(Item).where(Item.id == items["scan.pdf"].id))
        assert scan and list(await page_words.of(scan)) == ["0", "1"]
        text = await db.scalar(select(Item.file_text).where(Item.id == scan.id))
    assert text == "swallow swallow"
    assert [a["prompt"]["page"] for a in asked] == [0, 1]
