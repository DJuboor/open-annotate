"""Groups of tasks whose labels need somebody to decide, so that one look settles many of them.

    differ             People said different things about an item.
    unlike_neighbors   The label differs from what most of the closest items on a map have, and
                       more of them than chance would bring together. This also finds mistakes when
                       only one person labels each item. Of several maps, the one counts for a
                       question on which its answers lie together most: who speaks shows in the
                       voice, and what it is about in the words.
    model              A model was sure of another answer than the one that people gave.
    unusual            Items without a label that are unlike everything else in the dataset. That is
                       no decision about a label, so it comes last, once tasks are finished.

Tasks about the same two answers are one group, and with a map, those that lie together: dense or
medium housing in one city is another question than in the next. A task is in one group only, the
first in the order above. Tasks that somebody still has to label, gold and skipped tasks are left
out.

Large groups come first, and those where two answers are taken for each other more often than their
use explains: "anger or annoyance" is a question of its own, while everything is taken for
"neutral" now and then.

This is a report (reports.py), as it reads the labels of a whole project. It keeps which tasks are
in a group; which of them are still open is asked when somebody looks, so a task that was settled a
moment ago no longer counts.
"""

import asyncio
import base64
import json
import math
import uuid
from collections import Counter, defaultdict
from collections.abc import Iterable, Sequence
from dataclasses import dataclass, field
from itertools import accumulate, batched, chain, combinations, pairwise
from statistics import fmean
from typing import Any, Literal

import numpy as np
from numpy.typing import NDArray
from sqlalchemy import (
    ARRAY,
    UUID,
    ColumnElement,
    Integer,
    cast,
    exists,
    func,
    select,
    text,
)
from sqlalchemy.dialects.postgresql import aggregate_order_by
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import undefer

from openannotate_server import maps
from openannotate_server.alike import ways_of
from openannotate_server.areas import near_of
from openannotate_server.batches import resolve, unpack
from openannotate_server.cards import MapItem, comparable
from openannotate_server.db import session
from openannotate_server.differences import Differ, Mixup, in_words
from openannotate_server.errors import Problem
from openannotate_server.evaluation import NONE
from openannotate_server.items import datasets_of
from openannotate_server.labels import Kind as LabelKind
from openannotate_server.labels import LabelSchema, Question
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Dataset,
    DatasetMap,
    MapPoint,
    Project,
    Report,
    Stage,
    Task,
    TaskState,
)
from openannotate_server.quality import chunks, labels_by_set
from openannotate_server.reports import Progress, computes
from openannotate_server.suggestions import somebody_works_on_it
from openannotate_server.tasklist import is_disputed, is_settled, shuffled
from openannotate_server.work import checker_for, dispute_limit, workflow_of

Kind = Literal["differ", "unlike_neighbors", "model", "unusual"]

_GROUPS = 60
_SMALLEST = 3
# Settling a task of the first kind helps most: there are two answers, and one of them is wrong.
_WORTH: dict[str, float] = {"differ": 1, "unlike_neighbors": 0.8, "model": 0.6}
_OTHERS = {
    "differ": "Different answers",
    "unlike_neighbors": "Similar items are called something else",
    "model": "A model says something else",
}
_SEVERAL = "Different answers to several questions"
_BY_CHANCE = 0.1  # of the weight of answers that meet twice as often as by chance
_READ = 50_000
_EXAMINED = 3_000  # disputed tasks with objects, which have to be matched one by one
_CELL = 0.05  # tasks closer than this lie together, as a share of the height of the map
_NEAR_GROUP = 0.15  # and stragglers up to this distance belong to the closest group
_MAJORITY = 0.7  # of the closest items, to say what an item looks like
_LUCK = 0.01  # and the most that so many come together by luck, where most items have that answer
_SURE = 0.7  # a model is sure from here on: above this share of all it said
_ODD = 250  # of 255
_UNUSUAL = 0.01  # share of the items
_CHOICES = ("select", "boolean", "multiselect")
_PAIRS = (*_CHOICES, "rating", "preference")


# --- Which tasks -------------------------------------------------------------------------


def is_open(kind: str, limit: float) -> ColumnElement[bool]:
    """Match tasks that still need the decision that a kind of group is about.

    The limit is dispute_limit of the project.
    """
    if kind == "unusual":
        return Task.gold.is_(None) & (Task.state == TaskState.TODO) & ~somebody_works_on_it()
    labeled = Task.state.in_([TaskState.REVIEW, TaskState.DONE])
    if kind == "differ":
        return labeled & is_disputed(limit)
    return labeled & Task.gold.is_(None) & ~is_settled()


@dataclass(slots=True)
class _Case:
    """A task that needs a decision, and what it is about."""

    task_id: uuid.UUID
    question_id: str | None
    a: Any  # what the sides say, in a form that can be compared
    b: Any
    title: str = ""  # when there are no two sides
    votes: tuple[int, int] = (1, 1)
    at: tuple[int, int] | None = None  # which map, and which of its points


@dataclass
class _Found:
    """What is collected about a project."""

    project: Project
    schema: LabelSchema
    limit: float
    maps: list[DatasetMap]
    of_datasets: list[range]  # which of the maps each dataset has, the one that opens first first
    cases: dict[str, list[_Case]] = field(default_factory=lambda: defaultdict(list))
    taken: set[uuid.UUID] = field(default_factory=set)

    def add(self, kind: Kind, cases: Iterable[_Case]) -> None:
        """Add tasks that are in no group yet."""
        for case in cases:
            if case.task_id not in self.taken:
                self.taken.add(case.task_id)
                self.cases[kind].append(case)


async def maps_of(db: AsyncSession, project: Project) -> list[list[DatasetMap]]:
    """Return the newest maps of every dataset that a project has items of.

    There is one for each way to compare the items. The one that opens first comes first.
    """
    datasets = await db.scalars(
        select(Dataset)
        .where(Dataset.id.in_(datasets_of(project.id)), Dataset.deleted_at.is_(None))
        .order_by(Dataset.id)
    )
    orders = {dataset.id: ways_of(dataset.modalities) for dataset in datasets}
    is_used = exists().where(
        MapPoint.map_id == DatasetMap.id,
        MapPoint.item_id == Task.item_id,
        Task.project_id == project.id,
    )
    there = await maps.newest_in(db, orders, is_used)
    found = []
    for dataset_id, order in orders.items():
        if first := maps.opening(there[dataset_id], order):
            found.append([first, *(m for m in there[dataset_id].values() if m is not first)])
    return found


@computes("doubts")
async def find(report: Report, progress: Progress) -> dict[str, Any]:
    """Find the groups of a project."""
    assert report.project_id is not None
    async with session() as db:
        project = await db.get_one(Project, report.project_id)
        schema = (await checker_for(db, project)).schema
        numbers = [undefer(c) for c in (DatasetMap.places, DatasetMap.near, DatasetMap.oddness)]
        each = await maps_of(db, project)
        made = [
            await db.get_one(DatasetMap, m.id, options=numbers, populate_existing=True)
            for m in chain(*each)
        ]
    of_datasets = [range(*ends) for ends in pairwise(accumulate(map(len, each), initial=0))]
    found = _Found(project, schema, dispute_limit(workflow_of(project)), made, of_datasets)
    await progress(0, "Comparing what people marked")
    close = await _find_different_objects(found) if schema.classes else []
    await progress(0.1, "Comparing what people answered")
    await _find_different_answers(found, progress)
    found.add("differ", close)
    asked = [q for q in schema.questions if q.scope == "item" and q.type in ("select", "boolean")]
    for n, question in enumerate(asked):
        await progress(0.6 + 0.3 * n / len(asked), "Comparing labels with those of similar items")
        for some in of_datasets:
            await _find_unlike_neighbors(found, question, some)
    for question in asked:
        await _find_sure_models(found, question)
    await _find_unusual(found)
    await _place(found)
    groups = await asyncio.to_thread(_group_all, found, report.result or {})
    return {"doubts": groups}


# --- People who differ -------------------------------------------------------------------

_DIFFERENT_ANSWERS = text("""
    WITH people AS (
        SELECT task_id, count(*) AS n FROM assignments
        WHERE task_id = ANY(:ids) AND stage = 'annotate' AND state = 'submitted' GROUP BY task_id
    ), votes AS (
        SELECT w.task_id, q.number, a.data->>'target' AS target,
            CASE WHEN q.id = ANY(:sets) THEN
                (SELECT jsonb_agg(v ORDER BY v) FROM jsonb_array_elements(a.data->'value') v)
            ELSE a.data->'value' END AS value,
            count(*) AS n
        FROM assignments w
        JOIN annotations a ON a.assignment_id = w.id AND a.kind = 'answer'
        JOIN unnest(CAST(:questions AS text[])) WITH ORDINALITY q (id, number) ON q.id = a.class_id
        WHERE w.task_id = ANY(:ids) AND w.stage = 'annotate' AND w.state = 'submitted'
        GROUP BY 1, 2, 3, 4
    ), compared AS (
        SELECT task_id, number, target,
            (array_agg(CAST(value AS text) ORDER BY votes.n DESC, value))[1:2] AS answers,
            (array_agg(votes.n ORDER BY votes.n DESC, value))[1:2] AS counts,
            max(people.n) - sum(votes.n) AS silent,
            -- Of every two people, how many said the same? Where that is enough, nobody has to
            -- decide.
            sum(votes.n ^ 2) + (max(people.n) - sum(votes.n)) ^ 2 - max(people.n)
                < CAST(:limit AS float8) * max(people.n) * (max(people.n) - 1) AS differ
        FROM votes JOIN people USING (task_id)
        GROUP BY task_id, number, target
        HAVING count(*) > 1 OR sum(votes.n) < max(people.n)
    )
    SELECT DISTINCT ON (task_id) task_id, number, answers, counts, silent,
        count(*) FILTER (WHERE differ AND number = ANY(:choices)) OVER (PARTITION BY task_id) > 1
            AS is_several
    FROM compared
    ORDER BY task_id, NOT differ, number, target
""")


async def _find_different_answers(found: _Found, progress: Progress) -> None:
    """Find the first question of each disputed task that people answered too differently."""
    # Two choices are the same or not. Points on a scale can be close, and texts always differ.
    asked = sorted(
        found.schema.questions, key=lambda q: (q.type not in _PAIRS, q.type not in _CHOICES)
    )
    if not asked:
        return
    titles = found.schema.titles
    is_wanted = [Task.project_id == found.project.id, is_open("differ", found.limit)]
    ids = await resolve(select(Task.id).where(*is_wanted).order_by(Task.id))
    values = {
        "questions": [q.id for q in asked],
        "sets": [q.id for q in asked if q.type == "multiselect"],
        "limit": found.limit,
        # Those that depend on another question are settled with it.
        "choices": [n for n, q in enumerate(asked, 1) if q.type in _CHOICES and not q.show_if],
    }
    for start in range(0, len(ids), _READ * 16):
        async with session() as db:
            part = unpack(ids[start : start + _READ * 16])
            rows = (await db.execute(_DIFFERENT_ANSWERS, values | {"ids": part})).all()
        found.add("differ", (_different(asked[r.number - 1], r, titles) for r in rows))
        await progress(
            0.1 + 0.5 * start / len(ids), f"{start // 16:,} of {len(ids) // 16:,} compared"
        )


def _different(q: Question, row: Any, titles: dict[str, str]) -> _Case:
    if row.is_several:  # deciding one of them would settle the others unseen
        return _Case(row.task_id, None, None, None, _SEVERAL)
    if q.type not in _PAIRS:
        return _Case(row.task_id, q.id, None, None, f"Different answers to “{titles[q.id]}”")
    said = [
        (comparable(q, json.loads(value)), n)
        for value, n in zip(row.answers, row.counts, strict=True)
    ]
    if len(said) < 2:
        said.append((None, int(row.silent)))
    said.sort(key=lambda s: _order_of(q, s[0]))
    (a, votes_a), (b, votes_b) = said
    return _Case(row.task_id, q.id, _fixed(a), _fixed(b), votes=(votes_a, votes_b))


def _order_of(q: Question, value: Any) -> tuple[int, Any]:
    """Put the two sides of a group in the order of the label schema, no answer last."""
    if value is None:
        return 1, 0
    if q.type == "boolean":
        return 0, not value
    if q.options:
        places = {o.id: n for n, o in enumerate(q.options)}
        chosen = value if isinstance(value, list) else [value]
        return 0, [places.get(v, len(places)) for v in chosen]
    return 0, value


def _fixed(value: Any) -> Any:
    return tuple(value) if isinstance(value, list) else value


async def _find_different_objects(found: _Found) -> list[_Case]:
    """Find the class that people marked differently most, in disputed tasks.

    This comes before their answers: whoever settles an answer keeps the objects of one person, and
    nobody would look at the boxes that only somebody else drew. Of many tasks only some are
    compared. The others are in no group until those are decided.

    Returns:
        The tasks where people marked almost the same, for when they do not differ in an answer.
    """
    differ = Differ(found.schema)
    has_objects = exists().where(
        Annotation.assignment_id == Assignment.id,
        Assignment.task_id == Task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
        Annotation.kind != LabelKind.ANSWER,
    )
    async with session() as db:
        columns = (Task.id, Task.annotation_count, Task.labels_wanted)
        query = select(*columns).where(
            Task.project_id == found.project.id, is_open("differ", found.limit), has_objects
        )
        rows = (await db.execute(query.order_by(shuffled()))).all()
    close: list[_Case] = []
    for chunk in chunks(rows[:_EXAMINED], lambda t: t.annotation_count * max(t.labels_wanted, 2)):
        async with session() as db:
            attempts = (
                await db.execute(
                    select(Assignment.id, Assignment.task_id)
                    .where(
                        Assignment.task_id.in_([t.id for t in chunk]),
                        Assignment.stage == Stage.ANNOTATE,
                        Assignment.state == AssignmentState.SUBMITTED,
                    )
                    .order_by(Assignment.id)
                )
            ).all()
            labels = await labels_by_set(db, [a.id for a in attempts])
        sets: dict[uuid.UUID, list[Any]] = defaultdict(list)
        for a in attempts:
            sets[a.task_id].append(labels.get(a.id, []))
        cases = await asyncio.to_thread(
            lambda sets=sets: [c for i, s in sets.items() if (c := _marked(differ, i, s))]
        )
        found.add("differ", (case for case, agree in cases if agree < found.limit))
        close += [case for case, agree in cases if agree >= found.limit]
    found.taken.update(r.id for r in rows[_EXAMINED:])
    return close


def _marked(differ: Differ, task_id: uuid.UUID, sets: Sequence[Any]) -> tuple[_Case, float] | None:
    """Return what people marked differently most often: a class, or where its things are.

    With it comes how much they agree about everything they marked.
    """
    agree: list[float] = []
    mixups: Counter[Mixup] = Counter()
    people: dict[tuple[Mixup, str], set[int]] = defaultdict(set)
    overlaps: dict[str, list[float]] = defaultdict(list)
    for i, j in combinations(range(len(sets)), 2):
        compared = differ.compare(sets[i], sets[j])
        agree.append(compared.marked)
        for m, n in compared.mixups.items():
            if m.question_id in differ.questions:
                continue
            one = Mixup(m.question_id, *sorted((m.a, m.b), key=lambda v: (v == NONE, v)))
            mixups[one] += n
            people[one, m.a].add(i)
            people[one, m.b].add(j)
        for row in compared.rows:
            if not row.is_answer and row.score < 1:
                overlaps[row.class_id].append(row.score)
    # The same thing under two names says more than one that somebody did not mark at all.
    named = [m for m in mixups if NONE not in (m.a, m.b)] or list(mixups)
    if named:
        m = min(named, key=lambda m: (-mixups[m], m.a, m.b))
        votes = (len(people[m, m.a]), len(people[m, m.b]))
        a, b = (None if v == NONE else v for v in (m.a, m.b))
        return _Case(task_id, None, a, b, m.question_id or "", votes), fmean(agree)
    if not overlaps:
        return None
    worst = min(overlaps, key=lambda c: (sum(overlaps[c]) / len(overlaps[c]), c))
    title = f"Where are the edges of “{differ.marks[worst]}”?"
    return _Case(task_id, None, None, None, title), fmean(agree)


# --- Labels that others do not have ------------------------------------------------------

# The final answer to a question, or while a task is in review, the one most people gave.
_GIVEN = """
    given AS (
        SELECT t.id, t.item_id, a.data->>'value' AS value
        FROM tasks t JOIN annotations a ON a.assignment_id = t.final_assignment_id
        WHERE t.project_id = :project_id AND t.state = 'done' AND t.gold IS NULL
            AND a.class_id = :question AND a.kind = 'answer'
        UNION ALL (
            SELECT DISTINCT ON (t.id) t.id, t.item_id, a.data->>'value'
            FROM tasks t
            JOIN assignments w ON w.task_id = t.id AND w.stage = 'annotate'
                AND w.state = 'submitted'
            JOIN annotations a ON a.assignment_id = w.id
            WHERE t.project_id = :project_id AND t.state = 'review' AND t.gold IS NULL
                AND a.class_id = :question AND a.kind = 'answer'
            GROUP BY t.id, a.data->>'value' ORDER BY t.id, count(*) DESC, a.data->>'value'
        )
    )
"""


def _values_of(q: Question) -> list[Any]:
    return [True, False] if q.type == "boolean" else [o.id for o in q.options]


def _as_text(value: Any) -> str:
    return value if isinstance(value, str) else json.dumps(value)


async def _find_unlike_neighbors(found: _Found, q: Question, some: Sequence[int]) -> None:
    """Find items of a dataset whose answer most of the closest items do not have.

    Of some maps, this looks at the one on which the same answers lie together most.
    """
    values = _values_of(q)
    answers_on = {n: await _answers_on(found, q, found.maps[n]) for n in some}
    number = some[0]
    if len(some) > 1:
        together = [
            await asyncio.to_thread(lie_with_the_same, near_of(found.maps[n]), answers)
            for n, answers in answers_on.items()
        ]
        number = some[int(np.argmax(together))]
    made, answers = found.maps[number], answers_on[number]
    unlike, says, votes = await asyncio.to_thread(unlike_neighbors, near_of(made), answers)
    by_point = {
        int(n): (int(says), int(votes)) for n, says, votes in zip(unlike, says, votes, strict=True)
    }
    for part in batched(by_point, _READ):
        async with session() as db:
            rows = await db.execute(
                select(Task.id, MapPoint.n)
                .join(MapPoint, MapPoint.item_id == Task.item_id)
                .where(
                    MapPoint.map_id == made.id,
                    MapPoint.n == func.any(cast(list(part), ARRAY(Integer))),
                    Task.project_id == found.project.id,
                    is_open("unlike_neighbors", found.limit),
                )
                .order_by(MapPoint.n)
            )
            found.add(
                "unlike_neighbors",
                (
                    _Case(i, q.id, values[answers[n]], values[by_point[n][0]],
                          votes=(1, by_point[n][1]), at=(number, n))
                    for i, n in rows
                ),
            )  # fmt: skip


async def _answers_on(found: _Found, q: Question, made: DatasetMap) -> NDArray[np.int32]:
    """Return the number of the answer that each point of a map has, or -1."""
    async with session() as db:
        # Packed into two values, a million answers arrive without creating an object for each.
        row = await db.execute(
            text(f"""
                WITH {_GIVEN}
                SELECT string_agg(int4send(p.n), '') AS n,
                    string_agg(int4send(v.number::int - 1), '') AS answers
                FROM given
                JOIN map_points p ON p.map_id = :map_id AND p.item_id = given.item_id
                JOIN unnest(CAST(:values AS text[])) WITH ORDINALITY v (value, number)
                    ON v.value = given.value
            """),  # noqa: S608
            {
                "project_id": found.project.id,
                "question": q.id,
                "map_id": made.id,
                "values": [_as_text(v) for v in _values_of(q)],
            },
        )
        n, given = (np.frombuffer(part or b"", ">i4") for part in row.one())
    answers = np.full(made.count, -1, np.int32)
    answers[n] = given
    return answers


def lie_with_the_same(near: NDArray[np.int64], answers: NDArray[np.int32]) -> float:
    """Return how many more of the closest points have the same answer than of all points.

    That is the share for each point, added up, so a map without most of the items gets little.

    Args:
        near: The closest points of every point. The number after the last point is nobody.
        answers: The number of the answer of every point, or -1.
    """
    padded = np.append(answers, -1)
    labeled = np.flatnonzero(answers >= 0)
    shares = (np.bincount(answers[labeled]) - 1) / max(len(labeled) - 1, 1)
    total = 0.0
    for start in range(0, len(labeled), _READ):
        points = labeled[start : start + _READ]
        around, own = padded[near[points]], answers[points]
        known = (around >= 0).sum(1)
        same = (around == own[:, None]).sum(1)
        total += float((same[known > 0] / known[known > 0] - shares[own[known > 0]]).sum())
    return total


def unlike_neighbors(
    near: NDArray[np.int64], answers: NDArray[np.int32]
) -> tuple[NDArray[np.int64], NDArray[np.int32], NDArray[np.int64]]:
    """Find points whose answer differs from what a clear majority of the closest points have.

    Args:
        near: The closest points of every point. The number after the last point is nobody.
        answers: The number of the answer of every point, or -1.

    Returns:
        The points, what those around them say, and how many of these do.
    """
    padded = np.append(answers, -1)
    found, says, votes = [], [], []
    labeled = np.flatnonzero(answers >= 0)
    # Each answer's share of all other points, seen from one that has another answer.
    shares = np.bincount(answers[labeled]) / max(len(labeled) - 1, 1)
    for start in range(0, len(labeled), _READ):
        points = labeled[start : start + _READ]
        around = padded[near[points]]
        known = (around >= 0).sum(1)
        most, best = np.zeros(len(points), np.int64), np.full(len(points), -1, np.int32)
        for column in around.T:
            same = np.where(column >= 0, (around == column[:, None]).sum(1), 0)
            better = same > most
            most[better], best[better] = same[better], column[better]
        clear = (most >= _SMALLEST) & (most >= _MAJORITY * known) & (best != answers[points])
        clear[clear] = _luck(most[clear], known[clear], shares[best[clear]]) <= _LUCK
        found.append(points[clear])
        says.append(best[clear])
        votes.append(most[clear])
    if not found:
        return np.empty(0, np.int64), np.empty(0, np.int32), np.empty(0, np.int64)
    return np.concatenate(found), np.concatenate(says), np.concatenate(votes)


def _luck(
    hits: NDArray[np.int64], tries: NDArray[np.int64], share: NDArray[np.float64]
) -> NDArray[np.float64]:
    """Return how often as many hits or more come up by luck, when each try is one at this share."""
    every = range(int(tries.max(initial=0)) + 1)
    ways = np.array([[math.comb(n, k) for k in every] for n in every])
    total = np.zeros(len(hits))
    for k in every:
        chance = ways[tries, k] * share**k * (1 - share) ** np.maximum(tries - k, 0)
        total += np.where(k >= hits, chance, 0)
    return total


async def _find_sure_models(found: _Found, q: Question) -> None:
    """Find tasks where a model gave another answer, among those it is surest of."""
    values = {_as_text(v): v for v in _values_of(q)}
    async with session() as db:
        rows = await db.execute(
            text(f"""
                WITH {_GIVEN}, said AS (
                    SELECT DISTINCT ON (w.task_id)
                        w.task_id, w.origin, a.data->>'value' AS value, a.confidence
                    FROM assignments w JOIN annotations a ON a.assignment_id = w.id
                    WHERE w.project_id = :project_id AND w.stage = 'suggest'
                        AND a.class_id = :question AND a.kind = 'answer'
                        AND a.confidence IS NOT NULL
                    ORDER BY w.task_id, w.id DESC
                ), sure AS (
                    SELECT origin,
                        percentile_disc(:sure) WITHIN GROUP (ORDER BY confidence) AS enough
                    FROM said GROUP BY origin
                )
                SELECT given.id, given.value AS given, said.value AS said
                FROM said JOIN sure USING (origin) JOIN given ON given.id = said.task_id
                WHERE said.confidence >= sure.enough AND said.value <> given.value
                ORDER BY said.confidence DESC, given.id
            """),  # noqa: S608
            {"project_id": found.project.id, "question": q.id, "sure": _SURE},
        )
        differing = {
            r.id: (values[r.given], values[r.said])
            for r in rows
            if r.given in values and r.said in values
        }
        still: set[uuid.UUID] = set()
        for part in batched(differing, _READ):
            is_wanted = Task.id == func.any(cast(list(part), ARRAY(UUID)))
            still.update(
                await db.scalars(select(Task.id).where(is_wanted, is_open("model", found.limit)))
            )
    found.add("model", (_Case(i, q.id, a, b) for i, (a, b) in differing.items() if i in still))


async def _find_unusual(found: _Found) -> None:
    """Find the oddest items that nobody has labeled."""
    odd: list[tuple[int, int, _Case]] = []
    async with session() as db:
        count = select(func.count()).where(Task.project_id == found.project.id)
        most = int((await db.scalar(count) or 0) * _UNUSUAL)
        for number, *_ in found.of_datasets:
            oddness = np.frombuffer(found.maps[number].oddness, np.uint8)
            points = np.flatnonzero(oddness >= _ODD).tolist()
            rows = await db.execute(
                select(Task.id, MapPoint.n)
                .join(MapPoint, MapPoint.item_id == Task.item_id)
                .where(
                    MapPoint.map_id == found.maps[number].id,
                    MapPoint.n == func.any(cast(points, ARRAY(Integer))),
                    Task.project_id == found.project.id,
                    is_open("unusual", found.limit),
                )
            )
            title = "Unlike everything else"
            odd += [
                (-int(oddness[n]), n, _Case(i, None, None, None, title, at=(number, n)))
                for i, n in rows
            ]
    odd.sort(key=lambda o: o[:2])
    found.add("unusual", (case for _, _, case in odd[:most]))


async def _place(found: _Found) -> None:
    """Look up where the tasks are that are not on a map yet, on the map that opens first."""
    if not found.maps:
        return
    numbers = {found.maps[number].id: number for number, *_ in found.of_datasets}
    left = {c.task_id: c for cases in found.cases.values() for c in cases if c.at is None}
    async with session() as db:
        for part in batched(left, _READ):
            rows = await db.execute(
                select(Task.id, MapPoint.map_id, MapPoint.n)
                .join(MapPoint, MapPoint.item_id == Task.item_id)
                .where(
                    Task.id == func.any(cast(list(part), ARRAY(UUID))),
                    MapPoint.map_id.in_(numbers),
                )
            )
            for task_id, map_id, n in rows:
                left[task_id].at = numbers[map_id], n


# --- Groups ------------------------------------------------------------------------------


@dataclass
class _Group:
    """Tasks that need the same decision."""

    kind: str
    cases: list[_Case]  # the clearest examples first
    others: str = ""  # the title, when the tasks are about different things
    times: float | None = None  # as often as the use of both answers explains

    @property
    def about(self) -> list[Any]:
        """Return what tells the question of this group from others, as it is stored."""
        first = self.cases[0]
        if self.others:
            return [self.kind, "others"]
        return json.loads(json.dumps([self.kind, first.question_id, first.a, first.b, first.title]))


def times_expected(cases: Iterable[_Case]) -> dict[tuple[Any, Any, Any], float]:
    """Return how often two answers meet, over how often they would if they met by chance.

    Chance knows how often each answer is part of a pair, and nothing else about it. So 1 says that
    two answers meet because both are frequent, and 5 that people confuse these two.
    """
    pairs = Counter((c.question_id or c.title, c.a, c.b) for c in cases)
    total: Counter[Any] = Counter()
    used: Counter[tuple[Any, Any]] = Counter()
    for (asked, a, b), n in pairs.items():
        total[asked] += n
        used[asked, a] += n
        used[asked, b] += n
    return {
        (asked, a, b): n * 2 * total[asked] / (used[asked, a] * used[asked, b])
        for (asked, a, b), n in pairs.items()
    }


def by_worth(groups: Iterable[_Group]) -> list[_Group]:
    """Return groups, those first whose decisions help most.

    Their size counts, and how much two answers are confused beyond chance. That only compares
    groups of one kind, so together they weigh as much as all their tasks.
    """
    by_kind: dict[str, list[_Group]] = defaultdict(list)
    for g in groups:
        by_kind[g.kind].append(g)
    worth: dict[int, float] = {}
    for kind, some in by_kind.items():
        weights = [len(g.cases) * max(math.log2(g.times or 2), _BY_CHANCE) for g in some]
        scale = _WORTH[kind] * sum(len(g.cases) for g in some) / sum(weights)
        worth |= {id(g): w * scale for g, w in zip(some, weights, strict=True)}
    found = [g for some in by_kind.values() for g in some]
    return sorted(found, key=lambda g: (-worth[id(g)], json.dumps(g.about)))


def lie_together(places: NDArray[np.float64]) -> NDArray[np.int64]:
    """Number the groups that points form, with -1 for points that are far from all of them.

    Args:
        places: x and y of every point, in heights of the map.
    """
    cells, cell_of = np.unique(np.floor(places / _CELL).astype(int), axis=0, return_inverse=True)
    cell_of = cell_of.ravel()
    numbers = {(int(x), int(y)): n for n, (x, y) in enumerate(cells)}
    group = np.full(len(cells), -1)
    count = 0
    for start in range(len(cells)):
        if group[start] >= 0:
            continue
        waiting = [start]
        group[start] = count
        while waiting:
            x, y = cells[waiting.pop()]
            for other in ((x + i, y + j) for i in (-1, 0, 1) for j in (-1, 0, 1)):
                n = numbers.get((int(other[0]), int(other[1])))
                if n is not None and group[n] < 0:
                    group[n] = count
                    waiting.append(n)
        count += 1
    found = group[cell_of]
    sizes = np.bincount(found, minlength=count)
    large = np.flatnonzero(sizes >= _SMALLEST)
    small = np.flatnonzero(sizes[found] < _SMALLEST)
    if not len(large):
        return np.full(len(places), -1)
    members = [places[found == g] for g in large]
    for n in small:
        close = [float(np.hypot(*(m - places[n]).T).min()) for m in members]
        best = int(np.argmin(close))
        found[n] = large[best] if close[best] <= _NEAR_GROUP else -1
    return found


def _group_all(found: _Found, before: dict[str, Any]) -> list[dict[str, Any]]:
    """Sort the cases into groups, the most useful first."""
    places = [np.frombuffer(m.places, "<u2").reshape(-1, 2) / 65535 for m in found.maps]
    groups: list[_Group] = []
    others: dict[str, list[_Case]] = defaultdict(list)
    for kind, cases in found.cases.items():
        if kind == "unusual":
            continue
        times = times_expected(cases)
        same: dict[Any, list[_Case]] = defaultdict(list)
        for c in cases:
            same[c.question_id, c.a, c.b, c.title, c.at[0] if c.at else None].append(c)
        for (*_, number), some in same.items():
            # Where they lie says nothing when each is about something else.
            if number is None or len(some) < _SMALLEST or some[0].title == _SEVERAL:
                together = {0: some}
            else:
                stretched = places[number] * (found.maps[number].aspect, 1)
                together = _split(some, stretched)
            for label, part in together.items():
                if label < 0 or len(part) < _SMALLEST:
                    others[kind] += part
                else:
                    first = part[0]
                    is_pair = first.a is not None and first.b is not None
                    key = (first.question_id or first.title, first.a, first.b)
                    groups.append(_Group(kind, part, times=times[key] if is_pair else None))
    groups = by_worth(groups)
    room = _GROUPS - len(_OTHERS)
    for g in groups[room:]:
        others[g.kind] += g.cases
    groups = groups[:room]
    known = {json.dumps(g.about) for g in groups}
    for kind, title in _OTHERS.items():
        if not (rest := others.get(kind)):
            continue
        about = {json.dumps(_Group(kind, [c]).about) for c in rest}
        if len(about) == 1 and not about & known:
            title = ""  # few or scattered, but about the same, and that says it better
        elif kind == "differ" and any(g.kind == kind for g in groups):
            title = "Other different answers"
        groups.append(_Group(kind, rest, title))
    if unusual := found.cases.get("unusual"):
        groups.append(_Group("unusual", unusual))
    ids = _ids(found.project.id, groups, before)
    return [_described(found, g, group_id, places) for g, group_id in zip(groups, ids, strict=True)]


def _split(cases: list[_Case], places: NDArray[np.float64]) -> dict[int, list[_Case]]:
    """Split cases about the same question by where they lie, those in the middle first."""
    at = places[[c.at[1] for c in cases if c.at]]
    numbers = lie_together(at)
    parts = {}
    for number in np.unique(numbers):
        mine = np.flatnonzero(numbers == number)
        middle = np.median(at[mine], axis=0)
        order = np.argsort(np.hypot(*(at[mine] - middle).T), kind="stable")
        parts[int(number)] = [cases[i] for i in mine[order]]
    return parts


def _ids(project_id: uuid.UUID, groups: Sequence[_Group], before: dict[str, Any]) -> list[str]:
    """Return an id for each group: the one it had, when most of what it had in common is here."""
    old_of: dict[bytes, list[tuple[str, str]]] = defaultdict(list)
    for d in before.get("doubts", []):
        for task_id in batched(base64.b64decode(d["tasks"]), 16):
            old_of[bytes(task_id)].append((json.dumps(d["about"]), d["id"]))
    ids: list[str] = []
    for g in groups:
        about = json.dumps(g.about)
        shared = Counter(
            old_id
            for c in g.cases
            for old_about, old_id in old_of.get(c.task_id.bytes, ())
            if old_about == about and old_id not in ids
        )
        if shared:
            ids.append(shared.most_common(1)[0][0])
            continue
        taken = {*ids, *(d["id"] for d in before.get("doubts", []))}
        numbered = (str(uuid.uuid5(project_id, f"{about} {n}")) for n in range(2 * _GROUPS + 1))
        ids.append(next(i for i in numbered if i not in taken))
    return ids


def _described(
    found: _Found, group: _Group, group_id: str, places: Sequence[NDArray[np.float64]]
) -> dict[str, Any]:
    """Return a group the way the report keeps it."""
    first = group.cases[0]
    sides: list[dict[str, Any]] = []
    title = group.others or first.title
    if not group.others and (first.a is not None or first.b is not None):
        sides, title = _sides(found.schema, group)
    maps = Counter(c.at[0] for c in group.cases if c.at)
    number = maps.most_common(1)[0][0] if maps else None
    x = y = None
    if number is not None and not group.others and group.kind != "unusual":
        spots = places[number][[c.at[1] for c in group.cases if c.at and c.at[0] == number]]
        middle = np.abs(spots - np.median(spots, axis=0)).sum(axis=1).argmin()
        x, y = (float(v) for v in spots[middle])
    return {
        "id": group_id,
        "about": group.about,
        "kind": group.kind,
        "question_id": None if group.others else first.question_id,
        "title": title,
        "sides": sides,
        "map_id": str(found.maps[number].id) if number is not None else None,
        "x": x,
        "y": y,
        "count": len(group.cases),
        "times": group.times,
        "tasks": base64.b64encode(b"".join(c.task_id.bytes for c in group.cases)).decode(),
        # What each task is about, where that is not the same in the whole group.
        "each": [[c.question_id, c.b] for c in group.cases] if group.others else None,
    }


def _sides(schema: LabelSchema, group: _Group) -> tuple[list[dict[str, Any]], str]:
    """Return the two sides of a group with their votes, and its title."""
    first = group.cases[0]
    votes = [sum(c.votes[i] for c in group.cases) for i in (0, 1)]
    question = next((q for q in schema.questions if q.id == first.question_id), None)
    prefix, nothing = "", "Nothing"
    names: list[str | None]
    if question:
        nothing = "No answer"
        names = [None if v is None else _named(question, v) for v in (first.a, first.b)]
        colors = {o.id: o.color for o in question.options}
        is_clear = question.type == "multiselect" and len(schema.questions) == 1
        if question.type != "select" and not is_clear:
            prefix = f"{schema.titles[question.id].rstrip('?:. ')}: "
    elif first.title:  # an attribute of a class
        mixup = Mixup(first.title, *(NONE if v is None else v for v in (first.a, first.b)))
        about, *names = Differ(schema).names_of(mixup)
        prefix, colors, nothing = f"{about}: ", {}, "No answer"
    else:
        classes = {c.id: c for c in schema.classes}
        names = [classes[v].name if v in classes else v for v in (first.a, first.b)]
        if first.a == first.b:  # people who agree that somebody speaks, but not on who
            prefix, names = f"{names[0]}: ", ["The same one", "Another one"]
        colors = {i: c.color for i, c in classes.items()}
    a, b = (n or nothing for n in names)
    title = {
        "differ": f"{prefix}{a} or {_lower(b)}?",
        "unlike_neighbors": f"{prefix}Labeled {a}, but looks like {b}",
        "model": f"{prefix}Labeled {a}, but a model is sure of {b}",
    }[group.kind]
    if prefix and group.kind == "differ":
        title = f"{prefix}{_lower(a)} or {_lower(b)}?"
    return [
        {"value": v, "name": name, "color": colors.get(v), "votes": n}
        for v, name, n in zip((first.a, first.b), (a, b), votes, strict=True)
    ], title


def _named(q: Question, value: Any) -> str:
    return in_words(q, list(value) if isinstance(value, tuple) else value) or "None of them"


def _lower(name: str) -> str:
    """Write a name the way it looks within a sentence. Abbreviations and own names stay."""
    return name if any(c.isupper() for c in name[1:]) else f"{name[:1].lower()}{name[1:]}"


# --- Reading a report --------------------------------------------------------------------


@dataclass(frozen=True)
class State:
    """How many tasks of a group are open, and a few of these."""

    open: int
    some: list[uuid.UUID]


async def groups_in(
    db: AsyncSession, project: Project, result: dict[str, Any] | None
) -> list[dict[str, Any]]:
    """Return the groups of a report that are of use now, see the top of this module."""
    found = result["doubts"] if result else []
    is_done = exists().where(Task.project_id == project.id, Task.state == TaskState.DONE)
    if any(d["kind"] == "unusual" for d in found) and not await db.scalar(select(is_done)):
        return [d for d in found if d["kind"] != "unusual"]
    return found


async def state_of(
    db: AsyncSession, found: Sequence[dict[str, Any]], limit: float, some: int
) -> list[State]:
    """Return how far each group of a report is now."""
    states = [State(0, [])] * len(found)
    for kind in {d["kind"] for d in found}:
        mine = [(n, tasks_in(d)) for n, d in enumerate(found) if d["kind"] == kind]
        ids = [i for _, tasks in mine for i in tasks]
        numbers = [n for n, tasks in mine for _ in tasks]
        given = (
            func.unnest(cast(ids, ARRAY(UUID)), cast(numbers, ARRAY(Integer)))
            .table_valued("id", "number", with_ordinality="place")
            .render_derived()
        )
        examples = func.array_agg(aggregate_order_by(Task.id, given.c.place))[1:some]
        query = (
            select(given.c.number, func.count(), examples)
            .join_from(given, Task, Task.id == given.c.id)
            .where(is_open(kind, limit))
            .group_by(given.c.number)
        )
        for number, count, first in await db.execute(query):
            states[number] = State(count, first)
    return states


def tasks_in(found: dict[str, Any]) -> list[uuid.UUID]:
    """Return the tasks of a group of a report."""
    return unpack(base64.b64decode(found["tasks"]))


def about(found: dict[str, Any]) -> dict[uuid.UUID, tuple[str | None, Any]]:
    """Return the question that each task of a group is about, and what others say it should be.

    That is what similar items or a model say. Between people who differ there is none.
    """
    tasks = tasks_in(found)
    if found["each"] is not None:
        each = [(q, answer) for q, answer in found["each"]]
    else:
        each = [(found["question_id"], found["about"][3])] * len(tasks)
    if found["kind"] == "differ":
        each = [(q, None) for q, _ in each]
    return dict(zip(tasks, each, strict=True))


async def mark_open(db: AsyncSession, project: Project, items: Iterable[MapItem]) -> None:
    """Mark the cards whose tasks are in a group and still need a decision, as last computed."""
    about = {i.task.id: i.task for i in items if i.task}
    result = await db.scalar(
        select(Report.result).where(Report.project_id == project.id, Report.kind == "doubts")
    )
    kinds = defaultdict(set)
    for group in await groups_in(db, project, result) if about else []:
        kinds[group["kind"]].update(about.keys() & set(tasks_in(group)))
    limit = dispute_limit(workflow_of(project))
    for kind, ids in kinds.items():
        if ids:
            still = select(Task.id).where(Task.id.in_(ids), is_open(kind, limit))
            for task_id in await db.scalars(still):
                about[task_id].needs_decision = True


async def count_settled(db: AsyncSession, project_id: uuid.UUID, limit: float) -> int:
    """Count the tasks that people labeled differently and a reviewer has decided."""
    query = select(func.count()).where(
        Task.project_id == project_id,
        Task.gold.is_(None),
        Task.least_agreement < limit,
        is_settled(),
    )
    return await db.scalar(query) or 0


async def page_in(
    db: AsyncSession,
    ids: Sequence[uuid.UUID],
    kind: str,
    limit: float,
    *,
    after: uuid.UUID | None,
    size: int,
    open_only: bool,
) -> tuple[list[Task], bool]:
    """Return a page of the tasks of a group, in their order, and whether more follow."""
    start = 0
    if after:
        try:
            start = ids.index(after) + 1
        except ValueError:
            raise Problem(
                409, "changed", "This group has changed since. Load its first page again"
            ) from None
    given = (
        func.unnest(cast(ids[start:], ARRAY(UUID)))
        .table_valued("id", with_ordinality="place")
        .render_derived()
    )
    query = select(Task).join_from(given, Task, Task.id == given.c.id)
    if open_only:
        query = query.where(is_open(kind, limit))
    found = (await db.scalars(query.order_by(given.c.place).limit(size + 1))).all()
    return list(found[:size]), len(found) > size
