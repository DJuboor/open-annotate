"""Labeling an area of a map at once: finding its border, and giving its items the same labels.

An outline that somebody draws is roughly right: some items in it do not belong, some next to it
do. The page shows a few cards, asks whether each fits, and sends everything it knows to refine(),
which moves the border and says what to ask next. Nothing is kept here between two requests.

refine() draws a flat border through the space of the vectors that say what is similar (ridge
regression): what is in the area on one side, what is around it and a sample of all else on the
other. The outline is only a hint. An answer on a card weighs as much as many items, and labels
that exist count too. An item changes sides only when it is clearly on the other one, and only next
to the area, so an area never jumps to another part of the map.

Most cards are about items at the border, as those teach the most. They say nothing about how right
the area is, so every third card is drawn at random from inside, and only those count for that.
Since they were drawn, the border has moved because of the answers. So each of them counts only
when its item would be in the area had nobody answered it.

label() gives chosen tasks the same answers. Where nobody has labeled one, it treats them like the
answers of a model (see firstpass.py): as suggestions that are final, or that people confirm. Where
there are labels it is a review like any other, see work.settle_all. undo() takes both back.
"""

import base64
import uuid
import zlib
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass, replace
from datetime import datetime
from typing import Any

import numpy as np
from numpy.typing import NDArray
from sqlalchemy import (
    ColumnElement,
    and_,
    cast,
    delete,
    exists,
    false,
    func,
    insert,
    or_,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased, undefer

from openannotate_server import batches, work
from openannotate_server.batches import TasksChosen, open_project, resolve, unpack
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.firstpass import wilson
from openannotate_server.items import Points
from openannotate_server.labels import Kind
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    DatasetMap,
    Job,
    JobState,
    Project,
    Source,
    Stage,
    Submission,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.progress import count_again
from openannotate_server.queue import Cancelled, Running, enqueue, handler
from openannotate_server.reports import outdate
from openannotate_server.schemas import AnswerIn
from openannotate_server.suggestions import open_tasks
from openannotate_server.tasklist import TaskFilter

LABEL = "area.label"
UNDO = "area.undo"
# Choices of up to this many tasks are labeled in the request, larger ones in a job.
_LABEL_NOW = 1000
_TOGETHER = 500

CARDS = 12
_NEEDED = 5  # random cards, before they say anything about the area
# Items that the border is computed from, at most.
_INSIDE, _AROUND, _ELSEWHERE, _LABELED = 1000, 500, 700, 300
# Inside, around and elsewhere weigh 1 each, however many items there are.
_WEIGHT_OF_ANSWER, _WEIGHT_OF_LABEL = 0.05, 0.02
_SMOOTH = 0.0003
# How clearly an item has to be on the other side to change sides. 1 is the middle of a side. The
# more somebody has answered, the less the outline counts.
_CLEARLY = 0.4

Bools = NDArray[np.bool_]
Ints = NDArray[np.int64]
Floats = NDArray[np.float32]


async def map_of(db: AsyncSession, org_id: uuid.UUID, map_id: uuid.UUID) -> DatasetMap:
    """Return a map of an organization, with the closest points of every point.

    Raises:
        Problem: 404 when there is no such map any more.
    """
    found = await db.get(DatasetMap, map_id, options=[undefer(DatasetMap.near)])
    if found is None or found.org_id != org_id:
        raise Problem(404, "not_found", "This map was replaced by a newer one. Load the page again")
    return found


def near_of(made: DatasetMap) -> Ints:
    """Return the closest points of every point. The number after the last point is nobody."""
    near = np.frombuffer(made.near, "<u4")
    near = near.reshape(made.count, len(near) // max(made.count, 1))
    return np.minimum(near, made.count).astype(np.int64)


# --- Finding the border ------------------------------------------------------------------


@dataclass(frozen=True)
class Card:
    """An item to look at. Only the answers to random ones say how right the area is."""

    n: int
    at_random: bool


@dataclass(frozen=True)
class Estimate:
    """How right an area is, from random cards. low and high are the interval of 95 %."""

    checked: int
    right: int
    low: float
    high: float


@dataclass(frozen=True)
class Refined:
    """An area with a new border."""

    bits: str
    count: int
    added: int
    removed: int
    ask: list[Card]
    estimate: Estimate | None


@dataclass
class _Known:
    """What is known about the points of a map, in one project."""

    here: Bools  # has a task in the project
    is_open: Bools  # nobody has labeled it
    answer: Ints  # number of its final answer to the first question with choices, or -1


@dataclass
class _Sample:
    """The points that the border is computed from: 1 belongs to the area, -1 does not."""

    points: Ints
    sides: Floats
    weights: Floats


async def refine(
    db: AsyncSession,
    project: Project,
    points: Points,
    *,
    fits: Sequence[int],
    misses: Sequence[int],
    at_random: Sequence[int],
) -> Refined:
    """Move the border of an area to where the answers say it is, and choose the next cards.

    Args:
        db: The session of the request.
        project: Only items with a task in it can be in the area.
        points: The area so far.
        fits: Cards that belong to it.
        misses: Cards that do not.
        at_random: Those among the cards that were drawn at random.
    """
    made = await map_of(db, project.org_id, points.map_id)
    known = await _known(db, project, made)
    inside = _from_bits(points.bits, made.count) & known.here
    yes, no = _chosen(fits, known.here), _chosen(misses, known.here)
    if not (inside | yes).any():
        raise Problem(422, "no_items", "No item of this project is in this area. Draw it again")
    # The same request gives the same answer.
    rng = np.random.default_rng(zlib.crc32(points.bits + repr((fits, misses)).encode()))
    near = near_of(made)
    sample = _sample(inside, yes, no, near, known, rng)
    vectors = await _vectors(db, made, sample.points)
    weights, more, alone = _border(vectors, sample)
    reach = (inside | _touches(near, inside)) & known.here
    scores = await _scores(db, made, np.flatnonzero(reach), weights, more)

    doubt = _CLEARLY / (1 + (len(fits) + len(misses)) / CARDS)
    limit = np.where(inside, -doubt, doubt)
    area = ((scores > limit) & reach | yes) & ~no
    to_ask = known.here & ~yes & ~no
    if (area & known.is_open).any():  # the others keep their labels anyway
        to_ask &= known.is_open
    distance = np.where(reach & to_ask, np.abs(scores - limit), np.inf)
    counted = np.flatnonzero(np.isin(sample.points, at_random) & (alone > -doubt))
    checked, right = len(counted), int((sample.sides[counted] > 0).sum())
    estimate = None
    if checked >= _NEEDED:
        estimate = Estimate(checked, right, *wilson(right, checked))
    return Refined(
        bits=base64.b64encode(np.packbits(area, bitorder="little")).decode(),
        count=int(area.sum()),
        added=int((area & ~inside).sum()),
        removed=int((inside & ~area).sum()),
        ask=_cards(distance, rng.permutation(np.flatnonzero(area & to_ask))),
        estimate=estimate,
    )


def _from_bits(bits: bytes, count: int) -> Bools:
    found = np.unpackbits(np.frombuffer(bits, np.uint8), count=count, bitorder="little")
    return found.astype(bool)


def _chosen(points: Sequence[int], here: Bools) -> Bools:
    found = np.zeros_like(here)
    found[[n for n in points if n < len(here)]] = True
    return found & here


def _touches(near: Ints, inside: Bools) -> Bools:
    """Return which points have one of an area among their closest."""
    return np.append(inside, False)[near].any(1)


async def _known(db: AsyncSession, project: Project, made: DatasetMap) -> _Known:
    schema = (await work.checker_for(db, project)).schema
    asked = [q for q in schema.questions if q.scope == "item" and q.type in ("select", "boolean")]
    options = [o.id for o in asked[0].options] or ["true", "false"] if asked else []
    row = await db.execute(
        text("""
            SELECT
                string_agg(int4send(p.n), '') AS n,
                string_agg(int4send(coalesce(v.number, 0)::int), '') AS answer,
                string_agg(int4send((t.state = 'todo' AND t.open_slots = t.labels_wanted)::int), '')
                    AS is_open
            FROM tasks t
            JOIN map_points p ON p.map_id = :map_id AND p.item_id = t.item_id
            LEFT JOIN annotations a ON a.assignment_id = t.final_assignment_id
                AND a.class_id = :question AND a.kind = 'answer'
            LEFT JOIN unnest(CAST(:options AS text[])) WITH ORDINALITY v (value, number)
                ON v.value = a.data->>'value'
            WHERE t.project_id = :project_id AND t.gold IS NULL
        """),
        {
            "map_id": made.id,
            "project_id": project.id,
            "question": asked[0].id if asked else "",
            "options": options,
        },
    )
    n, answers, is_open = (np.frombuffer(part or b"", ">i4") for part in row.one())
    known = _Known(
        here=np.zeros(made.count, bool),
        is_open=np.zeros(made.count, bool),
        answer=np.full(made.count, -1),
    )
    known.here[n], known.is_open[n], known.answer[n] = True, is_open == 1, answers - 1
    return known


def _sample(
    inside: Bools, yes: Bools, no: Bools, near: Ints, known: _Known, rng: np.random.Generator
) -> _Sample:
    """Choose what to compute the border from, and how much each item counts."""
    free = known.here & ~yes & ~no
    around = _touches(near, inside) & ~inside
    alike, different = _labeled(inside, known, free)
    free &= ~alike & ~different

    def some(among: Bools, most: int) -> Ints:
        return rng.permutation(np.flatnonzero(among))[:most]

    def labeled(among: Bools) -> Ints:
        # Those close to the border say the most about it.
        close = some(among & (inside | around), _LABELED)
        return np.append(close, some(among & ~inside & ~around, _LABELED - len(close)))

    parts: list[tuple[Ints, int, float]] = []
    for among, most, side in (
        (inside & free, _INSIDE, 1),
        (around & free, _AROUND, -1),
        (~inside & ~around & free, _ELSEWHERE, -1),
    ):
        chosen = some(among, most)
        parts.append((chosen, side, 1 / max(len(chosen), 1)))
    parts += [
        (labeled(alike), 1, _WEIGHT_OF_LABEL),
        (labeled(different), -1, _WEIGHT_OF_LABEL),
        (np.flatnonzero(yes), 1, _WEIGHT_OF_ANSWER),
        (np.flatnonzero(no), -1, _WEIGHT_OF_ANSWER),
    ]
    sizes = [len(p) for p, _, _ in parts]
    return _Sample(
        points=np.concatenate([p for p, _, _ in parts]),
        sides=np.repeat([float(side) for _, side, _ in parts], sizes).astype(np.float32),
        weights=np.repeat([weight for _, _, weight in parts], sizes).astype(np.float32),
    )


def _labeled(inside: Bools, known: _Known, free: Bools) -> tuple[Bools, Bools]:
    """Return the labeled points that speak for belonging to an area, and those against.

    An area is about the answer that most of its labeled items have, if there is one.
    """
    labeled = known.answer >= 0
    answers = known.answer[inside & labeled]
    if len(answers) >= _NEEDED:
        counts = np.bincount(answers)
        if 2 * counts.max() > len(answers):
            alike = known.answer == counts.argmax()
            return alike & free, labeled & ~alike & free
    return np.zeros_like(inside), np.zeros_like(inside)


async def _vectors(db: AsyncSession, made: DatasetMap, points: Ints) -> Floats:
    """Return the vectors of some points, in their order. One without a vector has zeros."""
    row = await db.execute(
        text("""
            SELECT string_agg(int4send(p.n), '') AS n,
                string_agg(halfvec_send(e.embedding), '') AS vectors
            FROM map_points p JOIN item_embeddings e ON e.item_id = p.item_id
            WHERE p.map_id = :map_id AND p.n = ANY(:points) AND e.way = :way AND e.model = :model
                AND e.embedding IS NOT NULL
        """),
        {"map_id": made.id, "points": points.tolist(), "way": made.way, "model": made.model},
    )
    n, packed = row.one()
    if n is None:
        return np.zeros((len(points), 1), np.float32)
    order = np.argsort(points)
    at = order[np.searchsorted(points[order], np.frombuffer(n, ">i4"))]
    # Each begins with its size and two bytes that are not used.
    rows = np.frombuffer(packed, ">f2").reshape(len(at), -1)[:, 2:]
    found = np.zeros((len(points), rows.shape[1]), np.float32)
    found[at] = rows
    return found


def _border(vectors: Floats, sample: _Sample) -> tuple[Floats, float, Floats]:
    """Return the border between the two sides of a sample, by ridge regression.

    Returns:
        The weights of the numbers of a vector, what to add to their sum, and the score that each
        item of the sample would have if it had not been in the sample. A score above 0 is on the
        side of the area.
    """
    y, w = sample.sides, sample.weights / sample.weights.sum()
    if (y > 0).all() or (y < 0).all():  # there is nothing to compare it with
        return np.zeros(vectors.shape[1], np.float32), 0.0, np.zeros(len(y), np.float32)
    middle = w @ vectors
    x = vectors - middle
    weighted = x * w[:, None]
    products = weighted.T @ x
    products[np.diag_indices(len(products))] += _SMOOTH
    inverse = np.linalg.inv(products)
    weights = inverse @ (weighted.T @ y)
    more = float(w @ y - middle @ weights)
    own = w * (1 + ((x @ inverse) * x).sum(1))  # how much of a score comes from the item itself
    return weights, more, (vectors @ weights + more - own * y) / np.maximum(1 - own, 1e-6)


async def _scores(
    db: AsyncSession, made: DatasetMap, points: Ints, weights: Floats, more: float
) -> Floats:
    """Return on which side of a border some points are, and how clearly. All others have 0.

    Postgres does it, as the vectors of a large dataset are far too many to read for one request.
    """
    found = np.zeros(made.count, np.float32)
    size = float(np.abs(weights).max())
    if not size:
        return found
    scaled = ",".join(f"{v:.4g}" for v in weights / size)  # half precision has few digits
    row = await db.execute(
        text("""
            SELECT string_agg(int4send(p.n), '') AS n,
                string_agg(float4send((e.embedding <#> CAST(:weights AS halfvec))::real), '')
                    AS scores
            FROM map_points p JOIN item_embeddings e ON e.item_id = p.item_id
            WHERE p.map_id = :map_id AND p.n = ANY(:points) AND e.way = :way AND e.model = :model
                AND e.embedding IS NOT NULL
        """),
        {
            "map_id": made.id,
            "points": points.tolist(),
            "way": made.way,
            "model": made.model,
            "weights": f"[{scaled}]",
        },
    )
    n, scores = row.one()
    # The operator returns the sum of products with a minus, so that small means similar.
    found[np.frombuffer(n or b"", ">i4")] = more - size * np.frombuffer(scores or b"", ">f4")
    return found


def _cards(distance: Floats, at_random: Ints) -> list[Card]:
    """Return what to look at next: two close to the border, then a random one, and so on."""
    border = [int(n) for n in np.argsort(distance)[: 2 * CARDS] if np.isfinite(distance[n])]
    close, drawn = iter(border), iter(at_random.tolist())
    cards: dict[int, Card] = {}
    for turn in range(CARDS):
        is_random = turn % 3 == 2
        n = next((n for n in (drawn if is_random else close) if n not in cards), None)
        if n is not None:
            cards[n] = Card(n, is_random)
    return list(cards.values())


# --- Labeling it -------------------------------------------------------------------------


@dataclass(frozen=True)
class Effect:
    """What the same answers do to the tasks that somebody chose."""

    matched: int
    first: int  # get their first answer
    corrected: int  # people or a model have labeled them, and they get these answers now
    same: int  # finished with these answers already
    why: str | None  # why those that nobody has labeled get none, when that is the schema

    @property
    def changed(self) -> int:
        """Return how many tasks are not as before."""
        return self.first + self.corrected


def _untouched(project_id: uuid.UUID, tasks: TaskFilter) -> list[ColumnElement[bool]]:
    """Match open tasks that nobody has labeled, was given or is labeling."""
    return [*open_tasks(project_id, tasks), Task.open_slots == Task.labels_wanted]


def _to_correct(project: Project, answers: Sequence[AnswerIn]) -> list[ColumnElement[bool]]:
    """Match tasks with labels that a person can decide about now, unless they said the same."""
    labeled = (
        exists()
        .where(
            Assignment.task_id == Task.id,
            Assignment.stage == Stage.ANNOTATE,
            Assignment.state == AssignmentState.SUBMITTED,
        )
        .correlate(Task)
    )
    is_labeled = and_(Task.state == TaskState.TODO, labeled)
    held = exists().where(
        Assignment.task_id == Task.id,
        Assignment.user_id.is_not(None),
        Assignment.state.in_(work.OPEN),
    )
    return [
        Task.project_id == project.id,
        Task.gold.is_(None),
        or_(Task.state.in_((TaskState.DONE, TaskState.REVIEW)), is_labeled),
        ~held,
        ~_has(answers),
    ]


def _has(answers: Sequence[AnswerIn]) -> ColumnElement[bool]:
    """Match finished tasks whose final labels have these answers."""
    found: list[ColumnElement[bool]] = [Task.state == TaskState.DONE]
    for a in answers:
        value = Annotation.data["value"]
        found.append(
            exists().where(
                Annotation.assignment_id == Task.final_assignment_id,
                Annotation.class_id == a.question_id,
                Annotation.kind == Kind.ANSWER,
                # The options of a multiselect have no order.
                value.contains(cast(a.value, JSONB)),
                value.contained_by(cast(a.value, JSONB)),
            )
        )
    return and_(*found)


async def effect_of(
    db: AsyncSession,
    project: Project,
    chosen: TasksChosen,
    answers: Sequence[AnswerIn],
    *,
    finish: bool,
) -> Effect:
    """Count what label() would do with the same arguments.

    Raises:
        Problem: When the answers do not fit the label schema.
    """
    needs_more = await _check(db, project, answers)
    why = needs_more if finish else None
    if chosen.filter and chosen.filter.points:
        await map_of(db, project.org_id, chosen.filter.points.map_id)
    query = select(func.count(Task.id)).where(
        *batches.conditions(project.id, chosen), Task.gold.is_(None)
    )
    parts = [
        [],
        [false()] if why else _untouched(project.id, TaskFilter()),
        _to_correct(project, answers) if finish else [false()],
        [_has(answers)],
    ]
    counts = [await db.scalar(query.where(*part)) or 0 for part in parts]
    return Effect(*counts, why=why)


async def label(
    db: AsyncSession,
    project: Project,
    chosen: TasksChosen,
    answers: Sequence[AnswerIn],
    user_id: uuid.UUID,
    *,
    finish: bool,
) -> tuple[Effect, Job | None]:
    """Give the chosen tasks the same answers, or start a job. The caller commits.

    Those that nobody has labeled get them as they would from a model. Where there are labels, it
    is a review: these answers take the place of the final or best ones, and nobody else has to
    label the task. Tasks that somebody works on, or that were skipped, stay as they are.

    Args:
        db: The session of the request.
        project: The project of the tasks.
        chosen: An area of a map, or other tasks.
        answers: What to answer in each of them.
        user_id: Who decided this.
        finish: Make the answers final. Otherwise people start from them, and labels stay.

    Raises:
        Problem: When the answers do not fit the label schema, or no task can get them.
    """
    effect = await effect_of(db, project, chosen, answers, finish=finish)
    if not effect.changed:
        if effect.why and effect.matched > effect.same:
            raise Problem(422, "needs_people", effect.why)
        if effect.matched and effect.matched == effect.same:
            raise Problem(422, "no_tasks", "All of these have this answer already")
        raise Problem(
            422,
            "no_tasks",
            "None of these can get an answer now, as somebody works on them or they were skipped",
        )
    if effect.changed > _LABEL_NOW:
        payload = {
            "chosen": chosen.model_dump(mode="json", include={"task_ids", "filter"}),
            "answers": [a.model_dump(mode="json") for a in answers],
            "finish": finish,
            "is_first": not effect.why,
        }
        scope: dict[str, Any] = {"org_id": project.org_id, "project_id": project.id}
        job = enqueue(db, LABEL, payload, **scope, created_by=user_id, priority=5)
        return effect, job
    ids = select(Task.id).where(*batches.conditions(project.id, chosen)).order_by(Task.id)
    first: Sequence[uuid.UUID] = ()
    if not effect.why:
        first = (await db.scalars(ids.where(*_untouched(project.id, TaskFilter())))).all()
    others: Sequence[uuid.UUID] = ()
    if finish:
        others = (await db.scalars(ids.where(*_to_correct(project, answers)))).all()
    labeled = corrected = 0
    for start in range(0, len(first), _TOGETHER):
        part = first[start : start + _TOGETHER]
        labeled += await _label(db, project, part, answers, user_id, finish=finish)
    for start in range(0, len(others), _TOGETHER):
        part = others[start : start + _TOGETHER]
        corrected += await _correct(db, project, part, answers, user_id)
    await count_again(db, project.id)
    return replace(effect, first=labeled, corrected=corrected), None


async def _correct(
    db: AsyncSession,
    project: Project,
    task_ids: Sequence[uuid.UUID],
    answers: Sequence[AnswerIn],
    user_id: uuid.UUID,
) -> int:
    """Decide about some tasks with labels, in the caller's transaction. Returns how many."""
    await work.lock_tasks(db, task_ids)
    # Asked after locking, as in _label.
    still = select(Task).where(Task.id.in_(task_ids), *_to_correct(project, answers))
    tasks = (await db.scalars(still.order_by(Task.id))).all()
    if not tasks:
        return 0
    lacking = await work.settle_all(db, project, tasks, user_id, answers, comment=work.BY_AREA)
    return len(tasks) - len(lacking)


def _to_undo(
    project_id: uuid.UUID, user_id: uuid.UUID, since: datetime
) -> tuple[list[ColumnElement[bool]], list[ColumnElement[bool]]]:
    """Match what a person labeled first, and what they corrected, while nobody went on with it."""
    later = aliased(Submission)
    is_last = ~exists().where(later.task_id == Submission.task_id, later.id > Submission.id)
    theirs = select(Submission.task_id).where(
        Submission.project_id == project_id,
        Submission.user_id == user_id,
        Submission.created_at >= since,
        is_last,
    )
    first = theirs.where(Submission.action == "label_area")
    corrected = theirs.where(Submission.action == "accept", Submission.comment == work.BY_AREA)
    is_done = [Task.project_id == project_id, Task.gold.is_(None), Task.state == TaskState.DONE]
    return [*is_done, Task.id.in_(first)], [*is_done, Task.id.in_(corrected)]


async def undo(
    db: AsyncSession, project: Project, user_id: uuid.UUID, since: datetime
) -> tuple[int, Job | None]:
    """Take back what a person did with label() since a moment. The caller commits.

    Returns:
        How many tasks are as they were before, or will be when the job is done.
    """
    first, corrected = _to_undo(project.id, user_id, since)
    is_wanted = or_(and_(*first), and_(*corrected))
    count = await db.scalar(select(func.count(Task.id)).where(is_wanted)) or 0
    if count > _LABEL_NOW:
        scope: dict[str, Any] = {"org_id": project.org_id, "project_id": project.id}
        payload = {"since": since.isoformat(), "count": count}
        return count, enqueue(db, UNDO, payload, **scope, created_by=user_id, priority=5)
    while await _undo_some(db, project, user_id, since):
        pass
    await count_again(db, project.id)
    return count, None


async def _undo_some(
    db: AsyncSession, project: Project, user_id: uuid.UUID, since: datetime
) -> int:
    """Take back a part of it in the caller's transaction. Returns how many tasks that were."""
    first, corrected = _to_undo(project.id, user_id, since)
    changed = 0
    for wanted, is_first in ((first, True), (corrected, False)):
        ids = (
            await db.scalars(select(Task.id).where(*wanted).order_by(Task.id).limit(_TOGETHER))
        ).all()
        await work.lock_tasks(db, ids)
        still = select(Task).where(Task.id.in_(ids), *wanted).order_by(Task.id)
        tasks = (await db.scalars(still)).all()
        if is_first and tasks:
            await work.reopen(db, project, tasks, user_id)
        else:
            await work.unsettle_all(db, project, tasks, user_id)
        await db.flush()
        changed += len(tasks)
    return changed


@handler(UNDO)
async def undo_in_background(job: Running) -> dict[str, Any]:
    """Take back what somebody labeled together, a part at a time. Started again, it goes on."""
    since, total, undone = datetime.fromisoformat(job.payload["since"]), job.payload["count"], 0
    while True:
        async with session() as db:
            project = await open_project(db, job.project_id)
            assert job.created_by is not None
            some = await _undo_some(db, project, job.created_by, since)
            if not some:
                await count_again(db, project.id)
            await db.commit()
        if not some:
            break
        undone += some
        await job.progress(undone / total, f"{undone:,} of {total:,} items taken back")
    await outdate(project.id, "first_pass")
    return {"undone": undone}


async def _check(db: AsyncSession, project: Project, answers: Sequence[AnswerIn]) -> str | None:
    """Refuse wrong answers. Returns why they are not enough to finish a task without labels."""
    checker = await work.checker_for(db, project)
    labels = work.labels_from(checker, answers)
    names = {q.id: q.title for q in checker.schema.questions}
    if len({a.question_id for a in answers}) != len(answers):
        raise Problem(422, "bad_answer", "Answer each question once")
    for answer in answers:
        name = names[answer.question_id]
        if answer.value in (None, "", []):
            raise Problem(422, "bad_answer", f"Choose an answer to “{name}”")
        if answer.target is not None:
            raise Problem(
                422,
                "bad_answer",
                f"“{name}” is asked about each part of an item, so many items have no one answer "
                "to it",
            )
    if checker.schema.classes or checker.schema.relations:
        return (
            "This project has things to mark, so an answer alone does not finish an item that "
            "nobody has labeled. Give the answers to people as a start instead"
        )
    parts = [q for q in checker.schema.questions if q.required and q.scope != "item"]
    if parts:
        why = f"“{parts[0].title}” has to be answered for each part of an item"
        return f"{why}. Give the answers to people as a start instead"
    if missing := checker.missing(labels, None):
        return f"{missing[0].message}. Every finished item needs that"
    return None


@handler(LABEL)
async def label_in_background(job: Running) -> dict[str, Any]:
    """Label the tasks that were chosen when the job started. Started again, it goes on."""
    chosen = TasksChosen.model_validate(job.payload["chosen"])
    answers = [AnswerIn.model_validate(a) for a in job.payload["answers"]]
    finish = job.payload["finish"]
    async with session() as db:
        project = await open_project(db, job.project_id)
    ids = select(Task.id).where(*batches.conditions(project.id, chosen)).order_by(Task.id)
    first, others = b"", b""
    if job.payload["is_first"]:
        first = await resolve(ids.where(*_untouched(project.id, TaskFilter())))
    if finish:
        others = await resolve(ids.where(*_to_correct(project, answers)))
    total, done, changed = (len(first) + len(others)) // 16, 0, Counter[str]()
    for name, packed in (("labeled", first), ("corrected", others)):
        for start in range(0, len(packed), _TOGETHER * 16):
            part = unpack(packed[start : start + _TOGETHER * 16])
            async with session() as db:
                project = await open_project(db, job.project_id)
                # Cancelling waits for this part, and no other follows. So what it did can be
                # undone.
                running = select(Job.id).where(Job.id == job.id, Job.state == JobState.RUNNING)
                if not await db.scalar(running.with_for_update(read=True)):
                    raise Cancelled
                assert job.created_by is not None
                if name == "labeled":
                    changed[name] += await _label(
                        db, project, part, answers, job.created_by, finish=finish
                    )
                else:
                    changed[name] += await _correct(db, project, part, answers, job.created_by)
                await db.commit()
            done += len(part)
            await job.progress(done / total, f"{done:,} of {total:,} items labeled")
    async with session() as db:
        await count_again(db, project.id)
        await db.commit()
    await outdate(project.id, "first_pass")
    return {
        "labeled": changed["labeled"],
        "corrected": changed["corrected"],
        "left": total - changed.total(),
    }


async def _label(
    db: AsyncSession,
    project: Project,
    task_ids: Sequence[uuid.UUID],
    answers: Sequence[AnswerIn],
    user_id: uuid.UUID,
    *,
    finish: bool,
) -> int:
    """Label some tasks in the caller's transaction. Returns how many were still untouched."""
    await work.lock_tasks(db, task_ids)
    # Asked after locking, so that it sees whoever took a task a moment ago.
    still = select(Task).where(Task.id.in_(task_ids), *_untouched(project.id, TaskFilter()))
    tasks = (await db.scalars(still.order_by(Task.id))).all()
    if not tasks:
        return 0
    made = {t.id: new_id() for t in tasks}
    await db.execute(
        delete(Assignment).where(
            Assignment.task_id.in_(made),
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == work.BY_AREA,
        )
    )
    shared = {"project_id": project.id, "stage": Stage.SUGGEST, "origin": work.BY_AREA}
    shared |= {"state": AssignmentState.SUBMITTED, "version": 1}
    await db.execute(
        insert(Assignment).values(submitted_at=func.now()),
        [shared | {"id": made[t.id], "task_id": t.id} for t in tasks],
    )
    labels = work.labels_from(await work.checker_for(db, project), answers)
    await db.execute(
        insert(Annotation),
        [
            {"assignment_id": made[t.id], "project_id": project.id, "task_id": t.id}
            | {"id": new_id(), "class_id": a.class_id, "kind": a.kind, "data": a.data}
            | {"source": Source.HUMAN}
            for t in tasks
            for a in labels
        ],
    )
    if finish:
        await work.finish_with_model(db, project, made, user_id, action="label_area")
        return len(tasks)
    await _keep_other_suggestions(db, made, [a.class_id for a in labels])
    db.add_all(
        Submission(
            project_id=project.id,
            task_id=t.id,
            assignment_id=made[t.id],
            user_id=user_id,
            action="suggest_area",
            round=t.round,
        )
        for t in tasks
    )
    await db.flush()
    return len(tasks)


async def _keep_other_suggestions(
    db: AsyncSession, made: dict[uuid.UUID, uuid.UUID], questions: Sequence[str]
) -> None:
    """Add what a model suggested besides these answers, as people see only the newest."""
    await db.execute(
        text("""
            INSERT INTO annotations (assignment_id, id, project_id, task_id, class_id, kind, data,
                attributes, source, confidence, edited)
            SELECT new.id, a.id, a.project_id, a.task_id, a.class_id, a.kind, a.data,
                a.attributes, a.source, a.confidence, a.edited
            FROM unnest(CAST(:tasks AS uuid[]), CAST(:made AS uuid[])) AS new (task_id, id)
            CROSS JOIN LATERAL (
                SELECT id FROM assignments
                WHERE task_id = new.task_id AND stage = 'suggest' AND id <> new.id
                ORDER BY id DESC LIMIT 1
            ) before
            JOIN annotations a ON a.assignment_id = before.id
            WHERE NOT (a.kind = 'answer' AND a.class_id = ANY(:questions))
        """),
        {"tasks": list(made), "made": list(made.values()), "questions": list(questions)},
    )
