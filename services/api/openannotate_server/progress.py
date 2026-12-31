"""How far projects are, without making a page wait for a count over millions of tasks."""

import json
import time
import uuid
from collections.abc import Sequence
from datetime import UTC, datetime, timedelta

from pydantic import ConfigDict, Field
from sqlalchemy import func, select, text, update
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.models import Batch, Project, Task, TaskState
from openannotate_server.schemas import Out

_FRESH = timedelta(seconds=5)
# A count is repeated after this many times the time it took, so counting stays cheap.
_REST = 50


class Progress(Out):
    """How many tasks are in each state. Gold tasks are tests, not work, so they do not count."""

    # All of them are always sent, which the types of the web app should say.
    model_config = ConfigDict(json_schema_serialization_defaults_required=True)

    todo: int = 0
    review: int = 0
    done: int = 0
    skipped: int = 0
    total: int = Field(0, description="All of the above")


async def _count(
    db: AsyncSession, project_ids: Sequence[uuid.UUID]
) -> dict[uuid.UUID, dict[str, int]]:
    """Count the tasks of projects from an index, without reading the tasks themselves."""
    found = {i: dict.fromkeys(TaskState, 0) for i in project_ids}
    mine = Task.project_id.in_(project_ids)
    by_state = select(Task.project_id, Task.state, func.count()).where(mine)
    for project_id, state, n in await db.execute(by_state.group_by(Task.project_id, Task.state)):
        found[project_id][TaskState(state)] = n
    gold = select(Task.project_id, func.count()).where(mine, Task.gold.is_not(None))
    for project_id, n in await db.execute(gold.group_by(Task.project_id)):
        found[project_id][TaskState.TODO] -= n
    return found


def _is_fresh(project: Project) -> bool:
    if project.stats_at is None:
        return False
    rest = timedelta(seconds=project.stats.get("seconds", 0) * _REST)
    return datetime.now(UTC) - project.stats_at <= max(_FRESH, rest)


async def progress_of(db: AsyncSession, projects: Sequence[Project]) -> dict[uuid.UUID, Progress]:
    """Return the progress of projects, counting only those whose last count is too old.

    Everything is counted with one statement and commits by itself, so call this last.
    """
    found = {p.id: p.stats for p in projects}
    old = [p.id for p in projects if not _is_fresh(p)]
    if old:
        started = time.perf_counter()
        counts = await _count(db, old)
        seconds = time.perf_counter() - started
        everything = sum(sum(c.values()) for c in counts.values()) or 1
        for project_id, by_state in counts.items():
            total = sum(by_state.values())
            # Each project gets its share of the time, so small ones are counted more often.
            share = {"total": total, "seconds": seconds * total / everything}
            found[project_id] = {s.value: n for s, n in by_state.items()} | share
        # A project that somebody else is changing keeps its old count until the next time.
        await db.execute(
            text("""
                UPDATE projects p SET stats = new.stats, stats_at = now()
                FROM jsonb_to_recordset(CAST(:rows AS jsonb)) AS new (id uuid, stats jsonb)
                JOIN (
                    SELECT id FROM projects WHERE id = ANY(:ids)
                    ORDER BY id FOR NO KEY UPDATE SKIP LOCKED
                ) free ON free.id = new.id
                WHERE p.id = new.id
            """),
            {"ids": old, "rows": json.dumps([{"id": str(i), "stats": found[i]} for i in old])},
        )
        await db.commit()
    return {project_id: Progress.model_validate(stats) for project_id, stats in found.items()}


async def count_again(db: AsyncSession, project_id: uuid.UUID) -> None:
    """Count a project anew when somebody looks next, because many tasks changed at once."""
    await db.execute(update(Project).where(Project.id == project_id).values(stats_at=None))


async def progress_of_batches(
    db: AsyncSession, batches: Sequence[Batch]
) -> dict[uuid.UUID, Progress]:
    """Return the progress of batches."""
    mine = Task.batch_id.in_([b.id for b in batches])
    by_state = select(Task.batch_id, Task.state, func.count()).where(mine)
    found = {b.id: Progress() for b in batches}
    for batch_id, state, n in await db.execute(by_state.group_by(Task.batch_id, Task.state)):
        setattr(found[batch_id], state, n)
        found[batch_id].total += n
    # The project narrows this to an index that holds gold tasks only.
    in_projects = Task.project_id.in_({b.project_id for b in batches})
    gold = select(Task.batch_id, func.count()).where(mine, in_projects, Task.gold.is_not(None))
    for batch_id, n in await db.execute(gold.group_by(Task.batch_id)):
        found[batch_id].todo -= n
        found[batch_id].total -= n
    return found
