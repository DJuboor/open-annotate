"""Suggestions in bulk: a model labels many open tasks in the background, for people to correct.

They are saved per task as an assignment of the stage "suggest", which has no user. People start
from it when the workflow says so, and nothing they made is ever changed. Its origin is the name
of the model and when the run started, so a new run replaces only what the same model suggested
before, and a run that was interrupted knows which tasks it finished.

A run with a limit is a trial. It takes random tasks, so that what people think of it holds for the
rest. The next run can go on from there: it keeps the origin and skips what was done, so nothing
is asked twice and everything learned about the trial counts for all of it. A model can also be
tried on tasks that people finished before, which changes nothing about them and shows at once how
good it is. See firstpass.py.

Active learning is one option of a run, prioritize: the more the model doubts, the earlier people
get the task. A label is doubtful when its confidence is near one half, and an answer also when
its confidence is lower. Most doubtful is a label without a confidence. A task counts as doubtful as
its most doubtful label. That number, from 0 to just under 1, becomes the part of the task's
priority after the decimal point, so whole numbers that managers and batches set still come first.
Label what is on top, train, connect the new model, and run it again.
"""

import asyncio
import re
import time
import uuid
from collections import Counter
from collections.abc import AsyncIterator, Collection, Mapping, Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, datetime
from math import floor
from typing import Any, Protocol

import httpx
from sqlalchemy import ColumnElement, delete, exists, func, insert, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import learned, net, reports, tasklist
from openannotate_server.alike import running
from openannotate_server.assist import (
    LeftOut,
    ModelBusy,
    ModelError,
    ModelRefused,
    Plan,
    ask,
    capabilities_of,
    is_sure,
    model_of,
    plan_run,
)
from openannotate_server.batches import resolve, unpack
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.finding import finder, following, tracks
from openannotate_server.labels import Kind, Modality
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Dataset,
    Item,
    ItemState,
    Job,
    JobState,
    ModelConnection,
    Project,
    Source,
    Stage,
    StorageConnection,
    Task,
    TaskState,
    new_id,
)
from openannotate_server.protocol import PredictedLabel, Prompt
from openannotate_server.queue import Permanent, Running, handler
from openannotate_server.response_order import in_letters
from openannotate_server.work import checker_for

SUGGEST = "project.suggest"
_AT_ONCE = {"http": 8, "openai": 16, "decision": 16, finder.KIND: running.AT_ONCE}
_LONG_AT_ONCE = 2  # recordings and documents, of which a server works on one at a time
_ANSWER_SECONDS = 300
_CONNECT_SECONDS = 10
_PAGE_SECONDS = 10  # more for each page
_SCAN_SECONDS = 1500  # more for a scan, whose organs take minutes without a graphics card
_READ_TASKS = 100
FOLLOW = "task.follow"  # what somebody asked for in the editor about one video
_SURE = 0.3  # of an object in it
# How long to wait for a model that is busy or restarting before a run gives up.
RETRY_SECONDS = [1, 4, 15, 30]
_LONGEST_WAIT = 120  # that a model may ask for
_FAILURES_IN_A_ROW = 20
_SHOWN_ERRORS = 5
_DOUBT_FROM = 0.1  # with prioritize, also ask for labels the model hardly believes in


def origin_of(model: ModelConnection, job: Job) -> str:
    """Return how the suggestions of a run are named: the model, and when the run started."""
    return f"{model.name} · {started(job)}"


def started(job: Job) -> str:
    """Return when a run started, as its suggestions are named after it."""
    return f"{job.created_at:%Y-%m-%d %H:%M:%S} UTC"


def name_of(origin: str | None) -> str | None:
    """Return who made suggestions, without when. None when a file came without a name."""
    if origin == learned.NAME:
        return "the model of this project"
    return None if origin in (None, "import") else re.sub(r" · [^·]*$", "", origin)


def _by_same_model(name: str) -> ColumnElement[bool]:
    return func.regexp_replace(Assignment.origin, " · [^·]*$", "") == name


async def rest_of(db: AsyncSession, job: Job) -> dict[str, Any] | None:
    """Return what to ask for to finish a run that ended early, or None when it is complete."""
    failed = (job.result or {}).get("failed")
    if job.state not in (JobState.FAILED, JobState.CANCELLED) and not failed:
        return None
    model = await model_of(db, uuid.UUID(job.payload["model_connection_id"]))
    if model is None:
        return None
    origin = job.payload["origin"] or origin_of(model, job)
    answered = select(func.count()).where(
        Assignment.project_id == job.project_id,
        Assignment.stage == Stage.SUGGEST,
        Assignment.origin == origin,
        Assignment.created_at >= job.created_at,
    )
    done, limit = await db.scalar(answered) or 0, job.payload["limit"]
    if limit is not None:
        limit -= done
        if limit < 1:
            return None
    asked = {k: v for k, v in job.payload.items() if k != "origin"}
    return asked | {"limit": limit, "resume": done > 0 or job.payload["resume"]}


async def last_origin(
    db: AsyncSession, project_id: uuid.UUID, model: ModelConnection
) -> str | None:
    """Return the origin of the last run of a model over a project, for going on with it."""
    query = select(Assignment.origin).where(
        Assignment.project_id == project_id,
        Assignment.stage == Stage.SUGGEST,
        _by_same_model(model.name),
    )
    return await db.scalar(query.order_by(Assignment.id.desc()).limit(1))


def somebody_works_on_it() -> ColumnElement[bool]:
    """Match tasks that are in somebody's hands."""
    theirs = aliased(Assignment)
    return exists().where(
        theirs.task_id == Task.id,
        theirs.user_id.is_not(None),
        theirs.state != AssignmentState.RELEASED,
    )


def somebody_saw_suggestions() -> ColumnElement[bool]:
    """Match tasks where a person started from suggestions, whichever model they came from.

    The other thing work can start from is what a person left behind. What it started from may be
    gone by now, because the same model labeled the task again.
    """
    theirs = aliased(Assignment)
    return exists().where(
        theirs.task_id == Task.id,
        theirs.stage == Stage.ANNOTATE,
        theirs.state == AssignmentState.SUBMITTED,
        began_with_suggestions(theirs),
    )


def began_with_suggestions(theirs: type[Assignment]) -> ColumnElement[bool]:
    """Match the work of people who started from suggestions. See somebody_saw_suggestions."""
    start = aliased(Assignment)
    is_by_a_person = exists().where(start.id == theirs.based_on, start.stage == Stage.ANNOTATE)
    return theirs.based_on.is_not(None) & ~is_by_a_person


def open_tasks(project_id: uuid.UUID, tasks: tasklist.TaskFilter) -> list[ColumnElement[bool]]:
    """Return the conditions for tasks that a model may label: open, and in nobody's hands."""
    return [
        *_labelable(project_id, tasks),
        Task.state == TaskState.TODO,
        ~somebody_works_on_it(),
    ]


def finished_tasks(project_id: uuid.UUID, tasks: tasklist.TaskFilter) -> list[ColumnElement[bool]]:
    """Return the conditions for tasks to try a model on: people finished them on their own."""
    by_model = exists().where(
        Assignment.id == Task.final_assignment_id, Assignment.stage == Stage.SUGGEST
    )
    return [
        *_labelable(project_id, tasks),
        Task.state == TaskState.DONE,
        ~by_model,
        ~somebody_saw_suggestions(),
    ]


def _labelable(project_id: uuid.UUID, tasks: tasklist.TaskFilter) -> list[ColumnElement[bool]]:
    return [
        *tasklist.conditions(project_id, tasks),
        Task.gold.is_(None),
        exists().where(Item.id == Task.item_id, Item.state == ItemState.READY),
    ]


async def front_of(db: AsyncSession, project_id: uuid.UUID) -> int:
    """Return the priority that puts tasks before everything that is open now."""
    highest = select(func.max(Task.priority)).where(
        Task.project_id == project_id, Task.state == TaskState.TODO, Task.gold.is_(None)
    )
    return floor(await db.scalar(highest) or 0) + 1


async def answer_first(
    db: AsyncSession, project_id: uuid.UUID, origin: str, limit: int
) -> tuple[int, int]:
    """Let people get some of the items a model answered next.

    Returns how many there are, and the priority they got.
    """
    suggested = tasklist.TaskFilter(origin=origin)
    chosen = select(Task.id).where(*open_tasks(project_id, suggested))
    chosen = chosen.order_by(tasklist.shuffled()).limit(limit)
    moved = update(Task).where(Task.id.in_(chosen.scalar_subquery()))
    front = await front_of(db, project_id)
    done = await db.execute(
        moved.values(priority=front), execution_options={"synchronize_session": False}
    )
    return done.rowcount, front


class _Sure(Protocol):
    confidence: float | None
    kind: Kind


def uncertainty(labels: Sequence[_Sure]) -> float:
    """Return how much a model doubts an item, from 0 (sure) to 1. See the top of this module.

    Where it found nothing, nobody knows whether it was sure or missed something.
    """
    if not labels:
        return 0.5
    doubts = [0.0]
    for label in labels:
        if label.confidence is None:
            return 1.0
        sure = label.confidence
        if label.kind == Kind.ANSWER:
            sure = max(sure, 0.5)
        doubts.append(1 - abs(2 * sure - 1))
    return max(doubts)


@dataclass(frozen=True)
class _Work:
    """A task to suggest labels for."""

    task_id: uuid.UUID
    item: Item
    connection: StorageConnection | None


@dataclass(frozen=True)
class _Answer:
    """What a model said about a task."""

    task_id: uuid.UUID
    labels: list[PredictedLabel]


@dataclass
class _Run:
    """One run of a model over tasks, and how it is going."""

    job: Running
    plan: Plan
    origin: str
    where: list[ColumnElement[bool]]
    wanted: int  # tasks to label in all, also before a restart
    is_trial: bool
    is_finished: bool  # these are tasks that people finished
    min_confidence: float
    limits: dict[str, float]  # the same for classes that have their own, by their ids
    prioritize: bool
    front: int | None  # the priority of its tasks, when people should answer them first
    labeled: int = 0
    labels: int = 0
    failed: int = 0
    taken: int = 0
    left_out: Counter[str] = field(default_factory=Counter)  # by what the model cannot see
    failures_in_a_row: int = 0
    errors: list[dict[str, str]] = field(default_factory=list)
    watched: float = 0  # the share of the video that is looked at now
    is_waiting: bool = False  # the model said that it is busy, and has not answered since then
    reported_at: float = 0

    @property
    def finished(self) -> int:
        """Return how many tasks need no more work."""
        return self.labeled + self.failed + self.taken + self.left_out.total()

    def result(self) -> dict[str, Any]:
        """Return the numbers that people see when the run ends."""
        return {
            "origin": self.origin,
            "labeled": self.labeled,
            "labels": self.labels,
            "failed": self.failed,
            "taken": self.taken,
            "left_out": dict(self.left_out),
            "orders": self.plan.orders,
            "tokens": self.plan.tokens or None,
            "errors": self.errors,
        }

    async def report(self) -> None:
        """Show progress, at most once a second."""
        if time.monotonic() - self.reported_at < 1:
            return
        self.reported_at = time.monotonic()
        failed = f", {self.failed:,} failed" if self.failed else ""
        message = f"{self.labeled:,} of {self.wanted:,} tasks labeled{failed}"
        if self.is_waiting:
            message += ". The model is busy, so this waits and asks again"
        elif self.watched:
            message += f", {self.watched:.0%} of the next video"
        await self.job.progress((self.finished + self.watched) / max(self.wanted, 1), message)

    def note_failure(self, task_id: uuid.UUID, error: ModelError) -> None:
        """Count a task that failed. Too many in a row mean that the model is broken.

        Raises:
            Permanent: When the run should stop.
        """
        self.failed += 1
        self.failures_in_a_row += 1
        if len(self.errors) < _SHOWN_ERRORS:
            self.errors.append({"task_id": str(task_id), "message": str(error)})
        if self.failures_in_a_row >= _FAILURES_IN_A_ROW:
            raise Permanent(
                f"Stopped after {_FAILURES_IN_A_ROW} tasks in a row failed. The last error: {error}"
            )


async def _start_run(job: Running) -> _Run:
    options = job.payload
    async with session() as db:
        row = await db.get_one(Job, job.id)
        model = await model_of(db, uuid.UUID(options["model_connection_id"]))
        project = await db.get(Project, job.project_id)
        if model is None:
            raise Permanent("This model was disconnected")
        if project is None or project.deleted_at:
            raise Permanent("This project was deleted")
        threshold, limits = options["min_confidence"], options.get("limits") or {}
        asked = min(threshold, *limits.values(), _DOUBT_FROM if options["prioritize"] else 1)
        checker = await checker_for(db, project)
        try:
            plan = plan_run(model, project, checker, options["class_prompts"], asked)
        except Problem as exc:
            raise Permanent(str(exc.detail)) from exc
        if plan.blocks:  # those that are left out here are not read
            plan.min_confidence, plan.limits = threshold, limits
        origin = options["origin"] or origin_of(model, row)
        same = (
            Assignment.project_id == project.id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == origin,
        )
        # The time tells apart two runs that started in the same second.
        mine = (*same, Assignment.created_at >= row.created_at)
        labeled = await db.scalar(select(func.count()).where(*mine)) or 0
        labels = await db.scalar(
            select(func.count())
            .select_from(Annotation)
            .where(Annotation.assignment_id.in_(select(Assignment.id).where(*mine)))
        )
        done = exists().where(Assignment.task_id == Task.id, *(same if options["origin"] else mine))
        which = finished_tasks if options["finished"] else open_tasks
        where = [*which(project.id, tasklist.TaskFilter.model_validate(options["tasks"])), ~done]
        front = await front_of(db, project.id) if options.get("compare") else None
        wanted = labeled + (
            await db.scalar(select(func.count()).select_from(Task).where(*where)) or 0
        )
    return _Run(
        job=job,
        plan=plan,
        origin=origin,
        where=where,
        wanted=min(wanted, options["limit"] or wanted),
        is_trial=options["limit"] is not None,
        is_finished=options["finished"],
        min_confidence=threshold,
        limits=limits,
        prioritize=options["prioritize"],
        front=front,
        labeled=labeled,
        labels=labels or 0,
    )


async def _tasks_to_label(run: _Run) -> AsyncIterator[_Work]:
    """Yield the tasks to label, reading a page at a time.

    They are chosen once, at the start: all of them in the order they were added, or some at random.
    """
    query = select(Task.id).where(*run.where).limit(run.wanted - run.labeled)
    chosen = await resolve(query.order_by(tasklist.shuffled() if run.is_trial else Task.id))
    for start in range(0, len(chosen), _READ_TASKS * 16):
        ids = unpack(chosen[start : start + _READ_TASKS * 16])
        still = select(Task.id).where(Task.id.in_(ids), *run.where)
        page = (
            select(Task.id, Item, StorageConnection)
            .join(Item, Item.id == Task.item_id)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Task.id.in_(still.scalar_subquery()))
        )
        async with session() as db:
            rows = (await db.execute(page)).all()
        run.taken += len(ids) - len(rows)
        for row in rows:
            yield _Work(*row)


def _at_once(plan: Plan) -> int:
    """Return how many requests a model gets at the same time."""
    if plan.model.kind != "http":
        return _AT_ONCE[plan.model.kind]
    able = [c for c in capabilities_of(plan.model) if plan.modality in c.modalities]
    wants = []
    for task, _ in plan.calls:
        is_long = task == "transcribe" or plan.modality == Modality.DOCUMENT
        said = next((c.at_once for c in able if c.task == task), None)
        wants.append(said or (_LONG_AT_ONCE if is_long else _AT_ONCE["http"]))
    return min(wants)


def looks_a_second(plan: Plan) -> int | None:
    """Return how many frames of each second of a video are looked at to find objects."""
    if plan.modality != Modality.VIDEO or not plan.classes:
        return None
    return tracks.LOOKS


def _length(item: Item) -> float:
    """Return the seconds that a model may need because an item is long.

    That is as long as a recording plays. The model that comes with the product takes a tenth of it
    on the GPU of a Mac, and a fifth on its processor.
    """
    scan = _SCAN_SECONDS if item.modality == Modality.VOLUME else 0
    return (item.duration_ms or 0) / 1000 + _PAGE_SECONDS * (item.page_count or 0) + scan


async def _label(http: httpx.AsyncClient, run: _Run, work: _Work, ahead: float) -> _Answer:
    """Ask about one task. ahead is how long those may take that were asked before."""
    if not (longer := ahead + _length(work.item)):
        return _Answer(work.task_id, await _ask_all(http, run, work))
    seconds = _ANSWER_SECONDS + longer
    async with net.client(seconds=seconds) as patient:
        patient.timeout = httpx.Timeout(seconds, connect=_CONNECT_SECONDS)
        return _Answer(work.task_id, await _ask_all(patient, run, work))


async def _ask_all(http: httpx.AsyncClient, run: _Run, work: _Work) -> list[PredictedLabel]:
    """Ask everything that the model can do about one task."""
    plan = run.plan
    if plan.model.kind != "http" or plan.modality != Modality.VIDEO:
        return await _ask_patiently(http, run, plan, work)
    # All wordings of a class are asked about in each frame, or a thing gets a track for each.
    looking = [call for call in plan.calls if call[0] == "detect"]
    others = [call for call in plan.calls if call[0] != "detect"]
    labels = await _follow(http, run, replace(plan, calls=looking), work) if looking else []
    if others:
        labels += await _ask_patiently(http, run, replace(plan, calls=others), work)
    return labels


async def _follow(
    http: httpx.AsyncClient, run: _Run, plan: Plan, work: _Work
) -> list[PredictedLabel]:
    """Ask about frames of a video, and link what was found in them into tracks."""
    asked = replace(plan, min_confidence=following.unsure(plan.min_confidence))

    async def look(frame: int) -> list[PredictedLabel]:
        return await _ask_patiently(http, run, asked, work, Prompt(frame=frame))

    async def tell(share: float) -> None:
        run.watched = share
        await run.report()

    try:
        return await following.in_video(work.item, look, plan.min_confidence, _at_once(plan), tell)
    finally:
        run.watched = 0


async def _ask_patiently(
    http: httpx.AsyncClient, run: _Run, plan: Plan, work: _Work, prompt: Prompt | None = None
) -> list[PredictedLabel]:
    """Ask about one task, waiting for a model that is busy or restarting."""
    for seconds in [*RETRY_SECONDS, None]:
        try:
            labels, _ = await ask(http, plan, work.item, work.connection, prompt)
            run.is_waiting = False
            for label in labels:
                if note := label.data.get("note"):
                    label.data["note"] = in_letters(note, work.task_id, work.item.content)
            return labels
        except ModelBusy as exc:
            run.is_waiting = True
            if seconds is None:
                raise
            await asyncio.sleep(max(seconds, min(exc.seconds, _LONGEST_WAIT)))
    raise AssertionError  # the last round returns or raises


async def save(
    db: AsyncSession,
    project_id: uuid.UUID,
    name: str,
    origin: str,
    answers: Mapping[uuid.UUID, Sequence[PredictedLabel]],
    *,
    finished: bool = False,
) -> dict[uuid.UUID, float]:
    """Save what a model said about tasks, in place of what it said before. The caller commits.

    Tasks that somebody took in the meantime are left out, or with finished, those that are not
    finished any more. Returns the priority of the others.
    """
    ids = list(answers)
    await db.execute(select(Task.id).where(Task.id.in_(ids)).order_by(Task.id).with_for_update())
    # Asked after locking, so that it sees whoever took a task a moment ago.
    unchanged = [Task.state == TaskState.TODO, ~somebody_works_on_it()]
    if finished:
        unchanged = [Task.state == TaskState.DONE]
    still = select(Task.id, Task.priority).where(Task.id.in_(ids), *unchanged)
    free = dict((await db.execute(still)).all())
    await db.execute(
        delete(Assignment).where(
            Assignment.task_id.in_(free),
            Assignment.stage == Stage.SUGGEST,
            _by_same_model(name),
        )
    )
    shared = {"project_id": project_id, "stage": Stage.SUGGEST, "origin": origin}
    now = datetime.now(UTC)
    assignments, annotations = [], []
    for task_id, labels in answers.items():
        if task_id not in free:
            continue
        assignment_id = new_id()
        assignments.append(
            shared
            | {"id": assignment_id, "task_id": task_id, "version": 1}
            | {"state": AssignmentState.SUBMITTED, "submitted_at": now}
        )
        annotations += [
            {"assignment_id": assignment_id, "project_id": project_id}
            | {"task_id": task_id, "id": label.id or new_id(), "source": Source.MODEL}
            | label.model_dump(exclude={"id", "model"})
            for label in labels
        ]
    if assignments:
        await db.execute(insert(Assignment), assignments)
    if annotations:
        await db.execute(insert(Annotation), annotations)
    return free


async def _save(run: _Run, answers: Sequence[_Answer]) -> None:
    """Save suggestions for tasks that are still open and in nobody's hands, or still finished."""
    kept = {
        a.task_id: [label for label in a.labels if is_sure(label, run.limits, run.min_confidence)]
        for a in answers
    }
    assert run.job.project_id is not None
    async with session() as db:
        name, project_id = run.plan.model.name, run.job.project_id
        free = await save(db, project_id, name, run.origin, kept, finished=run.is_finished)
        priorities = []
        for answer in answers:
            if answer.task_id in free:
                whole = floor(free[answer.task_id]) if run.front is None else run.front
                doubt = min(uncertainty(answer.labels), 0.999) if run.prioritize else 0
                priorities.append({"id": answer.task_id, "priority": whole + doubt})
        if priorities and (run.prioritize or run.front is not None) and not run.is_finished:
            await db.execute(update(Task), priorities)
        await db.commit()
    run.taken += len(answers) - len(free)
    run.labeled += len(free)
    run.labels += sum(len(kept[i]) for i in free)


async def _collect(
    run: _Run, done: Collection[asyncio.Task[_Answer]], names: dict[Any, _Work]
) -> None:
    """Save the answers that came in, and count the failures.

    Raises:
        Permanent: When the model is down, or fails at everything.
    """
    answers, stop = [], None
    for request in done:
        error = request.exception()
        if error is None:
            answers.append(request.result())
        elif isinstance(error, LeftOut):
            run.left_out[error.what] += 1
        elif isinstance(error, ModelBusy | ModelRefused):
            stop = error
        elif not isinstance(error, ModelError):
            raise error
    if answers:
        run.failures_in_a_row = 0
        await _save(run, answers)
    if stop:
        raise Permanent(f"{run.plan.model.name} stopped answering. {stop}") from stop
    for request in done:
        error = request.exception()
        if error and not isinstance(error, LeftOut):
            assert isinstance(error, ModelError)
            run.note_failure(names[request].task_id, error)


@handler(SUGGEST, is_long=True)
async def suggest(job: Running) -> dict[str, Any]:
    """Let a model label open tasks. Started again, it continues where it stopped."""
    run = await _start_run(job)
    asking: dict[asyncio.Task[_Answer], _Work] = {}
    tasks = _tasks_to_label(run)
    at_once = _at_once(run.plan)
    if run.plan.modality == Modality.VIDEO and any(t == "detect" for t, _ in run.plan.calls):
        at_once = 1  # several of its frames are looked at at once
    async with net.client(seconds=_ANSWER_SECONDS) as http:
        try:
            while True:
                while len(asking) < at_once:
                    work = await anext(tasks, None)
                    if work is None:
                        break
                    ahead = sum(_length(other.item) for other in asking.values())
                    asking[asyncio.create_task(_label(http, run, work, ahead))] = work
                if not asking:
                    break
                done, _ = await asyncio.wait(asking, timeout=5, return_when=asyncio.FIRST_COMPLETED)
                await _collect(run, done, asking)
                for request in done:
                    del asking[request]
                await run.report()
        finally:
            for request in asking:
                request.cancel()
            await reports.outdate(run.job.project_id, "first_pass")
            await reports.compute_again(run.job.project_id, "objects")
    run.reported_at = 0  # the last word is said even right after another
    await run.report()
    if run.failed and not run.labeled:
        raise Permanent(f"The model failed at every task. {run.errors[0]['message']}")
    return run.result()


def plan_following(
    model: ModelConnection, project: Project, checker: SchemaChecker
) -> tuple[Plan, dict[str, Any]]:
    """Decide what a connected model is asked to find and follow in a video of a project.

    Returns also what the job for it is asked for, except for the video. The same for two people
    means that one job is enough.

    Raises:
        Problem: 422 when it cannot find any of the classes in a video.
    """
    plan = plan_run(model, project, checker, {}, _SURE)
    plan.calls = [call for call in plan.calls if call[0] == "detect"]
    if model.kind != "http" or plan.modality != Modality.VIDEO or not plan.calls:
        raise Problem(422, "model_cannot_help", f"{model.name} cannot follow objects here")
    hints = [hint for _, hints in plan.calls for hint in hints]
    return plan, {
        "model_connection_id": str(model.id),
        "model": [c.model for c in capabilities_of(model) if c.task == "detect"],
        "classes": [[hint.id, hint.name, *hint.kinds] for hint in hints],
    }


@handler(FOLLOW, is_long=True)
async def follow(job: Running) -> dict[str, Any]:
    """Let a connected model look through one video. The result has the tracks."""
    async with session() as db:
        model = await db.get(ModelConnection, uuid.UUID(job.payload["model_connection_id"]))
        project = await db.get(Project, job.project_id)
        row = await db.execute(
            select(Item, StorageConnection)
            .join(Dataset, Dataset.id == Item.dataset_id)
            .outerjoin(StorageConnection, StorageConnection.id == Dataset.connection_id)
            .where(Item.id == uuid.UUID(job.payload["item_id"]))
        )
        found = row.one_or_none()
        if model is None or project is None or found is None:
            raise Permanent("The model was disconnected, or the video was deleted")
        try:
            plan, _ = plan_following(model, project, await checker_for(db, project))
        except Problem as exc:
            raise Permanent(str(exc.detail)) from exc
    run = _Run(
        job=job,
        plan=plan,
        origin="",
        where=[],
        wanted=1,
        is_trial=True,
        is_finished=False,
        min_confidence=_SURE,
        limits={},
        prioritize=False,
        front=None,
    )
    item, connection = found
    async with net.client(seconds=_ANSWER_SECONDS) as http:
        try:
            labels = await _follow(http, run, plan, _Work(job.id, item, connection))
        except ModelError as exc:
            raise Permanent(f"{model.name}: {exc}") from exc
    return {"labels": [label.model_dump(mode="json", exclude={"id", "model"}) for label in labels]}


async def find_run(db: AsyncSession, project_id: uuid.UUID, model_id: uuid.UUID) -> Job | None:
    """Return the unfinished run of a model over a project."""
    query = select(Job).where(
        Job.project_id == project_id,
        Job.kind == SUGGEST,
        Job.state.in_([JobState.QUEUED, JobState.RUNNING]),
        Job.payload["model_connection_id"].as_string() == str(model_id),
    )
    return await db.scalar(query.limit(1))
