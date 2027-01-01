"""The labels behind the numbers of quality: where people, gold answers and models differ."""

import uuid
from collections import defaultdict
from collections.abc import Iterable
from datetime import date, datetime
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import exists, select
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import differences
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.quality import (
    MIXUPS,
    PICTURED,
    Colors,
    MixupOut,
    UseOut,
    colors_of,
    evaluation_of,
    pictures_of,
)
from openannotate_server.cards import statements
from openannotate_server.db import get_db
from openannotate_server.differences import Differ, Findings, Mixup, Wanted
from openannotate_server.evaluation import NONE, cell_key
from openannotate_server.models import (
    Assignment,
    Item,
    Project,
    Submission,
    Task,
    User,
)
from openannotate_server.schemas import Out, UserRef
from openannotate_server.stats import Period
from openannotate_server.tasklist import TaskRow, task_rows
from openannotate_server.work import checker_for

router = APIRouter(tags=["quality"])
Db = Annotated[AsyncSession, Depends(get_db)]
_GOLD_TASKS = 1000
_RETURNS = 50
# Below this score somebody missed a gold task. Loose boxes stay above it, wrong ones do not.
PASSED = 0.7
_SURE_FROM = 3  # people who have to miss a gold task before its answer is in doubt


class OtherValueOut(Out):
    """What two sides wrote about an object that both marked."""

    name: str | None = Field(description="The attribute, null when there is nothing to choose")
    a: str | None = Field(description="In words, null when that side wrote nothing")
    b: str | None


class DifferenceOut(Out):
    """How two sides compare in one class or question of an item."""

    class_id: str
    name: str
    score: float
    is_answer: bool
    a: str | None = Field(description="An answer in words, null when that side gave none")
    b: str | None
    a_note: str | None = Field(description="The reason written down with it")
    b_note: str | None
    target: str | None = Field(description="The message or response a question is about")
    a_count: int = Field(
        description="Objects of this class, or equal parts where a recording is labeled in those"
    )
    b_count: int
    matched: int = Field(description="How many of those are the same object")
    overlap: float | None = Field(description="How alike the matched objects are placed")
    heading: float | None = Field(
        description="Degrees between the fronts of matched cuboids, on average"
    )
    turned: int = Field(description="Matched cuboids whose fronts are at opposite ends")
    values: list[OtherValueOut] = Field(
        description="What was written differently about the same objects, the first few"
    )
    value_count: int = Field(description="How often that happened in all")


class SideOut(Out):
    """Whose labels these are. A gold answer has the id of its task and no user."""

    assignment_id: uuid.UUID
    user: UserRef | None


class ExampleOut(Out):
    """An item in which two sides differ."""

    task: TaskRow
    a: SideOut
    b: SideOut
    score: float
    count: int = Field(description="How often the mix-up asked for happened here")
    differences: list[DifferenceOut]


class ClassDifference(Out):
    """How two sides compare in one class or question over all items."""

    class_id: str
    name: str
    compared: int = Field(description="Pairs of label sets in which one side used it")
    differed: int
    agreement: float
    only_a: int = Field(description="Objects only side a marked")
    only_b: int


class Differences(Out):
    """What two sides do not agree about, with the clearest examples first."""

    total: int = Field(description="Tasks that can be compared")
    examined: int = Field(description="Tasks that were, a random part of a large project")
    compared: int = Field(description="Pairs of label sets")
    alike: int = Field(description="Pairs without a difference worth talking about")
    classes: list[ClassDifference]
    mixups: list[MixupOut] = Field(description="The most frequent first")
    uses: list[UseOut] = Field(description="Classes and answers that were given at least once")
    examples: list[ExampleOut]


class ReturnOut(Out):
    """Work of somebody that a reviewer sent back, and why."""

    task_id: uuid.UUID
    item_key: str
    comment: str | None
    reviewer: UserRef | None
    created_at: datetime


class GoldAttempt(Out):
    """How one person did on a gold task."""

    user: UserRef
    assignment_id: uuid.UUID
    score: float


class KnownOut(Out):
    """One thing that a known answer says."""

    text: str = Field(description="In words, such as “River” or “3 cars”")
    color: str | None


class GoldTask(Out):
    """A task with a known answer, and how people did."""

    task: TaskRow
    label_count: int
    known: list[KnownOut]
    score: float | None = Field(description="Mean over the people who did it")
    missed: int = Field(description=f"People with a score below {PASSED}")
    is_doubtful: bool = Field(description="Everybody missed it, so its answer may be wrong")
    people: list[GoldAttempt]


class CellTask(Out):
    """A task behind a cell of a confusion matrix."""

    task: TaskRow
    count: int


# --- Helpers -----------------------------------------------------------------------------


async def _by_id(db: AsyncSession, ids: Iterable[uuid.UUID]) -> dict[uuid.UUID, TaskRow]:
    tasks = (await db.scalars(select(Task).where(Task.id.in_(list(ids))))).all()
    return {t.id: t for t in await task_rows(db, tasks)}


async def _examples(db: AsyncSession, found: Findings, limit: int) -> list[ExampleOut]:
    shown = found.examples[:limit]
    tasks = await _by_id(db, (e.task_id for e in shown))
    ids = [s.assignment_id for e in shown for s in (e.a, e.b)]
    authors = select(Assignment.id, User).join(User, User.id == Assignment.user_id)
    users = dict((await db.execute(authors.where(Assignment.id.in_(ids)))).all())

    def side(s: differences.Side, task_id: uuid.UUID) -> SideOut:
        user = users.get(s.assignment_id) if s.assignment_id else None
        return SideOut(
            assignment_id=s.assignment_id or task_id,
            user=UserRef.model_validate(user) if user else None,
        )

    return [
        ExampleOut(
            task=tasks[e.task_id],
            a=side(e.a, e.task_id),
            b=side(e.b, e.task_id),
            score=e.score,
            count=e.count,
            differences=[DifferenceOut.model_validate(r) for r in e.rows],
        )
        for e in shown
        if e.task_id in tasks
    ]


async def _mixups(
    db: AsyncSession, found: Findings, differ: Differ, colors: Colors
) -> list[MixupOut]:
    # Of several choices, one in place of another says more than one that somebody left out.
    several = {q.id for q in differ.questions.values() if q.type == "multiselect"}
    most = sorted(
        found.mixups.most_common(),
        key=lambda row: row[0].question_id in several and NONE in (row[0].a, row[0].b),
    )[:MIXUPS]
    items = [[i for i, _ in found.items[m].most_common(5)] for m, _ in most[:PICTURED]]
    pictures = await pictures_of(db, items) + [[]] * len(most)
    rows = []
    for (m, n), looks in zip(most, pictures, strict=False):
        question, a, b = differ.names_of(m)
        rows.append(
            MixupOut(
                question_id=m.question_id,
                question=question,
                a=m.a,
                b=m.b,
                a_name=a,
                b_name=b,
                a_color=colors.get((m.question_id, m.a)),
                b_color=colors.get((m.question_id, m.b)),
                count=n,
                tasks=len(found.items[m]),
                looks=looks,
            )
        )
    return rows


async def _uses(db: AsyncSession, found: Findings, differ: Differ, colors: Colors) -> list[UseOut]:
    pictures = await pictures_of(db, [found.undisputed(m)[:5] for m in found.uses])
    rows = []
    for ((question_id, value), n), looks in zip(found.uses.items(), pictures, strict=True):
        _, name, _ = differ.names_of(Mixup(question_id, value, value))
        rows.append(
            UseOut(
                question_id=question_id,
                id=value,
                name=name or value,
                color=colors.get((question_id, value)),
                a=n.a,
                b=n.b,
                both=n.both,
                looks=looks,
            )
        )
    return rows


# --- Routes ------------------------------------------------------------------------------


@router.get("/projects/{project_id}/differences")
async def list_differences(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    against: Annotated[
        Literal["people", "final", "gold"],
        Query(description="Compare people with each other, final labels or gold answers"),
    ] = "people",
    user_id: Annotated[uuid.UUID | None, Query(description="Side a")] = None,
    other_id: Annotated[uuid.UUID | None, Query(description="Side b, for two people")] = None,
    task_id: uuid.UUID | None = None,
    class_id: Annotated[str | None, Query(description="Only this class or question")] = None,
    question_id: Annotated[str | None, Query(description="The question of a mix-up")] = None,
    a: Annotated[str | None, Query(description="What side a said, to see a mix-up")] = None,
    b: Annotated[str | None, Query(description="What side b said; - for nothing")] = None,
    since: Annotated[date | None, Query(description="Not for people with each other")] = None,
    until: date | None = None,
    limit: Annotated[int, Query(ge=1, le=60)] = 12,
) -> Differences:
    """Show what two sides do not agree about, and the items that show it best."""
    schema = (await checker_for(db, grant.row)).schema
    wanted = Wanted(
        project_id=grant.row.id,
        against=against,
        user_id=user_id,
        other_id=other_id,
        task_id=task_id,
        class_id=class_id,
        mixup=Mixup(question_id, a, b) if a is not None and b is not None else None,
        since=since,
        until=until,
    )
    found, differ = await differences.find(wanted, schema), Differ(schema)
    colors = colors_of(schema)
    classes = [
        ClassDifference(
            class_id=class_id,
            name=differ.titles[class_id]
            if class_id in differ.questions
            else differ.marks[class_id],
            compared=t.compared,
            differed=t.differed,
            agreement=t.total / t.compared,
            only_a=t.only_a,
            only_b=t.only_b,
        )
        for class_id, t in found.classes.items()
    ]
    return Differences(
        total=found.total,
        examined=found.examined,
        compared=found.compared,
        alike=found.alike,
        classes=sorted(classes, key=lambda c: (c.agreement, c.name)),
        mixups=await _mixups(db, found, differ, colors),
        uses=await _uses(db, found, differ, colors),
        examples=await _examples(db, found, limit),
    )


@router.get("/projects/{project_id}/returns")
async def list_returns(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    user_id: uuid.UUID,
    since: date | None = None,
    until: date | None = None,
) -> list[ReturnOut]:
    """List work of one person that reviewers sent back in a period, newest first."""
    theirs = await db.scalar(select(User.utc_offset).where(User.id == user_id))
    first, after = Period.of(since, until, grant.user).ids(theirs or 0)
    later = aliased(Submission)
    is_undone = exists().where(
        later.task_id == Submission.task_id,
        later.round == Submission.round,
        later.action == "take_back",
        later.id > Submission.id,
    )
    query = (
        select(Submission, Item.key, User)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .join(Task, Task.id == Submission.task_id)
        .join(Item, Item.id == Task.item_id)
        .outerjoin(User, User.id == Submission.user_id)
        .where(
            Submission.project_id == grant.row.id,
            Submission.action == "return",
            ~is_undone,
            Submission.id >= first,
            Submission.id < after,
            Assignment.user_id == user_id,
        )
        .order_by(Submission.id.desc())
        .limit(_RETURNS)
    )
    return [
        ReturnOut(
            task_id=event.task_id,
            item_key=key,
            comment=event.comment,
            reviewer=UserRef.model_validate(user) if user else None,
            created_at=event.created_at,
        )
        for event, key, user in await db.execute(query)
    ]


@router.get("/projects/{project_id}/gold")
async def list_gold_tasks(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)], db: Db
) -> list[GoldTask]:
    """List the tasks with known answers, those that people miss most first."""
    schema = (await checker_for(db, grant.row)).schema
    query = select(Task).where(Task.project_id == grant.row.id, Task.gold.is_not(None))
    tasks = (await db.scalars(query.order_by(Task.id.desc()).limit(_GOLD_TASKS))).all()
    attempts = await db.execute(
        select(Assignment, User)
        .join(User, User.id == Assignment.user_id)
        .where(Assignment.task_id.in_([t.id for t in tasks]), Assignment.gold_score.is_not(None))
        .order_by(Assignment.gold_score, User.name)
    )
    people: dict[uuid.UUID, list[GoldAttempt]] = defaultdict(list)
    for attempt, user in attempts:
        people[attempt.task_id].append(
            GoldAttempt(
                user=UserRef.model_validate(user),
                assignment_id=attempt.id,
                score=attempt.gold_score,
            )
        )
    found = []
    for task, row in zip(tasks, await task_rows(db, tasks), strict=True):
        scores = [p.score for p in people[task.id]]
        missed = sum(s < PASSED for s in scores)
        found.append(
            GoldTask(
                task=row,
                label_count=len(task.gold or []),
                known=[
                    KnownOut(text=said.text, color=said.color)
                    for _, said in statements(task.gold or [], schema)
                ],
                score=sum(scores) / len(scores) if scores else None,
                missed=missed,
                is_doubtful=missed == len(scores) >= _SURE_FROM,
                people=people[task.id],
            )
        )
    return sorted(found, key=lambda g: 2 if g.score is None else g.score)


@router.get("/projects/{project_id}/evaluation/tasks")
async def list_confused_tasks(
    grant: Annotated[Grant[Project], allow(Project, P.ANALYTICS_READ)],
    db: Db,
    origin: str,
    truth: Annotated[str, Query(description="The class or answer of people; - for nothing")] = NONE,
    said: Annotated[str, Query(description="What the model said; - for nothing")] = NONE,
    question_id: Annotated[str | None, Query(description="For answers to a question")] = None,
    iou: Annotated[float, Query(gt=0, le=1)] = 0.5,
    min_confidence: Annotated[float, Query(ge=0, le=1)] = 0.0,
) -> list[CellTask]:
    """List the tasks behind a cell of a confusion matrix, at most 30, where it happened most."""
    report = await evaluation_of(db, grant.row, origin, iou, min_confidence)
    cells = (report.result or {}).get("cells", {})
    counts = {uuid.UUID(i): n for i, n in cells.get(cell_key(question_id, truth, said), [])}
    tasks = await _by_id(db, counts)
    return [CellTask(task=tasks[i], count=n) for i, n in counts.items() if i in tasks]
