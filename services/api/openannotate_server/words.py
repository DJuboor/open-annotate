"""Words for models: trying them on a few items of a project, and keeping those that work.

The items are pictures, or texts and chats, where a model finds names.

A class can have several wordings that models look for, see labels.ObjectClass.words, and for each
model a limit, how sure it has to be, see schemas.Workflow.limits. People try them on some items
and see what each wording finds. A model is asked once about an item, with a low limit, so that
the page can show at once what another limit would change.

In pictures boxes are enough, also for classes with outlines: they come sooner, and say what was
found.
"""

import uuid
from collections import defaultdict
from collections.abc import Collection, Mapping, Sequence
from dataclasses import dataclass, field
from itertools import zip_longest
from typing import Any

import httpx
from pydantic import ValidationError
from sqlalchemy import ColumnElement, exists, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import assist, schema_moves, suggestions, work
from openannotate_server.access import Caller
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.finding import finder
from openannotate_server.geometry import bounds_of
from openannotate_server.labels import (
    ABSENT,
    NOT_EXHAUSTIVE,
    Kind,
    LabelSchema,
    Modality,
    Span,
    class_lists,
    is_crowd,
    problems_in,
)
from openannotate_server.media.files import Unreachable, Unreadable
from openannotate_server.models import (
    Annotation,
    Item,
    ItemState,
    ModelConnection,
    Ontology,
    OntologyVersion,
    Project,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.protocol import (
    ClassHint,
    PredictedLabel,
    PredictRequest,
    PredictResponse,
)
from openannotate_server.tasklist import TaskFilter, shuffled

ITEMS = 50
# How sure a model has to be here at least. Below that, nearly everything is wrong.
LOWEST = 0.1
_AREAS = (Kind.BBOX, Kind.POLYGON, Kind.MASK)

Box = tuple[float, float, float, float]  # x, y, width, height
Place = Box | Span


def can_be_asked(model: ModelConnection, modality: Modality) -> bool:
    """Return whether a model finds things in such items by whatever words somebody types."""
    if model.id == finder.ID:
        return modality == Modality.IMAGE
    return (
        modality in (Modality.IMAGE, Modality.TEXT, Modality.CHAT)
        and model.kind == "http"
        and any(
            c.task == "detect" and modality in c.modalities and not c.classes
            for c in assist.capabilities_of(model)
        )
    )


def can_be_tried(project: Project, schema: LabelSchema) -> bool:
    """Return whether there is something to look for. Many texts and chats only have questions."""
    if project.modality == Modality.IMAGE:
        return True
    has_names = any(Kind.SPAN in c.kinds for c in schema.classes)
    return not project.workflow.get("talk") and (has_names or not schema.questions)


def reads_sentences(model: ModelConnection, modality: Modality) -> str | None:
    """Return the name of what reads sentences about such items in a model server, if any does."""
    able = (c for c in assist.capabilities_of(model) if modality in c.modalities)
    return next((c.sentences for c in able if c.sentences), None)


def _place_of(label: Annotation | PredictedLabel) -> Place | None:
    """Return the box around a thing, or where a name stands. None for all other labels."""
    if label.kind == Kind.SPAN:
        return Span.model_validate(label.data)
    if label.kind not in _AREAS:
        return None
    x0, y0, x1, y1 = bounds_of(label.kind, label.data)
    return x0, y0, x1 - x0, y1 - y0


def marked_with(modality: str) -> Kind:
    """Return what things are marked with while somebody tries words."""
    return Kind.BBOX if modality == Modality.IMAGE else Kind.SPAN


@dataclass(frozen=True)
class Seen:
    """Something that a model found: for which of the words, where, and how sure it is."""

    n: int
    place: Place
    confidence: float | None  # some models do not say
    model: str | None


@dataclass
class Shown:
    """An item to try words on, and what people marked in it."""

    task_id: uuid.UUID
    item: Item
    is_finished: bool
    marked: list[tuple[str, Place, bool]] = field(default_factory=list)  # class, where, is a crowd
    # Classes of which there can be more in the item than people marked.
    unsure: set[str] = field(default_factory=set)


async def items_to_try(db: AsyncSession, project: Project) -> list[Shown]:
    """Return the items to try words on: those that people finished, and then any others.

    They are chosen by chance, and always the same.
    """
    finished = suggestions.finished_tasks(project.id, TaskFilter())
    found = [Shown(t.id, item, True) for t, item in await _some(db, finished, ITEMS)]
    left = ITEMS - len(found)
    others = [
        Task.project_id == project.id,
        Task.state != TaskState.SKIPPED,
        Task.id.not_in([one.task_id for one in found]),
        exists().where(Item.id == Task.item_id, Item.state == ItemState.READY),
    ]
    found += [Shown(t.id, item, False) for t, item in await _some(db, others, left)]
    await _add_marks(db, project, [one for one in found if one.is_finished])
    return found


async def _some(
    db: AsyncSession, where: Sequence[ColumnElement[bool]], limit: int
) -> Sequence[Any]:
    chosen = select(Task.id).where(*where).order_by(shuffled()).limit(limit).scalar_subquery()
    query = select(Task, Item).join(Item, Item.id == Task.item_id).where(Task.id.in_(chosen))
    return (await db.execute(query.order_by(shuffled()))).all()


async def _add_marks(db: AsyncSession, project: Project, finished: Sequence[Shown]) -> None:
    """Read what people marked in finished items."""
    schema = (await work.checker_for(db, project)).schema
    lists = class_lists(schema)
    finals = select(Task.final_assignment_id).where(Task.id.in_([s.task_id for s in finished]))
    labels: dict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for label in await db.scalars(
        select(Annotation).where(Annotation.assignment_id.in_(finals.scalar_subquery()))
    ):
        labels[label.task_id].append(label)
    for shown in finished:
        said = labels[shown.task_id]
        for label in said:
            if (place := _place_of(label)) is not None:
                shown.marked.append((label.class_id, place, is_crowd(label.attributes)))
        chosen = {
            question: {
                options[o]
                for label in said
                if label.class_id == question
                for o in label.data["value"]
                if o in options
            }
            for question, options in lists.items()
        }
        shown.unsure = chosen.get(NOT_EXHAUSTIVE, set())
        if ABSENT in lists:  # then nobody looked for the other classes
            looked_for = chosen[ABSENT] | {class_id for class_id, _, _ in shown.marked}
            shown.unsure |= {c.id for c in schema.markable} - looked_for


async def find(
    http: httpx.AsyncClient,
    model: ModelConnection,
    item: Item,
    connection: StorageConnection | None,
    words: Sequence[str],
    descriptions: Sequence[str | None] = (),
) -> list[Seen]:
    """Return what a model finds in an item.

    Args:
        http: The client to ask with.
        model: The model.
        item: Where to look.
        connection: Where the files of the item are, when they are elsewhere.
        words: What to look for.
        descriptions: What the label schema says about the class of each word, as a run tells it.

    Raises:
        ModelError: If it gave no usable answer.
    """
    labels: list[PredictedLabel] = []
    if model.id == finder.ID:
        names = {str(n): name for n, name in enumerate(words) if finder.knows(name)}
        if not names:
            return []
        try:
            labels = await finder.in_picture(item, connection, names, LOWEST, soon=True)
        except (Unreadable, Unreachable) as exc:
            raise assist.ModelError(str(exc)) from exc
    else:
        request = PredictRequest(
            task="detect",
            item=await assist.item_ref(item, connection, model.url),
            classes=[
                ClassHint(
                    id=str(n), name=name, description=about, kinds=[marked_with(item.modality)]
                )
                for n, (name, about) in enumerate(zip_longest(words, descriptions[: len(words)]))
            ],
            min_confidence=LOWEST,
        )
        answer = await assist.call(http, model, "/predict", request.model_dump(mode="json"))
        try:
            labels = PredictResponse.model_validate(answer).labels
        except ValidationError as exc:
            raise assist.ModelError("The answer does not follow the protocol") from exc
    able = [c for c in assist.capabilities_of(model) if item.modality in c.modalities]
    usual = next((c.model for c in able if c.task == "detect" and not c.classes), None)
    found = []
    for label in labels:
        known = label.class_id.isdecimal() and int(label.class_id) < len(words)
        if known and (place := _place_of(label)) is not None:
            by = label.model or usual
            found.append(Seen(int(label.class_id), place, label.confidence, by))
    return found


# --- Keeping them --------------------------------------------------------------------------


@dataclass(frozen=True)
class ClassWords:
    """What models should look for to find a class. With a name, the class can be a new one."""

    class_id: str
    words: Sequence[str]
    name: str | None = None


def _with_words(schema: dict[str, Any], wanted: Mapping[str, ClassWords]) -> dict[str, Any]:
    """Return a label schema, or a draft of one, with these words. Classes it lacks stay out."""
    return schema | {
        "classes": [
            c | {"words": list(wanted[c["id"]].words)} if c.get("id") in wanted else c
            for c in schema.get("classes") or []
        ]
    }


async def keep(
    db: AsyncSession, project: Project, caller: Caller, chosen: Collection[ClassWords]
) -> None:
    """Keep words in the label schema of a project, and add the classes that it does not have yet.

    The project moves to the version that this makes. Others with the same label schema stay where
    they are. The caller commits.

    Raises:
        Problem: When a newer version is there, or the classes do not go together.
    """
    await db.refresh(project, with_for_update=True)
    now = await db.get_one(OntologyVersion, project.ontology_version_id)
    ontology = await db.scalar(
        select(Ontology)
        .where(Ontology.id == now.ontology_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    assert ontology is not None
    before = LabelSchema.model_validate(now.label_schema).model_dump(mode="json")
    wanted = {c.class_id: c for c in chosen}
    known = {c["id"] for c in before["classes"]}
    kind = marked_with(project.modality)
    added = [
        {"id": c.class_id, "name": c.name, "kinds": [kind], "words": list(c.words)}
        for c in chosen
        if c.class_id not in known
    ]
    after = _with_words(before, wanted)
    if after == before and not added:
        return
    if now.version != ontology.latest_version:
        raise Problem(
            409,
            "newer_version",
            f"This project labels with version {now.version} of “{ontology.name}”, and version "
            f"{ontology.latest_version} is there. Move the project to it in its settings first, so "
            "that the words are kept in the newest version",
        )
    after["classes"] += added
    if problems := problems_in(after):
        raise Problem(422, "invalid", problems[0][1])
    schema = LabelSchema.model_validate(after)
    ontology.latest_version += 1
    if ontology.draft is not None:  # somebody works on it, and should not take the words away
        names = {c.id: c for c in schema.classes}
        new = [names[c["id"]].model_dump(mode="json") for c in added]
        taken = {c.get("id") for c in ontology.draft.get("classes") or []}
        ontology.draft = _with_words(ontology.draft, wanted)
        ontology.draft["classes"] += [c for c in new if c["id"] not in taken]
    version = OntologyVersion(
        ontology_id=ontology.id,
        version=ontology.latest_version,
        label_schema=schema.model_dump(mode="json"),
        note="Words for models",
        created_by=caller.user.id,
    )
    db.add(version)
    await db.flush()
    record(
        db,
        project.org_id,
        caller,
        "ontology.published",
        ontology,
        name=ontology.name,
        version=version.version,
    )
    if added:
        step = schema_moves.Step(now, version, [project.id])
        await schema_moves.move(db, project, step, caller, {}, confirm=True)
    else:  # nothing that people see or do is different, so this is no news for them
        project.ontology_version_id = version.id
