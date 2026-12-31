"""What in a project needs a decision, and by whom work is held up."""

import uuid
from datetime import UTC, datetime, timedelta

from pydantic import Field
from sqlalchemy import func, select, text
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import tasklist
from openannotate_server.batches import FILL
from openannotate_server.items import ItemFilter, ToLabel
from openannotate_server.models import Assignment, Comment, Item, Project, Task, TaskState, User
from openannotate_server.schemas import Out, UserRef
from openannotate_server.tasklist import TaskFilter
from openannotate_server.work import OPEN, dispute_limit, workflow_of

_LATEST = 5
_ARRIVED = 10_000  # what is counted, because more would take seconds
_WAITED_LONG = timedelta(days=2)
_OFTEN = 2


class SkipReason(Out):
    """A reason people gave, and how many tasks are skipped for it."""

    reason: str
    count: int


class Conversation(Out):
    """Comments on a task that are not resolved, shown by the first of them."""

    task_id: uuid.UUID
    item_key: str
    author: UserRef | None
    body: str
    created_at: datetime
    replies: int
    answered: bool = Field(description="It does not wait for an answer")


class Holding(Out):
    """Work a person has open or was given."""

    user: UserRef
    tasks: int
    returned: int = Field(description="Those among them that a reviewer sent back")
    waiting_since: datetime = Field(description="When they last touched the oldest of them")


class Arrived(Out):
    """Items that came into a dataset after the project took everything in it."""

    dataset_id: uuid.UUID
    name: str
    count: int = Field(description="Those that the project does not have, counted up to 10,000")


class Attention(Out):
    """What a manager should look at. The filters of the task list find the same tasks."""

    returned_often: int = Field(description="Unfinished tasks sent back min_returns times or more")
    min_returns: int
    disagreement: int = Field(description="Tasks in review about which people disagree")
    disputed_below: float = Field(description="How much they have to agree, so that they do not")
    skipped: int
    skip_reasons: list[SkipReason] = Field(description="The most frequent first, at most five")
    conversations: int = Field(description="Tasks with comments that are not resolved")
    unanswered: int = Field(description="Those among them that wait for an answer")
    latest: list[Conversation] = Field(description="Five of them, unanswered and new ones first")
    held_up: list[Holding] = Field(description="People who have not touched open work for two days")
    arrived: list[Arrived] = Field(description="Datasets that got more items since")


async def _arrived_since(db: AsyncSession, project: Project) -> list[Arrived]:
    """Find what came into the datasets of a project after it took all of their items.

    A project that took a part of a dataset last is about that part, so nothing is missing there.
    """
    latest = await db.execute(
        text("""
            SELECT DISTINCT ON (payload->>'dataset_id') payload FROM jobs
            WHERE project_id = :project_id AND kind = :fill ORDER BY payload->>'dataset_id', id DESC
        """),
        {"project_id": project.id, "fill": FILL},
    )
    found = []
    for payload in latest.scalars():
        taken = ToLabel.model_validate(payload["items"])
        ours = {"modality": None, "not_in_project": None}
        if taken.sample or not taken.filter or taken.filter.model_copy(update=ours) != ItemFilter():
            continue
        row = await db.execute(
            text("""
                SELECT id AS dataset_id, name, (
                    SELECT count(*) FROM (
                        SELECT FROM items WHERE dataset_id = datasets.id AND id > :batch_id
                        AND modality = :modality AND state <> 'failed'
                        AND NOT jsonb_exists(metadata, 'cut_from') -- a picture that is there
                        AND NOT EXISTS (
                            SELECT FROM tasks WHERE item_id = items.id AND project_id = :project_id
                        ) LIMIT :most
                    ) AS new
                ) AS count
                FROM datasets WHERE id = :dataset_id AND deleted_at IS NULL
            """),
            {
                "dataset_id": uuid.UUID(payload["dataset_id"]),
                "batch_id": uuid.UUID(payload["batch_id"]),
                "modality": project.modality,
                "project_id": project.id,
                "most": _ARRIVED,
            },
        )
        found += [Arrived.model_validate(r) for r in row if r.count]
    return found


async def attention_of(db: AsyncSession, project: Project, *, sees_data: bool) -> Attention:
    """Collect what needs a decision in a project. sees_data: datasets may be named."""
    limit = dispute_limit(workflow_of(project))

    async def count(f: TaskFilter) -> int:
        where = tasklist.conditions(project.id, f)
        return await db.scalar(select(func.count()).select_from(Task).where(*where)) or 0

    reasons = await db.execute(
        text("""
            SELECT latest.comment AS reason, count(*) AS count FROM tasks t
            CROSS JOIN LATERAL (
                SELECT comment FROM submissions
                WHERE task_id = t.id AND action = ANY(:skips) ORDER BY id DESC LIMIT 1
            ) latest
            WHERE t.project_id = :project_id AND t.state = 'skipped' AND latest.comment IS NOT NULL
            GROUP BY latest.comment ORDER BY count(*) DESC, latest.comment LIMIT :latest
        """),
        {"project_id": project.id, "skips": list(tasklist.SKIPS), "latest": _LATEST},
    )
    threads = tasklist.threads_in([project.id])
    open_threads, unanswered = (
        await db.execute(
            select(func.count(), func.count().filter(~threads.c.answered)).select_from(threads)
        )
    ).one()
    latest = await db.execute(
        select(Comment, Item.key, User, threads.c.size, threads.c.answered)
        .join(threads, threads.c.first_id == Comment.id)
        .join(Task, Task.id == Comment.task_id)
        .join(Item, Item.id == Task.item_id)
        .outerjoin(User, User.id == Comment.author_id)
        .order_by(threads.c.answered, Comment.id.desc())
        .limit(_LATEST)
    )
    oldest = func.min(Assignment.updated_at)
    held = await db.execute(
        select(
            User,
            func.count(),
            func.count().filter(Assignment.state == "returned"),
            oldest,
        )
        .join(User, User.id == Assignment.user_id)
        .join(Task, Task.id == Assignment.task_id)
        .where(
            Assignment.project_id == project.id,
            Assignment.state.in_(OPEN),
            Task.state.in_([TaskState.TODO, TaskState.REVIEW]),
            Task.gold.is_(None),
        )
        .group_by(User.id)
        .having(oldest < datetime.now(UTC) - _WAITED_LONG)
        .order_by(oldest)
    )
    unfinished = [TaskState.TODO, TaskState.REVIEW]
    return Attention(
        returned_often=await count(
            TaskFilter(min_returns=_OFTEN, states=unfinished, is_gold=False)
        ),
        min_returns=_OFTEN,
        disagreement=await count(TaskFilter(disputed_below=limit, states=[TaskState.REVIEW])),
        disputed_below=limit,
        skipped=await count(TaskFilter(states=[TaskState.SKIPPED])),
        skip_reasons=[SkipReason.model_validate(r) for r in reasons],
        conversations=open_threads,
        unanswered=unanswered,
        latest=[
            Conversation(
                task_id=c.task_id,
                item_key=key,
                author=UserRef.model_validate(user) if user else None,
                body=c.body,
                created_at=c.created_at,
                replies=size - 1,
                answered=answered,
            )
            for c, key, user, size, answered in latest
        ],
        held_up=[
            Holding(
                user=UserRef.model_validate(user), tasks=n, returned=returned, waiting_since=since
            )
            for user, n, returned, since in held
        ],
        arrived=await _arrived_since(db, project) if sees_data else [],
    )
