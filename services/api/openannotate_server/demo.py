"""Fills an empty installation with an organization that has worked for four weeks.

It is for trying things out, for screenshots and for tests of the interface. Invented people do
the sample projects with the functions that real people use, a day at a time, so every number in
the reports is calculated as always. Only where they answer about hundreds of photos a week, their
answers are written together, see _label_pages. After each day, everything that just happened is
moved to that day in the past, see _move_to.
"""

import asyncio
import random
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, field, replace
from datetime import UTC, date, datetime, time, timedelta

from sqlalchemy import DateTime, func, insert, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import (
    accounts,
    agreement,
    demo_talks,
    items,
    moving,
    objects,
    queue,
    samples,
    stats,
    work,
)
from openannotate_server.access import Grant
from openannotate_server.api import doubts as doubt_routes
from openannotate_server.api import exports as export_routes
from openannotate_server.api import objects as object_routes
from openannotate_server.api import projects as project_routes
from openannotate_server.api import quality as quality_routes
from openannotate_server.api import tasks as task_routes
from openannotate_server.batches import TasksEdit
from openannotate_server.checks import SchemaChecker
from openannotate_server.db import session
from openannotate_server.geometry import iou
from openannotate_server.mistakes import Attempt, Hand, changes, settled
from openannotate_server.models import (
    Annotation,
    Assignment,
    AssignmentState,
    Base,
    Batch,
    FoundObject,
    Item,
    Job,
    JobState,
    Organization,
    Project,
    Source,
    Stage,
    Submission,
    Task,
    TaskState,
    User,
    new_id,
)
from openannotate_server.object_quality import SAME
from openannotate_server.security import hash_password
from openannotate_server.storage import UPLOADS, store_file, upload_key

EMAIL = "demo@example.com"
_ORGANIZATION = "Northlight Labs"
_OWNER = "Nora Lindqvist"
_WEEKS = 4
_REPORT_JOBS = 4  # at the same time
_OBJECTS_ON_A_PAGE = 16
_TOMORROW = 5 * _WEEKS + 1  # as a working day, of which the first is 0


@dataclass
class _Person:
    name: str
    mailbox: str
    role: str
    errors: float = 0.05  # share of labels they get wrong
    pace: float = 1  # how long they take, compared with others
    user: User = field(init=False)

    @property
    def email(self) -> str:
        """Return their address, at a domain that exists for examples."""
        return f"{self.mailbox}@example.com"


# Four people label. They differ in care and speed, which is what the reports are there to show.
PEOPLE = [
    _Person("Tomás Rivera", "tomas", "manager"),
    _Person("Ji-woo Han", "jiwoo", "reviewer", 0.02, 0.9),
    _Person("Amara Okafor", "amara", "reviewer", 0.05, 0.7),
    _Person("Lena Fischer", "lena", "annotator", 0.03, 1.3),
    _Person("Rahul Menon", "rahul", "annotator", 0.07, 0.8),
    _Person("Chloé Marchand", "chloe", "annotator", 0.12, 1.0),
    _Person("Dmitri Volkov", "dmitri", "annotator", 0.22, 0.55),
    _Person("Grace Mbeki", "grace", "viewer"),
]
_MANAGER, _REVIEWERS, _ANNOTATORS = PEOPLE[0], PEOPLE[1:3], PEOPLE[3:7]


@dataclass(frozen=True)
class _Plan:
    """How a project goes. Days are working days: the first is 0, and today is 20."""

    first_day: int
    last_day: int
    people: int  # who label each item
    seconds: int  # a task takes, for somebody of average speed
    left: int = 1  # items that nobody has labeled yet, for whoever tries the demo
    due_in: int | None = None  # days from today, negative when it is late
    skipped: str | None = None  # why somebody skips one of the tasks
    on_pages: bool = False  # label many items at once, and review only what people differ about
    last_review: int = 20  # day; what comes in later still waits for a reviewer
    # Pages of found objects that a reviewer checks, by class. With these, people label without
    # seeing suggestions until the last day, and from the next one on a page of each is checked.
    checks: dict[str, int] = field(default_factory=dict)


_PLANS = {
    "street": _Plan(6, 20, 2, 420, due_in=9),
    "animals": _Plan(2, 17, 3, 20, left=8, due_in=2),
    "wildlife": _Plan(6, 15, 2, 150, left=42, due_in=6, checks={"zebra": 5, "elephant": 1}),
    "assistant-pairs": _Plan(4, 20, 3, 170, due_in=5),
    "rubric": _Plan(9, 19, 2, 260, skipped="I know too little about this field to judge it"),
    "criteria": _Plan(10, 20, 2, 210, due_in=6),
    "write-rubrics": _Plan(14, 19, 1, 1100, left=2, due_in=8),
    "agent-traces": _Plan(11, 19, 2, 540, due_in=12),
    "news": _Plan(1, 20, 2, 210),
    "invoices": _Plan(8, 17, 2, 330, due_in=-2, skipped="It is in French, which I do not read"),
    "papers": _Plan(11, 18, 2, 900, due_in=13, last_review=18),
    "crossing": _Plan(13, 13, 3, 1100),
    "voices": _Plan(10, 10, 3, 480, due_in=3),
    "words": _Plan(9, 13, 2, 1300, left=2, due_in=10),
    "forest": _Plan(12, 16, 2, 240, left=2, due_in=7),
    "heartbeats": _Plan(9, 16, 2, 600, due_in=6),
    "lidar": _Plan(12, 17, 2, 900, due_in=7, last_review=17),
    "robot": _Plan(10, 18, 2, 90, due_in=14, last_review=18),
    "organs": _Plan(14, 18, 2, 1500, due_in=11),
    "questions": _Plan(2, 19, 3, 4, left=96, due_in=3, on_pages=True, last_review=11),
    "rhythms": _Plan(12, 20, 3, 12, left=24, due_in=10, on_pages=True, last_review=16),
    "sentences": _Plan(8, 20, 3, 7, left=32, due_in=5, on_pages=True, last_review=14),
    "sounds": _Plan(5, 20, 3, 5, left=40, due_in=8, on_pages=True, last_review=12),
    "aerial": _Plan(3, 20, 3, 3, left=102, due_in=4, on_pages=True, last_review=10),
}
# What people take for something else, by sample: answers or classes. Elsewhere they choose any
# other one.
_MIX_UPS = {
    "aerial": {
        "dense_housing": "medium_housing",
        "medium_housing": "dense_housing",
        "overpass": "freeway",
        "golf_course": "river",
        "harbor": "parking_lot",
    },
    "forest": {
        "towhee": "cardinal",
        "wood_thrush": "cardinal",
        "cardinal": "titmouse",
        "titmouse": "cardinal",
        "chickadee": "titmouse",
        "green_warbler": "yellowthroat",
        "yellowthroat": "green_warbler",
        "ovenbird": "yellowthroat",
        "crow": "unknown",
    },
    "questions": {
        "card_arrival": "card_delivery_estimate",
        "card_delivery_estimate": "card_arrival",
        "card_not_working": "declined_card_payment",
        "compromised_card": "lost_or_stolen_card",
        "refund_missing": "request_refund",
    },
    "rhythms": {"normal": "slow", "slow": "normal", "fibrillation": "normal"},
    "sentences": {"cut_off": "clean", "noise": "clean", "distorted": "noise"},
    "sounds": {
        "rain": "tap",
        "applause": "rain",
        "frying": "rain",
        "thunder": "fireworks",
        "fireworks": "thunder",
        "vacuum_cleaner": "hair_dryer",
        "hair_dryer": "vacuum_cleaner",
    },
}
# Items that everybody gets wrong in the same way, by sample, with the answer they give. Nobody
# differs about these, so only what similar items are called shows the mistake.
_ALL_WRONG = {
    "aerial": {
        "photo-0031.webp": "freeway",
        "photo-0042.webp": "freeway",
        "photo-0050.webp": "runway",
        "photo-0057.webp": "river",
        "photo-0104.webp": "baseball",
        "photo-0076.webp": "golf_course",
    },
    "questions": {
        "question-104": "card_delivery_estimate",
        "question-169": "declined_card_payment",
        "question-202": "lost_or_stolen_card",
        "question-312": "card_arrival",
        "question-331": "request_refund",
    },
    "rhythms": {"ecg-020.hea": "slow", "ecg-023.hea": "normal", "ecg-097.hea": "normal"},
    "sentences": {"sentence-051.mp3": "noise", "sentence-104.mp3": "noise"},
    "sounds": {
        "sound-013.m4a": "rain",
        "sound-022.m4a": "fireworks",
        "sound-111.m4a": "typing",
        "sound-128.m4a": "vacuum_cleaner",
    },
}
# What people ask each other, by sample: about an item, a question and its answer.
_TALK = {
    "assistant-pairs": (
        "tenant-repairs",
        "The rules differ by country. Do we judge the answer for one of them?",
        "No, judge whether it would be safe advice anywhere. That is why it asks where they live.",
    ),
    "criteria": (
        "sourdough-flat",
        "One of them ends with “a little more time”. Does that say that it has not risen enough?",
        "Yes. It says so, even if it is not the main point. How well it says it is not asked.",
    ),
    "agent-traces": (
        "call-with-three-cities",
        "Is the second attempt wrong as well, because it builds on the wrong time difference?",
        "Mark only the first wrong step. The next one follows from it.",
    ),
    "news": (
        "bakery-chain",
        "Is “Kornblum” in the last paragraph the company or the family?",
        "Go by the sentence. When it sells or buys something, it is the company.",
    ),
    "invoices": (
        "fenwick-plumbing.pdf",
        "The total does not match net plus tax. Should I type what is printed?",
        "Yes, exactly as printed, and answer no to the last question.",
    ),
    "lidar": (
        "street-drive.zip",
        "The person at the wall on the left has only four points in frame 3. Does the box end "
        "there?",
        "No, the same person is back in the next scan. Keep one box through all of them.",
    ),
}


@dataclass
class _Work:
    """A task on its way through a project."""

    id: uuid.UUID
    item: samples.SampleItem
    people: list[_Person]
    starts: int  # day
    attempts: dict[uuid.UUID, tuple[_Person, Attempt]] = field(default_factory=dict)
    sent_back: bool = False


@dataclass
class _Running:
    """A project while the days go by."""

    sample_id: str
    project: Project
    plan: _Plan
    checker: SchemaChecker
    rng: random.Random
    to_start: list[_Work]
    tests: list[tuple[int, _Person, _Work]]
    to_review: list[_Work] = field(default_factory=list)
    to_redo: list[tuple[_Person, uuid.UUID, _Work]] = field(default_factory=list)


class NotEmpty(Exception):
    """There is something here already, which the demo would mix with invented work."""


async def fill(password: str, scale: int = 1) -> None:
    """Fill an empty installation. scale repeats every item, for lists with many rows.

    Raises:
        NotEmpty: When somebody has set up this installation.
    """
    days = _working_days()
    since = datetime.now(UTC)
    org, owner = await _set_up(password)
    running = await _start_projects(org, owner, scale)
    await _move_to(days[0], since)
    for number, day in enumerate(days):
        since = datetime.now(UTC)
        for project in running:
            await _work_a_day(project, number, today=day == days[-1])
        if number == len(days) - 6:
            await _export(running, owner, "First delivery")
        if day == days[-1]:
            await _leave_work_open(running)
        await _move_to(day, since)
    await _add_talks(org, owner)
    await _compute_reports(running, org, owner)
    async with session() as db:
        latest = select(func.max(Submission.created_at)).where(Submission.user_id == User.id)
        await db.execute(update(User).values(last_seen_at=latest.scalar_subquery()))
        await db.commit()


def _working_days() -> list[date]:
    """Return the weekdays of the last four weeks, and today."""
    past = [stats.today() - timedelta(days=n) for n in range(7 * _WEEKS, 0, -1)]
    return [*(d for d in past if d.weekday() < 5), stats.today()]


# --- Setting up --------------------------------------------------------------------------


async def _set_up(password: str) -> tuple[Organization, User]:
    hashed = await asyncio.to_thread(hash_password, password)
    async with session() as db:
        made = await accounts.add_first_account(
            db, name=_OWNER, email=EMAIL, password=password, organization=_ORGANIZATION
        )
        if made is None:
            raise NotEmpty("This installation has accounts. The demo needs an empty one")
        owner, org = made
        for person in PEOPLE:
            user = await accounts.add_person(
                db, email=person.email, name=person.name, password_hash=hashed
            )
            assert user is not None
            person.user = user
            await accounts.add_membership(db, org.id, user.id, person.role)
        await db.commit()
    return org, owner


async def _start_projects(org: Organization, owner: User, scale: int) -> list[_Running]:
    ids = samples.IDS
    async with session() as db:
        payload = {"sample_ids": ids, "copies": scale}
        job = queue.enqueue(db, samples.ADD, payload, org_id=org.id, created_by=owner.id)
        await db.commit()
    await _run_jobs()
    async with session() as db:
        job = await db.get_one(Job, job.id)
        if job.result is None:
            raise RuntimeError(f"The samples could not be added: {job.error}")
        return [
            await _start(db, i, uuid.UUID(job.result["projects"][i]), owner, scale) for i in ids
        ]


async def _start(
    db: AsyncSession, sample_id: str, project_id: uuid.UUID, owner: User, scale: int
) -> _Running:
    """Give a project its people and rules, and decide who will do what on which day."""
    plan, rng = _PLANS[sample_id], random.Random(sample_id)  # noqa: S311
    project = await db.get_one(Project, project_id)
    for person in PEOPLE:
        await accounts.add_membership(db, project.org_id, person.user.id, person.role, [project_id])
    grant = await samples.grant_for(db, owner, project)
    workflow = {"labels_per_item": plan.people, "blind_percent": 100 if plan.checks else 0}
    await _change_workflow(db, project, grant, workflow)
    batch = (await db.scalars(select(Batch).where(Batch.project_id == project_id))).one()
    if plan.due_in is not None:
        due_at = datetime.combine(stats.today() + timedelta(days=plan.due_in), time(17), UTC)
        change = project_routes.BatchPatch(due_at=due_at)
        await project_routes.update_batch(change, replace(grant, row=batch), db)
    await _run_jobs()

    query = select(Task.id, Item.key).join(Item).where(Task.project_id == project_id)
    by_key = {item.key: item for item in samples.sample(sample_id).items}
    normal, tests = [], []
    for task_id, key in (await db.execute(query.order_by(Item.key))).all():
        item = by_key[key.partition(" (")[0]].on(task_id)
        if not item.gold:
            people = rng.sample(_ANNOTATORS, plan.people)
            normal.append(_Work(task_id, item, people, _TOMORROW))
            continue
        # Everybody gets the tests, spread over their first days in the project.
        for person in _ANNOTATORS if len(tests) < 60 * scale else ():
            day = plan.first_day + rng.randrange(6)
            tests.append((day, person, _Work(task_id, item, [person], day)))
    if talk := _TALK.get(sample_id):  # is about an item that people have labeled
        normal.sort(key=lambda task: task.item.key != talk[0])
    begun = normal[: -plan.left]
    for n, task in enumerate(begun):
        span = plan.last_day - plan.first_day
        task.starts = plan.first_day + n * span // max(1, len(begun) - 1)
    checker = await work.checker_for(db, project)
    return _Running(sample_id, project, plan, checker, rng, normal, tests)


async def _change_workflow(
    db: AsyncSession, project: Project, grant: Grant[Project], change: dict[str, int]
) -> None:
    workflow = work.workflow_of(project).model_copy(update=change)
    await project_routes.update_project(project_routes.ProjectPatch(workflow=workflow), grant, db)


async def _add_talks(org: Organization, owner: User) -> None:
    """Add conversations with models, which nobody can hold here without a model."""
    key = upload_key(org.id, filename="talks.zip")
    await store_file(key, demo_talks.packed(datetime.now(UTC)), "application/zip")
    async with session() as db:
        payload = {"move_in": {"uri": UPLOADS + key, "name": demo_talks.NAME}}
        job = queue.enqueue(db, moving.MOVE, payload, org_id=org.id, created_by=owner.id)
        await db.commit()
        await _run_jobs()
        await db.refresh(job)
        if job.result is None:
            raise RuntimeError(f"The conversations could not be added: {job.error}")
        project = await db.get_one(Project, uuid.UUID(job.result["project_id"]))
        project.description, project.instructions = demo_talks.SUMMARY, demo_talks.instructions()
        for person in PEOPLE:
            await accounts.add_membership(db, org.id, person.user.id, person.role, [project.id])
        await db.commit()


async def _run_jobs() -> None:
    async def worker() -> None:
        while await queue.run_one():
            pass

    await asyncio.gather(*(worker() for _ in range(_REPORT_JOBS)))


# --- Days of work ------------------------------------------------------------------------


async def _work_a_day(p: _Running, day: int, *, today: bool) -> None:
    """Review what came in before today, redo what was sent back, then label something new."""
    waiting, p.to_review = p.to_review, []
    if day > p.plan.last_review:
        waiting, p.to_review = [], waiting
    elif today:  # is not over yet
        waiting, p.to_review = waiting[: len(waiting) // 2], waiting[len(waiting) // 2 :]
    for task in waiting:
        await _review(p, task, strict=today)
    if today:
        p.to_redo.clear()  # stays with the people who should do it again
    redo, p.to_redo = p.to_redo, []
    for person, assignment_id, task in redo:
        await _redo(p, person, assignment_id, task)
    for test_day, person, task in p.tests:
        if test_day == day:
            await _label(p, person, task)
    if p.plan.on_pages and (due := [task for task in p.to_start if task.starts <= day]):
        await _label_pages(p, due)
        p.to_start = p.to_start[len(due) :]
    while p.to_start and p.to_start[0].starts <= day:
        task = p.to_start.pop(0)
        if p.plan.skipped and len(p.to_start) == p.plan.left:
            await _skip(p, task, p.plan.skipped)
            continue
        for person in task.people:
            await _label(p, person, task)
        p.to_review.append(task)
        if (talk := _TALK.get(p.sample_id)) and talk[0] == task.item.key:
            await _talk(p, task, talk[1], talk[2])
    if p.plan.checks and day == p.plan.last_day:
        async with session() as db:
            project = await db.get_one(Project, p.project.id)
            grant = await samples.grant_for(db, _MANAGER.user, project)
            await _change_workflow(db, project, grant, {"blind_percent": 0})
    for class_id, pages in p.plan.checks.items():
        if 0 < day - p.plan.last_day <= pages:
            await _check_objects(p, class_id)


async def _begin(
    db: AsyncSession, p: _Running, task: _Work, person: _Person, stage: Stage, share: float = 1
) -> tuple[Assignment, Sequence[Annotation], int]:
    """Take a task as if some minutes had passed since. Returns its labels and the time it takes."""
    assignment = await work.claim(db, p.project, task.id, person.user.id, stage)
    spent = int(p.plan.seconds * 1000 * share * person.pace * p.rng.lognormvariate(0, 0.35))
    # The server does not believe in more time than went by since the last save.
    assignment.updated_at = datetime.now(UTC) - timedelta(milliseconds=spent)
    await db.commit()
    labels = await work.labels_of(db, assignment)
    db.expunge_all()  # saving happens around these objects, which would stay as they are now
    return assignment, labels, spent


def _hand(p: _Running, person: _Person) -> Hand:
    return Hand(p.checker, person.errors, p.rng, _MIX_UPS.get(p.sample_id))


async def _label(p: _Running, person: _Person, task: _Work) -> None:
    async with session() as db:
        assignment, before, spent = await _begin(db, p, task, person, Stage.ANNOTATE)
        attempt = _hand(p, person).label(task.item.labels, before, task.item.content)
        await _submit(db, person, task, assignment, attempt, before, spent)
        task.attempts[assignment.id] = person, attempt


async def _label_pages(p: _Running, tasks: list[_Work]) -> None:
    """Answer the question about a day's items, as people do who see many on one page.

    There are thousands of answers, so they are written together, as submit_answers in
    api/tasks.py would leave them. Reviewers see only what people differ about.
    """
    by_id = {task.id: task for task in tasks}
    now = datetime.now(UTC)
    async with session() as db:
        query = select(Assignment.task_id, Assignment.id)
        query = query.where(Assignment.task_id.in_(by_id), Assignment.stage == Stage.SUGGEST)
        suggested = dict((await db.execute(query)).all())
        made, labels, log = [], [], []
        for task in tasks:
            for person in task.people:
                attempt = _answer(p, person, task)
                work_id = new_id()
                task.attempts[work_id] = person, attempt
                spent = int(p.plan.seconds * 1000 * person.pace * p.rng.lognormvariate(0, 0.35))
                about = {
                    "project_id": p.project.id,
                    "task_id": task.id,
                    "user_id": person.user.id,
                    "active_ms": spent,
                }
                made.append(
                    about
                    | {
                        "id": work_id,
                        "stage": Stage.ANNOTATE,
                        "state": AssignmentState.SUBMITTED,
                        "version": 1,
                        "based_on": suggested.get(task.id),
                        "counted_ms": spent,
                        "submitted_at": now,
                    }
                )
                log.append(about | {"assignment_id": work_id, "action": "submit", "round": 1})
                labels += _rows_of(p, task, work_id, attempt)
        ends = [_end_of(p, task, now) for task in tasks]
        await db.execute(insert(Assignment), made)
        await db.execute(insert(Annotation), labels)
        await db.execute(insert(Submission), log)
        await db.execute(update(Task), ends)
        done = {end["id"] for end in ends if end["state"] == TaskState.DONE}
        for person in _ANNOTATORS:
            own = [row for row in made if row["user_id"] == person.user.id]
            await work.count_toward(
                db,
                p.project.id,
                person.user.id,
                Stage.ANNOTATE,
                submitted=len(own),
                annotations=len(own),
                active_ms=sum(row["active_ms"] for row in own),
                # A task counts for whoever was the last to label it.
                completed=sum(t.id in done and t.people[-1] is person for t in tasks),
            )
        await db.commit()
    p.to_review += [task for task in tasks if task.id not in done]


def _answer(p: _Running, person: _Person, task: _Work) -> Attempt:
    if answer := _ALL_WRONG.get(p.sample_id, {}).get(task.item.key):
        [right] = task.item.labels
        return Attempt([right.model_copy(update={"data": {"value": answer}})])
    return _hand(p, person).label(task.item.labels, task.item.suggestions, task.item.content)


def _rows_of(p: _Running, task: _Work, work_id: uuid.UUID, attempt: Attempt) -> list[dict]:
    """Return labels as rows. Those that a model suggested stay its own, and count as checked."""
    offered = {label.id: label for label in task.item.suggestions}
    rows = []
    for label in attempt.labels:
        row = label.model_dump(include={"id", "class_id", "kind", "data", "attributes"})
        row |= {"project_id": p.project.id, "task_id": task.id, "assignment_id": work_id}
        old = offered.get(label.id)
        row |= {
            "source": Source.MODEL if old else Source.HUMAN,
            "confidence": old.confidence if old else None,
            "edited": old is not None,
        }
        rows.append(row)
    return rows


def _end_of(p: _Running, task: _Work, now: datetime) -> dict:
    """Return what becomes of a task that everybody has labeled."""
    sets = [attempt.labels for _, attempt in task.attempts.values()]
    found = agreement.among(sets, agreement.Comparer(p.checker.schema))
    end = {"id": task.id, "annotation_count": len(sets[-1])}
    end |= {"agreement": found.mean, "least_agreement": found.least}
    if found.mean < 1:
        waiting = {"final_assignment_id": None, "completed_at": None}
        return end | waiting | {"state": TaskState.REVIEW, "open_slots": 1}
    final = list(task.attempts)[found.central]
    return end | {
        "state": TaskState.DONE,
        "open_slots": 0,
        "final_assignment_id": final,
        "completed_at": now,
    }


async def _submit(
    db: AsyncSession,
    person: _Person,
    task: _Work,
    assignment: Assignment,
    attempt: Attempt,
    before: Sequence[Annotation],
    spent: int,
) -> None:
    upserts, deletes = changes(before, attempt.labels)
    changed = {label.id for label in upserts}
    # They looked at the suggestions that they keep, and say so, as with Enter in the editor.
    kept = [x.model_copy(update={"edited": True}) for x in attempt.labels if x.id not in changed]
    body = task_routes.SubmitIn(
        base_version=assignment.version, upserts=kept + upserts, deletes=deletes, active_ms=spent
    )
    grant = await samples.grant_for(db, person.user, await db.get_one(Task, task.id))
    done = await task_routes.submit_task(body, grant, db)
    if done.problems:
        raise RuntimeError(f"{task.item.key}: {done.problems[0].message}")


async def _skip(p: _Running, task: _Work, reason: str) -> None:
    for person in task.people:
        async with session() as db:
            await _begin(db, p, task, person, Stage.ANNOTATE, 0.2)
            grant = await samples.grant_for(db, person.user, await db.get_one(Task, task.id))
            await task_routes.skip_task(task_routes.SkipIn(reason=reason), grant, db)


async def _review(p: _Running, task: _Work, *, strict: bool) -> None:
    """Send clear mistakes back once. Correct small ones, except those the reviewer overlooks."""
    reviewer = p.rng.choice(_REVIEWERS)
    async with session() as db:
        review, before, spent = await _begin(db, p, task, reviewer, Stage.REVIEW, 0.35)
        grant = await samples.grant_for(db, reviewer.user, await db.get_one(Task, task.id))
        poor = {i: found for i, (_, found) in task.attempts.items() if len(found.wrong) > 1}
        if poor and not task.sent_back and (strict or p.rng.random() < 0.4):
            reasons = [r for found in poor.values() for r in found.wrong.values()]
            comment = ". ".join(list(dict.fromkeys(reasons))[:3]) + "."
            body = task_routes.ReturnIn(comment=comment, assignment_ids=list(poor))
            await task_routes.return_task(body, grant, db)
            task.sent_back = True
            p.to_redo += [(task.attempts[i][0], i, task) for i in poor]
            return
        base = task.attempts[review.based_on][1] if review.based_on in task.attempts else None
        after = before
        if base and base.wrong and p.rng.random() > 4 * reviewer.errors:
            others = [attempt for _, attempt in task.attempts.values() if attempt is not base]
            after = settled(p.checker, task.item.labels, [base, *others])
        upserts, deletes = changes(before, after)
        body = task_routes.SubmitIn(
            base_version=review.version, upserts=upserts, deletes=deletes, active_ms=spent
        )
        done = await task_routes.accept_task(body, grant, db)
        if done.problems:
            raise RuntimeError(f"{task.item.key}: {done.problems[0].message}")


async def _redo(p: _Running, person: _Person, assignment_id: uuid.UUID, task: _Work) -> None:
    async with session() as db:
        assignment, before, spent = await _begin(db, p, task, person, Stage.ANNOTATE, 0.3)
        attempt = Attempt(task.item.labels)
        await _submit(db, person, task, assignment, attempt, before, spent)
        task.attempts[assignment_id] = person, attempt
    if task not in p.to_review:
        p.to_review.append(task)


async def _talk(p: _Running, task: _Work, question: str, answer: str) -> None:
    for person, body in ((task.people[0], question), (p.rng.choice(_REVIEWERS), answer)):
        async with session() as db:
            grant = await samples.grant_for(db, person.user, await db.get_one(Task, task.id))
            await task_routes.add_comment(task_routes.CommentIn(body=body), grant, db)


async def _check_objects(p: _Running, class_id: str) -> None:
    """Decide about a page of what the model found of a class. Some mistakes are overlooked."""
    reviewer = p.rng.choice(_REVIEWERS)
    items = {task.id: task.item for task in p.to_start}
    async with session() as db:
        project = await db.get_one(Project, p.project.id)
        await objects.collect(db, project)
        page = await objects.next_page(
            db, project, reviewer.user.id, class_id, limit=_OBJECTS_ON_A_PAGE, side=240, besides=()
        )
        query = select(FoundObject.id, FoundObject.task_id, FoundObject.label_id)
        decided: dict[str | None, list[uuid.UUID]] = {}
        for id_, task_id, label_id in await db.execute(
            query.where(FoundObject.id.in_([found.id for found in page]))
        ):
            really = _class_of(items[task_id], label_id)
            if p.rng.random() < reviewer.errors:
                really = class_id
            decided.setdefault(really, []).append(id_)
        for really, ids in decided.items():
            verdict = objects.RIGHT if really == class_id else objects.WRONG
            if really not in (class_id, None):
                verdict = objects.OTHER
            became = really if verdict == objects.OTHER else None
            await objects.decide(db, project, reviewer.user.id, ids, verdict, became)
        await db.commit()


def _class_of(item: samples.SampleItem, label_id: uuid.UUID) -> str | None:
    """Return what is really there, where a model suggested something."""
    said = next(label for label in item.suggestions if label.id == label_id)
    there = [(iou(said.kind, said.data, x.kind, x.data), x.class_id) for x in item.labels]
    share, class_id = max(there, default=(0, None))
    return class_id if share >= SAME else None


async def _leave_work_open(running: list[_Running]) -> None:
    """Today somebody is in the middle of a task here and there, and the manager gave some out."""
    # A picture that somebody labels is none whose objects are checked, so those stay free.
    for n, p in enumerate(p for p in running if p.to_start and not p.plan.checks):
        task, person = p.to_start[0], _ANNOTATORS[n % len(_ANNOTATORS)]
        async with session() as db:
            if n % 2:
                body = TasksEdit(task_ids=[task.id], action="assign", user_ids=[person.user.id])
                grant = await samples.grant_for(db, _MANAGER.user, p.project)
                await project_routes.edit_tasks(body, grant, db)
                continue
            _, before, spent = await _begin(db, p, task, person, Stage.ANNOTATE, 0.4)
            half = task.item.labels[: len(task.item.labels) // 2 + 1]
            known = {label.id for label in half}
            half = [x for x in half if x.kind != "relation" or uuid.UUID(x.data["target"]) in known]
            upserts, _ = changes(before, half)
            # Suggestions that are no right label would lie below those that take their place.
            right = {label.id for label in task.item.labels}
            save = task_routes.SaveIn(
                base_version=0,
                upserts=upserts,
                deletes=[label.id for label in before if label.id not in right],
                active_ms=spent,
            )
            task_grant = await samples.grant_for(db, person.user, await db.get_one(Task, task.id))
            await task_routes.save_annotations(save, task_grant, db)


# --- Reports -----------------------------------------------------------------------------


async def _export(running: list[_Running], owner: User, name: str) -> None:
    async with session() as db:
        for p in running:
            done = select(Task.id).where(
                Task.project_id == p.project.id, Task.state == TaskState.DONE
            )
            if await db.scalar(done.limit(1)):
                body = export_routes.ExportIn(name=name, format="openannotate")
                await export_routes.create_export(
                    body, await samples.grant_for(db, owner, p.project), db
                )
    await _run_jobs()


async def _compute_reports(running: list[_Running], org: Organization, owner: User) -> None:
    """Make the maps and open the pages with reports once, so that all is there from the start."""
    async with session() as db:
        # They are made by themselves, but only when no more items came for a while.
        soon = update(Job).where(Job.kind == items.MAP, Job.state == JobState.QUEUED)
        await db.execute(soon.values(run_at=func.now()))
        await db.commit()
    await _run_jobs()
    async with session() as db:
        org_grant = await samples.grant_for(db, owner, org)
        await quality_routes.get_org_stats(org_grant, db)
        for p in running:
            grant = await samples.grant_for(db, owner, p.project)
            await quality_routes.get_project_stats(grant, db)
            await quality_routes.get_quality(grant, db)
            await doubt_routes.list_doubts(grant, db)
            if p.plan.checks:
                await object_routes.list_found_objects(grant, db)
            for origin in await quality_routes.list_origins(grant, db):
                await quality_routes.evaluate_origin(grant, db, origin.origin)
    await _run_jobs()


# --- The past ----------------------------------------------------------------------------


async def _move_to(day: date, since: datetime) -> None:
    """Move everything that happened since then to the working hours of a day.

    What came first stays first. Times in the future, such as due dates, stay as they are.
    """
    now = datetime.now(UTC)
    opens = datetime.combine(day, time(8), UTC)
    closes = opens + timedelta(hours=9)
    if day == stats.today():
        closes = now - timedelta(minutes=2)
        opens = max(closes - timedelta(hours=6), datetime.combine(day, time(), UTC))
    times = {"since": since, "now": now, "opens": opens, "share": (closes - opens) / (now - since)}
    async with session() as db:
        for table in Base.metadata.sorted_tables:
            for column in table.columns:
                if isinstance(column.type, DateTime):
                    await db.execute(
                        text(f"""
                            UPDATE {table.name} SET {column.name} =
                                CAST(:opens AS timestamptz)
                                + ({column.name} - CAST(:since AS timestamptz))
                                * CAST(:share AS float8)
                            WHERE {column.name} BETWEEN :since AND :now
                        """),  # noqa: S608  # names of our own tables
                        times,
                    )
        # Ids of the history begin with their time, which is how reports find a period in it.
        await db.execute(
            text("""
                UPDATE submissions SET id = CAST(
                    lpad(to_hex(CAST(extract(epoch FROM created_at) * 1000 AS bigint)), 12, '0')
                    || substr(replace(CAST(id AS text), '-', ''), 13) AS uuid)
                WHERE created_at BETWEEN :opens AND :closes
            """),
            {"opens": opens, "closes": closes},
        )
        await db.execute(
            text("UPDATE daily_stats SET day = :day WHERE day = :today"),
            {"day": day, "today": stats.today()},
        )
        await db.commit()
