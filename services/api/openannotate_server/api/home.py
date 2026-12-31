"""What the first page shows: the tasks in somebody's hands, and what needs a manager."""

import uuid
from collections.abc import Collection, Sequence
from datetime import date, datetime, timedelta
from itertools import chain
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from pydantic import Field
from sqlalchemy import Text, and_, case, cast, exists, false, func, or_, select, true
from sqlalchemy.dialects.postgresql import distinct_on
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import doubts, firstpass, stats
from openannotate_server.access import Grant, P, allow, hides_names
from openannotate_server.api.auth import Me_
from openannotate_server.api.projects import projects_of
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.items import Look, looks, preview_of, thumb_url
from openannotate_server.labels import Modality
from openannotate_server.models import (
    Assignment,
    AssignmentState,
    Batch,
    Comment,
    DailyStat,
    Dataset,
    Item,
    Job,
    JobState,
    Organization,
    Project,
    Report,
    Stage,
    Submission,
    Task,
    TaskState,
    User,
)
from openannotate_server.pages import Page, Paging, page_of
from openannotate_server.reports import latest
from openannotate_server.schemas import JobOut, Out, UserRef
from openannotate_server.suggestions import open_tasks
from openannotate_server.tasklist import TaskFilter, threads_in, wrote_and_worked
from openannotate_server.work import OPENED, STATE_FOR, dispute_limit, says_why, workflow_of

router = APIRouter(tags=["home"])
Db = Annotated[AsyncSession, Depends(get_db)]

_DAYS = 14
_FAILED_FOR = timedelta(days=7)
_MOST = 50
_GOAL = 0.95  # agreement with people from which on a model may finish tasks, as in /first-pass
_COUNT_UP_TO = 1000
_DISPUTED = 5  # projects in which the first page looks for doubts, those with the most to review


class HeldTask(Out):
    """A task that somebody started or got back."""

    task_id: uuid.UUID
    project_id: uuid.UUID
    project_name: str
    modality: Modality
    item_key: str
    thumb_url: str | None
    preview: str | None
    stage: Literal["annotate", "review"]
    returned: bool = Field(description="It was sent back to be corrected")
    returned_because: str | None = Field(description="What needs to change")
    since: datetime = Field(description="When it was sent back, or last worked on")


class Answered(Out):
    """What somebody answered to the last comment of the caller on a task."""

    task_id: uuid.UUID
    project_id: uuid.UUID
    project_name: str
    modality: Modality
    item_key: str
    thumb_url: str | None
    preview: str | None
    stage: Literal["annotate", "review"] | None = Field(
        description="The work of the caller on the task, if there is any"
    )
    answer: str
    answered_by: UserRef | None
    answered_at: datetime


class FinishedTask(Out):
    """A task that the caller submitted, skipped or accepted."""

    id: uuid.UUID = Field(description="Of the moment they did, to go on from there")
    task_id: uuid.UUID
    project_name: str
    modality: Modality
    item_key: str
    thumb_url: str | None
    preview: str | None
    stage: Literal["annotate", "review"]
    action: Literal["submit", "skip", "accept"]
    finished_at: datetime
    review: Literal["open", "done"] | None = Field(
        description="Whether a reviewer still has to look at what the caller submitted, or has"
    )


class Disputed(Out):
    """A project with tasks that need a decision, and the first group of these."""

    project_id: uuid.UUID
    project_name: str
    modality: Modality
    open: int = Field(description="Tasks that need a decision")
    groups: int = Field(description="Groups of the same question that they are in")
    doubt_id: uuid.UUID = Field(description="The first group, as in the doubts of the project")
    title: str = Field(description="What the first group is about")
    looks: list[Look] = Field(description="Up to five items of the first group")


class Asked(Out):
    """A project with comments that wait for an answer, and the one that waits longest."""

    project_id: uuid.UUID
    project_name: str
    count: int = Field(description="Tasks with such comments")
    task_id: uuid.UUID
    asked_by: UserRef | None
    body: str
    looks: list[Look] = Field(description="Up to five items that the comments are about")


class OverdueBatch(Out):
    """A batch with unfinished tasks after its due date."""

    id: uuid.UUID
    name: str
    project_id: uuid.UUID
    project_name: str
    due_at: datetime
    left: int = Field(description="Tasks still to label or to review")


class FailedJob(JobOut):
    """Work in the background that failed, and what it was about."""

    project_name: str | None
    dataset_id: uuid.UUID | None
    dataset_name: str | None


class SureModel(Out):
    """A model that agrees with people often enough to finish tasks without them."""

    project_id: uuid.UUID
    project_name: str
    origin: str
    open: int = Field(description="Open tasks it has suggestions for, counted up to 1,000")


class ProjectActivity(Out):
    """How many tasks people submitted in a project on each of the last days, oldest first."""

    project_id: uuid.UUID
    days: list[int]


class Overview(Out):
    """What needs the caller in the projects they manage, and where people work."""

    disputed: list[Disputed] = Field(
        description="Of the projects with the most work lately, where the caller may decide"
    )
    asked: list[Asked] = Field(description="Not what the caller wrote last themselves")
    overdue: list[OverdueBatch]
    failed_jobs: list[FailedJob] = Field(
        description="Of the last week, unless the same work succeeded later"
    )
    sure_models: list[SureModel]
    activity: list[ProjectActivity] = Field(description="Of projects with work in the last days")


@router.get("/me/tasks")
async def list_my_tasks(
    caller: Me_, db: Db, org_id: Annotated[uuid.UUID | None, Query()] = None
) -> list[HeldTask]:
    """List up to 50 tasks the caller has in hand: sent back first, then the last worked on.

    A task whose lease ran out counts as long as nobody else took it, because their labels are
    still there. Tasks that they have but never opened are counted in /me/work: a manager gave
    them, or the editor took them ahead.
    """
    projects = await projects_of(db, caller, org_id)
    in_project = {
        stage: [p.id for p, can in projects if permission in can]
        for stage, permission in (
            (Stage.ANNOTATE, P.TASK_ANNOTATE),
            (Stage.REVIEW, P.TASK_REVIEW),
        )
    }
    names = {p.id: p.name for p, _ in projects}
    # The last thing that happened to the labels. Opening a task again without a word about what
    # needs to change does not answer a reviewer.
    last = (
        select(Submission.action, Submission.comment, Submission.created_at)
        .where(Submission.task_id == Assignment.task_id, Submission.assignment_id == Assignment.id)
        .order_by(Submission.id.desc())
        .limit(1)
        .lateral()
    )
    is_returned = func.coalesce(says_why(last.c), false())
    since = case((is_returned, last.c.created_at), else_=Assignment.updated_at)
    rows = await db.execute(
        select(
            Assignment,
            Item,
            is_returned.label("returned"),
            last.c.comment,
            since.label("since"),
        )
        .join(Task, Task.id == Assignment.task_id)
        .join(Item, Item.id == Task.item_id)
        .outerjoin(last, true())
        .where(
            Assignment.user_id == caller.user.id,
            or_(
                *(
                    and_(
                        Assignment.stage == stage,
                        Assignment.project_id.in_(ids),
                        Task.state == STATE_FOR[stage],
                    )
                    for stage, ids in in_project.items()
                )
            ),
            or_(
                Assignment.state == AssignmentState.RETURNED,
                and_(
                    Assignment.state.in_([AssignmentState.ACTIVE, AssignmentState.ASSIGNED]),
                    OPENED,
                ),
                and_(
                    Assignment.state == AssignmentState.RELEASED,
                    Assignment.version > 0,
                    Task.open_slots > 0,
                ),
            ),
        )
        .order_by(case((is_returned, 0), else_=1), since.desc())
        .limit(_MOST)
    )
    return [
        HeldTask(
            task_id=held.task_id,
            project_id=held.project_id,
            project_name=names[held.project_id],
            modality=Modality(item.modality),
            item_key=item.key,
            thumb_url=await thumb_url(item),
            preview=preview_of(item.content),
            stage="review" if held.stage == Stage.REVIEW else "annotate",
            returned=returned,
            returned_because=comment if returned else None,
            since=moment,
        )
        for held, item, returned, comment, moment in rows
    ]


@router.get("/me/answers")
async def list_my_answers(
    caller: Me_, db: Db, org_id: Annotated[uuid.UUID | None, Query()] = None
) -> list[Answered]:
    """List up to 50 answers to comments of the caller, the last first.

    An answer is there until the caller opens its task, see POST /tasks/{task_id}/comments/seen.
    """
    projects = await projects_of(db, caller, org_id)
    names = {p.id: p.name for p, _ in projects}
    asked = aliased(
        Comment,
        select(Comment)
        .ext(distinct_on(Comment.task_id))
        .where(Comment.author_id == caller.user.id, Comment.project_id.in_(names))
        .order_by(Comment.task_id, Comment.id.desc())
        .subquery(),
    )
    work = (
        select(Assignment.stage)
        .where(Assignment.task_id == asked.task_id, Assignment.user_id == caller.user.id)
        .order_by(Assignment.id.desc())
        .limit(1)
        .lateral()
    )
    # People who label the same task do not see each other's comments, as in the task itself.
    is_hidden = and_(
        func.coalesce(work.c.stage == Stage.ANNOTATE, false()),
        Task.labels_wanted > 1,
        Comment.from_labeler,
    )
    reads_all = [p.id for p, can in projects if P.PROJECT_READ in can]
    blind = Comment.project_id.in_([p.id for p, can in projects if hides_names(p, can)])
    rows = await db.execute(
        select(Comment, User, Item, work.c.stage)
        .ext(distinct_on(Comment.task_id))
        .join(asked, asked.task_id == Comment.task_id)
        .join(Task, Task.id == Comment.task_id)
        .join(Item, Item.id == Task.item_id)
        .outerjoin(work, true())
        .outerjoin(User, and_(User.id == Comment.author_id, ~and_(blind, wrote_and_worked())))
        .where(
            Comment.id > asked.id,
            Comment.author_id.is_distinct_from(caller.user.id),
            Comment.created_at > func.coalesce(asked.seen_at, asked.created_at),
            or_(work.c.stage.is_not(None), Comment.project_id.in_(reads_all)),
            ~is_hidden,
        )
        .order_by(Comment.task_id, Comment.id.desc())
    )
    newest = sorted(rows, key=lambda row: row.Comment.id, reverse=True)[:_MOST]
    return [
        Answered(
            task_id=answer.task_id,
            project_id=answer.project_id,
            project_name=names[answer.project_id],
            modality=Modality(item.modality),
            item_key=item.key,
            thumb_url=await thumb_url(item),
            preview=preview_of(item.content),
            stage=stage,
            answer=answer.body,
            answered_by=UserRef.model_validate(author) if author else None,
            answered_at=answer.created_at,
        )
        for answer, author, item, stage in newest
    ]


@router.get("/me/finished")
async def list_my_finished_tasks(
    caller: Me_,
    db: Db,
    page: Paging,
    project_id: uuid.UUID | None = None,
    org_id: uuid.UUID | None = None,
    stage: Stage | None = None,
) -> Page[FinishedTask]:
    """List what the caller finished in a project or in all of them, the last first.

    What they did elsewhere and somebody brought in is there too. Work sent back is not.
    """
    names = {p.id: p.name for p, _ in await projects_of(db, caller, org_id)}
    if project_id and project_id not in names:
        raise Problem(404, "not_found", "Project not found")
    again, accepted = aliased(Submission), aliased(Submission)
    finishing = ("submit", "skip", "accept", "import")
    is_accepted = exists().where(
        accepted.task_id == Submission.task_id,
        accepted.action == "accept",
        accepted.id > Submission.id,
    )
    review = case((is_accepted, "done"), (Task.state == TaskState.REVIEW, "open"))
    query = (
        select(Submission, Assignment, Item, review)
        .join(Assignment, Assignment.id == Submission.assignment_id)
        .join(Task, Task.id == Submission.task_id)
        .join(Item, Item.id == Task.item_id)
        .where(
            Submission.project_id.in_([project_id] if project_id else names),
            Submission.user_id == caller.user.id,
            Submission.action.in_(finishing),
            Assignment.state.in_([AssignmentState.SUBMITTED, AssignmentState.SKIPPED]),
            ~exists().where(
                again.task_id == Submission.task_id,
                again.assignment_id == Submission.assignment_id,
                again.action.in_(finishing),
                again.id > Submission.id,
            ),
        )
    )
    if stage:
        query = query.where(Assignment.stage == stage)
    rows, following = await page_of(db, query, Submission.id, page, newest_first=True)
    finished = [
        FinishedTask(
            id=done.id,
            task_id=done.task_id,
            project_name=names[done.project_id],
            modality=Modality(item.modality),
            item_key=item.key,
            thumb_url=await thumb_url(item),
            preview=preview_of(item.content),
            stage=mine.stage,
            action=("skip" if mine.state == AssignmentState.SKIPPED else "submit")
            if done.action == "import"
            else done.action,
            finished_at=mine.submitted_at if done.action == "import" else done.created_at,
            review=reviewed if mine.stage == Stage.ANNOTATE else None,
        )
        for done, mine, item, reviewed in rows
    ]
    return Page(items=finished, next=following)


@router.get("/orgs/{org_id}/overview")
async def get_overview(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> Overview:
    """Return what needs the caller. Projects they do not manage show only how active they are."""
    projects = await projects_of(db, grant.caller, grant.org_id)
    names = {p.id: p.name for p, _ in projects}
    managed = [p.id for p, can in projects if P.PROJECT_MANAGE in can]
    seen = [p.id for p, can in projects if P.PROJECT_READ in can]
    decides = {p.id: p for p, can in projects if {P.PROJECT_READ, P.TASK_REVIEW} <= can}
    activity = await _activity(db, seen, stats.now_at(grant.user.utc_offset).date())
    worked = {a.project_id: sum(a.days) for a in activity}
    # An imported project has tasks to review, although nobody has worked in it.
    rank = {i: (p.stats.get("review", 0), worked.get(i, 0)) for i, p in decides.items()}
    likely = sorted((i for i in rank if any(rank[i])), key=lambda i: rank[i], reverse=True)
    return Overview(
        disputed=await _disputed(db, [decides[i] for i in likely[:_DISPUTED]]),
        asked=await _asked(db, grant.user.id, managed, names),
        overdue=await _overdue(db, managed, names),
        failed_jobs=await _failed_jobs(db, grant, managed, names),
        sure_models=await _sure_models(db, managed, names),
        activity=activity,
    )


async def _disputed(db: AsyncSession, projects: Sequence[Project]) -> list[Disputed]:
    """Return where people have to decide, most tasks first. Has old numbers computed again."""
    found, examples = [], {}
    for project in projects:
        report = await latest(db, "doubts", org_id=project.org_id, project_id=project.id)
        groups = await doubts.groups_in(db, project, report.result)
        limit = dispute_limit(workflow_of(project))
        states = await doubts.state_of(db, groups, limit, 5)
        still = [(d, s) for d, s in zip(groups, states, strict=True) if s.open]
        if still:
            found.append((project, still[0][0], sum(s.open for _, s in still), len(still)))
            examples[project.id] = still[0][1].some
    tasks = select(Task.id, Task.item_id).where(Task.id.in_(chain(*examples.values())))
    items = dict((await db.execute(tasks)).all())
    pictures = await looks(db, {i: [items[t] for t in some] for i, some in examples.items()})
    disputed = [
        Disputed(
            project_id=project.id,
            project_name=project.name,
            modality=Modality(project.modality),
            open=count,
            groups=number,
            doubt_id=first["id"],
            title=first["title"],
            looks=pictures[project.id],
        )
        for project, first, count, number in found
    ]
    return sorted(disputed, key=lambda d: -d.open)


async def _asked(
    db: AsyncSession,
    user_id: uuid.UUID,
    project_ids: Collection[uuid.UUID],
    names: dict[uuid.UUID, str],
) -> list[Asked]:
    """Return where people wait for an answer, the project that waits longest first."""
    threads = threads_in(project_ids)
    rows = await db.execute(
        select(Comment, User, Task.item_id)
        .join(threads, threads.c.last_id == Comment.id)
        .join(Task, Task.id == Comment.task_id)
        .outerjoin(User, User.id == Comment.author_id)
        .where(~threads.c.answered, Comment.author_id.is_distinct_from(user_id))
        .order_by(Comment.id)
        .limit(_COUNT_UP_TO)
    )
    found: dict[uuid.UUID, list[tuple[Comment, User | None, uuid.UUID]]] = {}
    for comment, author, item_id in rows:
        found.setdefault(comment.project_id, []).append((comment, author, item_id))
    pictures = await looks(db, {i: [item for _, _, item in of] for i, of in found.items()})
    return [
        Asked(
            project_id=project_id,
            project_name=names[project_id],
            count=len(of),
            task_id=of[0][0].task_id,
            asked_by=UserRef.model_validate(of[0][1]) if of[0][1] else None,
            body=of[0][0].body,
            looks=pictures[project_id],
        )
        for project_id, of in found.items()
    ]


async def _overdue(
    db: AsyncSession, project_ids: Collection[uuid.UUID], names: dict[uuid.UUID, str]
) -> list[OverdueBatch]:
    left = (
        select(func.count())
        .where(
            Task.batch_id == Batch.id,
            Task.state.in_([TaskState.TODO, TaskState.REVIEW]),
            Task.gold.is_(None),
        )
        .scalar_subquery()
    )
    late = (
        select(Batch, left.label("left"))
        .where(Batch.project_id.in_(project_ids), Batch.due_at < func.now())
        .subquery()
    )
    batch = aliased(Batch, late)
    query = select(batch, late.c.left).where(late.c.left > 0).order_by(batch.due_at).limit(_MOST)
    return [
        OverdueBatch(
            id=b.id,
            name=b.name,
            project_id=b.project_id,
            project_name=names[b.project_id],
            due_at=b.due_at,
            left=n,
        )
        for b, n in await db.execute(query)
    ]


async def _failed_jobs(
    db: AsyncSession,
    grant: Grant[Organization],
    project_ids: Collection[uuid.UUID],
    names: dict[uuid.UUID, str],
) -> list[FailedJob]:
    """Return failures of the caller, and those of others where the caller is in charge."""
    later = aliased(Job)
    about = Job.payload["dataset_id"].astext
    in_charge = [Job.created_by == grant.user.id, Job.project_id.in_(project_ids)]
    if grant.can(P.DATA_WRITE):
        in_charge.append(and_(Job.project_id.is_(None), Job.created_by.is_not(None)))
    query = (
        select(Job, Dataset)
        .outerjoin(
            Dataset,
            and_(
                cast(Dataset.id, Text) == about,
                Dataset.org_id == grant.org_id,
                Dataset.deleted_at.is_(None),
            ),
        )
        .where(
            Job.org_id == grant.org_id,
            Job.state == JobState.FAILED,
            Job.created_by.is_not(None),
            Job.finished_at > func.now() - _FAILED_FOR,
            or_(Job.project_id.is_(None), Job.project_id.in_(names)),
            or_(about.is_(None), Dataset.id.is_not(None)),
            or_(*in_charge),
            ~exists().where(
                later.org_id == Job.org_id,
                later.id > Job.id,
                later.kind == Job.kind,
                later.state == JobState.SUCCEEDED,
                later.project_id.is_not_distinct_from(Job.project_id),
                later.payload["dataset_id"].astext.is_not_distinct_from(about),
            ),
        )
        .order_by(Job.id.desc())
        .limit(_MOST)
    )
    return [
        FailedJob(
            **JobOut.model_validate(job).model_dump(),
            project_name=names.get(job.project_id),
            dataset_id=dataset.id if dataset else None,
            dataset_name=dataset.name if dataset else None,
        )
        for job, dataset in await db.execute(query)
    ]


async def _sure_models(
    db: AsyncSession, project_ids: Collection[uuid.UUID], names: dict[uuid.UUID, str]
) -> list[SureModel]:
    """Find models that were measured already. The numbers come from the last look at them."""
    reports = await db.scalars(
        select(Report).where(
            Report.project_id.in_(project_ids),
            Report.kind == "first_pass",
            Report.result.is_not(None),
        )
    )
    found = []
    for report in reports.all():
        best = firstpass.propose((report.result or {}).get("points", []), _GOAL)
        if best is None or report.project_id is None:
            continue
        suggested = exists().where(
            Assignment.task_id == Task.id,
            Assignment.stage == Stage.SUGGEST,
            Assignment.origin == report.params["origin"],
        )
        waiting = select(Task.id).where(*open_tasks(report.project_id, TaskFilter()), suggested)
        n = await db.scalar(
            select(func.count()).select_from(waiting.limit(_COUNT_UP_TO).subquery())
        )
        if n:
            name = names[report.project_id]
            origin = report.params["origin"]
            found.append(
                SureModel(project_id=report.project_id, project_name=name, origin=origin, open=n)
            )
    return found


async def _activity(
    db: AsyncSession, project_ids: Collection[uuid.UUID], today: date
) -> list[ProjectActivity]:
    first = today - timedelta(days=_DAYS - 1)
    rows = await db.execute(
        select(DailyStat.project_id, DailyStat.day, func.sum(DailyStat.submitted))
        .where(DailyStat.project_id.in_(project_ids), DailyStat.day >= first)
        .group_by(DailyStat.project_id, DailyStat.day)
    )
    found: dict[uuid.UUID, list[int]] = {}
    for project_id, day, n in rows:
        # Where the next day has begun already, see stats.Period.
        found.setdefault(project_id, [0] * _DAYS)[(min(day, today) - first).days] += int(n)
    return [ProjectActivity(project_id=i, days=days) for i, days in found.items() if any(days)]
