"""A model of its own for every project: it learns while people label, and helps when asked to.

    1. Once people answered some dozen items, a job learns to answer them (learner.py). It learns
       again whenever there are a tenth more answers. One job for each project waits at a time.
    2. Before it learns a new answer, it says what it would have answered. That is how often it is
       right about items it has not seen, without setting any aside for a test.
    3. When somebody lets it help, people get more of what it is least sure of, and it proposes
       answers it is sure of (learned.py). It can also answer everything that is left, as any
       other model does, and then firstpass.py measures and finishes.

Only items that come by chance and without a proposal tell how good it is. Before it helps those
are all of them, and then those that blind_percent keeps: _choose() mixes them into what people
get next. Half of that is what it doubts, because a project that only asks for the hard ones never
learns that a new kind of item came up.

Large projects cost no more than others: it learns from 50,000 answers at most, and looks at
10,000 open items at most to find the next ones.

A connected model that can learn gets the same answers, with POST /learn of protocol.py.
"""

import asyncio
import contextlib
import math
import random
import uuid
from collections import Counter
from collections.abc import Sequence
from dataclasses import dataclass
from datetime import UTC, datetime
from functools import partial
from typing import Any

import numpy as np
from sqlalchemy import ARRAY, UUID, cast, delete, func, or_, select, update
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from openannotate_server import firstpass, learned, net, search, suggestions, work
from openannotate_server.alike import Way
from openannotate_server.assist import ModelBusy, ModelError, teach
from openannotate_server.batches import resolve
from openannotate_server.batches import unpack as unpack_ids
from openannotate_server.db import session
from openannotate_server.items import datasets_of
from openannotate_server.labels import Kind, LabelSchema, Question
from openannotate_server.learned import LEARN, NAME, Knowledge, Said, learnable
from openannotate_server.learner import Array, learn
from openannotate_server.models import (
    Annotation,
    Assignment,
    Dataset,
    Item,
    ItemEmbedding,
    Job,
    LearnedModel,
    ModelConnection,
    Project,
    Source,
    Stage,
    StorageConnection,
    Task,
    TaskState,
)
from openannotate_server.protocol import PredictedLabel
from openannotate_server.queue import Permanent, Running, Temporary, enqueue, handler
from openannotate_server.reports import outdate
from openannotate_server.tasklist import TaskFilter, shuffled
from openannotate_server.vectors import vectors_of

ANSWER = "project.answer"
NEEDED = 50  # answers, before it says anything
_NEEDED_OF_EACH = 3  # of two different answers at least
_MORE = 1.1  # it learns again when there are a tenth more answers
_MOST_ANSWERS = 50_000
_POOL = 5000  # open items to choose the next ones from
_EMBED_AT_ONCE = 500
_NEARLY_ALL = 0.9  # of the items, compared with the way in which most were read
_RECENT = 300  # how it did lately, for the page
_TELLING = 30  # of them, to say whether it is of any use
_CURVE = 40  # points
_GOAL = 0.95
_DOUBTED = 0.5  # share of what people get next
_MOST_FIRST = 1000  # items; whoever has 5,000 answers gains little from the order
_TOGETHER = 500
_TEACH_TOGETHER = 32
_ASK_AGAIN = 1000  # open items, after a connected model learned


# --- What people answered ----------------------------------------------------------------


@dataclass(frozen=True)
class _Answered:
    """A task that people finished."""

    task_id: uuid.UUID
    item_id: uuid.UUID
    completed_at: datetime
    answers: dict[str, Any]  # by question
    is_honest: bool  # it came by chance, and nobody saw what a model said about it


def _finals(project_id: uuid.UUID) -> list[Any]:
    """Return the conditions for tasks whose final labels come from people."""
    return [
        Task.project_id == project_id,
        Task.state == TaskState.DONE,
        Task.gold.is_(None),
        Assignment.id == Task.final_assignment_id,
        or_(Assignment.stage != Stage.SUGGEST, Assignment.origin == work.BY_AREA),
    ]


async def count_finished(db: AsyncSession, project_id: uuid.UUID) -> int:
    """Return how many tasks people finished."""
    count = select(func.count(Task.id)).select_from(Assignment).where(*_finals(project_id))
    return await db.scalar(count) or 0


async def row_of(db: AsyncSession, project_id: uuid.UUID) -> LearnedModel:
    """Return what a project learned, locked. The caller commits."""
    await db.execute(pg_insert(LearnedModel).values(project_id=project_id).on_conflict_do_nothing())
    return await db.get_one(LearnedModel, project_id, with_for_update=True)


async def _read(
    db: AsyncSession, project: Project, schema: LabelSchema, helps_since: datetime | None
) -> list[_Answered]:
    """Return the last finished tasks with their answers, oldest first."""
    last = (
        select(
            Task.id,
            Task.item_id,
            Task.completed_at,
            Task.final_assignment_id,
            Assignment.stage,
            suggestions.somebody_saw_suggestions().label("saw"),
        )
        .where(*_finals(project.id))
        .order_by(Task.completed_at.desc(), Task.id)
        .limit(_MOST_ANSWERS)
    )
    tasks = (await db.execute(last)).all()
    questions = {q.id: q for q in learnable(schema)}
    finals = last.with_only_columns(Task.final_assignment_id).scalar_subquery()
    labels = select(
        Annotation.assignment_id, Annotation.class_id, Annotation.data["value"], Annotation.source
    ).where(
        Annotation.assignment_id.in_(finals),
        Annotation.kind == Kind.ANSWER,
        Annotation.class_id.in_(questions),
    )
    given: dict[uuid.UUID, dict[str, Any]] = {}
    asked = set[uuid.UUID]()  # a model, while they labeled
    for assignment_id, question_id, value, source in await db.execute(labels):
        given.setdefault(assignment_id, {})[question_id] = value
        if source == Source.MODEL:
            asked.add(assignment_id)
    return [
        _Answered(
            t.id,
            t.item_id,
            t.completed_at,
            given[t.final_assignment_id],
            is_honest=not t.saw
            and t.stage != Stage.SUGGEST  # given to many items at once
            and t.final_assignment_id not in asked
            and (
                helps_since is None or t.completed_at < helps_since or work.is_blind(project, t.id)
            ),
        )
        for t in reversed(tasks)
        if t.final_assignment_id in given
    ]


async def _vectors(
    org_id: uuid.UUID, answered: Sequence[_Answered]
) -> tuple[dict[str, str], list[_Answered], Array]:
    """Return what the items of some tasks are like, in every way in which they were compared.

    Where items were not read yet, which is so in large datasets, some of them are read now.

    Returns:
        The model that made the vectors, for each way; the tasks whose items were read; and the
        vectors of these.
    """
    ids = [a.item_id for a in answered]
    with contextlib.suppress(ModelError):  # what was read before may be enough
        await search.embed_some(org_id, ids, _EMBED_AT_ONCE)
    async with session() as db:
        made_by = await _made_by(db, ids)
        if not made_by:  # nothing makes vectors here, which the page says
            return {}, [], np.zeros((0, 1), np.float32)
        answered = answered[-_MOST_ANSWERS // len(made_by) :]  # so that they fit in memory
        vectors, is_read = await vectors_of(db, [a.item_id for a in answered], made_by)
    return (
        made_by,
        [a for a, is_one in zip(answered, is_read, strict=True) if is_one],
        vectors[is_read],
    )


async def _made_by(db: AsyncSession, item_ids: Sequence[uuid.UUID]) -> dict[str, str]:
    """Return the ways in which some items can be compared by now, and what made the vectors.

    A way in which only a part was read is left out, or all others could not be learned from.
    """
    these = cast(item_ids, ARRAY(UUID))  # because a query takes only 32,767 values
    count = func.count()
    rows = await db.execute(
        select(ItemEmbedding.way, ItemEmbedding.model, count)
        .where(ItemEmbedding.item_id == func.any(these))
        .group_by(ItemEmbedding.way, ItemEmbedding.model)
        .order_by(count)
    )
    most = {Way(way): (model, n) for way, model, n in rows}  # the last one is the largest
    shares = {}
    for way, (_, n) in most.items():
        can = search.embeddable(search.Embedder(way))
        possible = await db.scalar(select(count).where(Item.id == func.any(these), can)) or 0
        shares[way] = n / max(possible, n)
    enough = _NEARLY_ALL * max(shares.values(), default=0)
    return {way.value: most[way][0] for way in Way if shares.get(way, -1) >= enough}


# --- Learning, and how often it is right -------------------------------------------------


def _is_enough(answers: Sequence[Any], several: bool) -> bool:
    given = Counter(o for a in answers for o in a) if several else Counter(answers)
    often = [o for o, n in given.items() if n >= _NEEDED_OF_EACH]
    return len(answers) >= NEEDED and len(often) > 1


@dataclass(frozen=True)
class _Studied:
    """What was learned, and what it said about items before it learned their answers."""

    knowledge: Knowledge
    held: dict[uuid.UUID, Said]  # by task


def _study(
    made_by: dict[str, str],
    questions: Sequence[Question],
    answered: Sequence[_Answered],
    vectors: Array,
) -> _Studied:
    """Learn every question that was answered often enough."""
    found, held = {}, dict[uuid.UUID, Said]()
    for q in questions:
        rows = np.array([i for i, a in enumerate(answered) if q.id in a.answers], int)
        given = [answered[i].answers[q.id] for i in rows]
        several = q.type == "multiselect"
        if not _is_enough(given, several):
            continue
        found[q.id], places, chances = learn(vectors[rows], given, several=several)
        said, sure = found[q.id].answers(chances)
        for place, value, share in zip(places, said, sure.tolist(), strict=True):
            held.setdefault(answered[rows[place]].task_id, {})[q.id] = (value, share)
    return _Studied(Knowledge(made_by, found, []), held)


def _now(
    record: dict[str, Any],
    questions: Sequence[Question],
    answered: Sequence[_Answered],
    held: dict[uuid.UUID, Said],
) -> dict[str, Any]:
    """End a replay with how good it is by now: what it says without having learned an answer."""
    results: dict[str, list[list[Any]]] = {}
    for a in answered:
        for q in questions if a.is_honest else []:
            if q.id in a.answers and (said := held.get(a.task_id, {}).get(q.id)):
                meant = a.answers[q.id]
                is_right = firstpass.is_same(q, said[0], meant)
                results.setdefault(q.id, []).append([str(a.task_id), is_right, said[0], meant])
    without = {q: found | {"recent": []} for q, found in record.items()}
    return _note(without, len(answered), results)


def _compared(
    questions: Sequence[Question], people: dict[str, Any], said: Said
) -> tuple[float, bool] | None:
    """Return how sure it was of an item and if it was right. None where it did not say."""
    asked = [q for q in questions if q.id in people]
    if any(q.id not in said for q in asked):
        return None
    right = all(firstpass.is_same(q, said[q.id][0], people[q.id]) for q in asked)
    return min(said[q.id][1] for q in asked), right


def _test(
    knowledge: Knowledge,
    questions: Sequence[Question],
    answered: Sequence[_Answered],
    vectors: Array,
) -> dict[str, list[list[Any]]]:
    """Return what it says about answers it has not learned: task, right or not, said, meant."""
    honest = np.array([i for i, a in enumerate(answered) if a.is_honest], int)
    results: dict[str, list[list[Any]]] = {}
    for q in questions:
        rows = [i for i in honest if q.id in answered[i].answers]
        if q.id not in knowledge.questions or not rows:
            continue
        about = knowledge.questions[q.id]
        said, _ = about.answers(about.chances(vectors[rows]))
        for i, value in zip(rows, said, strict=True):
            meant = answered[i].answers[q.id]
            is_right = firstpass.is_same(q, value, meant)
            results.setdefault(q.id, []).append([str(answered[i].task_id), is_right, value, meant])
    return results


def _note(
    record: dict[str, Any], count: int, results: dict[str, list[list[Any]]]
) -> dict[str, Any]:
    """Add results to how often it was right, after so many answers."""
    after = dict(record)
    for question_id, some in results.items():
        old = after.get(question_id, {"curve": [], "recent": []})
        curve, right = list(old["curve"]), sum(is_right for _, is_right, _, _ in some)
        if curve and curve[-1][0] == count:
            curve[-1] = [count, curve[-1][1] + len(some), curve[-1][2] + right]
        else:
            curve.append([count, len(some), right])
        if len(curve) > _CURVE:
            # Join the two neighbors with the fewest answers, so that no answer is forgotten.
            i = min(range(len(curve) - 1), key=lambda i: curve[i][1] + curve[i + 1][1])
            (_, a, b), (n, c, d) = curve[i : i + 2]
            curve[i : i + 2] = [[n, a + c, b + d]]
        after[question_id] = {"curve": curve, "recent": [*old["recent"], *some][-_RECENT:]}
    return after


def how_good(recent: Sequence[Sequence[Any]]) -> tuple[int, Any, int, bool]:
    """Say how it did lately on a question.

    Returns:
        How often it was right; what people answered most often, and how often that was; and
        whether it is certain to do better than somebody who always gives that answer.
    """
    right = sum(is_right for _, is_right, _, _ in recent)
    given = Counter(repr(sorted(m) if isinstance(m, list) else m) for *_, m in recent)
    [(usual, often)] = given.most_common(1)
    example = next(m for *_, m in recent if repr(sorted(m) if isinstance(m, list) else m) == usual)
    is_better = firstpass.wilson(right, len(recent))[0] > often / len(recent)
    return right, example, often, is_better and len(recent) >= _TELLING


def _replay(
    made_by: dict[str, str],
    questions: Sequence[Question],
    answered: Sequence[_Answered],
    vectors: Array,
) -> dict[str, Any]:
    """Go through answers that were there before it learned anything, as if they came in now."""
    order = np.random.default_rng(0).permutation(len(answered))
    record: dict[str, Any] = {}
    size = NEEDED
    while size < len(answered):
        known, then = order[:size], order[size : (size := math.ceil(size * 1.4))]
        studied = _study(made_by, questions, [answered[i] for i in known], vectors[known])
        some = [answered[i] for i in then]
        results = _test(studied.knowledge, questions, some, vectors[then])
        record = _note(record, len(known), results)
    return record


# --- The job -----------------------------------------------------------------------------


@handler(LEARN)
async def learn_again(job: Running) -> dict[str, Any] | None:
    """Learn from what people finished since the last time, when that is enough to matter.

    With changed, somebody changed what it is used for, so what people get next is chosen anew.
    """
    async with session() as lock:
        key = func.hashtextextended(f"learn {job.project_id}", 0)
        if not await lock.scalar(select(func.pg_try_advisory_xact_lock(key))):
            raise Temporary("The project is learning already")
        async with session() as db:
            project = await db.get(Project, job.project_id)
            if project is None or project.deleted_at:
                return None
            schema = (await work.checker_for(db, project)).schema
            await row_of(db, project.id)
            await db.commit()
        result = await _learn(project, schema, is_changed=bool(job.payload.get("changed")))
        taught = await _teach(project, schema)
    if result is None and not taught and not job.created_by:
        # Such a job runs four times a minute while people work, so it leaves no trace.
        async with session() as db:
            await db.execute(delete(Job).where(Job.id == job.id))
            await db.commit()
    return result


async def _learn(
    project: Project, schema: LabelSchema, *, is_changed: bool
) -> dict[str, Any] | None:
    questions = learnable(schema)
    if not questions:
        return None
    async with session() as db:
        whole = undefer(LearnedModel.weights)
        row = await db.get_one(LearnedModel, project.id, options=[whole])
        before = learned.unpack(row.weights) if row.weights else None
        finished = await count_finished(db, project.id)
        due = max(row.answers * _MORE, row.answers + 10, NEEDED)
        is_outdated = before is not None and not before.vectors
        if finished < due and not is_outdated and not (is_changed and before):
            return None
        answered = await _read(db, project, schema, row.helps_since)
    given = len(answered)
    made_by, answered, vectors = await _vectors(project.org_id, answered)
    if before and before.vectors == made_by:
        until = datetime.fromisoformat(row.result["until"])
        new = np.array([i for i, a in enumerate(answered) if a.completed_at > until], int)
        results = await asyncio.to_thread(
            _test, before, questions, [answered[i] for i in new], vectors[new]
        )
        record = _note(row.result["record"], row.result["seen"], results)
    else:
        record = None
    studied = await asyncio.to_thread(_study, made_by, questions, answered, vectors)
    if record is None:
        record = await asyncio.to_thread(_replay, made_by, questions, answered, vectors)
        record = _now(record, questions, answered, studied.held)
    for q in studied.knowledge.questions:
        if q in record and how_good(record[q]["recent"])[-1]:
            studied.knowledge.useful.append(q)
    now = datetime.now(UTC)
    result: dict[str, Any] = {
        "until": (answered[-1].completed_at if answered else now).isoformat(),
        "record": record,
        "given": given,
        "seen": len(answered),
        "rest": None,
    }
    if studied.knowledge.questions:
        pool = await _pool(project.id, made_by)
        result["rest"] = await asyncio.to_thread(_rest, schema, studied, answered, pool)
        if row.asks_first:
            await _put_first(project, studied.knowledge, pool, finished)
    async with session() as db:
        await db.execute(
            update(LearnedModel)
            .where(LearnedModel.project_id == project.id)
            .values(
                learned_at=now,
                answers=finished,
                weights=learned.pack(studied.knowledge) if studied.knowledge.questions else None,
                result=result,
            )
        )
        await db.commit()
    return {"answers": finished}


# --- What is left ------------------------------------------------------------------------


@dataclass(frozen=True)
class _Pool:
    """Some open items that nobody has taken, chosen at random from the most urgent ones."""

    open: int
    task_ids: list[uuid.UUID]
    vectors: Array


async def _pool(project_id: uuid.UUID, made_by: dict[str, str]) -> _Pool:
    where = suggestions.open_tasks(project_id, TaskFilter())
    whole = func.floor(Task.priority)
    query = select(Task.id, Task.item_id).where(*where)
    async with session() as db:
        total = await db.scalar(select(func.count()).select_from(Task).where(*where)) or 0
        rows = (await db.execute(query.order_by(whole.desc(), shuffled()).limit(_POOL))).all()
        vectors, is_read = await vectors_of(db, [r.item_id for r in rows], made_by)
    some = [r.id for r, is_one in zip(rows, is_read, strict=True) if is_one]
    return _Pool(total, some, vectors[is_read])


def _rest(
    schema: LabelSchema, studied: _Studied, answered: Sequence[_Answered], pool: _Pool
) -> dict[str, Any] | None:
    """Return how much of what is open it could finish, and how often it would be right.

    None when people have to look at every item, or when it is not good enough yet.
    """
    questions = learnable(schema)
    known = studied.knowledge.questions
    if schema.classes or schema.relations or not pool.task_ids:
        return None
    if any(q.required and (q.id not in known or q.explain) for q in schema.questions):
        return None
    if set(known) != set(studied.knowledge.useful):
        return None
    compared = [
        found
        for a in answered
        if a.is_honest
        and (found := _compared(questions, a.answers, studied.held.get(a.task_id, {})))
    ]
    said = studied.knowledge.say(schema, pool.vectors)
    sure = [min((s for _, s in one.values()), default=0.0) for one in said]
    points = firstpass.curve([(s, right) for s, right in compared], sure)
    best = firstpass.propose(points, _GOAL)
    if best is None:
        return None
    return {
        "open": pool.open,
        "share": best["share"],
        "agreed": best["agreed"],
        "compared": best["compared"],
    }


async def _put_first(project: Project, knowledge: Knowledge, pool: _Pool, answers: int) -> None:
    """Let people get next what it learns most from, and enough of it until it learns again."""
    count = min(max(50, math.ceil(answers * (_MORE - 1) * 2)), _MOST_FIRST)
    doubts = np.zeros(len(pool.task_ids))
    if pool.task_ids:
        chances = [q.doubts(q.chances(pool.vectors)) for q in knowledge.questions.values()]
        doubts = np.max(chances, axis=0)
    is_blind = [work.is_blind(project, i) for i in pool.task_ids]
    chosen = _choose(doubts, is_blind, count, work.workflow_of(project).blind_percent / 100)
    async with session() as db:
        await forget_order(db, project.id)
        await work.lock_tasks(db, [pool.task_ids[i] for i in chosen])
        ids = cast([pool.task_ids[i] for i in chosen], ARRAY(UUID))
        steps = len(chosen) + 1
        later = func.array_position(ids, Task.id)
        await db.execute(
            update(Task)
            .where(Task.id == func.any(ids))
            .values(priority=func.floor(Task.priority) + (steps - later) / float(steps + 1))
            .execution_options(synchronize_session=False)
        )
        await db.commit()


def _choose(doubts: Array, is_blind: Sequence[bool], count: int, checked: float) -> list[int]:
    """Return which items people get next: doubtful ones, some to check it, and any others."""
    blind = [i for i, x in enumerate(is_blind) if x]
    others = [i for i, x in enumerate(is_blind) if not x]
    doubted = sorted(others, key=lambda i: -doubts[i])[: round(count * _DOUBTED)]
    left = set(doubted)
    others = [i for i in others if i not in left]
    draw = random.Random(count)  # noqa: S311
    groups = [doubted, draw.sample(blind, len(blind)), draw.sample(others, len(others))]
    weights = [_DOUBTED, checked, max(1 - _DOUBTED - checked, 0)]
    chosen: list[int] = []
    while len(chosen) < count and any(w and g for w, g in zip(weights, groups, strict=True)):
        [group] = draw.choices(
            groups, [w if g else 0 for w, g in zip(weights, groups, strict=True)]
        )
        chosen.append(group.pop(0))
    return chosen


async def forget_order(db: AsyncSession, project_id: uuid.UUID) -> None:
    """Give open tasks the priority again that managers gave them. The caller commits."""
    whole = func.floor(Task.priority)
    await db.execute(
        update(Task)
        .where(Task.project_id == project_id, Task.state == TaskState.TODO, Task.priority != whole)
        .values(priority=whole)
        .execution_options(synchronize_session=False)
    )


# --- Answering everything ----------------------------------------------------------------


@handler(ANSWER, is_long=True)
async def answer(job: Running) -> dict[str, Any]:
    """Suggest answers for all open tasks, and for finished ones to compare it with people.

    About an item that people answered it says what it thought before it learned that answer.
    From here on it is a model like all others, see suggestions.py and firstpass.py.
    """
    async with session() as db:
        project = await db.get(Project, job.project_id)
        if project is None or project.deleted_at:
            raise Permanent("The project was deleted")
        schema = (await work.checker_for(db, project)).schema
        row = await db.get_one(LearnedModel, project.id)
        started = (await db.get_one(Job, job.id)).created_at
        answered = await _read(db, project, schema, row.helps_since)
    made_by, answered, vectors = await _vectors(project.org_id, answered)
    studied = await asyncio.to_thread(_study, made_by, learnable(schema), answered, vectors)
    if not studied.knowledge.questions:
        raise Permanent("It has not learned enough yet. Let people answer more items first")
    origin = f"{NAME} · {started:%Y-%m-%d %H:%M:%S} UTC"
    honest = [a.task_id for a in answered if a.is_honest and a.task_id in studied.held]
    put = partial(_put, project.id, origin)
    for start in range(0, len(honest), _TOGETHER):
        some = {i: studied.held[i] for i in honest[start : start + _TOGETHER]}
        await put(some, finished=True)
    done = select(Assignment.task_id).where(
        Assignment.project_id == project.id,
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == origin,
    )
    where = [*suggestions.open_tasks(project.id, TaskFilter()), Task.id.not_in(done)]
    chosen = await resolve(select(Task.id).where(*where).order_by(Task.id))
    total, labeled, labels, unseen = len(chosen) // 16, 0, 0, 0
    for start in range(0, total, _TOGETHER):
        ids = unpack_ids(chosen[start * 16 : (start + _TOGETHER) * 16])
        async with session() as db:
            items = dict(
                (await db.execute(select(Task.id, Task.item_id).where(Task.id.in_(ids)))).all()
            )
            found, is_read = await vectors_of(db, list(items.values()), made_by)
        seen = [i for i, is_one in zip(items, is_read, strict=True) if is_one]
        said = await asyncio.to_thread(studied.knowledge.say, schema, found[is_read])
        saved = await put(dict(zip(seen, said, strict=True)))
        labeled, unseen = labeled + len(saved), unseen + len(items) - len(seen)
        labels += sum(len(s) for i, s in zip(seen, said, strict=True) if i in saved)
        await job.progress((start + len(ids)) / total, f"{labeled:,} of {total:,} items answered")
    await outdate(project.id, "first_pass")
    return {
        "origin": origin,
        "labeled": labeled,
        "labels": labels,
        "failed": 0,
        "taken": total - labeled - unseen,
        "unseen": unseen,
        "errors": [],
    }


async def _put(
    project_id: uuid.UUID, origin: str, said: dict[uuid.UUID, Said], *, finished: bool = False
) -> dict[uuid.UUID, float]:
    answers = {
        task_id: [
            PredictedLabel(class_id=q, kind=Kind.ANSWER, data={"value": v}, confidence=min(sure, 1))
            for q, (v, sure) in one.items()
        ]
        for task_id, one in said.items()
    }
    async with session() as db:
        saved = await suggestions.save(db, project_id, NAME, origin, answers, finished=finished)
        await db.commit()
    return saved


async def index(db: AsyncSession, project: Project) -> None:
    """Have every item read that it can learn from, where that did not happen yet.

    Small datasets are read when they come in. The caller commits.
    """
    theirs = select(Dataset).where(Dataset.id.in_(datasets_of(project.id)))
    for dataset in (await db.scalars(theirs)).all():
        if any(way.indexed < way.possible for way in await search.index_of(db, dataset)):
            await search.index_soon(db, dataset, None)


# --- A connected model that learns along -------------------------------------------------


async def _teach(project: Project, schema: LabelSchema) -> bool:
    """Send a connected model what people finished since the last time. Returns whether it did.

    It answers open items again when it knows a fifth more than the last time it did.
    """
    async with session() as db:
        row = await db.get_one(LearnedModel, project.id)
        model = await db.get(ModelConnection, row.pupil_id) if row.pupil_id else None
    if model is None:
        return False
    before, problem = row.taught, None
    try:
        async with net.client(seconds=300) as http:
            while part := await _lesson(project, row):
                await teach(http, model, schema, part.examples)
                row.taught_until, row.taught = part.until, row.taught + len(part.examples)
                await _remember(row)
    except ModelBusy as exc:
        problem = f"{exc}. The next answers are sent together with these"
    except ModelError as exc:
        problem = str(exc)
    if problem == row.pupil_problem and row.taught == before:
        return False
    row.pupil_problem = problem
    if row.taught >= max(row.asked_after * 1.2, row.asked_after + 1) and not problem:
        async with session() as db:
            if await suggestions.find_run(db, project.id, model.id) is None:
                payload = {
                    "model_connection_id": str(model.id),
                    "tasks": {},
                    "limit": _ASK_AGAIN,
                    "resume": False,
                    "finished": False,
                    "compare": False,
                    "class_prompts": {},
                    "min_confidence": 0.3 if schema.classes else 0,
                    "limits": work.workflow_of(project).limits.get(str(model.id), {}),
                    "prioritize": not row.asks_first,
                    "origin": None,
                }
                scope = {"org_id": project.org_id, "project_id": project.id}
                enqueue(db, suggestions.SUGGEST, payload, priority=-10, **scope)
                await db.commit()
                row.asked_after = row.taught
    await _remember(row)
    return True


@dataclass(frozen=True)
class _Lesson:
    """Some finished tasks for a model to learn from."""

    until: datetime
    examples: list[tuple[Item, StorageConnection | None, list[PredictedLabel]]]


async def _lesson(project: Project, row: LearnedModel) -> _Lesson | None:
    """Return the tasks that were finished next, or None when the model knows them all."""
    async with session() as db:
        fresh = select(Task.id, Task.completed_at).where(*_finals(project.id))
        if row.taught_until:
            fresh = fresh.where(Task.completed_at > row.taught_until)
        fresh = fresh.order_by(Task.completed_at).limit(_TEACH_TOGETHER)
        # Several tasks can be done at the same moment. They are sent together.
        times = [r.completed_at for r in await db.execute(fresh)]
        if not times:
            return None
        which = [*_finals(project.id), Task.completed_at <= times[-1]]
        if row.taught_until:
            which.append(Task.completed_at > row.taught_until)
        query = (
            select(Item, StorageConnection, Task.final_assignment_id)
            .select_from(Task)
            .join(Item, Item.id == Task.item_id)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .join(Assignment, Assignment.id == Task.final_assignment_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(*which)
        )
        rows = (await db.execute(query)).all()
        finals = [final for _, _, final in rows]
        labels: dict[uuid.UUID, list[PredictedLabel]] = {i: [] for i in finals}
        for x in await db.scalars(select(Annotation).where(Annotation.assignment_id.in_(finals))):
            label = PredictedLabel(
                class_id=x.class_id, kind=x.kind, data=x.data, attributes=x.attributes
            )
            labels[x.assignment_id].append(label)
    return _Lesson(times[-1], [(item, where, labels[final]) for item, where, final in rows])


async def _remember(row: LearnedModel) -> None:
    async with session() as db:
        await db.execute(
            update(LearnedModel)
            .where(LearnedModel.project_id == row.project_id, LearnedModel.pupil_id == row.pupil_id)
            .values(
                taught_until=row.taught_until,
                taught=row.taught,
                asked_after=row.asked_after,
                pupil_problem=row.pupil_problem,
            )
        )
        await db.commit()
