"""The task engine: who works on what, and when labels become final.

    todo ──submit──▶ review ──accept──▶ done
     ▲                 │
     └─────return──────┘        skip: todo ▶ skipped        reopen: done, skipped ▶ todo

open_slots counts how many people may still take a task in its current state. Taking a task uses
a slot; giving it back frees it. A slot taken from the queue is held under a lease that every
save renews, so work somebody walked away from returns to the queue by itself. Work handed out
by a manager or sent back by a reviewer stays reserved. A model that is sure enough can finish a
task without anybody, see firstpass.py.

Everything here runs in the caller's transaction. Whatever changes a task locks its row first,
so two requests about one task happen one after the other. Rows are always locked in the same
order, so that no two requests wait for each other: tasks by their ids, then assignments by theirs,
then the totals of people. Saving alone locks only the assignment.
"""

import asyncio
import hashlib
import json
import random
import uuid
from collections import Counter, defaultdict
from collections.abc import Collection, Iterable, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from types import EllipsisType, SimpleNamespace
from typing import Any, Protocol

from sqlalchemy import (
    ColumnElement,
    Date,
    ScalarSelect,
    and_,
    case,
    cast,
    delete,
    exists,
    false,
    func,
    insert,
    inspect,
    literal,
    or_,
    select,
    text,
    true,
    tuple_,
    update,
)
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased
from sqlalchemy.orm.attributes import flag_modified

from openannotate_server import agreement, conversations, learned
from openannotate_server.access import P, who_can
from openannotate_server.checks import Label, Missing, SchemaChecker, is_empty
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import emit
from openannotate_server.labels import Kind, LabelSchema, reason
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    DailyStat,
    Item,
    Membership,
    OntologyVersion,
    Project,
    Source,
    Stage,
    Submission,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.poses import in_world
from openannotate_server.queue import periodic
from openannotate_server.schemas import AnswerIn, Workflow

# Work in these states is the person's to change. Only ACTIVE runs out.
OPEN = (AssignmentState.ACTIVE, AssignmentState.ASSIGNED, AssignmentState.RETURNED)
STATE_FOR = {Stage.ANNOTATE: TaskState.TODO, Stage.REVIEW: TaskState.REVIEW}
# Somebody has looked at the task. The one after it is taken ahead, and has neither yet.
OPENED = or_(Assignment.version > 0, Assignment.active_ms > 0)
# For so long, a task that somebody gave back is offered to them only when nothing else is left.
LATER = timedelta(minutes=30)
# Without a limit of its own, a project calls it disagreement when two people share less than half.
_DISAGREE = 0.5
# The origin of labels that a person gave to a whole area of a map at once, see areas.py. They are
# kept like the suggestions of a model, but nothing that people read may call them that.
BY_AREA = "Labeled by area"
# What the history says when a task got what everybody's answers together say, see combining.py.
BY_EVERYBODY = "From everybody's answers"
# The origin of a model's suggestions after people decided about some of its objects one by one,
# see objects.py. What the model said itself stays beside them, as it was.
CHECKED = "Checked object by object"
# What the history says when a manager opened a task again without saying what needs to change.
REOPENED = "Reopened"


# --- Lookups -----------------------------------------------------------------------------


_checkers: dict[uuid.UUID, SchemaChecker] = {}


async def checker_for(db: AsyncSession, project: Project) -> SchemaChecker:
    """Return the checker of a project's label schema.

    Published versions never change, so every request but the first finds it in memory. With
    thousands of classes, reading and parsing a schema takes longer than saving labels.
    """
    version_id = project.ontology_version_id
    if version_id not in _checkers:
        version = await db.get_one(OntologyVersion, version_id)
        if len(_checkers) >= 256:
            del _checkers[next(iter(_checkers))]
        _checkers[version_id] = SchemaChecker(LabelSchema.model_validate(version.label_schema))
    return _checkers[version_id]


def has_something_to_label(project: Project, schema: LabelSchema) -> bool:
    """Return whether people can say anything in its tasks. A conversation is enough for that."""
    parts = (schema.classes, schema.questions, schema.relations)
    return any(parts) or bool(project.workflow.get("talk"))


def workflow_of(project: Project) -> Workflow:
    """Return a project's workflow settings with defaults filled in."""
    return Workflow.model_validate(project.workflow)


async def lock_task(db: AsyncSession, task_id: uuid.UUID) -> Task:
    """Lock a task and return its current state."""
    found = await lock_tasks(db, [task_id])
    if not found:
        raise Problem(404, "not_found", "Task not found")
    return found[0]


async def own_assignment(
    db: AsyncSession, task_id: uuid.UUID, user_id: uuid.UUID, stage: Stage, *, lock: bool = False
) -> Assignment | None:
    """Return a person's work on a task, which is what lets them open it."""
    query = select(Assignment).where(
        Assignment.task_id == task_id, Assignment.user_id == user_id, Assignment.stage == stage
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    return await db.scalar(query)


async def labels_of(db: AsyncSession, assignment: Assignment) -> list[Annotation]:
    """Return the labels of an assignment, which may still be those it is based on."""
    return (await labels_of_all(db, [assignment]))[assignment.id]


def _holder_of(assignment: Assignment) -> uuid.UUID:
    """Return whose labels an assignment has: its own, or those it is still identical to."""
    return (assignment.based_on if assignment.version == 0 else None) or assignment.id


async def labels_of_all(
    db: AsyncSession, assignments: Collection[Assignment]
) -> dict[uuid.UUID, list[Annotation]]:
    """Return the labels of each assignment, by its id."""
    sources = {a.id: _holder_of(a) for a in assignments}
    query = select(Annotation).where(Annotation.assignment_id.in_(set(sources.values())))
    found: defaultdict[uuid.UUID, list[Annotation]] = defaultdict(list)
    for label in await db.scalars(query.order_by(Annotation.created_at, Annotation.id)):
        found[label.assignment_id].append(label)
    return {i: found[source] for i, source in sources.items()}


async def label_sets(
    db: AsyncSession, task_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, list[Assignment]]:
    """Return the finished attempts people made at each task."""
    query = select(Assignment).where(
        Assignment.task_id.in_(task_ids),
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state == AssignmentState.SUBMITTED,
    )
    found: dict[uuid.UUID, list[Assignment]] = {i: [] for i in task_ids}
    for assignment in await db.scalars(query.order_by(Assignment.id)):
        found[assignment.task_id].append(assignment)
    return found


async def _flush(db: AsyncSession) -> None:
    """Write what changed in tasks and assignments, with one statement for all rows of a table.

    The session writes only the columns that changed in a row, and needs another statement
    whenever these are not the same as in the row before.
    """
    for model in (Task, Assignment):
        rows = [row for row in db.dirty if isinstance(row, model)]
        changed = {
            attribute.key
            for row in rows
            for attribute in inspect(row).attrs
            if attribute.key != "updated_at" and attribute.history.has_changes()
        }
        for row in rows:
            for column in changed:
                flag_modified(row, column)
    await db.flush()


# --- Taking work -------------------------------------------------------------------------


def _lease(project: Project) -> datetime:
    return datetime.now(UTC) + timedelta(minutes=workflow_of(project).lease_minutes)


def _draw(task_id: uuid.UUID, purpose: str = "") -> int:
    """Return a number from 0 to 99 for a task. It never changes, so neither do choices by it."""
    digest = hashlib.sha256(task_id.bytes + purpose.encode()).digest()
    return int.from_bytes(digest[:4]) % 100


def is_blind(project: Project, task_id: uuid.UUID) -> bool:
    """Return whether people label a task without seeing what a model suggested for it."""
    return blind_from(task_id) < workflow_of(project).blind_percent


def blind_from(task_id: uuid.UUID) -> int:
    """Return from which blind_percent on, less one, a task is among those: 0 to 99."""
    return _draw(task_id, "blind")


async def _newest(
    db: AsyncSession, task_ids: Collection[uuid.UUID], order: ColumnElement[Any], *which: Any
) -> dict[uuid.UUID, uuid.UUID]:
    """Return the last of these assignments in this order, for each task that has any."""
    query = (
        select(Assignment.task_id, Assignment.id)
        .where(Assignment.task_id.in_(task_ids), *which)
        .ext(distinct_on(Assignment.task_id))
        .order_by(Assignment.task_id, order.desc())
    )
    return {task_id: found for task_id, found in await db.execute(query)}


async def _suggestions(
    db: AsyncSession, task_ids: Collection[uuid.UUID], *, for_review: bool = False
) -> dict[uuid.UUID, uuid.UUID]:
    """Return the newest suggestions for each task that has some, or those that people checked."""
    if not task_ids:
        return {}
    # The project's own model answered everything to be measured. What people see of it comes from
    # learned.propose, which knows more by now and leaves out what it is not sure of.
    is_run = Assignment.origin.startswith(f"{learned.NAME} · ", autoescape=True)
    return await _newest(
        db,
        task_ids,
        tuple_(Assignment.origin.is_not_distinct_from(CHECKED), Assignment.id),
        Assignment.stage == Stage.SUGGEST,
        or_(for_review, func.coalesce(~is_run, true())),
    )


async def _bases_for(
    db: AsyncSession, project: Project, tasks: Sequence[Task], stage: Stage
) -> dict[uuid.UUID, uuid.UUID]:
    """Return the labels new work starts from, by task: suggestions, or the best ones to review."""
    if stage == Stage.REVIEW:
        return await _to_review(db, project, [t.id for t in tasks])
    shown = [t for t in tasks if not is_blind(project, t.id)]
    found = await _suggestions(db, [t.id for t in shown])
    unknown = [t for t in shown if t.id not in found and t.gold is None]
    found |= await learned.propose(db, project, (await checker_for(db, project)).schema, unknown)
    if again := [t.id for t in tasks if t.round > 1 and t.labels_wanted == 1]:
        # A reviewer sent these back. Where the author has left, continue from their labels.
        found |= await _newest(
            db,
            again,
            Assignment.updated_at,
            Assignment.stage == Stage.ANNOTATE,
            Assignment.state == AssignmentState.RELEASED,
            Assignment.version > 0,
        )
    return found


async def _to_review(
    db: AsyncSession, project: Project, task_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, uuid.UUID]:
    """Return the labels a review looks at: an earlier reviewer's corrections, or the best."""
    found = await _newest(
        db,
        task_ids,
        Assignment.submitted_at,
        Assignment.stage == Stage.REVIEW,
        Assignment.state == AssignmentState.SUBMITTED,
        Assignment.version > 0,
    )
    sets = await label_sets(db, [i for i in task_ids if i not in found])
    # Without labels of people, a model finished the task, and a reviewer looks at its labels.
    found |= await _suggestions(db, [i for i, some in sets.items() if not some], for_review=True)
    labeled = [some for some in sets.values() if some]
    for some, compared in zip(labeled, await _compared(db, project, labeled), strict=True):
        best = some[compared.central]
        found[best.task_id] = best.id
    return found


async def _start_again(
    db: AsyncSession, project: Project, opened: list[Assignment]
) -> list[Assignment]:
    """Let labeling that nobody has begun start from the newest suggestions, as if taken now.

    What was submitted once is work, also when it left the suggestions as they were.
    """
    untouched = {a.task_id: a for a in opened if a.version == 0 and a.stage == Stage.ANNOTATE}
    if untouched:
        ids = [a.id for a in untouched.values()]
        query = select(Submission.task_id).where(
            Submission.task_id.in_(untouched), Submission.assignment_id.in_(ids)
        )
        for task_id in await db.scalars(query):
            untouched.pop(task_id, None)
    if untouched:
        tasks = (await db.scalars(select(Task).where(Task.id.in_(untouched)))).all()
        bases = await _bases_for(db, project, tasks, Stage.ANNOTATE)
        for task_id, assignment in untouched.items():
            assignment.based_on = bases.get(task_id)
        await db.flush()
    return opened


async def _start(
    db: AsyncSession, project: Project, tasks: Sequence[Task], user_id: uuid.UUID, stage: Stage
) -> list[Assignment]:
    bases, lease = await _bases_for(db, project, tasks, stage), _lease(project)
    started = [
        Assignment(
            id=new_id(),
            task_id=task.id,
            project_id=project.id,
            user_id=user_id,
            stage=stage,
            state=AssignmentState.ACTIVE,
            version=0,
            active_ms=0,
            based_on=bases.get(task.id),
            lease_until=lease,
        )
        for task in tasks
    ]
    db.add_all(started)
    await db.flush()
    return started


async def _resume(
    db: AsyncSession,
    project: Project,
    work: Sequence[Assignment],
    limit: int | None = None,
    *,
    wait: bool = True,
) -> list[Assignment]:
    """Continue a person's own work of one stage, no more than limit, and lock it.

    Leaves out what somebody else took over in the meantime, and without wait also the tasks that
    somebody else has locked.
    """
    tasks = {t.id: t for t in await lock_tasks(db, [a.task_id for a in work], wait=wait)}
    await _lock_work(db, work)
    resumed: list[Assignment] = []
    anew: dict[uuid.UUID, Assignment] = {}
    lease = _lease(project)
    for assignment in work:
        task = tasks.get(assignment.task_id)
        if task is None or len(resumed) == limit:
            continue
        if assignment.state not in (AssignmentState.ASSIGNED, AssignmentState.RETURNED):
            if task.state != STATE_FOR[Stage(assignment.stage)]:
                continue
            if assignment.state == AssignmentState.RELEASED:
                if task.gold is None:
                    if task.open_slots == 0:
                        continue
                    task.open_slots -= 1
                assignment.state = AssignmentState.ACTIVE
                if assignment.version == 0:
                    anew[task.id] = assignment
            if assignment.state != AssignmentState.ACTIVE:
                continue
            assignment.lease_until = lease
        resumed.append(assignment)
    await _flush(db)
    if anew:
        bases = await _bases_for(db, project, [tasks[i] for i in anew], Stage(work[0].stage))
        for task_id, assignment in anew.items():
            assignment.based_on = bases.get(task_id)
    return resumed


async def _lock_work(db: AsyncSession, work: Iterable[Assignment]) -> set[uuid.UUID]:
    """Lock assignments and bring them up to date. Returns the ids of those that still exist."""
    query = select(Assignment).where(Assignment.id.in_([a.id for a in work]))
    query = query.order_by(Assignment.id).with_for_update()
    return {a.id for a in await db.scalars(query.execution_options(populate_existing=True))}


async def _hold(
    db: AsyncSession, project: Project, work: Sequence[Assignment]
) -> dict[uuid.UUID, Problem]:
    """Lock a person's own work to go on with it.

    What they gave back, such as in another tab, is theirs again unless somebody else has it.

    Returns:
        Why they cannot go on, by the id of the assignment, where it is finished or not theirs.
    """
    if given_back := [a for a in work if a.state == AssignmentState.RELEASED]:
        await _resume(db, project, given_back)
    there = await _lock_work(db, work)
    finished = {
        AssignmentState.SUBMITTED: ("already_submitted", "You already submitted this task"),
        AssignmentState.SKIPPED: ("already_skipped", "You already skipped this task"),
    }
    no_longer = ("not_yours", "This task is no longer assigned to you")
    problems = {
        a.id: Problem(409, *finished.get(AssignmentState(a.state), no_longer))
        for a in work
        if a.state not in OPEN
    }
    return problems | {
        a.id: Problem(404, "not_found", "Task not found") for a in work if a.id not in there
    }


async def hold(db: AsyncSession, project: Project, assignment: Assignment) -> None:
    """Lock one's own work on a task to go on with it, see _hold.

    Raises:
        Problem: 409 when it is finished, or no longer the person's.
    """
    for problem in (await _hold(db, project, [assignment])).values():
        raise problem


async def _take_gold(
    db: AsyncSession, project: Project, user_id: uuid.UUID, places: int = 1
) -> list[Assignment]:
    """Now and then, hand out a task whose answer is known, one the person has not seen.

    Each of the places that a person has free gets one by chance.
    """
    percent = workflow_of(project).gold_percent
    wanted = sum(random.random() * 100 < percent for _ in range(places))  # noqa: S311
    if not wanted:
        return []
    seen = exists().where(Assignment.task_id == Task.id, Assignment.user_id == user_id)
    query = select(Task).where(Task.project_id == project.id, Task.gold.is_not(None), ~seen)
    tasks = (await db.scalars(query.order_by(func.random()).limit(wanted))).all()
    return await _start(db, project, tasks, user_id, Stage.ANNOTATE) if tasks else []


async def _take_from_queue(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    stage: Stage,
    *,
    own_too: bool,
    limit: int = 1,
) -> list[Assignment]:
    """Take the most urgent open tasks the person has not worked on."""
    # Nobody reviews their own labels, except people who manage the project.
    stages = [stage] if own_too or stage == Stage.ANNOTATE else [Stage.ANNOTATE, Stage.REVIEW]
    worked_on = exists().where(
        Assignment.task_id == Task.id, Assignment.user_id == user_id, Assignment.stage.in_(stages)
    )
    # The state is a literal in the SQL, so the planner can use the partial index.
    state = literal(STATE_FOR[stage].value, literal_execute=True)
    query = (
        select(Task)
        .where(Task.project_id == project.id, Task.state == state, Task.open_slots > 0, ~worked_on)
        .order_by(Task.priority.desc(), Task.id)
        .limit(limit)
        .with_for_update(of=Task, skip_locked=True)
        .execution_options(populate_existing=True)
    )
    tasks = (await db.scalars(query)).all()
    for task in tasks:
        task.open_slots -= 1
    return await _start(db, project, tasks, user_id, stage) if tasks else []


async def one_at_a_time(db: AsyncSession, project: Project, user_id: uuid.UUID) -> None:
    """Make requests for work wait for each other when one person sends several.

    So the second sees what the first took and gets the same task. Otherwise they would hold tasks
    that they never see, and nobody else would get them.
    """
    key = func.hashtextextended(f"take {project.id} {user_id}", 0)
    await db.execute(select(func.pg_advisory_xact_lock(key)))


async def take_next(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    stage: Stage,
    *,
    skip: uuid.UUID | None = None,
    own_too: bool = False,
) -> Assignment | None:
    """Give a person their next task: work sent back, unfinished work, then the queue.

    What they gave back a moment ago comes last. With skip, somebody takes a task ahead while they
    still work on that one. Then the last open tasks are left for others.
    """
    await one_at_a_time(db, project, user_id)
    is_kept_free = skip is not None and not await _is_enough_for_all(db, project, stage)
    if started := await _go_on(db, project, user_id, stage, 1, skip=skip, held_only=is_kept_free):
        return started[0]
    if is_kept_free:
        return None
    if stage == Stage.ANNOTATE and (gold := await _take_gold(db, project, user_id)):
        return gold[0]
    taken = await _take_from_queue(db, project, user_id, stage, own_too=own_too)
    taken = taken or await _go_on(db, project, user_id, stage, 1, skip=skip, given_back=True)
    return taken[0] if taken else None


async def _is_enough_for_all(db: AsyncSession, project: Project, stage: Stage) -> bool:
    """Return whether everybody who can do this kind of work in a project could get a task now."""
    in_org = select(Membership.user_id).where(Membership.org_id == project.org_id)
    members = (await db.scalars(in_org)).all()
    state = literal(STATE_FOR[stage].value, literal_execute=True)  # as in _take_from_queue
    some = (
        select(Task.id)
        .where(Task.project_id == project.id, Task.state == state, Task.open_slots > 0)
        .limit(len(members))
    )
    free = await db.scalar(select(func.count()).select_from(some.subquery())) or 0
    if free >= len(members):  # most of the time, and then nobody has to ask who may do what
        return True
    needed = P.TASK_REVIEW if stage == Stage.REVIEW else P.TASK_ANNOTATE
    return free >= len(await who_can(db, project, members, needed))


async def take_page(
    db: AsyncSession, project: Project, user_id: uuid.UUID, limit: int
) -> list[Assignment]:
    """Give a person several tasks at once, for answering questions about a page of items."""
    await one_at_a_time(db, project, user_id)
    stage = Stage.ANNOTATE
    page = await _go_on(db, project, user_id, stage, limit)
    page += await _take_gold(db, project, user_id, limit - len(page))
    if left := limit - len(page):
        page += await _take_from_queue(db, project, user_id, stage, own_too=True, limit=left)
    if left := limit - len(page):
        page += await _go_on(db, project, user_id, stage, left, given_back=True)
    return page


async def _go_on(
    db: AsyncSession,
    project: Project,
    user_id: uuid.UUID,
    stage: Stage,
    limit: int,
    *,
    skip: uuid.UUID | None = None,
    given_back: bool = False,
    held_only: bool = False,
) -> list[Assignment]:
    """Continue what a person has started or was given, most urgent first.

    With given_back, continue what they gave back a moment ago, which is left out otherwise. That
    comes after other tasks were taken, so it never waits for anybody. With held_only, leave out
    everything they gave back, which others may take.
    """
    is_free = and_(Assignment.state == AssignmentState.RELEASED, Task.open_slots > 0)
    is_recent = func.coalesce(Assignment.lease_until > func.now(), false())
    started = Assignment.state.in_(OPEN)
    if not held_only:
        started = or_(started, and_(is_free, ~is_recent))
    query = (
        select(Assignment)
        .join(Task, Task.id == Assignment.task_id)
        .where(
            Assignment.user_id == user_id,
            Assignment.project_id == project.id,
            Assignment.stage == stage,
            Task.state == STATE_FOR[stage],
            and_(is_free, is_recent) if given_back else started,
        )
        .order_by(
            case(
                (Assignment.state == AssignmentState.RETURNED, 0),
                (and_(Assignment.state != AssignmentState.RELEASED, OPENED), 1),
                (Assignment.state == AssignmentState.ACTIVE, 2),
                (Assignment.state == AssignmentState.ASSIGNED, 3),
                else_=4,
            ),
            Task.priority.desc(),
            Assignment.id,
        )
        .limit(limit + 4)  # somebody else may be taking a few of them right now
    )
    if skip:
        query = query.where(Assignment.task_id != skip)
    if not (work := (await db.scalars(query)).all()):
        return []
    return await _start_again(
        db, project, await _resume(db, project, work, limit, wait=not given_back)
    )


async def claim(
    db: AsyncSession, project: Project, task_id: uuid.UUID, user_id: uuid.UUID, stage: Stage
) -> Assignment:
    """Take one particular task.

    Raises:
        Problem: 409 when the task is not open, or everybody it needs already has it.
    """
    await one_at_a_time(db, project, user_id)
    assignment = await own_assignment(db, task_id, user_id, stage)
    if assignment and assignment.state in (*OPEN, AssignmentState.RELEASED):
        if resumed := await _resume(db, project, [assignment]):
            return (await _start_again(db, project, resumed))[0]
        raise Problem(409, "task_taken", "Somebody else is working on this task")
    if assignment:
        raise Problem(409, "already_done", "You already finished this task")
    task = await lock_task(db, task_id)
    if task.gold is None:
        if task.state != STATE_FOR[stage]:
            raise Problem(409, "task_closed", f"This task is not open to {stage.value}")
        if task.open_slots == 0:
            raise Problem(409, "task_taken", "Somebody else is working on this task")
        task.open_slots -= 1
    return (await _start(db, project, [task], user_id, stage))[0]


async def release(db: AsyncSession, assignment: Assignment) -> None:
    """Give a task back. The labels stay, in case the person returns before somebody else."""
    task = await lock_task(db, assignment.task_id)
    await db.refresh(assignment, with_for_update=True)
    if assignment.state not in OPEN:
        return
    assignment.state = AssignmentState.RELEASED
    assignment.lease_until = datetime.now(UTC) + LATER
    if task.gold is None:
        task.open_slots += 1


@periodic(timedelta(seconds=30))
async def release_expired() -> None:
    """Return work that somebody walked away from to the queue."""
    async with session() as db:
        await db.execute(
            text("""
                WITH due AS (
                    SELECT DISTINCT task_id FROM assignments
                    WHERE state = 'active' AND lease_until < now() LIMIT 1000
                ), locked AS (
                    SELECT id, gold IS NULL AS in_queue FROM tasks
                    WHERE id IN (SELECT task_id FROM due) ORDER BY id FOR UPDATE SKIP LOCKED
                ), expired AS (
                    UPDATE assignments a
                    SET state = 'released', lease_until = NULL, updated_at = now()
                    FROM locked WHERE a.task_id = locked.id
                        AND a.state = 'active' AND a.lease_until < now()
                    RETURNING a.task_id, locked.in_queue
                )
                UPDATE tasks t SET open_slots = t.open_slots + freed.n
                FROM (
                    SELECT task_id, count(*) AS n FROM expired WHERE in_queue GROUP BY task_id
                ) freed
                WHERE t.id = freed.task_id
            """)
        )
        await db.commit()


# --- Saving ------------------------------------------------------------------------------

_COPY = [c for c in Annotation.__table__.columns if c.name != "assignment_id"]


async def modalities_of(
    db: AsyncSession, task_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, str | None]:
    """Return what kind of item each task is about."""
    query = select(Task.id, Item.modality).join(Item, Item.id == Task.item_id)
    return dict((await db.execute(query.where(Task.id.in_(task_ids)))).all())


async def _materialize(db: AsyncSession, work: Iterable[Assignment]) -> None:
    """Copy the labels this work starts from, keeping their ids, before it changes them."""
    if ids := [a.id for a in work if a.version == 0 and a.based_on]:
        await copy_labels(db, ids)


async def copy_labels(db: AsyncSession, assignment_ids: Collection[uuid.UUID]) -> None:
    """Give assignments a copy of the labels they are based on, which keep their ids."""
    source = (
        select(Assignment.id, *_COPY)
        .join(Annotation, Annotation.assignment_id == Assignment.based_on)
        .where(Assignment.id.in_(assignment_ids))
    )
    await db.execute(
        insert(Annotation).from_select(["assignment_id", *(c.name for c in _COPY)], source)
    )


def _made_at(label_id: uuid.UUID) -> datetime:
    """Return the time that an id begins with, or now where it has none that can be right."""
    now = datetime.now(UTC)
    if label_id.version != 7:
        return now
    return min(now, datetime.fromtimestamp((label_id.int >> 80) / 1000, UTC))


async def _write(db: AsyncSession, sets: Iterable[tuple[Assignment, Iterable[Label]]]) -> None:
    """Insert or update labels of assignments, with the same statements however many there are.

    A new answer takes the place of an old one to the same question.

    Changing a suggestion is a person's check of it. Saying whose voice a model heard is not: that
    is said for all of them at once, and nobody has read the words yet.

    The ids that the editor gives begin with the time. A label that was deleted and comes back
    keeps its place among the others by it, and with it the number people know it by.

    A label that does not say whether a person edited it counts as edited when it changes. The
    editor says so, because a model also goes on with its own suggestions.
    """
    rows = [
        {
            "assignment_id": str(assignment.id),
            "project_id": str(assignment.project_id),
            "task_id": str(assignment.task_id),
            "id": str(a.id),
            "class_id": a.class_id,
            "kind": str(a.kind),
            "data": a.data,
            "attributes": a.attributes,
            "source": str(getattr(a, "source", Source.HUMAN)),
            "confidence": getattr(a, "confidence", None),
            "edited": getattr(a, "edited", None),
            "created_at": _made_at(a.id).isoformat(),
        }
        for assignment, labels in sets
        for a in labels
    ]
    if any(row["kind"] == Kind.ANSWER for row in rows):
        await db.execute(
            text("""
                DELETE FROM annotations old
                USING jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (
                    assignment_id uuid, id uuid, class_id text, kind text, data jsonb
                )
                WHERE old.assignment_id = new.assignment_id AND old.id <> new.id
                    AND old.kind = 'answer' AND new.kind = 'answer' AND old.class_id = new.class_id
                    AND old.data -> 'target' IS NOT DISTINCT FROM new.data -> 'target'
            """),
            {"rows": json.dumps(rows)},
        )
    await db.execute(
        text("""
            INSERT INTO annotations AS old (
                assignment_id, project_id, task_id,
                id, class_id, kind, data, attributes, source, confidence, edited, created_at
            )
            SELECT new.assignment_id, new.project_id, new.task_id,
                new.id, new.class_id, new.kind, new.data, new.attributes, new.source,
                new.confidence, coalesce(
                    new.edited,
                    was.id IS NOT NULL AND (
                        (was.data, was.attributes) IS DISTINCT FROM (new.data, new.attributes)
                        OR (
                            was.class_id <> new.class_id
                            AND was.class_id <> '' AND was.data -> 'voice' IS NULL
                        )
                    )
                ), new.created_at
            FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (
                assignment_id uuid, project_id uuid, task_id uuid,
                id uuid, class_id text, kind text, data jsonb, attributes jsonb,
                source text, confidence float8, edited boolean, created_at timestamptz
            )
            LEFT JOIN annotations was ON was.assignment_id = new.assignment_id AND was.id = new.id
            ON CONFLICT (assignment_id, id) DO UPDATE SET
                class_id = excluded.class_id, kind = excluded.kind,
                data = excluded.data, attributes = excluded.attributes, updated_at = now(),
                edited = old.edited OR (old.source <> 'human' AND excluded.edited)
        """),
        {"rows": json.dumps(rows)},
    )


async def _delete(db: AsyncSession, labels: Sequence[tuple[uuid.UUID, uuid.UUID]]) -> None:
    """Delete labels, each given by its assignment and its id."""
    await db.execute(
        text("""
            DELETE FROM annotations old
            USING unnest(CAST(:of AS uuid[]), CAST(:ids AS uuid[])) AS gone (assignment_id, id)
            WHERE old.assignment_id = gone.assignment_id AND old.id = gone.id
        """),
        {"of": [a for a, _ in labels], "ids": [i for _, i in labels]},
    )


async def add_labels(
    db: AsyncSession,
    project_id: uuid.UUID,
    sets: Iterable[tuple[uuid.UUID, uuid.UUID, Iterable[Any]]],
) -> None:
    """Add the labels of many assignments at once. Each comes with its id and that of its task."""
    rows = [
        {
            "assignment_id": str(assignment_id),
            "task_id": str(task_id),
            "id": str(x.id),
            "class_id": x.class_id,
            "kind": x.kind,
            "data": x.data,
            "attributes": x.attributes,
            "source": x.source,
            "confidence": x.confidence,
            "edited": x.edited,
        }
        for assignment_id, task_id, labels in sets
        for x in labels
    ]
    # A file can name an item twice and repeat an id, and then the first one stays.
    await db.execute(
        text("""
            INSERT INTO annotations (
                project_id, assignment_id, task_id, id, class_id, kind, data, attributes,
                source, confidence, edited
            )
            SELECT :project_id, new.* FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (
                assignment_id uuid, task_id uuid, id uuid, class_id text, kind text, data jsonb,
                attributes jsonb, source text, confidence float8, edited boolean
            )
            ON CONFLICT (assignment_id, id) DO NOTHING
        """),
        {"project_id": project_id, "rows": json.dumps(rows)},
    )


class TrackChange(Protocol):
    """Some keyframes of a track, instead of all of them. See TrackChange in api/tasks.py."""

    id: uuid.UUID
    keyframes: list[dict[str, Any]]
    gone: list[int]
    end_frame: int | None
    attributes: dict[str, Any]
    edited: bool | None


@dataclass
class Piece:
    """What a person changed in their work on one task, and what came of it."""

    assignment: Assignment
    base_version: int
    upserts: Sequence[Label]
    deletes: Sequence[uuid.UUID]
    active_ms: int
    tracks: Sequence[TrackChange] = ()
    seen: str | None = None
    # What the labels came from that the person had before them, when that is known.
    based_on: uuid.UUID | EllipsisType | None = ...

    problem: Problem | None = None  # why nothing of it was saved
    missing: Sequence[Missing] = ()  # why it was saved and not submitted
    state: TaskState | None = None  # of the task, after submitting


async def _with_changes(
    db: AsyncSession, assignment: Assignment, changes: Sequence[TrackChange]
) -> list[Label]:
    """Return the whole labels that these changes lead to."""
    rows = await db.scalars(
        select(Annotation).where(
            Annotation.assignment_id == _holder_of(assignment),
            Annotation.id.in_([c.id for c in changes]),
        )
    )
    known = {row.id: row for row in rows}
    labels: list[Label] = []
    for change in changes:
        row = known.get(change.id)
        if row is None or "keyframes" not in row.data:
            raise Problem(422, "bad_label", f"Label {change.id}: it is not a track that was saved")
        frames = {k["frame"]: k for k in row.data["keyframes"]}
        for frame in change.gone:
            frames.pop(frame, None)
        frames |= {k.get("frame"): k for k in change.keyframes}
        labels.append(
            SimpleNamespace(
                id=row.id,
                class_id=row.class_id,
                kind=row.kind,
                data={
                    "keyframes": [frames[f] for f in sorted(frames, key=lambda f: f or 0)],
                    "end_frame": change.end_frame,
                },
                attributes=change.attributes,
                source=row.source,
                confidence=row.confidence,
                edited=change.edited,
            )
        )
    return labels


def _check(checker: SchemaChecker, labels: Sequence[Label], modality: str | None) -> None:
    """Replace the data of labels by what it means, or say what is wrong with the first bad one."""
    for label in labels:
        try:
            label.data = checker.check(label, modality)
        except ValueError as exc:
            raise Problem(422, "bad_label", f"Label {label.id}: {reason(exc)}") from exc
    asked = [(a.class_id, a.data.get("target", "")) for a in labels if a.kind == Kind.ANSWER]
    if len(set(asked)) < len(asked):
        raise Problem(422, "bad_label", "Send one answer to a question, not several")
    if len({label.id for label in labels}) < len(labels):
        raise Problem(422, "bad_label", "Send each label once, not several times")


def _keep_base(piece: Piece, suggestions: Mapping[uuid.UUID, uuid.UUID]) -> None:
    """Let work go on from the suggestions its person sees, although it was opened again since.

    Args:
        piece: The work, and what the person saw.
        suggestions: The task of each of those that are still there.

    Raises:
        Problem: 409 when these are gone, so that the person sees what there is instead.
    """
    work, shown = piece.assignment, piece.based_on
    if shown is ... or work.stage != Stage.ANNOTATE or work.version > 0:
        return
    if shown not in (None, work.based_on) and suggestions.get(shown) != work.task_id:
        raise Problem(409, "version_conflict", "This task has other suggestions now")
    work.based_on = shown


async def save(db: AsyncSession, project: Project, pieces: Sequence[Piece]) -> None:
    """Apply changes to a person's own work and keep the tasks reserved.

    What was seen of a very large image is kept beside the labels, without making a new version.

    One piece that fails stops no others. Nothing of it is saved, and its problem says why: 409
    when the work moved on since base_version or is no longer the person's, 422 when a label does
    not fit the label schema. Work they had given back may be theirs again then, so a caller who
    has such work saves it by itself and rolls back.
    """
    checker = await checker_for(db, project)
    modalities = await modalities_of(db, {p.assignment.task_id for p in pieces})
    problems = await _hold(db, project, [p.assignment for p in pieces])
    suggestions: dict[uuid.UUID, uuid.UUID] = {}
    if shown := [
        p.based_on for p in pieces if p.based_on not in (..., None, p.assignment.based_on)
    ]:
        query = select(Assignment.id, Assignment.task_id)
        query = query.where(Assignment.id.in_(shown), Assignment.stage == Stage.SUGGEST)
        suggestions = dict((await db.execute(query)).all())
    tracks = []
    for piece in pieces:
        modality = modalities.get(piece.assignment.task_id)
        try:
            _check(checker, piece.upserts, modality)
            if problem := problems.get(piece.assignment.id):
                raise problem
            if piece.assignment.version != piece.base_version:
                raise Problem(409, "version_conflict", "This task was changed in another window")
            _keep_base(piece, suggestions)
            if piece.tracks:  # of a video or a scan, which are not on a page with others
                changed = await _with_changes(db, piece.assignment, piece.tracks)
                _check(checker, changed, modality)
                tracks.append((piece.assignment, changed))
        except Problem as problem:
            piece.problem = problem

    saved = [p for p in pieces if p.problem is None]
    touched = [p for p in saved if p.upserts or p.deletes or p.tracks]
    await _materialize(db, [p.assignment for p in touched])
    if tracks:
        await _write(db, tracks)
    if deletes := [(p.assignment.id, i) for p in touched for i in p.deletes]:
        await _delete(db, deletes)
    if upserts := [(p.assignment, p.upserts) for p in touched if p.upserts]:
        await _write(db, upserts)
    for piece in touched:
        piece.assignment.version += 1
    now, lease = datetime.now(UTC), _lease(project)
    for piece in saved:
        work = piece.assignment
        # A client cannot claim more time than passed since its last save.
        elapsed = int((now - work.updated_at).total_seconds() * 1000)
        work.active_ms += min(piece.active_ms, elapsed + 5000)
        work.updated_at = now
        work.seen = piece.seen or work.seen
        if work.state == AssignmentState.ACTIVE:
            work.lease_until = lease
    await _flush(db)


async def keep_reserved(db: AsyncSession, project: Project, assignment: Assignment) -> None:
    """Keep a task for a person who goes on with it in another way than by saving labels."""
    await db.execute(
        update(Assignment)
        .where(Assignment.id == assignment.id, Assignment.state == AssignmentState.ACTIVE)
        # The time of the last save stays, because it limits the time that the next one brings.
        .values(lease_until=_lease(project), updated_at=Assignment.updated_at)
        .execution_options(synchronize_session=False)
    )


# --- Finishing ---------------------------------------------------------------------------


async def count_toward(
    db: AsyncSession, project_id: uuid.UUID, user_id: uuid.UUID, stage: str, **amounts: float
) -> None:
    """Add to the totals of a person for the day that it is where they are, and for their team."""
    ahead = func.make_interval(0, 0, 0, 0, 0, User.utc_offset)
    day = select(cast(func.timezone(ahead, func.now()), Date)).where(User.id == user_id)
    team = (
        select(Membership.team)
        .join(Project, Project.org_id == Membership.org_id)
        .where(Project.id == project_id, Membership.user_id == user_id)
    )
    values = {"project_id": project_id, "user_id": user_id, "stage": stage, **amounts}
    statement = pg_insert(DailyStat).values(
        day=day.scalar_subquery(), team=team.scalar_subquery(), **values
    )
    more = {k: getattr(DailyStat, k) + statement.excluded[k] for k in amounts}
    await db.execute(
        statement.on_conflict_do_update(
            index_elements=["project_id", "day", "user_id", "stage"],
            set_=more | {"team": func.coalesce(statement.excluded.team, DailyStat.team)},
        )
    )


def take_active_ms(assignment: Assignment) -> int:
    """Return the time spent since it was last counted, so redone work never counts twice."""
    fresh = assignment.active_ms - assignment.counted_ms
    assignment.counted_ms = assignment.active_ms
    return fresh


def _log(
    db: AsyncSession,
    task: Task,
    assignment: Assignment | None,
    user_id: uuid.UUID | None,
    action: str,
    *,
    comment: str | None = None,
    labels: Sequence[Annotation] | None = None,
    at: datetime | None = None,
) -> None:
    fields = ("id", "class_id", "kind", "data", "attributes", "source", "confidence", "edited")
    db.add(
        Submission(
            **({"created_at": at} if at else {}),
            project_id=task.project_id,
            task_id=task.id,
            assignment_id=assignment.id if assignment else None,
            user_id=user_id,
            action=action,
            round=task.round,
            comment=comment,
            active_ms=assignment.active_ms if assignment else 0,
            annotations=None
            if labels is None
            else [
                {f: str(v) if isinstance(v := getattr(a, f), uuid.UUID) else v for f in fields}
                for a in labels
            ],
        )
    )


async def _compared(
    db: AsyncSession, project: Project, sets: Sequence[Sequence[Assignment]]
) -> list[agreement.Agreement]:
    """Compare what people said about each task. The labels of one person are not even loaded."""
    several = [s for some in sets if len(some) > 1 for s in some]
    if not several:
        return [agreement.Agreement(None, None, 0)] * len(sets)
    labels = await labels_of_all(db, several)
    placed = await in_world(db, [(s.task_id, labels[s.id]) for s in several])
    comparable = {s.id: some for s, some in zip(several, placed, strict=True)}
    comparer = agreement.Comparer((await checker_for(db, project)).schema)
    return await asyncio.to_thread(
        lambda: [
            agreement.among([comparable.get(s.id, []) for s in some], comparer) for some in sets
        ]
    )


def dispute_limit(workflow: Workflow) -> float:
    """Return how much people have to agree about a task, so that nobody needs to look at it."""
    return _DISAGREE if workflow.min_agreement is None else workflow.min_agreement


def _is_disputed(least: float | None, workflow: Workflow) -> bool:
    """Return whether people agree so little about a task that a reviewer has to look at it."""
    limit = workflow.min_agreement
    return limit is not None and least is not None and least < limit


def _more_people(least: float | None, count: int, workflow: Workflow, *, was_returned: bool) -> int:
    """Return how many more people to ask before a reviewer looks at a dispute, mostly none.

    It happens once, because the number of people who labeled the task is all that it depends on.
    """
    if not workflow.ask_more or was_returned or not _is_disputed(least, workflow):
        return 0
    return max(workflow.labels_per_item + workflow.ask_more - count, 0)


def was_accepted() -> ColumnElement[bool]:
    """Match tasks accepted since work was last sent back, unless that was taken back."""
    later = aliased(Submission)
    taken_back = exists().where(
        later.task_id == Submission.task_id,
        later.assignment_id == Submission.assignment_id,
        later.action == "take_back",
        later.id > Submission.id,
    )
    return exists().where(
        Submission.task_id == Task.id,
        Submission.round == Task.round,
        Submission.action == "accept",
        ~taken_back,
    )


def _was_returned() -> ColumnElement[bool]:
    """Match tasks whose last round began because a reviewer sent work back.

    A manager who opens a task again begins a round too, but found nothing wrong with the work.
    """
    return exists().where(
        Submission.task_id == Task.id,
        Submission.action == "return",
        Submission.round == Task.round - 1,
    )


def times_returned() -> ScalarSelect[int]:
    """Count how often work on a task was sent back, without what the reviewer took back."""
    return (
        select(func.count(Submission.round.distinct()))
        .where(
            Submission.task_id == Task.id,
            Submission.action == "return",
            Submission.round < Task.round,
        )
        .scalar_subquery()
    )


async def _last_events(db: AsyncSession, task_ids: Collection[uuid.UUID]) -> dict[uuid.UUID, str]:
    """Return what the history of each task says last."""
    query = (
        select(Submission.task_id, Submission.action)
        .where(Submission.task_id.in_(task_ids))
        .ext(distinct_on(Submission.task_id))
        .order_by(Submission.task_id, Submission.id.desc())
    )
    return dict((await db.execute(query)).all())


async def _label_counts(
    db: AsyncSession, assignment_ids: Collection[uuid.UUID]
) -> dict[uuid.UUID, int]:
    """Return how many labels each of these assignments has, without those that have none."""
    query = (
        select(Annotation.assignment_id, func.count())
        .where(Annotation.assignment_id.in_(assignment_ids))
        .group_by(Annotation.assignment_id)
    )
    return dict((await db.execute(query)).all())


async def _finish(
    db: AsyncSession, project: Project, tasks: Sequence[Task], finals: Mapping[uuid.UUID, uuid.UUID]
) -> None:
    """Make labels final, given by the id of their task. The caller counts what is completed."""
    counts = await _label_counts(db, finals.values())
    for task in tasks:
        final = finals.get(task.id)
        task.state, task.open_slots, task.final_assignment_id = TaskState.DONE, 0, final
        task.completed_at = datetime.now(UTC)
        if final:
            task.annotation_count = counts.get(final, 0)
    await _flush(db)
    await _announce(db, project, tasks)


async def _announce(db: AsyncSession, project: Project, done: Sequence[Task]) -> None:
    """Tell programs which tasks are done, and when these were the last ones of the project.

    What the project knows by itself learns from them, too.
    """
    payloads = [
        {"project_id": str(project.id), "task_id": str(t.id), "item_id": str(t.item_id)}
        for t in done
    ]
    scope = {"org_id": project.org_id, "project_id": project.id}
    await emit(db, "task.completed", *payloads, **scope)
    await learned.soon(db, project, (await checker_for(db, project)).schema)
    remaining = exists().where(
        Task.project_id == project.id,
        Task.gold.is_(None),
        Task.state.in_([TaskState.TODO, TaskState.REVIEW]),
    )
    if not await db.scalar(select(remaining)):
        await emit(
            db, "project.completed", {"project_id": str(project.id), "name": project.name}, **scope
        )


async def _after_labeling(db: AsyncSession, project: Project, tasks: Sequence[Task]) -> list[Task]:
    """Decide what happens to tasks once everybody who should label them has.

    Returns those that are done now.
    """
    sets = await label_sets(db, [t.id for t in tasks])
    complete = [t for t in tasks if len(sets[t.id]) >= t.labels_wanted]
    found = await _compared(db, project, [sets[t.id] for t in complete])
    compared = {t.id: one for t, one in zip(complete, found, strict=True)}
    finals = await _decide(db, project, complete, sets, compared)
    await _flush(db)
    if asked := [t for t in complete if t.state == TaskState.TODO and t.id not in finals]:
        last = await _last_events(db, [t.id for t in asked])
        for task in asked:
            if last.get(task.id) != "ask_more":
                _log(db, task, None, None, "ask_more")
    done = [t for t in complete if t.id in finals]
    if done:
        await _finish(db, project, done, finals)
    return done


async def _decide(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    sets: Mapping[uuid.UUID, Sequence[Assignment]],
    compared: Mapping[uuid.UUID, agreement.Agreement],
    *,
    review: bool = True,
) -> dict[uuid.UUID, uuid.UUID]:
    """Say where tasks belong that everybody who should has labeled, by how much people agree.

    They ask more people, wait for a reviewer, or are ready to be finished. Returns the labels
    that become final then, by the id of their task.
    """
    workflow = workflow_of(project)
    returned: set[uuid.UUID] = set()
    if again := [t.id for t in tasks if t.round > 1]:
        returned.update(
            await db.scalars(select(Task.id).where(Task.id.in_(again), _was_returned()))
        )
    finals = {}
    for task in tasks:
        count, found, was_returned = len(sets[task.id]), compared[task.id], task.id in returned
        if more := _more_people(found.least, count, workflow, was_returned=was_returned):
            task.state, task.labels_wanted, task.open_slots = TaskState.TODO, count + more, more
            task.final_assignment_id, task.completed_at = None, None
            continue
        task.agreement, task.least_agreement, best = found
        is_sampled = review and _draw(task.id) < workflow.review_percent
        # Work that was sent back always returns to a reviewer.
        if was_returned or is_sampled or _is_disputed(found.least, workflow):
            task.state, task.open_slots = TaskState.REVIEW, 1
            task.final_assignment_id, task.completed_at = None, None
        else:
            finals[task.id] = sets[task.id][best].id
    return finals


async def decide_all(
    db: AsyncSession, project: Project, tasks: Sequence[Task], *, review: bool = True
) -> None:
    """Decide again about tasks that got or changed answers other than by people who submit them.

    What a person decided stays. A task that a reviewer took, accepted or sent there keeps its
    state and its final labels, and only its agreement is counted again.

    Args:
        db: The caller has locked the tasks and commits.
        project: The project of the tasks.
        tasks: Tasks to look at. Those with a known answer are left out.
        review: False finishes tasks that the project would only send to review as a sample.
    """
    open_to_change = {t.id: t for t in tasks if t.gold is None}
    rows = await db.execute(
        text("""
            SELECT t.id, (
                SELECT count(*) FROM assignments a WHERE a.task_id = t.id
                    AND a.stage = 'annotate' AND a.state IN ('active', 'assigned', 'returned')
            ) AS held, t.state <> 'todo' AND (
                EXISTS (SELECT 1 FROM assignments a WHERE a.task_id = t.id
                    AND a.stage = 'review' AND a.state <> 'released')
                OR EXISTS (SELECT 1 FROM submissions s WHERE s.task_id = t.id
                    AND s.round = t.round
                    AND s.action IN ('accept', 'send_to_review', 'set_aside', 'label_area'))
                OR EXISTS (SELECT 1 FROM assignments f WHERE f.id = t.final_assignment_id
                    AND f.stage = 'annotate' AND f.user_id IS NULL)
            ) AS is_decided
            FROM tasks t WHERE t.id = ANY(:ids)
        """),
        {"ids": list(open_to_change)},
    )
    sets = await label_sets(db, open_to_change)
    some, held, decided = [], {}, set()
    for row in rows:
        task, answers = open_to_change[row.id], len(sets[row.id])
        is_complete = not row.held and answers >= task.labels_wanted
        # Otherwise a model finished it, or it was skipped.
        if answers and (is_complete or task.state == TaskState.TODO):
            some.append(task)
            held[task.id] = row.held
            if row.is_decided:
                decided.add(task.id)
    found = await _compared(db, project, [sets[t.id] for t in some])
    compared = {t.id: one for t, one in zip(some, found, strict=True)}
    best = {i: sets[i][one.central].id for i, one in compared.items()}
    counts = await _label_counts(db, best.values())
    complete = []
    for task in some:
        people = len(sets[task.id]) + held[task.id]
        task.labels_wanted = max(task.labels_wanted, people)
        if task.id in decided:
            task.agreement, task.least_agreement, _ = compared[task.id]
            continue
        task.agreement = task.least_agreement = None
        task.annotation_count = counts.get(best[task.id], 0)
        task.open_slots = task.labels_wanted - people
        if not held[task.id] and not task.open_slots:
            complete.append(task)
    finals = await _decide(db, project, complete, sets, compared, review=review)
    for task in complete:
        if task.state == TaskState.DONE:  # and it stays done
            task.final_assignment_id = finals[task.id]
    await _flush(db)
    if done := [t for t in complete if t.id in finals and t.state != TaskState.DONE]:
        await _finish(db, project, done, finals)


async def leave_out(
    db: AsyncSession,
    checker: SchemaChecker,
    work: Sequence[Assignment],
    labels: Mapping[uuid.UUID, list[Annotation]],
    contents: Mapping[uuid.UUID, dict[str, Any] | None],
) -> dict[uuid.UUID, list[Annotation]]:
    """Delete the answers of finished work that nobody asks for, and return the other labels.

    Where nobody is asked for a reason, a note is what a model said for its suggestion. It stays
    with the suggestion, because in the work of a person it would be their reason.
    """
    silent = {q.id for q in checker.schema.questions if not q.explain}
    noted = [
        (mine.id, a.id)
        for mine in work
        for a in labels[mine.id]
        if a.kind == Kind.ANSWER and a.source == Source.MODEL
        if a.class_id in silent and "note" in a.data
    ]
    if noted:
        await db.execute(
            update(Annotation)
            .where(tuple_(Annotation.assignment_id, Annotation.id).in_(noted))
            .values(data=Annotation.data.delete_path(["note"]))
            .execution_options(synchronize_session=False)
        )
    kept = {a.id: checker.still_asked(labels[a.id], contents[a.id]) for a in work}
    if fewer := [a for a in work if len(kept[a.id]) < len(labels[a.id])]:
        await _materialize(db, fewer)
        gone = []
        for mine in fewer:
            staying = {a.id for a in kept[mine.id]}
            gone += [(mine.id, a.id) for a in labels[mine.id] if a.id not in staying]
            mine.version = max(mine.version, 1)
        await _delete(db, gone)
    return kept


async def submit(db: AsyncSession, project: Project, pieces: Sequence[Piece]) -> None:
    """Save the last changes to the work of one person, and finish annotating.

    One piece that fails stops no others, as in save. Where something is missing, the changes are
    kept and the work stays open.
    """
    tasks = {t.id: t for t in await lock_tasks(db, [p.assignment.task_id for p in pieces])}
    await save(db, project, pieces)
    if not (saved := [p for p in pieces if p.problem is None]):
        return
    work = [p.assignment for p in saved]
    labels = await labels_of_all(db, work)
    contents = await conversations.contents_of(db, project, work)
    checker, talk = await checker_for(db, project), conversations.talk_of(project)
    for piece in saved:
        mine, content = labels[piece.assignment.id], contents[piece.assignment.id]
        piece.missing = checker.missing(mine, content)
        if talk:
            assert content is not None
            left = conversations.left_to_do(talk, checker.schema, content, mine)
            piece.missing = left + piece.missing
    if work := [p.assignment for p in saved if not p.missing]:
        if talk:
            for one in work:  # as people submit them
                await conversations.end(db, checker.schema, one, contents[one.id], labels[one.id])
        await _finish_labeling(db, project, checker, tasks, work, labels, contents)
    for piece in saved:
        piece.state = TaskState(tasks[piece.assignment.task_id].state)


async def _finish_labeling(
    db: AsyncSession,
    project: Project,
    checker: SchemaChecker,
    tasks: Mapping[uuid.UUID, Task],
    work: Sequence[Assignment],
    labels: Mapping[uuid.UUID, list[Annotation]],
    contents: Mapping[uuid.UUID, dict[str, Any] | None],
) -> None:
    """Hand in work of one person in which nothing is missing."""
    # From here on the labels are this person's own, even when they kept every suggestion.
    await _materialize(db, work)
    for mine in work:
        mine.version = max(mine.version, 1)
    labels = await leave_out(db, checker, work, labels, contents)
    amounts: dict[str, float] = {
        "submitted": len(work),
        "annotations": sum(len(labels[a.id]) for a in work),
        "active_ms": sum(take_active_ms(a) for a in work),
    }
    known = [a for a in work if tasks[a.task_id].gold is not None]
    placed = await in_world(
        db,
        [(a.task_id, labels[a.id]) for a in known]
        + [(a.task_id, tasks[a.task_id].gold or []) for a in known],
    )
    for n, mine in enumerate(known):
        gold = placed[n + len(known)]
        mine.gold_score = agreement.against_gold(placed[n], gold, checker.schema)
    if known:
        amounts |= {"gold_sum": sum(a.gold_score or 0 for a in known), "gold_count": len(known)}
    now = datetime.now(UTC)
    for mine in work:
        mine.origin = None  # also when they were brought in and sent back
        mine.state, mine.lease_until = AssignmentState.SUBMITTED, None
        mine.submitted_at = now
        task = tasks[mine.task_id]
        _log(db, task, mine, mine.user_id, "submit")
        if task.gold is None:
            task.annotation_count = len(labels[mine.id])
    await _flush(db)

    done: list[Task] = []
    if others := [a for a in work if a not in known]:
        done = await _after_labeling(db, project, [tasks[a.task_id] for a in others])
        payloads = [
            {
                "project_id": str(project.id),
                "task_id": str(a.task_id),
                "user_id": str(a.user_id),
                "annotation_count": len(labels[a.id]),
            }
            for a in others
        ]
        scope = {"org_id": project.org_id, "project_id": project.id}
        await emit(db, "task.submitted", *payloads, **scope)
    user_id = work[0].user_id
    assert user_id is not None
    amounts["completed"] = len(done)
    await count_toward(db, project.id, user_id, Stage.ANNOTATE, **amounts)


async def skip(db: AsyncSession, project: Project, assignment: Assignment, reason: str) -> Task:
    """Set a task aside. Somebody else gets to try when several people should label it."""
    if not workflow_of(project).allow_skip:
        raise Problem(403, "forbidden", "This project does not allow skipping")
    task = await lock_task(db, assignment.task_id)
    await hold(db, project, assignment)
    assignment.state, assignment.lease_until = AssignmentState.SKIPPED, None
    assert assignment.user_id is not None
    amounts = {"skipped": 1, "active_ms": take_active_ms(assignment)}
    await count_toward(db, project.id, assignment.user_id, assignment.stage, **amounts)
    _log(db, task, assignment, assignment.user_id, "skip", comment=reason)
    if task.gold is not None:
        return task
    await db.flush()
    skipped = select(func.count()).where(
        Assignment.task_id == task.id,
        Assignment.stage == assignment.stage,
        Assignment.state == AssignmentState.SKIPPED,
    )
    task.open_slots += 1
    if assignment.stage != Stage.ANNOTATE or (await db.scalar(skipped) or 0) < task.labels_wanted:
        return task
    done = len((await label_sets(db, [task.id]))[task.id])
    if done >= workflow_of(project).labels_per_item:
        # They were asked because others disagree. Unless somebody still tries, a reviewer decides.
        if task.open_slots == task.labels_wanted - done:
            await _needs_nobody_else(db, project, task)
            await _end_labeling(db, project, [task])
    else:
        task.state, task.open_slots = TaskState.SKIPPED, 0
        payload = {"project_id": str(project.id), "task_id": str(task.id), "reason": reason}
        await emit(db, "task.skipped", payload, org_id=project.org_id, project_id=project.id)
    return task


async def set_aside(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    user_id: uuid.UUID | None,
    reason: str,
) -> None:
    """Skip tasks for everybody. Labels stay, and nobody goes on with what they have open."""
    if not tasks:
        return
    task_ids = [t.id for t in tasks]
    await unassign(db, task_ids)
    await _close_reviews(db, task_ids)
    for task in await lock_tasks(db, task_ids):  # as they are now that nobody holds them
        task.state, task.open_slots = TaskState.SKIPPED, 0
        _log(db, task, None, user_id, "set_aside", comment=reason)
    payloads = [
        {"project_id": str(project.id), "task_id": str(t.id), "reason": reason} for t in tasks
    ]
    await emit(db, "task.skipped", *payloads, org_id=project.org_id, project_id=project.id)


def make_gold(task: Task, labels: Sequence[Label]) -> None:
    """Use a task with a known answer to measure people."""
    fields = ("class_id", "kind", "data", "attributes")
    # Relations refer to labels by id.
    task.gold = [{"id": str(a.id)} | {f: getattr(a, f) for f in fields} for a in labels]
    # Gold tasks are handed out separately, so the normal queue must not offer them.
    task.state, task.open_slots = TaskState.TODO, 0


async def accept(
    db: AsyncSession, project: Project, task: Task, review: Assignment, user_id: uuid.UUID
) -> None:
    """Finish a review."""
    if task.state != TaskState.REVIEW:
        raise Problem(409, "task_closed", "This task is not waiting for review")
    if final := review.id if review.version > 0 else review.based_on:
        finals = {task.id: final}
    else:
        finals = await _to_review(db, project, [task.id])
    review.state, review.lease_until = AssignmentState.SUBMITTED, None
    review.submitted_at = datetime.now(UTC)
    _log(db, task, review, user_id, "accept")
    await _finish(db, project, [task], finals)
    amounts = {"submitted": 1, "completed": 1, "active_ms": take_active_ms(review)}
    await count_toward(db, project.id, user_id, Stage.REVIEW, **amounts)
    await _count_decided(db, project, [task.id], 1)


async def accept_all(
    db: AsyncSession, project: Project, tasks: Sequence[Task], user_id: uuid.UUID | None
) -> None:
    """Make the labels of tasks that wait for review final, without anybody looking at them."""
    task_ids = [t.id for t in tasks]
    await _close_reviews(db, task_ids)
    for task in tasks:
        _log(db, task, None, user_id, "accept")
    await _finish(db, project, tasks, await _to_review(db, project, task_ids))
    if user_id:
        await count_toward(db, project.id, user_id, Stage.REVIEW, completed=len(tasks))
    await _count_decided(db, project, task_ids, 1)


async def finish_with_model(
    db: AsyncSession,
    project: Project,
    finals: dict[uuid.UUID, uuid.UUID],
    user_id: uuid.UUID | None,
    *,
    action: str = "accept_model",
) -> None:
    """Make what a model suggested final, without anybody looking at it.

    Args:
        db: The caller has locked the tasks and commits.
        project: The project of the tasks.
        finals: The suggestions to keep, by the id of their task.
        user_id: Who decided this.
        action: What the history calls it.
    """
    await db.execute(
        text("""
            UPDATE tasks t SET
                state = 'done', open_slots = 0, final_assignment_id = new.final_id,
                completed_at = now(), updated_at = now(), annotation_count = (
                    SELECT count(*) FROM annotations WHERE assignment_id = new.final_id
                )
            FROM unnest(CAST(:ids AS uuid[]), CAST(:finals AS uuid[])) AS new (id, final_id)
            WHERE t.id = new.id
        """),
        {"ids": list(finals), "finals": list(finals.values())},
    )
    found = select(Task).where(Task.id.in_(finals)).order_by(Task.id)
    tasks = (await db.scalars(found.execution_options(populate_existing=True))).all()
    for task in tasks:
        db.add(
            Submission(
                project_id=project.id,
                task_id=task.id,
                assignment_id=finals[task.id],
                user_id=user_id,
                action=action,
                round=task.round,
                active_ms=0,
            )
        )
    await _announce(db, project, tasks)


async def _count_decided(
    db: AsyncSession, project: Project, task_ids: Sequence[uuid.UUID], by: int
) -> None:
    """Add to the totals of everybody whose labels a reviewer decided about, or take it back.

    Their labels were accepted, or corrected where they are so unlike the final ones that two
    people would count as disagreeing. The tasks have to be finished.
    """
    final = aliased(Assignment)
    query = (
        select(Assignment, final)
        .join(Task, Task.id == Assignment.task_id)
        .outerjoin(final, final.id == Task.final_assignment_id)
        .where(
            Assignment.task_id.in_(task_ids),
            Assignment.stage == Stage.ANNOTATE,
            Assignment.state == AssignmentState.SUBMITTED,
            Assignment.user_id.is_not(None),
            Assignment.origin.is_(None),  # daily_stats is about work that was done here
        )
    )
    rows = (await db.execute(query)).all()
    beside_final = [[a, b] if b and b is not a else [a] for a, b in rows]
    limit = dispute_limit(workflow_of(project))
    totals: defaultdict[uuid.UUID, Counter[str]] = defaultdict(Counter)
    for (mine, _), (_, least, _) in zip(
        rows, await _compared(db, project, beside_final), strict=True
    ):
        is_kept = least is None or least >= limit
        totals[mine.user_id]["accepted" if is_kept else "corrected"] += by
    # Always in the same order, so two reviewers never wait for each other's totals.
    for user_id in sorted(totals):
        await count_toward(db, project.id, user_id, Stage.ANNOTATE, **totals[user_id])


async def why_final(db: AsyncSession, task: Task, assignment: Assignment) -> str | None:
    """Return why a person can no longer change work they finished, or None when they can."""
    if assignment.stage == Stage.REVIEW:
        history = select(Submission.assignment_id).where(Submission.task_id == task.id)
        last = await db.scalar(history.order_by(Submission.id.desc()).limit(1))
        # Accepting it has to be the last thing that happened.
        if task.state != TaskState.DONE or last != assignment.id:
            return "Somebody else has already continued with this task"
        return None
    if task.gold is not None:
        return None
    by_manager = exists().where(
        Submission.task_id == task.id,
        Submission.round == task.round,
        Submission.action.in_(("accept", "send_to_review", "set_aside")),
    )
    in_review = exists().where(
        Assignment.task_id == task.id,
        Assignment.stage == Stage.REVIEW,
        Assignment.state != AssignmentState.RELEASED,
    )
    if await db.scalar(select(or_(by_manager, in_review))):
        return "A reviewer has already continued with this task"
    holding = await _holding(db, task, assignment)
    if len(holding) >= task.labels_wanted and not await _asks_in_vain(db, task, holding):
        return "Somebody else has already continued with this task"
    return None


async def _holding(db: AsyncSession, task: Task, mine: Assignment) -> Sequence[str]:
    """Return the states of what others label or have labeled in a task."""
    query = select(Assignment.state).where(
        Assignment.task_id == task.id,
        Assignment.id != mine.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state.in_((*OPEN, AssignmentState.SUBMITTED)),
    )
    return (await db.scalars(query)).all()


async def _asks_in_vain(db: AsyncSession, task: Task, holding: Sequence[str]) -> bool:
    """Return whether more people were asked about a dispute, and nobody has come yet."""
    last = (await _last_events(db, [task.id])).get(task.id)
    return last == "ask_more" and not any(s in OPEN for s in holding)


async def take_back(db: AsyncSession, project: Project, assignment: Assignment) -> None:
    """Let a person go on with work they finished, as long as nobody built on it.

    Raises:
        Problem: 409 when somebody else has already continued from it.
    """
    task = await lock_task(db, assignment.task_id)
    await db.refresh(assignment, with_for_update=True)
    if assignment.state not in (AssignmentState.SUBMITTED, AssignmentState.SKIPPED):
        raise Problem(409, "not_finished", "This task is still open")
    if why := await why_final(db, task, assignment):
        raise Problem(409, "task_taken", why)
    was_done = task.state == TaskState.DONE
    if assignment.stage == Stage.REVIEW:
        await _count_decided(db, project, [task.id], -1)
        task.state, task.open_slots = TaskState.REVIEW, 0
        task.final_assignment_id, task.completed_at = None, None
    elif task.gold is None:
        holding = await _holding(db, task, assignment)
        if await _asks_in_vain(db, task, holding):
            task.labels_wanted = len(holding) + 1  # with other labels, no more may be needed
        task.open_slots = task.labels_wanted - len(holding) - 1
        task.state, task.agreement, task.least_agreement = TaskState.TODO, None, None
        task.final_assignment_id, task.completed_at = None, None

    # The day's totals were raised when the work was finished; it will be counted again. The time
    # stays counted, and only what comes on top of it is added then.
    amounts: dict[str, float] = {"completed": -1} if was_done else {}
    if assignment.state == AssignmentState.SKIPPED:
        amounts["skipped"] = -1
    else:
        amounts["submitted"] = -1
        if assignment.stage == Stage.ANNOTATE:
            amounts["annotations"] = -len(await labels_of(db, assignment))
    if assignment.gold_score is not None:
        amounts |= {"gold_sum": -assignment.gold_score, "gold_count": -1}
        assignment.gold_score = None
    assert assignment.user_id is not None
    if assignment.origin is None:  # what was brought in never counted
        await count_toward(db, project.id, assignment.user_id, assignment.stage, **amounts)
    assignment.state, assignment.submitted_at = AssignmentState.ACTIVE, None
    assignment.lease_until = _lease(project)
    _log(db, task, assignment, assignment.user_id, "take_back")
    await db.flush()


async def take_back_return(db: AsyncSession, project: Project, review: Assignment) -> None:
    """Bring a task that a reviewer sent back into their review again, as send_back found it.

    Raises:
        Problem: 409 when somebody has begun to work on it.
    """
    task = await lock_task(db, review.task_id)
    await db.refresh(review, with_for_update=True)
    history = select(Submission).where(Submission.task_id == task.id)
    last = await db.scalar(history.order_by(Submission.id.desc()).limit(1))
    if last is None or last.action != "return" or last.user_id != review.user_id:
        raise Problem(409, "task_taken", "Somebody else has already continued with this task")
    # send_back gave both the same time, and opening a task to work on it is saved, too.
    begun = exists().where(
        Assignment.task_id == task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.updated_at > last.created_at,
    )
    if task.state != TaskState.TODO or await db.scalar(select(begun)):
        raise Problem(
            409, "task_taken", "It cannot be taken back, because somebody already works on it"
        )
    sent = select(Submission.assignment_id).where(
        Submission.task_id == task.id,
        Submission.action == "return",
        Submission.created_at == last.created_at,
    )
    attempts = await db.scalars(select(Assignment).where(Assignment.id.in_(sent)))
    for attempt in attempts.all():
        submitted = history.where(
            Submission.assignment_id == attempt.id, Submission.action == "submit"
        )
        before = await db.scalar(submitted.order_by(Submission.id.desc()).limit(1))
        attempt.submitted_at = before.created_at if before else last.created_at
        attempt.state = AssignmentState.SUBMITTED
        if attempt.user_id and attempt.origin is None:
            await count_toward(db, project.id, attempt.user_id, Stage.ANNOTATE, returned=-1)
    task.state, task.open_slots, task.round = TaskState.REVIEW, 0, last.round
    await db.flush()
    review.state, review.lease_until = AssignmentState.ACTIVE, _lease(project)
    review.based_on = (await _to_review(db, project, [task.id])).get(task.id)
    assert review.user_id is not None
    await count_toward(db, project.id, review.user_id, Stage.REVIEW, submitted=-1)
    _log(db, task, review, review.user_id, "take_back")
    await db.flush()


async def who_can_change(
    db: AsyncSession, task: Task, user_id: uuid.UUID, *, manages: bool
) -> Assignment | bool:
    """Return the finished work a person can go on with, or whether they can review the task again.

    Those who manage a project change what is final. Their own labels are only that when nobody
    else had to label the item.
    """
    own = None
    for stage in (Stage.REVIEW, Stage.ANNOTATE):
        mine = await own_assignment(db, task.id, user_id, stage)
        is_finished = mine and mine.state in (AssignmentState.SUBMITTED, AssignmentState.SKIPPED)
        if mine and is_finished and await why_final(db, task, mine) is None:
            own = mine
            break
    again = manages and task.state == TaskState.DONE and task.gold is None
    is_final = own is not None and (own.stage == Stage.REVIEW or task.labels_wanted == 1)
    return own if own and (is_final or not again) else again


async def change(
    db: AsyncSession, project: Project, task_id: uuid.UUID, user_id: uuid.UUID, *, manages: bool
) -> Assignment:
    """Have a person change a finished task: their own work, or as a review of what is final.

    Raises:
        Problem: 409 when it is not finished, or somebody else went on with it.
    """
    task = await lock_task(db, task_id)
    can = await who_can_change(db, task, user_id, manages=manages)
    if isinstance(can, Assignment):
        await take_back(db, project, can)
        return can
    if not can:
        raise Problem(
            409,
            "cannot_change",
            "This task is not finished, or somebody else has already continued with it. "
            "Load it again to see",
        )
    return await _take_for_review(db, project, task, user_id)


async def _close_reviews(
    db: AsyncSession, task_ids: Collection[uuid.UUID], *, finished_too: bool = False
) -> None:
    """Throw away unfinished review work, whose starting point is about to change."""
    mine = select(Assignment.id).where(
        Assignment.task_id.in_(task_ids), Assignment.stage == Stage.REVIEW
    )
    if not finished_too:
        mine = mine.where(Assignment.state != AssignmentState.SUBMITTED)
    await db.execute(delete(Annotation).where(Annotation.assignment_id.in_(mine)))
    await db.execute(
        update(Assignment)
        .where(Assignment.id.in_(mine))
        .values(state=AssignmentState.RELEASED, version=0, based_on=None, lease_until=None)
    )


async def send_back(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    user_id: uuid.UUID,
    comment: str,
    *,
    assignment_ids: Collection[uuid.UUID] = (),
    action: str = "return",
    wanted: int = 0,
) -> None:
    """Return finished work to the people who did it.

    Their labels are copied into the history first, so what the reviewer saw is never lost.
    Work of people who left the project goes to the queue instead, to continue from there. Where
    fewer people than wanted labeled a task, their work stays and the missing ones are asked.
    """
    task_ids = [t.id for t in tasks]
    sets = await label_sets(db, task_ids)
    for task in tasks:
        task.labels_wanted = max(task.labels_wanted, wanted)
    chosen = [
        s
        for some in sets.values()
        for s in some
        if len(some) >= wanted and (not assignment_ids or s.id in assignment_ids)
    ]
    if not chosen and assignment_ids:
        raise Problem(404, "not_found", "Those labels are not part of this task")
    authors = {s.user_id for s in chosen if s.user_id}
    still_here = await who_can(db, project, authors, P.TASK_ANNOTATE)
    await _close_reviews(db, task_ids, finished_too=True)
    labels = await labels_of_all(db, chosen)
    held = await db.scalars(
        select(Assignment.task_id).where(
            Assignment.task_id.in_(task_ids),
            Assignment.stage == Stage.ANNOTATE,
            Assignment.state.in_(OPEN),
        )
    )
    holding = Counter(held)
    by_task = {t.id: t for t in tasks}
    now = datetime.now(UTC)  # see take_back_return
    for task in tasks:
        task.open_slots = task.labels_wanted - len(sets[task.id]) - holding[task.id]
    for attempt in chosen:
        task = by_task[attempt.task_id]
        _log(db, task, attempt, user_id, action, comment=comment, labels=labels[attempt.id], at=now)
        attempt.submitted_at, attempt.updated_at = None, now
        if attempt.user_id in still_here:
            attempt.state = AssignmentState.RETURNED
        else:
            attempt.state = AssignmentState.RELEASED
            task.open_slots += 1
    if action == "return":
        returned = Counter(s.user_id for s in chosen if s.user_id and s.origin is None)
        for author in sorted(returned):  # as in _count_decided
            await count_toward(db, project.id, author, Stage.ANNOTATE, returned=returned[author])
    with_labels = {s.task_id for s in chosen}
    for task in tasks:
        if task.id not in with_labels:
            _log(db, task, None, user_id, action, comment=comment, at=now)
        task.state, task.round = TaskState.TODO, task.round + 1
        task.final_assignment_id, task.completed_at = None, None
    payloads = [
        {"project_id": str(project.id), "task_id": str(i), "comment": comment} for i in task_ids
    ]
    await emit(db, "task.returned", *payloads, org_id=project.org_id, project_id=project.id)


def says_why(entry: Any) -> ColumnElement[bool]:
    """Match what the history has to say to whoever does a task again."""
    is_told = and_(entry.action == "reopen", entry.comment != REOPENED)
    return or_(entry.action == "return", is_told)


async def reopen(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    user_id: uuid.UUID,
    comment: str = REOPENED,
) -> None:
    """Open tasks again that are finished or skipped, for as many people as the project wants."""
    task_ids, wanted = [t.id for t in tasks], workflow_of(project).labels_per_item
    await db.execute(
        delete(Assignment).where(
            Assignment.task_id.in_(task_ids), Assignment.state == AssignmentState.SKIPPED
        )
    )
    query = select(Assignment).join(Task, Task.final_assignment_id == Assignment.id)
    finals = {a.task_id: a for a in await db.scalars(query.where(Task.id.in_(task_ids)))}
    labels = await labels_of_all(
        db, [a for a in finals.values() if a.stage == Stage.REVIEW or a.origin == BY_AREA]
    )
    accepted = set(await db.scalars(select(Task.id).where(Task.id.in_(task_ids), was_accepted())))
    by_people = []
    for task in tasks:
        final = finals.get(task.id)
        if final is None or final.stage != Stage.SUGGEST or task.id in accepted:
            by_people.append(task)
            if final and final.stage == Stage.REVIEW:
                # Annotators continue from their own labels, so the reviewer's go into the history.
                was = labels[final.id]
                _log(db, task, final, user_id, "reopen", comment=comment, labels=was)
            continue
        # A model finished this. Nobody's work is sent back, so it is as if that never happened.
        task.labels_wanted = max(task.labels_wanted, wanted)
        task.state, task.open_slots, task.annotation_count = TaskState.TODO, task.labels_wanted, 0
        task.final_assignment_id, task.completed_at = None, None
        _log(db, task, None, user_id, "reopen", comment=comment, labels=labels.get(final.id))
        if final.origin == BY_AREA:
            # It is taken back because it was wrong, so nobody should start from it.
            await db.delete(final)
    if by_people:
        await send_back(db, project, by_people, user_id, comment, action="reopen", wanted=wanted)


async def send_to_review(
    db: AsyncSession,
    tasks: Sequence[Task],
    user_id: uuid.UUID,
    *,
    final: Assignment | None = None,
    labels: Sequence[Annotation] | None = None,
) -> None:
    """Have finished tasks checked by another reviewer, starting from their final labels.

    Settling a task says what was final, and which labels it is about to change, for unsettle.
    """
    await _close_reviews(db, [t.id for t in tasks])
    for task in tasks:
        task.state, task.open_slots = TaskState.REVIEW, 1
        task.final_assignment_id, task.completed_at = None, None
        _log(db, task, final, user_id, "send_to_review", labels=labels)


# --- Settling ----------------------------------------------------------------------------


def labels_from(checker: SchemaChecker, answers: Iterable[AnswerIn]) -> list[Annotation]:
    """Return answers as labels that are not saved yet.

    Raises:
        Problem: 422 when one does not fit the label schema.
    """
    found = []
    for answer in answers:
        question = checker.questions.get(answer.question_id)
        if question is None:
            raise Problem(
                422, "bad_answer", f"The label schema has no question “{answer.question_id}”"
            )
        data = {"value": answer.value} | ({"target": answer.target} if answer.target else {})
        label = Annotation(
            id=new_id(), class_id=question.id, kind=Kind.ANSWER, data=data, attributes={}
        )
        label.source, label.edited = Source.HUMAN, False
        if not is_empty(answer.value):
            try:
                label.data = checker.check(label)
            except ValueError as exc:
                raise Problem(422, "bad_answer", f"“{question.title}”: {reason(exc)}") from exc
        found.append(label)
    return found


def _is_same(a: Any, b: Any) -> bool:
    """Return whether two answers are the same. The options of a multiselect have no order."""
    if isinstance(a, list) and isinstance(b, list) and all(isinstance(v, str) for v in (*a, *b)):
        return set(a) == set(b)
    return a == b


def _with_answers(
    checker: SchemaChecker,
    labels: Sequence[Annotation],
    answers: Iterable[AnswerIn],
    said: Iterable[Annotation],
) -> list[Annotation]:
    """Return labels with some answers in place of the old ones.

    An answer that somebody gave already comes with the reason they wrote down.
    """
    notes = [a for a in said if a.kind == Kind.ANSWER and a.data.get("note")]
    after = {
        (a.class_id, a.data.get("target")) if a.kind == Kind.ANSWER else a.id: a for a in labels
    }
    for new in labels_from(checker, answers):
        value, asked = new.data["value"], (new.class_id, new.data.get("target"))
        old = after.get(asked)
        if is_empty(value):
            after.pop(asked, None)
        elif old is None or not _is_same(old.data["value"], value):
            new.id = old.id if old else new.id
            for a in notes:
                if (a.class_id, a.data.get("target")) == asked and _is_same(a.data["value"], value):
                    new.data = new.data | {"note": a.data["note"]}
            after[asked] = new
    return list(after.values())


async def _needs_nobody_else(db: AsyncSession, project: Project, task: Task) -> None:
    """Refuse to end the labeling of an open task before everybody it needs is done.

    Raises:
        Problem: 409 when people still have to label it.
    """
    sets = (await label_sets(db, [task.id]))[task.id]
    if not sets:
        raise Problem(409, "not_labeled", "Nobody has labeled this task yet, so label it first")
    held = select(func.count()).where(
        Assignment.task_id == task.id,
        Assignment.stage == Stage.ANNOTATE,
        Assignment.state.in_(OPEN),
    )
    wanted = min(task.labels_wanted, workflow_of(project).labels_per_item)
    left = max(await db.scalar(held) or 0, wanted - len(sets))
    if left:
        people = "One more person has" if left == 1 else f"{left} more people have"
        raise Problem(
            409, "still_open", f"{people} to label this task. It can be settled when they are done"
        )


async def _end_labeling(db: AsyncSession, project: Project, tasks: Sequence[Task]) -> None:
    """Put open tasks into review that need nobody else."""
    if not tasks:
        return
    sets = await label_sets(db, [t.id for t in tasks])
    compared = await _compared(db, project, [sets[t.id] for t in tasks])
    for task, (mean, least, _) in zip(tasks, compared, strict=True):
        task.agreement, task.least_agreement = mean, least
        task.state, task.open_slots = TaskState.REVIEW, 1
        task.labels_wanted = len(sets[task.id])


async def _take_for_review(
    db: AsyncSession, project: Project, task: Task, user_id: uuid.UUID
) -> Assignment:
    """Have a person review a task, also when it is finished or they reviewed it before."""
    final = task.final_assignment_id
    if task.state == TaskState.DONE:
        was = await db.get(Assignment, final) if final else None
        is_own = was is not None and (was.user_id, was.stage) == (user_id, Stage.REVIEW)
        labels = await labels_of(db, was) if was and is_own else None
        await send_to_review(db, [task], user_id, final=was, labels=labels)
    mine = await own_assignment(db, task.id, user_id, Stage.REVIEW, lock=True)
    if mine and mine.state == AssignmentState.SUBMITTED:
        if (final or (await _to_review(db, project, [task.id])).get(task.id)) != mine.id:
            # Others have changed the labels since, so their own from back then no longer count.
            await db.execute(delete(Annotation).where(Annotation.assignment_id == mine.id))
            mine.version, mine.based_on = 0, None
        mine.state = AssignmentState.RELEASED
        await db.flush()
    review = await claim(db, project, task.id, user_id, Stage.REVIEW)
    if final and final != review.id and review.version == 0:
        review.based_on = final
    return review


async def kept_when_settled(
    db: AsyncSession, project: Project, tasks: Sequence[Task]
) -> dict[uuid.UUID, uuid.UUID]:
    """Return the labels that settling each task without an answer makes final."""
    finals = {t.id: t.final_assignment_id for t in tasks if t.final_assignment_id}
    return finals | await _to_review(db, project, [t.id for t in tasks if t.id not in finals])


async def settle(
    db: AsyncSession,
    project: Project,
    task_id: uuid.UUID,
    user_id: uuid.UUID,
    answers: Sequence[AnswerIn],
    *,
    active_ms: int,
) -> list[Missing]:
    """Decide what the labels of a task are: the final or best ones, with these answers in them.

    It is a review like any other, taken and accepted in one step, also when nothing changes.

    Returns:
        What is missing, when something is. Then nothing has changed.

    Raises:
        Problem: When the task cannot be settled now, or an answer does not fit the label schema.
    """
    task = await lock_task(db, task_id)
    if task.project_id != project.id:
        raise Problem(404, "not_found", "Task not found")
    if task.gold is not None:
        raise Problem(409, "is_gold", "This task has a known answer, so there is nothing to settle")
    if task.state == TaskState.SKIPPED:
        raise Problem(409, "task_closed", "This task was skipped. Reopen it to have it labeled")
    if task.state == TaskState.TODO:
        await _needs_nobody_else(db, project, task)
    reviewed = exists().where(
        Assignment.task_id == task.id,
        Assignment.stage == Stage.REVIEW,
        Assignment.state.in_(OPEN),
        Assignment.user_id != user_id,
    )
    if await db.scalar(select(reviewed)):
        raise Problem(409, "task_taken", "Somebody else is working on this task")
    missing = await settle_all(db, project, [task], user_id, answers, active_ms=active_ms)
    return missing.get(task.id, [])


async def settle_all(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    user_id: uuid.UUID,
    answers: Sequence[AnswerIn] | Mapping[uuid.UUID, Sequence[AnswerIn]],
    *,
    active_ms: int = 0,
    comment: str | None = None,
) -> dict[uuid.UUID, list[Missing]]:
    """Give answers to many tasks at once, as a review of each by one person.

    Args:
        db: The caller has locked the tasks, knows that nobody else works on them, and commits.
        project: The project of the tasks.
        tasks: Those that people have labeled, or a model.
        user_id: Who decided this.
        answers: What takes the place of the final or best answers: the same in all tasks, or those
            of each by its id. All other labels stay.
        active_ms: Time spent on each.
        comment: What the history says about it.

    Returns:
        What is missing in those that stay as they are, because something is, by their id.
    """
    checker = await checker_for(db, project)
    ids = [t.id for t in tasks]
    kept = await kept_when_settled(db, project, tasks)
    await _close_reviews(db, [t.id for t in tasks if t.state == TaskState.DONE])
    of_mine = select(Assignment).where(
        Assignment.task_id.in_(ids),
        Assignment.user_id == user_id,
        Assignment.stage == Stage.REVIEW,
    )
    mine = {a.task_id: a for a in await db.scalars(of_mine.with_for_update())}
    of_kept = select(Assignment).where(Assignment.id.in_(kept.values()))
    sources = {a.task_id: a for a in await db.scalars(of_kept)}
    for task_id, review in mine.items():
        # What they have begun counts. What they once finished does only while it is final.
        if review.version > 0 and review.state != AssignmentState.SUBMITTED:
            sources[task_id] = review
    before = await labels_of_all(db, sources.values())
    said: defaultdict[uuid.UUID, list[Annotation]] = defaultdict(list)
    if any(q.explain for q in checker.schema.questions):
        sets = [a for some in (await label_sets(db, ids)).values() for a in some]
        labels = await labels_of_all(db, sets)
        for a in sets:
            said[a.task_id] += labels[a.id]
    contents: dict[uuid.UUID, Any] = {}
    if any(q.scope != "item" for q in checker.schema.questions):
        of_items = select(Task.id, Item.content).join(Item, Item.id == Task.item_id)
        contents = dict((await db.execute(of_items.where(Task.id.in_(ids)))).all())

    after: dict[uuid.UUID, list[Annotation]] = {}
    missing: dict[uuid.UUID, list[Missing]] = {}
    for task in tasks:
        old = before[sources[task.id].id] if task.id in sources else []
        content = contents.get(task.id)
        given = answers[task.id] if isinstance(answers, Mapping) else answers
        new = checker.still_asked(_with_answers(checker, old, given, said[task.id]), content)
        if lacks := checker.missing(new, content):
            missing[task.id] = lacks
        else:
            after[task.id] = new
    tasks = [t for t in tasks if t.id in after]
    if not tasks:
        return missing

    finals = {t.id: t.final_assignment_id for t in tasks}
    for task in tasks:
        if task.state == TaskState.DONE:
            is_own = task.id in mine and finals[task.id] == mine[task.id].id
            labels = before[mine[task.id].id] if is_own else None
            # What was final, and the labels that are about to change, for unsettle_all.
            _log(db, task, sources.get(task.id), user_id, "send_to_review", labels=labels)
        elif task.state == TaskState.TODO:
            _log(db, task, None, user_id, "send_to_review")
    await _end_labeling(db, project, [t for t in tasks if t.state == TaskState.TODO])

    now = datetime.now(UTC)
    changed, spent = [], 0
    for task in tasks:
        review, source = mine.get(task.id), sources.get(task.id)
        if review is None:
            review = mine[task.id] = Assignment(
                id=new_id(),
                task_id=task.id,
                project_id=project.id,
                user_id=user_id,
                stage=Stage.REVIEW,
                version=0,
                active_ms=0,
                counted_ms=0,
                updated_at=now,
            )
            db.add(review)
        old = before[source.id] if source else []
        if [a.id for a in after[task.id]] != [a.id for a in old] or any(
            a is not b for a, b in zip(after[task.id], old, strict=True)
        ):
            changed.append(task.id)
            review.version += 1
        elif source is not review:
            review.version = 0
        if source is not review:
            review.based_on = source.id if source else None
        # A client cannot claim more time than passed since its last save.
        elapsed = int((now - review.updated_at).total_seconds() * 1000)
        review.active_ms += min(active_ms, elapsed + 5000)
        review.state, review.lease_until = AssignmentState.SUBMITTED, None
        review.submitted_at = review.updated_at = now
        spent += take_active_ms(review)
    await db.flush()
    stale = [mine[t.id].id for t in tasks if t.id in changed or sources.get(t.id) is not mine[t.id]]
    await db.execute(delete(Annotation).where(Annotation.assignment_id.in_(stale)))
    await add_labels(
        db,
        project.id,
        (
            (mine[i].id, i, _as_corrected(before[sources[i].id] if i in sources else [], after[i]))
            for i in changed
        ),
    )
    for task in tasks:
        _log(db, task, mine[task.id], user_id, "accept", comment=comment)
    reviews = [mine[t.id] for t in tasks]
    made = {r.task_id: r.id if r.version > 0 else r.based_on for r in reviews}
    await _finish(db, project, tasks, {i: final for i, final in made.items() if final})
    amounts = {"submitted": len(tasks), "completed": len(tasks), "active_ms": spent}
    await count_toward(db, project.id, user_id, Stage.REVIEW, **amounts)
    await _count_decided(db, project, [t.id for t in tasks], 1)
    return missing


def _as_corrected(before: Sequence[Annotation], after: Sequence[Annotation]) -> list[Any]:
    """Return labels to store. A label that a model made stays its label, and was edited."""
    known = {a.id: a for a in before}
    found: list[Any] = []
    for label in after:
        old = known.get(label.id)
        if old is None or old is label or old.source == Source.HUMAN:
            found.append(label)
            continue
        fields = {f: getattr(label, f) for f in ("id", "class_id", "kind", "data", "attributes")}
        origin = {"source": old.source, "confidence": old.confidence, "edited": True}
        found.append(SimpleNamespace(**fields, **origin))
    return found


async def unsettle(
    db: AsyncSession, project: Project, task_id: uuid.UUID, user_id: uuid.UUID
) -> TaskState:
    """Take back what a person settled, and return the state in which the task was before.

    Raises:
        Problem: When they have not settled it, or somebody went on with it.
    """
    task = await lock_task(db, task_id)
    review = await own_assignment(db, task_id, user_id, Stage.REVIEW)
    if review is None or review.project_id != project.id:
        raise Problem(404, "not_found", "You have not settled this task")
    of_mine = select(Submission.action).where(
        Submission.task_id == task_id, Submission.assignment_id == review.id
    )
    if await db.scalar(of_mine.order_by(Submission.id.desc()).limit(1)) == "take_back":
        raise Problem(409, "not_settled", "You already took back your decision about this task")
    if review.state != AssignmentState.SUBMITTED:
        raise Problem(409, "not_finished", "This task is still open")
    if why := await why_final(db, task, review):
        raise Problem(409, "task_taken", why)
    await unsettle_all(db, project, [task], user_id)
    return TaskState(task.state)


async def unsettle_all(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    user_id: uuid.UUID,
    *,
    by: uuid.UUID | None = None,
) -> None:
    """Take back what a person settled, where that is the last thing that happened to a task.

    A task that waited for a decision waits again, without theirs. One that more people were to
    label is given to them again. One that was finished is finished again, now, with the labels that
    were final: programs and models that learned from the decision have to hear of it. What it was
    is in the history, see settle_all. by is who takes it back, when that is somebody else.
    """
    if not tasks:
        return
    ids = [t.id for t in tasks]
    await _count_decided(db, project, ids, -1)
    of_mine = select(Assignment).where(
        Assignment.task_id.in_(ids),
        Assignment.user_id == user_id,
        Assignment.stage == Stage.REVIEW,
    )
    mine = {a.task_id: a for a in await db.scalars(of_mine.with_for_update())}
    of_reviews = select(Submission).where(
        Submission.task_id.in_(ids),
        Submission.assignment_id.in_([a.id for a in mine.values()]),
    )
    newest = of_reviews.ext(distinct_on(Submission.task_id)).order_by(
        Submission.task_id, Submission.id.desc()
    )
    decided = {s.task_id: s.created_at for s in await db.scalars(newest)}
    # Settling is one transaction, so both have the same time. A manager's request has another.
    sent = select(Submission).where(
        Submission.task_id.in_(ids), Submission.action == "send_to_review"
    )
    was = {s.task_id: s for s in await db.scalars(sent) if s.created_at == decided[s.task_id]}
    were_open = [i for i, s in was.items() if s.assignment_id is None]
    said = {i: len(sets) for i, sets in (await label_sets(db, were_open)).items()}
    wanted = workflow_of(project).labels_per_item
    now = datetime.now(UTC)
    finals, again = {}, []
    for task in tasks:
        review, before = mine[task.id], was.get(task.id)
        task.state, task.open_slots = TaskState.REVIEW, 1
        if said.get(task.id, wanted) < wanted:
            task.state, task.labels_wanted = TaskState.TODO, wanted
            task.open_slots = wanted - said[task.id]
            task.agreement = task.least_agreement = None
        task.final_assignment_id, task.completed_at = None, None
        _log(db, task, review, by or user_id, "take_back")
        if before and before.assignment_id:
            finals[task.id] = before.assignment_id
        if before and before.assignment_id == review.id:
            again.append(
                (review.id, task.id, [SimpleNamespace(**a) for a in before.annotations or []])
            )
            review.submitted_at = now
        else:
            review.state, review.submitted_at = AssignmentState.RELEASED, None
            review.version, review.based_on = 0, None
    await db.flush()
    reviews = [a.id for a in mine.values()]
    await db.execute(delete(Annotation).where(Annotation.assignment_id.in_(reviews)))
    if again:
        await add_labels(db, project.id, again)
    amounts = {"submitted": -len(tasks), "completed": -len(tasks)}
    await count_toward(db, project.id, user_id, Stage.REVIEW, **amounts)
    await _finish(db, project, [t for t in tasks if t.id in finals], finals)


# --- Handing work out --------------------------------------------------------------------


async def assign(
    db: AsyncSession,
    project: Project,
    tasks: Sequence[Task],
    people_for: Mapping[uuid.UUID, Sequence[uuid.UUID]],
    stage: Stage,
) -> None:
    """Reserve places of locked tasks for people who have neither these tasks nor finished them."""
    before = select(Assignment).where(
        Assignment.task_id.in_(people_for),
        Assignment.stage == stage,
        Assignment.state == AssignmentState.RELEASED,
    )
    before = before.with_for_update().execution_options(populate_existing=True)
    released = {(a.task_id, a.user_id): a for a in await db.scalars(before)}
    bases = await _bases_for(db, project, tasks, stage)
    for task in tasks:
        for user_id in people_for[task.id]:
            assignment = released.get((task.id, user_id))
            if assignment is None:
                assignment = Assignment(
                    id=new_id(),
                    task_id=task.id,
                    project_id=project.id,
                    user_id=user_id,
                    stage=stage,
                    version=0,
                    active_ms=0,
                )
                db.add(assignment)
            if assignment.version == 0:
                # What they started from may have changed since they let go of it.
                assignment.based_on = bases.get(task.id)
            assignment.state, assignment.lease_until = AssignmentState.ASSIGNED, None
        task.open_slots -= len(people_for[task.id])


async def unassign(
    db: AsyncSession,
    task_ids: Sequence[uuid.UUID],
    *,
    user_ids: Sequence[uuid.UUID] = (),
    stages: Collection[Stage] = tuple(STATE_FOR),
) -> list[uuid.UUID]:
    """Return tasks to the queue, all people's or only these. Returns those that changed.

    Labels that were started are kept. Other people get the tasks first: for a while, the queue
    offers them to the person who had them only when nothing else is left.
    """
    await _lock(db, task_ids)
    result = await db.execute(
        text("""
            WITH freed AS (
                UPDATE assignments
                SET state = 'released', lease_until = now() + :later, updated_at = now()
                WHERE task_id = ANY(:task_ids) AND state IN ('active', 'assigned', 'returned')
                    AND stage = ANY(:stages) AND (:everybody OR user_id = ANY(:user_ids))
                RETURNING task_id
            )
            UPDATE tasks t SET
                open_slots = t.open_slots + CASE WHEN t.gold IS NULL THEN freed.n ELSE 0 END,
                updated_at = now()
            FROM (SELECT task_id, count(*) AS n FROM freed GROUP BY task_id) freed
            WHERE t.id = freed.task_id
            RETURNING t.id
        """),
        {
            "later": LATER,
            "task_ids": list(task_ids),
            "stages": [s.value for s in stages],
            "everybody": not user_ids,
            "user_ids": list(user_ids),
        },
    )
    return [*result.scalars()]


async def unassign_person(
    db: AsyncSession,
    user_id: uuid.UUID,
    project_ids: Collection[uuid.UUID],
    stages: Collection[Stage] = tuple(STATE_FOR),
) -> int:
    """Return everything a person has open in these projects to the queue.

    Returns how many tasks were affected.
    """
    held = select(Assignment.task_id).where(
        Assignment.user_id == user_id,
        Assignment.project_id.in_(project_ids),
        Assignment.state.in_(OPEN),
        Assignment.stage.in_(stages),
    )
    task_ids = (await db.scalars(held.distinct())).all()
    return len(await unassign(db, task_ids, user_ids=[user_id], stages=stages))


# --- Changing many tasks -----------------------------------------------------------------


async def _lock(db: AsyncSession, task_ids: Sequence[uuid.UUID]) -> None:
    """Lock tasks in the order of their ids, so two changes to many tasks cannot deadlock."""
    query = text("SELECT id FROM tasks WHERE id = ANY(:ids) ORDER BY id FOR UPDATE")
    await db.execute(query, {"ids": list(task_ids)})


async def lock_tasks(
    db: AsyncSession, task_ids: Sequence[uuid.UUID], *, wait: bool = True
) -> Sequence[Task]:
    """Lock tasks and return their current state. Tasks that are gone by now are left out.

    Others can still add rows that belong to a task, such as somebody who takes a known answer.
    Without wait, the tasks that somebody else has locked are left out, too.
    """
    query = select(Task).where(Task.id.in_(task_ids)).order_by(Task.id)
    query = query.with_for_update(key_share=True, skip_locked=not wait)
    return (await db.scalars(query.execution_options(populate_existing=True))).all()


async def prioritize(db: AsyncSession, task_ids: Sequence[uuid.UUID], priority: float) -> None:
    """Set the priority of tasks."""
    await _lock(db, task_ids)
    await db.execute(update(Task).where(Task.id.in_(task_ids)).values(priority=priority))


async def remove(db: AsyncSession, task_ids: Sequence[uuid.UUID]) -> None:
    """Take tasks out of their project, with everybody's labels."""
    await _lock(db, task_ids)
    await db.execute(delete(Task).where(Task.id.in_(task_ids)))


async def want_labels(
    db: AsyncSession, project: Project, task_ids: Sequence[uuid.UUID], user_id: uuid.UUID | None
) -> None:
    """Apply the number of labels per item that somebody chose to open tasks.

    Work that people did or are doing is never thrown away. A task that has more of it than is
    wanted now is complete when those who hold it submit, or right away when nobody does.
    """
    wanted = workflow_of(project).labels_per_item
    await _lock(db, task_ids)
    rows = await db.execute(
        text("""
            WITH work AS (
                SELECT t.id,
                    count(a.id) FILTER (WHERE a.state = 'submitted') AS done,
                    count(a.id) FILTER (WHERE a.state IN ('active', 'assigned', 'returned')) AS held
                FROM tasks t LEFT JOIN assignments a ON a.task_id = t.id AND a.stage = 'annotate'
                WHERE t.id = ANY(:task_ids) AND t.state = 'todo' AND t.gold IS NULL
                GROUP BY t.id
            )
            UPDATE tasks t SET
                labels_wanted = greatest(:wanted, done + held),
                open_slots = greatest(:wanted, done + held) - done - held,
                updated_at = now()
            FROM work WHERE t.id = work.id
            RETURNING t.id, done >= :wanted AND held = 0 AS is_complete
        """),
        {"task_ids": list(task_ids), "wanted": wanted},
    )
    complete = [row.id for row in rows if row.is_complete]
    tests = [Task.id.in_(task_ids), Task.gold.is_not(None)]  # for when they are normal tasks again
    await db.execute(update(Task).where(*tests).values(labels_wanted=wanted))
    if complete:
        done = await _after_labeling(db, project, await lock_tasks(db, complete))
        if done and user_id:
            await count_toward(db, project.id, user_id, Stage.ANNOTATE, completed=len(done))
