"""Numbers that take long to compute.

A page gets the last ones at once. When they are old, a job computes them again and the page
picks them up the next time it asks.

    @computes("quality")
    async def quality_report(owner: Report, progress: Progress) -> dict:
        ...

    report = await latest(db, "quality", org_id=..., project_id=..., at_once=is_small)
"""

import time
import uuid
from collections.abc import Awaitable, Callable, Collection
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import delete, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.db import session
from openannotate_server.models import Job, JobState, Report
from openannotate_server.queue import Running, enqueue, handler

_FRESH = timedelta(seconds=5)
# A report is computed again after this many times the time it took, so reports stay cheap.
_REST = 50
_RETRY = timedelta(minutes=5)
_KEEP = timedelta(days=30)

Progress = Callable[[float, str], Awaitable[None]]
Compute = Callable[[Report, Progress], Awaitable[dict[str, Any]]]
_computes: dict[str, Compute] = {}


@dataclass(frozen=True)
class Latest:
    """The last numbers there are. result is None until they exist."""

    result: dict[str, Any] | None
    computed_at: datetime | None
    refreshing: bool = False
    error: str | None = None


def computes(kind: str) -> Callable[[Compute], Compute]:
    """Register the function that computes reports of a kind."""

    def register(fn: Compute) -> Compute:
        _computes[kind] = fn
        return fn

    return register


async def latest(
    db: AsyncSession,
    kind: str,
    *,
    org_id: uuid.UUID,
    project_id: uuid.UUID | None = None,
    params: dict[str, Any] | None = None,
    at_once: bool = False,
    wait_for_first: bool = False,
) -> Latest:
    """Return a report, and have it computed again when it is old or missing. Commits.

    Args:
        db: The session of the request.
        kind: Which report.
        org_id: The organization it is about.
        project_id: The project it is about, if it is about one.
        params: What else it depends on.
        at_once: Compute it now instead of in a job, because it is known to be quick.
        wait_for_first: Compute it now when there is none yet, because the page needs a number.
    """
    key = {"org_id": org_id, "project_id": project_id, "kind": kind, "params": params or {}}
    query = select(Report).filter_by(**key)
    report = await db.scalar(query)
    if report is None:
        await db.execute(insert(Report).values(id=uuid.uuid4(), **key).on_conflict_do_nothing())
        report = (await db.scalars(query)).one()
    if _is_fresh(report):
        return Latest(report.result, report.computed_at)
    if at_once or (wait_for_first and report.result is None):
        await db.commit()  # frees the row for others while this one computes
        await _compute(report, _silent)
        await db.refresh(report)
        return Latest(report.result, report.computed_at)
    # Of several requests at the same time, one asks for the job.
    await db.refresh(report, with_for_update=True)
    job = await db.get(Job, report.job_id) if report.job_id else None
    if job is None or not (_is_open(job) or _has_just_failed(job)):
        job = enqueue(
            db, "report", {"report_id": str(report.id)}, org_id=org_id, project_id=project_id
        )
        await db.flush()
        report.job_id = job.id
    await db.commit()
    error = job.error if job.state == JobState.FAILED else None
    return Latest(report.result, report.computed_at, refreshing=_is_open(job), error=error)


async def outdate(project_id: uuid.UUID, kind: str) -> None:
    """Have the reports of a kind computed again the next time somebody asks."""
    async with session() as db:
        await db.execute(
            update(Report)
            .where(Report.project_id == project_id, Report.kind == kind)
            .values(seconds=0, computed_at=Report.computed_at - _FRESH)
        )
        await db.commit()


async def compute_again(project_id: uuid.UUID, kind: str) -> None:
    """Have the reports of a kind computed again in any case, where somebody asked for one before.

    This is for those that keep up with something, and do not only say how it is.
    """
    async with session() as db:
        query = select(Report).where(Report.project_id == project_id, Report.kind == kind)
        for report in (await db.scalars(query)).all():
            about = {"org_id": report.org_id, "project_id": project_id}
            enqueue(db, "report", {"report_id": str(report.id)}, **about)
        await db.commit()


async def outdate_all(db: AsyncSession, project_ids: Collection[uuid.UUID]) -> None:
    """Have every report of some projects computed again, once the caller commits."""
    await db.execute(
        update(Report)
        .where(Report.project_id.in_(project_ids))
        .values(seconds=0, computed_at=Report.computed_at - _FRESH)
    )


def _is_fresh(report: Report) -> bool:
    if report.computed_at is None:
        return False
    age = datetime.now(UTC) - report.computed_at
    return age < max(_FRESH, timedelta(seconds=report.seconds * _REST))


def _is_open(job: Job) -> bool:
    return job.state in (JobState.QUEUED, JobState.RUNNING)


def _has_just_failed(job: Job) -> bool:
    return (
        job.state == JobState.FAILED
        and job.finished_at is not None
        and datetime.now(UTC) - job.finished_at < _RETRY
    )


async def _silent(fraction: float, message: str) -> None:
    """Report progress to nobody."""


async def _compute(report: Report, progress: Progress) -> None:
    started = time.perf_counter()
    result = await _computes[report.kind](report, progress)
    async with session() as db:
        stored = await db.get(Report, report.id)
        if stored is None:
            return  # its project was deleted in the meantime
        stored.result, stored.computed_at = result, datetime.now(UTC)
        stored.seconds = time.perf_counter() - started
        # Questions somebody asked once, such as a model at an unusual threshold.
        await db.execute(
            delete(Report).where(
                Report.org_id == report.org_id,
                Report.project_id == report.project_id,
                Report.computed_at < datetime.now(UTC) - _KEEP,
            )
        )
        await db.commit()


@handler("report")
async def refresh(job: Running) -> None:
    """Compute a report again and store it."""
    async with session() as db:
        report = await db.get(Report, uuid.UUID(job.payload["report_id"]))
    if report is not None:
        await _compute(report, job.progress)
