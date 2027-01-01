"""Pages that a model reads: the blocks it finds become labels of a project, with their text.

A model that finds blocks has classes of its own, such as paragraph_title, and a project calls the
same thing Heading. Which becomes which is guessed from the names, shown to people who manage the
project, and kept in its workflow once somebody decided it. The relations between the blocks become
those of the project that mean the same: one for the order, one for what belongs to one paragraph,
and one from captions to what they describe.

Reading has two steps, see protocol.py. Text that a PDF has comes with the blocks. What is left is
read a page at a time: scans, tables, and formulas as LaTeX. Where the class for tables takes labels
of the kind table, they become such labels with rows, columns and cells. Otherwise they are boxes
with HTML in their text field.
"""

import re
import uuid
from collections.abc import Awaitable, Callable, Mapping, Sequence
from itertools import groupby, pairwise
from typing import Literal

from openannotate_server.checks import SchemaChecker
from openannotate_server.labels import Kind, LabelSchema, ObjectClass, RelationType
from openannotate_server.protocol import (
    ClassHint,
    PredictedLabel,
    PredictedRelation,
    PredictResponse,
    TextBlock,
)

# The model finds lists as text. What begins like an item of one becomes one, where a project has
# a class for that.
LIST_ITEM = ClassHint(
    id="list_item", name="List item", description="Text that begins with a bullet or a number"
)
ITEM = re.compile(r"\s*([•◦▪‣●○■*\u2013-]|\(?\d{1,2}[.)]|\(?(?:[a-zA-Z]|[ivx]{1,4})\))\s+(?=\S)")
# What a block is in the document that comes out. aside is what repeats on every page.
Role = Literal[
    "title",
    "heading",
    "text",
    "list",
    "table",
    "formula",
    "code",
    "picture",
    "caption",
    "footnote",
    "aside",
]
# The role of a class is that of the first of these that becomes it. Everything else is text.
_ROLES: dict[str, Role] = {
    "text": "text",
    "doc_title": "title",
    "paragraph_title": "heading",
    "list_item": "list",
    "table": "table",
    "display_formula": "formula",
    "algorithm": "code",
    "image": "picture",
    "chart": "picture",
    "seal": "picture",
    "figure_title": "caption",
    "footnote": "footnote",
    "vision_footnote": "footnote",
    "number": "aside",
    "header": "aside",
    "footer": "aside",
    "header_image": "aside",
    "footer_image": "aside",
    "aside_text": "aside",
}
# What people call the blocks that a model finds, the likeliest first.
_CALLED: dict[str, tuple[str, ...]] = {
    "doc_title": ("title", "document title", "headline"),
    "paragraph_title": (
        "section heading",
        "section header",
        "heading",
        "section title",
        "subtitle",
    ),
    "text": ("paragraph", "text", "body text", "body"),
    "list_item": ("list item", "list"),
    "abstract": ("abstract", "paragraph", "text", "body text", "body"),
    "content": ("table of contents", "contents", "index"),
    "reference": ("references", "bibliography", "list", "paragraph", "text"),
    "reference_content": ("reference", "citation", "list item", "paragraph", "text"),
    "footnote": ("footnote", "note"),
    "vision_footnote": ("table note", "footnote", "note", "caption"),
    "figure_title": ("caption", "figure caption", "table caption"),
    "aside_text": ("side text", "margin note", "marginalia", "aside"),
    "vertical_text": ("vertical text", "paragraph", "text"),
    "table": ("table",),
    "display_formula": ("formula", "equation"),
    "formula_number": ("formula number", "equation number"),
    "algorithm": ("code", "algorithm", "listing"),
    "image": ("picture", "figure", "image", "photo", "illustration"),
    "chart": ("chart", "graph", "picture", "figure", "image"),
    "seal": ("seal", "stamp"),
    "header": ("page header", "running header", "header"),
    "header_image": ("page header", "running header", "header", "logo"),
    "footer": ("page footer", "footer"),
    "footer_image": ("page footer", "footer"),
    "number": ("page number", "page footer", "footer"),
}
_KNOWN = [ClassHint(id=id_, name=id_) for id_ in _CALLED]
_PICTURES = ("image", "chart", "seal")  # nothing to read in them
_BETWEEN = ("table", "picture", "caption", "footnote", "aside")  # a paragraph goes on around them
_ENDS = re.compile(r"[.!?:;]\W*$")  # a sentence
_HOLDS = {"table": "table", "display_formula": "formula"}
_TABLE = "table"  # what the model calls them
_GRID = ("row_lines", "column_lines", "cells")
_MOST_AT_ONCE = 500  # blocks of a page, see protocol.Prompt

Blocks = Mapping[str, str | None]  # the class of a project for each class of the model
# Sends the blocks to read, and returns what the model wrote.
Reader = Callable[[list[TextBlock]], Awaitable[PredictResponse]]


# --- Which class becomes which ------------------------------------------------------------


def classes_for(schema: LabelSchema, known: Sequence[ClassHint], kept: Blocks) -> Blocks:
    """Return what each block that a model knows becomes in a project, or None for nothing.

    Args:
        schema: The label schema of the project.
        known: What the model finds.
        kept: What people decided before. Classes that are gone since then are guessed again.
    """
    found: dict[str, str | None] = {}
    for hint in [*known, LIST_ITEM]:
        usable = [
            c
            for c in schema.classes
            if Kind.BBOX in c.kinds or (hint.id == _TABLE and Kind.TABLE in c.kinds)
        ]
        decided = kept.get(hint.id)
        is_decided = hint.id in kept and decided in {None, *(c.id for c in usable)}
        found[hint.id] = decided if is_decided else _likely(hint, usable)
    return found


def roles_of(schema: LabelSchema, kept: Blocks) -> dict[str, Role]:
    """Return what each class for areas of a page is in the document that comes out.

    A class that is called like no block is a table when it takes those, text when it has a field
    for that, or else a picture.
    """
    blocks = classes_for(schema, _KNOWN, kept)
    return {
        c.id: next(
            (role for id_, role in _ROLES.items() if blocks[id_] == c.id),
            "table" if Kind.TABLE in c.kinds else "text" if text_field(c) else "picture",
        )
        for c in schema.classes
        if {Kind.BBOX, Kind.POLYGON, Kind.TABLE} & set(c.kinds)
    }


def roles_shown(schema: LabelSchema, kept: Blocks) -> dict[str, Role]:
    """Return the same, or nothing for a project that does not label the blocks of pages."""
    if not is_about_pages(classes_for(schema, _KNOWN, kept), kept):
        return {}
    return roles_of(schema, kept)


def is_about_pages(blocks: Blocks, kept: Blocks) -> bool:
    """Return whether a project labels the blocks of pages.

    One that marks the fields of a receipt may have a class Title by chance, and nobody wants every
    page of it taken apart. So more than one class has to fit, or somebody has said so.
    """
    return len(set(blocks.values()) - {None}) > (0 if kept else 1)


def _likely(hint: ClassHint, classes: Sequence[ObjectClass]) -> str | None:
    """Guess the class by what people call it."""
    names = [(c.id, [_plain(n) for n in (c.name, c.id, *c.words)]) for c in classes]
    called = *_CALLED.get(hint.id, ()), _plain(hint.name)
    for name in called:
        if found := next((id_ for id_, own in names if name in own), None):
            return found
    for name in called:  # "Picture or chart"
        if found := next((id_ for id_, own in names if f" {name} " in f" {own[0]} "), None):
            return found
    # "Line items": whatever it is called, nothing else here is a table.
    tables = [c.id for c in classes if hint.id == _TABLE and Kind.TABLE in c.kinds]
    return tables[0] if len(tables) == 1 else None


def _plain(name: str) -> str:
    return " ".join(re.findall(r"\w+", name.casefold().replace("_", " ")))


def wanted(schema: LabelSchema, known: Sequence[ClassHint], kept: Blocks) -> Blocks:
    """Return what a project wants to have found on its pages: every block, its tables or nothing.

    One about invoices is not about the blocks of pages, and still has a class for tables.
    """
    blocks = classes_for(schema, known, kept)
    if is_about_pages(blocks, kept):
        return blocks
    takes = {c.id for c in schema.classes if Kind.TABLE in c.kinds}
    return {id_: to for id_, to in blocks.items() if id_ == _TABLE and to in takes}


# --- From an answer to labels -------------------------------------------------------------


def text_field(owner: ObjectClass) -> str | None:
    """Return the attribute for what is written in a box: "text", or the first for text.

    wordsField in the web app finds the same one.
    """
    texts = [a.id for a in owner.attributes if a.type == "text"]
    return "text" if "text" in texts else next(iter(texts), None)


def as_labels(
    checker: SchemaChecker, blocks: Blocks, found: PredictResponse, least: Mapping[str, float]
) -> tuple[list[PredictedLabel], list[PredictedRelation]]:
    """Return the blocks that a project wants as its labels, with new ids, and their relations.

    Args:
        checker: Of the label schema.
        blocks: See classes_for.
        found: What the model answered.
        least: How sure the model has to be of a class. Blocks below that are left out, and the
            order goes on from the block before to the one after.
    """
    labels, ids = [], {}
    for label in found.labels:
        text = label.attributes.get("text")
        class_id = blocks.get(label.class_id)
        if label.class_id == "text" and text and ITEM.match(text):
            class_id = blocks.get(LIST_ITEM.id) or class_id
        if class_id is None or (label.confidence or 0) < least[class_id]:
            continue
        owner = checker.classes[class_id]
        field = text_field(owner)
        # Until a model has read it, a table is one cell.
        is_table = label.class_id == _TABLE and Kind.TABLE in owner.kinds
        whole = {"cells": [{"row": 0, "column": 0}]} if is_table else {}
        new = str(uuid.uuid4())
        if label.id:
            ids[label.id] = new
        labels.append(
            label.model_copy(
                update={
                    "id": new,
                    "class_id": class_id,
                    "kind": Kind.TABLE if is_table else label.kind,
                    "data": label.data | whole,
                    "attributes": {field: text} if field and text else {},
                }
            )
        )
    following = {r.source: r.target for r in found.relations if r.means == "order"}
    relations = [r for r in found.relations if r.means != "order"]
    for source in following:
        target = following[source]
        while target not in ids and target in following:
            target = following[target]
        relations.append(PredictedRelation(means="order", source=source, target=target))
    return labels, [
        r.model_copy(update={"source": ids[r.source], "target": ids[r.target]})
        for r in relations
        if r.source in ids and r.target in ids
    ]


def as_relations(
    checker: SchemaChecker, labels: Sequence[PredictedLabel], relations: Sequence[PredictedRelation]
) -> list[PredictedLabel]:
    """Return relations between blocks as those of the project that mean the same."""
    classes = {label.id: label.class_id for label in labels}
    found = []
    for relation in relations:
        ends = classes[relation.source], classes[relation.target]
        kind = next(
            (r for r in checker.schema.relations if _means(r, relation) and _joins(r, *ends)), None
        )
        if kind:
            data = {"source": relation.source, "target": relation.target}
            found.append(
                PredictedLabel(
                    id=str(uuid.uuid4()), class_id=kind.id, kind=Kind.RELATION, data=data
                )
            )
    return found


def over_pages(
    checker: SchemaChecker, blocks: Blocks, labels: Sequence[PredictedLabel]
) -> list[PredictedRelation]:
    """Link the parts of paragraphs that go on over a page, as far as the text tells.

    One does when the last paragraph of a page ends in the middle of a sentence and the first of
    the next begins with a small letter. goesOn in the web app is the same rule.
    """
    roles = roles_of(checker.schema, blocks)
    running = [x for x in labels if roles.get(x.class_id) not in _BETWEEN]
    pages = [list(page) for _, page in groupby(running, key=lambda x: x.data["page"])]
    found = []
    for (*_, last), (first, *_) in pairwise(pages):
        ends, begins = (
            x.attributes.get(text_field(checker.classes[x.class_id]) or "") or ""
            for x in (last, first)
        )
        is_text = roles.get(last.class_id) == roles.get(first.class_id) == "text"
        if is_text and ends and not _ENDS.search(ends) and begins.lstrip()[:1].islower():
            found.append(PredictedRelation(means="same", source=last.id, target=first.id))
    return found


def _means(own: RelationType, found: PredictedRelation) -> bool:
    if found.means != "describes":
        return own.means == found.means
    # Of the links without a meaning, one from captions says which classes it joins.
    return own.means == "link" and bool(own.source) and bool(own.target)


def _joins(relation: RelationType, source: str, target: str) -> bool:
    return (not relation.source or source in relation.source) and (
        not relation.target or target in relation.target
    )


async def read_texts(
    checker: SchemaChecker,
    blocks: Blocks,
    labels: Sequence[PredictedLabel],
    least: Mapping[str, float],
    ask: Reader,
) -> None:
    """Have a model read the blocks that have no text yet, and put it into their text field.

    Tables get their rows, columns and cells instead, in the box that they have.

    A block is then as sure as its text, when that is less sure than its box, but not less than
    people want to see.
    """
    pictures = {blocks.get(name) for name in _PICTURES}
    fields = {id_: text_field(c) for id_, c in checker.classes.items() if id_ not in pictures}

    def is_unread(label: PredictedLabel) -> bool:
        if label.kind == Kind.TABLE:
            return not any(cell.get("text") for cell in label.data.get("cells", ()))
        field = fields.get(label.class_id)
        return bool(field) and not label.attributes.get(field)

    unread = [x for x in labels if is_unread(x)]
    for _, page in groupby(unread, key=lambda x: x.data["page"]):
        here = list(page)
        for start in range(0, len(here), _MOST_AT_ONCE):
            some = {str(x.id): x for x in here[start : start + _MOST_AT_ONCE]}
            answer = await ask([_to_read(id_, x, blocks) for id_, x in some.items()])
            for said in answer.labels:
                block, text = some.get(said.id or ""), said.attributes.get("text")
                if block is None:
                    continue
                if block.kind == Kind.TABLE and said.data.get("cells"):
                    block.data |= {name: said.data.get(name, []) for name in _GRID}
                elif not text:
                    continue
                elif block.class_id == blocks.get("text") and ITEM.match(text):
                    block.class_id = blocks.get(LIST_ITEM.id) or block.class_id
                field = fields.get(block.class_id)
                if field and text:
                    block.attributes[field] = text
                sure = min(x for x in (block.confidence, said.confidence, 1) if x is not None)
                block.confidence = max(sure, least[block.class_id])


def _to_read(id_: str, label: PredictedLabel, blocks: Blocks) -> TextBlock:
    """Describe a block to read. What it holds follows from what becomes its class."""
    sources = {name for name, class_id in blocks.items() if class_id == label.class_id}
    holds = "text" if "text" in sources else next(iter(sources & _HOLDS.keys()), "text")
    place = {side: label.data[side] for side in ("x", "y", "w", "h", "page")}
    if label.kind == Kind.TABLE:
        return TextBlock(id=id_, **place, holds="table", kind="table")
    return TextBlock(id=id_, **place, holds=_HOLDS.get(holds, "text"))
