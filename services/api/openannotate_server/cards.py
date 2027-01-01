"""Items as cards: what an item is, and what people said about it. Maps and doubts show them."""

import json
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Iterator, Mapping, Sequence
from types import SimpleNamespace
from typing import Any

from pydantic import Field
from sqlalchemy import Row, case, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.differences import in_words
from openannotate_server.items import Sound, preview_of, reply_of, sounds_of, thumb_url
from openannotate_server.labels import Kind, LabelSchema, Modality, Question, class_lists
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Item,
    Project,
    Stage,
    Task,
    TaskState,
    User,
)
from openannotate_server.schemas import Out, UserRef
from openannotate_server.tasklist import is_disputed
from openannotate_server.work import checker_for, dispute_limit, workflow_of


class Said(Out):
    """One thing that people said about an item, and who did."""

    question_id: str | None = Field(description="null for things that people marked")
    target: str | None = Field(description="The message or response a question is about")
    value: Any = Field(description="The answer, or the class of what they marked")
    text: str = Field(description="In words, such as “River” or “3 × Car”")
    color: str | None
    count: int = Field(description="People who said it; 0 when only a reviewer or a model did")
    people: list[UserRef] = Field(description="Empty when a reviewer is not to know them")
    is_final: bool


class MapTask(Out):
    """The task of an item, and what people said."""

    id: uuid.UUID
    state: TaskState
    agreement: float | None
    disputed: bool = Field(description="People differ, and no reviewer has settled it")
    said: list[Said] = Field(description="The most frequent first")
    annotation_count: int
    needs_decision: bool = Field(
        False, description="It is in a group of /doubts. Only set where many items are listed"
    )


class MapItem(Out):
    """An item, with enough about it to show it on a card."""

    n: int | None = Field(description="Its point on the map, if it is on one")
    id: uuid.UUID
    key: str
    modality: Modality
    thumb_url: str | None
    preview: str | None = Field(description="The first words of text and chats")
    reply: str | None = Field(None, description="How the answer in a chat begins")
    sound_url: str | None = Field(None, description="Link to a recording, to play it in a list")
    speech: str | None = Field(
        None, description="How what is said in a recording begins, as a small model understood it"
    )
    width: int | None
    height: int | None
    duration_ms: int | None
    task: MapTask | None = Field(description="Only in a project")


async def said_about(
    db: AsyncSession, project: Project, tasks: Iterable[Task], *, blind: bool
) -> dict[uuid.UUID, list[Said]]:
    """Return what people said about tasks, the most frequent first, and what became final."""
    schema = (await checker_for(db, project)).schema
    finals = {t.id: t.final_assignment_id for t in tasks}
    attempts = (
        await db.execute(
            select(Assignment.id, Assignment.task_id, User)
            .outerjoin(User, User.id == Assignment.user_id)
            .where(
                Assignment.task_id.in_(finals),
                Assignment.stage == Stage.ANNOTATE,
                Assignment.state == AssignmentState.SUBMITTED,
            )
            .order_by(Assignment.id)
        )
    ).all()
    labels = await _without_shapes(db, [*(a.id for a in attempts), *filter(None, finals.values())])
    found: dict[uuid.UUID, dict[str, Said]] = {i: {} for i in finals}
    for attempt_id, task_id, user in attempts:
        for key, said in statements(labels.get(attempt_id, []), schema):
            one = found[task_id].setdefault(key, said)
            one.count += 1
            if user and not blind:
                one.people.append(UserRef.model_validate(user))
    for task_id, final_id in finals.items():
        for key, said in statements(labels.get(final_id, []) if final_id else [], schema):
            found[task_id].setdefault(key, said).is_final = True
    return {
        i: sorted(said.values(), key=lambda s: (-s.count, not s.is_final))
        for i, said in found.items()
    }


async def _without_shapes(
    db: AsyncSession, assignment_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, list[Row[Any]]]:
    """Return the labels of assignments. Outlines and masks are large and not needed here."""
    answer = case((Annotation.kind == Kind.ANSWER, Annotation.data)).label("data")
    found: dict[uuid.UUID, list[Row[Any]]] = defaultdict(list)
    for row in await db.execute(
        select(Annotation.assignment_id, Annotation.class_id, Annotation.kind, answer).where(
            Annotation.assignment_id.in_(assignment_ids)
        )
    ):
        found[row.assignment_id].append(row)
    return found


def statements(labels: Sequence[Any], schema: LabelSchema) -> Iterator[tuple[str, Said]]:
    """Put a set of labels into words, each with a key that is the same for the same statement."""
    labels = [SimpleNamespace(**a) if isinstance(a, dict) else a for a in labels]
    none: dict[str, Any] = {"count": 0, "people": [], "is_final": False}
    # The name of a class that is not there would read as if it were.
    about_classes = class_lists(schema)
    for q in schema.questions:
        if q.id in about_classes or q.scope == "criterion":  # one of many, each in its own words
            continue
        for a in labels:
            if a.kind != Kind.ANSWER or a.class_id != q.id:
                continue
            value, target = a.data["value"], a.data.get("target")
            if target and target.startswith("turns/"):
                continue  # says nothing without the conversation around it
            color = next((o.color for o in q.options if o.id == value), None)
            yield (
                json.dumps([q.id, target, comparable(q, value)]),
                Said(
                    question_id=q.id,
                    target=target,
                    value=value,
                    text=in_words(q, value) or "None of them",
                    color=color,
                    **none,
                ),
            )
    marked = Counter(a.class_id for a in labels if a.kind != Kind.ANSWER)
    for c in schema.classes:
        if n := marked[c.id]:
            said = Said(
                question_id=None,
                target=None,
                value=c.id,
                # Without a plural it reads right for every name, in every language.
                text=c.name if n == 1 else f"{n:,} × {c.name}",
                color=c.color,
                **none,
            )
            yield json.dumps([c.id, n]), said


def comparable(question: Question, value: Any) -> Any:
    """Return an answer in a form that is equal for answers that mean the same."""
    if question.type == "multiselect" and isinstance(value, list):
        return sorted(value)
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return value


async def card_of(
    item: Item,
    n: int | None = None,
    task: MapTask | None = None,
    sound: Sound | None = None,
) -> MapItem:
    """Return an item as a card, with its point on a map and its task where there is one."""
    return MapItem(
        n=n,
        id=item.id,
        key=item.key,
        modality=Modality(item.modality),
        thumb_url=await thumb_url(item),
        preview=preview_of(item.content),
        reply=reply_of(item.content),
        sound_url=sound.url if sound else None,
        speech=sound.speech if sound else None,
        width=item.width,
        height=item.height,
        duration_ms=item.duration_ms,
        task=task,
    )


def _name_models(said: list[Said], questions: Mapping[str, Question], item: Item) -> None:
    """Say "GPT is better" in place of "First is better", where the two responses name a model."""
    models = [r.get("model") for r in (item.content or {}).get("responses") or []]
    if len(models) != 2 or not all(models):
        return
    for one in said:
        q = questions.get(one.question_id or "")
        if q and q.type == "preference":
            one.text = q.comparisons(*models).get(round(one.value), one.text)


async def map_items(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    points: Mapping[uuid.UUID, int],
    *,
    blind: bool,
    knows_models: bool = False,
) -> dict[uuid.UUID, MapItem]:
    """Return the items of tasks as cards, by the id of the task.

    Args:
        db: The session of the request.
        project: The project of the tasks.
        tasks: The tasks.
        points: Where items are on a map, by their id.
        blind: Leave out who said something, see Grant.hides_names.
        knows_models: Say which model gave the better response, see Grant.knows_models.
    """
    ids = [t.id for t in tasks]
    differ = is_disputed(dispute_limit(workflow_of(project)))
    disputed = set(await db.scalars(select(Task.id).where(Task.id.in_(ids), differ)))
    said = await said_about(db, project, tasks, blind=blind)
    wanted = select(Item).where(Item.id.in_([t.item_id for t in tasks]))
    items = {i.id: i for i in await db.scalars(wanted)}
    sounds = await sounds_of(db, items.values())
    questions = {q.id: q for q in (await checker_for(db, project)).schema.questions}
    found = {}
    for t in tasks:
        if item := items.get(t.item_id):
            if knows_models:
                _name_models(said[t.id], questions, item)
            about = MapTask(
                id=t.id,
                state=TaskState(t.state),
                agreement=t.agreement,
                disputed=t.id in disputed,
                said=said[t.id],
                annotation_count=t.annotation_count,
            )
            found[t.id] = await card_of(item, points.get(t.item_id), about, sounds.get(item.id))
    return found
