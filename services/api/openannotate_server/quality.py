"""Reports about the labels of a project, computed in the background.

A report on a very large project looks at a random sample of its tasks. The sample is chosen by
a hash of the task's id, so a report does not jump when nothing changed.
"""

import asyncio
import uuid
from collections import defaultdict
from collections.abc import AsyncIterator, Callable, Collection, Iterable, Iterator, Sequence
from dataclasses import dataclass
from datetime import datetime
from itertools import islice
from typing import Any

from sqlalchemy import ColumnElement, Row, exists, func, literal, null, select, text
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server.agreement import (
    Agreement,
    Asked,
    Comparer,
    Tally,
    against_gold,
    among,
)
from openannotate_server.checks import SchemaChecker
from openannotate_server.criteria import Readings
from openannotate_server.db import session
from openannotate_server.evaluation import Evaluator
from openannotate_server.labels import LabelSchema
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Item,
    Project,
    Report,
    Stage,
    Submission,
    Task,
    TaskState,
)
from openannotate_server.poses import in_world
from openannotate_server.progress import progress_of
from openannotate_server.queue import Running, handler
from openannotate_server.reports import Progress, computes
from openannotate_server.shown import asked_since, nothing_ticked
from openannotate_server.suggestions import began_with_suggestions, somebody_saw_suggestions
from openannotate_server.tasklist import shuffled
from openannotate_server.work import checker_for, workflow_of

# With these, the mean of a score is known to about half a percent.
COMPARED_PAIRS = 60_000  # pairs of people, so fewer tasks when many people label each
EVALUATED_TASKS = 10_000
COUNTED_TASKS = 500_000
# Labels held in memory at once.
_LOADED_LABELS = 20_000
# Projects below these are reported on in the request, in well under a second.
_SMALL_TASKS, _SMALL_LABELS = 1_000, 5_000

_LABEL = (
    Annotation.assignment_id,
    Annotation.id,
    Annotation.class_id,
    Annotation.kind,
    Annotation.data,
    Annotation.attributes,
    Annotation.confidence,
    Annotation.source,
    Annotation.task_id,
)
Labels = dict[uuid.UUID, Sequence[Any]]


async def is_small(db: AsyncSession, project: Project) -> bool:
    """Return whether a report on a project is quick enough to compute while somebody waits."""
    if (await progress_of(db, [project]))[project.id].total > _SMALL_TASKS:
        return False
    some = select(literal(1)).where(Annotation.project_id == project.id).limit(_SMALL_LABELS + 1)
    return (await db.scalar(select(func.count()).select_from(some.subquery())) or 0) <= (
        _SMALL_LABELS
    )


async def _schema_of(db: AsyncSession, project_id: uuid.UUID) -> LabelSchema:
    return (await checker_for(db, await db.get_one(Project, project_id))).schema


async def labels_by_set(db: AsyncSession, assignment_ids: Sequence[uuid.UUID]) -> Labels:
    """Return the labels of many assignments, with what is needed to compare them."""
    found: dict[uuid.UUID, list[Row[Any]]] = defaultdict(list)
    query = select(*_LABEL).where(Annotation.assignment_id.in_(assignment_ids))
    for row in await db.execute(query):
        found[row.assignment_id].append(row)
    placed = await in_world(db, [(rows[0].task_id, rows) for rows in found.values()])
    return dict(zip(found, placed, strict=True))


def chunks[T](rows: Iterable[T], labels_in: Callable[[T], int]) -> Iterator[list[T]]:
    """Split rows so that the labels of each part fit in memory."""
    chunk: list[T] = []
    total = 0
    for row in rows:
        chunk.append(row)
        total += labels_in(row) + 20  # a task without labels costs something too
        if total >= _LOADED_LABELS:
            yield chunk
            chunk, total = [], 0
    if chunk:
        yield chunk


# --- Agreement and classes ---------------------------------------------------------------


def _scored(project_ids: Collection[uuid.UUID]) -> list[ColumnElement[bool]]:
    """Match tasks that several people labeled, and whose agreement counts."""
    return [
        Task.project_id.in_(project_ids),
        Task.agreement.is_not(None),
        Task.gold.is_(None),
        Task.state.in_([TaskState.REVIEW, TaskState.DONE]),
    ]


async def agreement_in(
    db: AsyncSession, project_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, float]:
    """Return how much people agree in each project in which several label the same item."""
    mean = select(Task.project_id, func.avg(Task.agreement)).where(*_scored(project_ids))
    return dict((await db.execute(mean.group_by(Task.project_id))).all())


@computes("quality")
async def quality_report(report: Report, progress: Progress) -> dict[str, Any]:
    """Compare people who labeled the same items."""
    assert report.project_id is not None
    async with session() as db:
        reader = await Reader.of(db, report.project_id)
        count, tasks = await compared_tasks(db, report.project_id)
    tally, done = Tally(reader.checker.schema), 0
    readings = Readings(reader.checker.schema)
    for chunk in chunks(tasks, lambda t: t.annotation_count * t.labels_wanted):
        async with session() as db:
            opinions = await reader.read(db, [t.id for t in chunk])
        await asyncio.to_thread(_tally_all, tally, readings, opinions)
        done += len(chunk)
        await progress(done / len(tasks), f"{done:,} of {len(tasks):,} tasks compared")
    found = await asyncio.to_thread(tally.result)
    return found | {
        "compared": count,
        "sampled": len(tasks),
        "criteria": readings.result(),
    }


async def compared_tasks(
    db: AsyncSession, project_id: uuid.UUID, until: datetime | None = None
) -> tuple[int, Sequence[Row[Any]]]:
    """Return how many tasks several people labeled, and those that the report looks at.

    Args:
        db: A session.
        project_id: The project.
        until: Leave out tasks for which somebody handed in work after this.
    """
    scored = _scored([project_id])
    if until:
        later = exists().where(
            Assignment.task_id == Task.id,
            Assignment.stage == Stage.ANNOTATE,
            Assignment.submitted_at > until,
        )
        scored.append(~later)
    totals = select(func.count(), func.max(Task.labels_wanted)).where(*scored)
    count, people = (await db.execute(totals)).one()
    people = max(people or 2, 2)
    limit = max(COMPARED_PAIRS // (people * (people - 1) // 2), 1)
    sample = select(Task.id, Task.annotation_count, Task.labels_wanted).where(*scored)
    return count, (await db.execute(sample.order_by(shuffled()).limit(limit))).all()


@dataclass
class Opinion:
    """What one person said about an item."""

    user_id: str
    labels: Sequence[Any]
    nothing_ticked: list[Asked]
    saw_suggestions: bool  # whether they started from what a model suggested
    submitted_at: datetime | None


@dataclass
class Compared:
    """An item that several people labeled, each on their own."""

    task_id: uuid.UUID
    key: str
    size: tuple[float, ...]
    duration_ms: float | None
    content: dict[str, Any] | None  # where a question needs it
    opinions: list[Opinion]


@dataclass
class Reader:
    """Reads what people said about tasks, as it counts for agreement."""

    checker: SchemaChecker
    people: int  # who label each item, before more are asked because these disagree
    since: dict[str, datetime]

    @classmethod
    async def of(cls, db: AsyncSession, project_id: uuid.UUID) -> "Reader":
        """Return the one of a project."""
        project = await db.get_one(Project, project_id)
        return cls(
            await checker_for(db, project),
            workflow_of(project).labels_per_item,
            await asked_since(db, project.ontology_version_id),
        )

    async def read(self, db: AsyncSession, task_ids: Sequence[uuid.UUID]) -> list[Compared]:
        """Return the tasks that two people or more labeled.

        Whoever was asked because the first ones disagree does not count. They see only the
        hardest items, and with them the number would rise without better work.
        """
        were_asked = select(Submission.task_id).where(
            Submission.task_id.in_(task_ids), Submission.action == "ask_more"
        )
        more = set((await db.scalars(were_asked)).all())
        attempts = select(
            Assignment.id,
            Assignment.task_id,
            Assignment.user_id,
            Assignment.origin,
            Assignment.submitted_at,
            began_with_suggestions(Assignment).label("saw_suggestions"),
        ).where(
            Assignment.task_id.in_(task_ids),
            Assignment.stage == Stage.ANNOTATE,
            Assignment.state == AssignmentState.SUBMITTED,
        )
        by_task: dict[uuid.UUID, list[Row[Any]]] = defaultdict(list)
        for a in await db.execute(attempts.order_by(Assignment.id)):
            if a.task_id not in more or len(by_task[a.task_id]) < self.people:
                by_task[a.task_id].append(a)
        by_task = {task_id: some for task_id, some in by_task.items() if len(some) > 1}
        labels = await labels_by_set(db, [a.id for some in by_task.values() for a in some])
        items = await self._items(db, list(by_task))
        return [
            Compared(
                task_id,
                items[task_id].key,
                tuple(items[task_id][2:-1]),
                items[task_id].duration_ms,
                items[task_id].content,
                [
                    Opinion(
                        str(a.user_id),
                        said := labels.get(a.id, []),
                        nothing_ticked(
                            self.checker,
                            said,
                            items[task_id].content,
                            self.since,
                            a.submitted_at,
                            is_from_file=a.origin is not None,
                        ),
                        a.saw_suggestions,
                        a.submitted_at,
                    )
                    for a in some
                ],
            )
            for task_id, some in by_task.items()
        ]

    async def _items(
        self, db: AsyncSession, task_ids: Sequence[uuid.UUID]
    ) -> dict[uuid.UUID, Row[Any]]:
        """Return the name, the size and the content of items, which only some questions need."""
        needs_content = any(
            q.scope == "criterion"
            or (q.type == "multiselect" and not q.required and q.scope != "item")
            for q in self.checker.schema.questions
        )
        size = Item.width, Item.height, Item.duration_ms, Item.frame_count, Item.page_count
        query = (
            select(
                Task.id,
                Item.key,
                *(func.coalesce(column, 0).label(column.key) for column in size),
                func.coalesce(func.pg_column_size(Item.content), 0),
                (Item.content if needs_content else null()).label("content"),
            )
            .join(Item, Item.id == Task.item_id)
            .where(Task.id.in_(task_ids))
        )
        return {row.id: row for row in await db.execute(query)}


def _tally_all(tally: Tally, readings: Readings, items: Iterable[Compared]) -> None:
    for item in items:
        labels = {o.user_id: o.labels for o in item.opinions}
        readings.add(item.task_id, item.key, item.content, labels)
        tally.add(
            labels,
            nothing_ticked={o.user_id: o.nothing_ticked for o in item.opinions},
            size=item.size,
            duration_ms=item.duration_ms,
            saw_suggestions=any(o.saw_suggestions for o in item.opinions),
            content=item.content,
        )


async def _label_sets(task_ids: Sequence[uuid.UUID]) -> dict[uuid.UUID, dict[str, list[Any]]]:
    """Return the labels of everybody who finished each task, by person."""
    async with session() as db:
        attempts = await db.execute(
            select(Assignment.id, Assignment.task_id, Assignment.user_id).where(
                Assignment.task_id.in_(task_ids),
                Assignment.stage == Stage.ANNOTATE,
                Assignment.state == AssignmentState.SUBMITTED,
            )
        )
        rows = attempts.all()
        labels = await labels_by_set(db, [a.id for a in rows])
    found: dict[uuid.UUID, dict[str, list[Any]]] = defaultdict(dict)
    for a in rows:
        found[a.task_id][str(a.user_id)] = labels.get(a.id, [])
    return found


# --- What was labeled --------------------------------------------------------------------

# Questions whose answers come from a list are counted by answer.
_CHOICES = ("select", "multiselect", "boolean", "rating", "preference")
# In how many equal parts numbers are counted.
_PARTS = 20


@computes("labels")
async def labels_report(report: Report, progress: Progress) -> dict[str, Any]:
    """Count the final labels of a project by class and by answer."""
    assert report.project_id is not None
    async with session() as db:
        schema = await _schema_of(db, report.project_id)
        counts = await _class_counts(db, report.project_id, schema)
        return counts | {"numbers": await _number_spreads(db, report.project_id, schema)}


async def _number_spreads(
    db: AsyncSession, project_id: uuid.UUID, schema: LabelSchema
) -> list[dict[str, Any]]:
    """Return how the final answers to questions for a number are spread, over the whole scale."""
    asked = [q for q in schema.questions if q.type == "number"]
    if not asked:
        return []
    rows = await db.execute(
        text("""
            WITH said AS MATERIALIZED (
                SELECT a.class_id, CAST(a.data->>'value' AS float8) AS value
                FROM tasks t JOIN annotations a ON a.assignment_id = t.final_assignment_id
                WHERE t.project_id = :project_id AND t.gold IS NULL AND a.class_id = ANY(:asked)
                AND jsonb_typeof(a.data->'value') = 'number'
            ), scales AS (
                SELECT class_id, avg(value) AS mean,
                    least(min(value), min(scale.low)) AS low,
                    greatest(max(value), max(scale.high)) AS high
                FROM said JOIN unnest(CAST(:asked AS text[]), CAST(:lows AS float8[]),
                    CAST(:highs AS float8[])) AS scale (class_id, low, high) USING (class_id)
                GROUP BY class_id
            )
            SELECT class_id, mean, low, high, part, count(*) AS n
            FROM said JOIN scales USING (class_id), LATERAL (SELECT CASE WHEN high > low
                THEN least(floor((value - low) / (high - low) * :parts), :parts - 1)
                ELSE 0 END) AS place (part)
            GROUP BY class_id, mean, low, high, part
        """),
        {
            "project_id": project_id,
            "asked": [q.id for q in asked],
            "lows": [q.min for q in asked],
            "highs": [q.max for q in asked],
            "parts": _PARTS,
        },
    )
    found: dict[str, dict[str, Any]] = {}
    for r in rows:
        spread = found.setdefault(
            r.class_id,
            {
                "question_id": r.class_id,
                "mean": r.mean,
                "low": r.low,
                "high": r.high,
                "counts": [0] * _PARTS,
            },
        )
        spread["counts"][int(r.part)] = r.n
    return list(found.values())


async def _class_counts(
    db: AsyncSession, project_id: uuid.UUID, schema: LabelSchema
) -> dict[str, Any]:
    """Count classes and answers in final labels. Counts from a sample are scaled up."""
    choices = [q.id for q in schema.questions if q.type in _CHOICES]
    finished = select(func.count()).where(
        Task.project_id == project_id,
        Task.final_assignment_id.is_not(None),
        Task.gold.is_(None),
    )
    total = await db.scalar(finished) or 0
    rows = await db.execute(
        text("""
            WITH final AS MATERIALIZED (
                SELECT id, final_assignment_id FROM tasks
                WHERE project_id = :project_id AND final_assignment_id IS NOT NULL AND gold IS NULL
                ORDER BY uuid_hash_extended(id, 0) LIMIT :limit
            ), uses AS (
                SELECT a.class_id, answer.value, a.task_id, count(*) AS n
                FROM final JOIN annotations a ON a.assignment_id = final.final_assignment_id
                LEFT JOIN LATERAL jsonb_array_elements_text(
                    CASE WHEN a.class_id = ANY(:choices) THEN
                        CASE jsonb_typeof(a.data->'value') WHEN 'array' THEN a.data->'value'
                        ELSE jsonb_build_array(a.data->'value') END
                    END
                ) answer ON true
                GROUP BY a.class_id, answer.value, a.task_id
            )
            SELECT class_id, value, CAST(sum(n) AS bigint) AS count, count(*) AS task_count
            FROM uses GROUP BY class_id, value
        """),
        {
            "project_id": project_id,
            "limit": COUNTED_TASKS,
            "choices": choices,
        },
    )
    steps = {q.id for q in schema.questions if q.type in ("rating", "preference")}
    found: dict[tuple[str, str | None], list[int]] = defaultdict(lambda: [0, 0])
    for r in rows:
        value = str(round(float(r.value))) if r.class_id in steps and r.value else r.value
        found[r.class_id, value][0] += r.count  # 4 and 4.0 are the same rating
        found[r.class_id, value][1] += r.task_count
    scale = max(total / COUNTED_TASKS, 1)
    counts = [
        {
            "class_id": class_id,
            "value": value,
            "count": round(count * scale),
            "task_count": round(tasks * scale),
        }
        for (class_id, value), (count, tasks) in found.items()
    ]
    return {"counts": counts, "counted_all": scale == 1}


# --- Models ------------------------------------------------------------------------------


@computes("evaluation")
async def evaluation_report(report: Report, progress: Progress) -> dict[str, Any]:
    """Compare the suggestions of one origin with final labels."""
    project_id, params = report.project_id, report.params
    assert project_id is not None
    final = aliased(Assignment)
    # When a model ran twice on a task, its newest suggestions count.
    pairs = (
        select(
            Task.id,
            Task.annotation_count,
            Task.final_assignment_id,
            Assignment.id.label("suggestion_id"),
            somebody_saw_suggestions().label("was_seen"),
        )
        .join(Task, Task.id == Assignment.task_id)
        .join(final, final.id == Task.final_assignment_id)
        .where(
            Assignment.project_id == project_id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == params["origin"],
            Task.state == TaskState.DONE,
            final.stage != Stage.SUGGEST,  # what a model finished says nothing about models
        )
        .ext(distinct_on(Task.id))
        .order_by(Task.id, Assignment.id.desc())
        .subquery()
    )
    async with session() as db:
        schema = await _schema_of(db, project_id)
        counts = select(func.count(), func.count().filter(pairs.c.was_seen))
        total, seen = (await db.execute(counts.select_from(pairs))).one()
        order = shuffled(pairs.c.id)
        sample = select(pairs).order_by(order).limit(EVALUATED_TASKS)
        tasks = (await db.execute(sample)).all()
    evaluator = Evaluator(schema, iou=params["iou"], min_confidence=params["min_confidence"])
    done = 0
    for chunk in chunks(tasks, lambda t: 2 * t.annotation_count):
        async with session() as db:
            ids = [i for t in chunk for i in (t.final_assignment_id, t.suggestion_id)]
            labels = await labels_by_set(db, ids)
        await asyncio.to_thread(_evaluate_all, evaluator, chunk, labels)
        done += len(chunk)
        await progress(done / len(tasks), f"{done:,} of {len(tasks):,} tasks compared")
    found = await asyncio.to_thread(evaluator.result)
    return found | {"total_tasks": total, "seen_tasks": seen}


def _evaluate_all(evaluator: Evaluator, tasks: Sequence[Row[Any]], labels: Labels) -> None:
    for t in tasks:
        final, suggested = labels.get(t.final_assignment_id, []), labels.get(t.suggestion_id, [])
        evaluator.add(str(t.id), final, suggested)


# --- Organizations -----------------------------------------------------------------------


@computes("organization")
async def organization_report(report: Report, progress: Progress) -> dict[str, Any]:
    """Add up the size of every file of an organization."""
    async with session() as db:
        size = select(func.sum(Item.size_bytes)).where(Item.org_id == report.org_id)
        return {"storage_bytes": int(await db.scalar(size) or 0)}


# --- Scoring again -----------------------------------------------------------------------

_SAVE_AGREEMENT = text("""
    UPDATE tasks t SET agreement = new.mean, least_agreement = new.least
    FROM unnest(CAST(:ids AS uuid[]), CAST(:rounds AS int[]), CAST(:means AS float8[]),
        CAST(:least AS float8[])) AS new (id, round, mean, least)
    WHERE t.id = new.id AND t.round = new.round
        AND (t.agreement, t.least_agreement) IS DISTINCT FROM (new.mean, new.least)
""")
# The totals of the day somebody was scored change by as much as their score.
_SAVE_GOLD = text("""
    WITH new AS (
        SELECT * FROM unnest(CAST(:ids AS uuid[]), CAST(:scores AS float8[])) AS new (id, score)
    ), old AS (
        SELECT id, gold_score FROM assignments
        WHERE id = ANY(CAST(:ids AS uuid[])) AND gold_score IS NOT NULL ORDER BY id FOR UPDATE
    ), changed AS (
        UPDATE assignments a SET gold_score = new.score
        FROM new JOIN old USING (id), users u
        WHERE a.id = new.id AND u.id = a.user_id AND old.gold_score <> new.score
        RETURNING a.project_id, a.user_id, a.stage, new.score - old.gold_score AS more,
            CAST(a.submitted_at AT TIME ZONE make_interval(mins => u.utc_offset) AS date) AS day
    )
    UPDATE daily_stats d SET gold_sum = d.gold_sum + c.more
    FROM (
        SELECT project_id, user_id, stage, day, sum(more) AS more
        FROM changed GROUP BY project_id, user_id, stage, day
    ) c
    WHERE (d.project_id, d.user_id, d.stage, d.day) = (c.project_id, c.user_id, c.stage, c.day)
""")


@handler("quality.recompute")
async def recompute(job: Running) -> dict[str, Any]:
    """Score every finished task with several label sets again, and work on gold tasks."""
    assert job.project_id is not None
    async with session() as db:
        schema = await _schema_of(db, job.project_id)
        gold_tasks = select(Task.id).where(
            Task.project_id == job.project_id, Task.gold.is_not(None)
        )
        gold_ids = (await db.scalars(gold_tasks)).all()
        total = await db.scalar(select(func.count()).where(*_shared_tasks(job.project_id))) or 0
    scored = done = 0
    async for tasks in _pages_of_shared_tasks(job.project_id):
        for chunk in chunks(tasks, lambda t: t.annotation_count * t.labels_wanted):
            sets = await _label_sets([t.id for t in chunk])
            found = await asyncio.to_thread(_agreement_of, sets, schema)
            rounds = {t.id: t.round for t in chunk}
            async with session() as db:
                values = {
                    "ids": list(found),
                    "rounds": [rounds[i] for i in found],
                    "means": [a.mean for a in found.values()],
                    "least": [a.least for a in found.values()],
                }
                await db.execute(_SAVE_AGREEMENT, values)
                await db.commit()
            scored, done = scored + len(found), done + len(chunk)
            await job.progress(done / max(total, 1), f"{done:,} of {total:,} tasks scored")
    remaining = iter(gold_ids)
    while some := list(islice(remaining, 100)):
        await _score_gold(some, schema)
    return {"tasks": scored, "gold_tasks": len(gold_ids)}


def _shared_tasks(project_id: uuid.UUID) -> list[ColumnElement[bool]]:
    """Return what makes a task one that several people finished."""
    return [
        Task.project_id == project_id,
        Task.state.in_([TaskState.REVIEW, TaskState.DONE]),
        Task.labels_wanted > 1,
        Task.gold.is_(None),
    ]


async def _pages_of_shared_tasks(project_id: uuid.UUID) -> AsyncIterator[Sequence[Row[Any]]]:
    columns = (Task.id, Task.round, Task.annotation_count, Task.labels_wanted)
    for state in (TaskState.REVIEW, TaskState.DONE):
        after = uuid.UUID(int=0)
        while True:
            query = select(*columns).where(
                *_shared_tasks(project_id), Task.state == state, Task.id > after
            )
            async with session() as db:
                page = (await db.execute(query.order_by(Task.id).limit(5000))).all()
            if not page:
                break
            yield page
            after = page[-1].id


def _agreement_of(
    tasks: dict[uuid.UUID, dict[str, list[Any]]], schema: LabelSchema
) -> dict[uuid.UUID, Agreement]:
    comparer = Comparer(schema)
    return {i: among(list(s.values()), comparer) for i, s in tasks.items() if len(s) > 1}


async def _score_gold(task_ids: Sequence[uuid.UUID], schema: LabelSchema) -> None:
    async with session() as db:
        query = (
            select(Assignment.id, Assignment.task_id, Task.gold)
            .join(Task, Task.id == Assignment.task_id)
            .where(Task.id.in_(task_ids), Assignment.gold_score.is_not(None))
        )
        attempts = (await db.execute(query)).all()
        labels = await labels_by_set(db, [a.id for a in attempts])
        gold = await in_world(db, [(a.task_id, a.gold) for a in attempts])
        scores = [
            against_gold(labels.get(a.id, []), answer, schema)
            for a, answer in zip(attempts, gold, strict=True)
        ]
        await db.execute(_SAVE_GOLD, {"ids": [a.id for a in attempts], "scores": scores})
        await db.commit()
