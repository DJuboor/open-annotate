"""Background jobs on Postgres.

A job is a row, so it commits or rolls back with the change that asked for it, and there is no
broker to run. Workers claim rows with FOR UPDATE SKIP LOCKED and hold them under a lease: when
a worker dies, the lease runs out and another worker takes over. A handler can therefore run
more than once and must be idempotent.

    @handler("dataset.import")
    async def import_dataset(job: Running) -> dict:
        for n, chunk in enumerate(chunks):
            ...
            await job.progress(n / total, f"{n:,} of {total:,} items")
        return {"items": total}
"""

import asyncio
import logging
import random
import uuid
from collections.abc import Awaitable, Callable
from contextvars import ContextVar
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Any

from sqlalchemy import exists, func, or_, select, true, update
from sqlalchemy.exc import SQLAlchemyError
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.db import session, why_away
from openannotate_server.models import Job, JobState, id_at

log = logging.getLogger(__name__)

LEASE = timedelta(minutes=2)
IDLE_SECONDS = 1.0
MOST_SECONDS = 30  # between two tries to reach a database that is away
STUCK = timedelta(minutes=10)  # long jobs can keep all workers busy for a while
# The priority of maps that nobody asked for. All other work comes first, and a worker makes one of
# them at a time, or people would wait until several are done.
LATER = -20

# Whether somebody waits for the job that runs here, which is what a priority above 0 says. It goes
# ahead where jobs share something, such as the threads of the models in this server.
is_awaited: ContextVar[bool] = ContextVar("is_awaited", default=False)


class Cancelled(Exception):
    """Raised inside a handler when somebody cancelled its job."""


class Permanent(Exception):
    """Raised by a handler for an error that trying again cannot fix, such as a bad file."""


class Temporary(RuntimeError):
    """Raised by a handler for an error that may pass, with a message written for people."""


@dataclass
class Running:
    """A claimed job, as its handler sees it."""

    id: uuid.UUID
    kind: str
    payload: dict[str, Any]
    org_id: uuid.UUID | None
    project_id: uuid.UUID | None
    created_by: uuid.UUID | None
    priority: int = 0
    last_try: bool = False  # what fails now is not tried again
    exhausted: bool = False

    async def progress(self, fraction: float, message: str | None = None) -> None:
        """Report progress, extend the lease, and stop here if the job was cancelled."""
        async with session() as db:
            state = await db.scalar(
                update(Job)
                .where(Job.id == self.id)
                .values(
                    progress=min(max(fraction, 0), 1),
                    message=message,
                    locked_until=func.now() + LEASE,
                )
                .returning(Job.state)
            )
            await db.commit()
        if state != JobState.RUNNING:
            raise Cancelled


Handler = Callable[[Running], Awaitable[dict[str, Any] | None]]
_handlers: dict[str, Handler] = {}
_long: set[str] = set()
_periodic: list[tuple[str, timedelta, Callable[[], Awaitable[None]]]] = []


def handler(kind: str, *, is_long: bool = False) -> Callable[[Handler], Handler]:
    """Register the function that runs jobs of a kind.

    Long ones compute for minutes or hours. They never take the last place of a worker, so that
    imports, exports and mails start while models look at large datasets.
    """

    def register(fn: Handler) -> Handler:
        if kind in _handlers:
            raise ValueError(f"two handlers for {kind!r}")
        _handlers[kind] = fn
        if is_long:
            _long.add(kind)
        return fn

    return register


def periodic(every: timedelta) -> Callable[[Callable[[], Awaitable[None]]], Any]:
    """Register upkeep that each worker repeats. It must be safe to run twice at once."""

    def register(fn: Callable[[], Awaitable[None]]) -> Callable[[], Awaitable[None]]:
        _periodic.append((fn.__qualname__, every, fn))
        return fn

    return register


def enqueue(
    db: AsyncSession,
    kind: str,
    payload: dict[str, Any] | None = None,
    *,
    org_id: uuid.UUID | None = None,
    project_id: uuid.UUID | None = None,
    created_by: uuid.UUID | None = None,
    priority: int = 0,
    max_attempts: int = 3,
) -> Job:
    """Add a job to the caller's transaction. It starts once that transaction commits."""
    job = Job(
        kind=kind,
        payload=payload or {},
        org_id=org_id,
        project_id=project_id,
        created_by=created_by,
        priority=priority,
        max_attempts=max_attempts,
    )
    db.add(job)
    return job


async def _claim(only_short: bool, also_later: bool) -> Running | None:
    """Take the next due job, including one whose worker stopped renewing its lease."""
    now = func.now()
    next_job = (
        select(Job.id)
        .where(
            or_(
                (Job.state == JobState.QUEUED) & (Job.run_at <= now),
                (Job.state == JobState.RUNNING) & (Job.locked_until < now),
            ),
            Job.kind.not_in(sorted(_long) if only_short else []),
            true() if also_later else Job.priority > LATER,
        )
        .order_by(Job.priority.desc(), Job.run_at)
        .limit(1)
        .with_for_update(skip_locked=True)
        .scalar_subquery()
    )
    async with session() as db:
        job = await db.scalar(
            update(Job)
            .where(Job.id == next_job)
            .values(
                state=JobState.RUNNING,
                attempts=Job.attempts + 1,
                message=None,
                locked_until=now + LEASE,
            )
            .returning(Job)
        )
        await db.commit()
        if job is None:
            return None
        return Running(
            job.id,
            job.kind,
            job.payload,
            job.org_id,
            job.project_id,
            job.created_by,
            job.priority,
            last_try=job.attempts >= job.max_attempts,
            exhausted=job.attempts > job.max_attempts,
        )


async def _finish(running: Running, **values: Any) -> None:
    async with session() as db:
        await db.execute(
            update(Job)
            .where(Job.id == running.id, Job.state == JobState.RUNNING)
            .values(locked_until=None, **values)
        )
        await db.commit()


async def _fail(running: Running, exc: BaseException) -> None:
    """Retry with growing, jittered delays, then give up."""
    # What a handler raises on purpose is written for people; anything else is for developers.
    is_for_people = isinstance(exc, Permanent | Temporary)
    error = (str(exc) if is_for_people else f"{type(exc).__name__}: {exc}")[:2000]
    async with session() as db:
        job = await db.get(Job, running.id)
        if job is None or job.state != JobState.RUNNING:
            return
        job.error, job.locked_until = error, None
        if isinstance(exc, Permanent) or job.attempts >= job.max_attempts:
            job.state, job.finished_at = JobState.FAILED, datetime.now(UTC)
        else:
            delay = 5 * 4 ** (job.attempts - 1) * random.uniform(0.8, 1.2)  # noqa: S311
            job.state, job.run_at = JobState.QUEUED, datetime.now(UTC) + timedelta(seconds=delay)
        await db.commit()


async def _release(running: Running) -> None:
    """Hand a job back because this process is stopping. The attempt does not count."""
    async with session() as db:
        await db.execute(
            update(Job)
            .where(Job.id == running.id, Job.state == JobState.RUNNING)
            .values(state=JobState.QUEUED, attempts=Job.attempts - 1, locked_until=None)
        )
        await db.commit()


async def _renew(running: Running) -> None:
    """Keep the lease of a handler that works for a long time without reporting progress."""
    while True:
        await asyncio.sleep(LEASE.total_seconds() / 3)
        try:
            async with session() as db:
                await db.execute(
                    update(Job)
                    .where(Job.id == running.id, Job.state == JobState.RUNNING)
                    .values(locked_until=func.now() + LEASE)
                )
                await db.commit()
        except (OSError, SQLAlchemyError) as exc:  # there are two more tries before the lease ends
            log.warning("could not renew the lease of a job: %s", exc)


async def run_one(only_short: bool = False, also_later: bool = True) -> bool:
    """Run the next due job, if there is one. Return whether there was."""
    running = await _claim(only_short, also_later)
    if running is None:
        return False
    is_awaited.set(running.priority > 0)
    renewal = asyncio.create_task(_renew(running))
    try:
        fn = _handlers.get(running.kind)
        if fn is None:
            raise Permanent(f"this version has no handler for {running.kind!r}")
        if running.exhausted:
            # Only reachable when a lease ran out: the job keeps taking its worker down with it.
            raise Permanent("the worker stopped every time it ran this job")
        result = await fn(running)
        await _finish(
            running,
            state=JobState.SUCCEEDED,
            result=result,
            progress=1,
            error=None,
            finished_at=func.now(),
        )
    except Cancelled:
        log.info("job cancelled", extra={"job": str(running.id), "kind": running.kind})
    except asyncio.CancelledError:
        await _release(running)
        raise
    except Exception as exc:
        log.exception("job failed", extra={"job": str(running.id), "kind": running.kind})
        await _fail(running, exc)
    finally:
        renewal.cancel()
    return True


async def _failed(what: str, exc: Exception, outage: asyncio.Lock) -> None:
    """Log an error. If the database is away, say only that, and wait until it is back.

    It can be away for a whole night, and a traceback for each try would fill the disk. All loops
    of a worker wait here together, behind the one that tries.
    """
    is_known = outage.locked()
    async with outage:
        seconds = 1
        while reason := await why_away():
            is_known = True
            log.error("the database does not answer (%s). Next try in %d s", reason, seconds)
            await asyncio.sleep(seconds)
            seconds = min(2 * seconds, MOST_SECONDS)
    if not is_known:
        log.error(what, exc_info=exc)


async def _repeat(
    name: str, every: timedelta, fn: Callable[[], Awaitable[None]], outage: asyncio.Lock
) -> None:
    while True:
        try:
            await fn()
        except Exception as exc:
            await _failed(f"upkeep failed: {name}", exc, outage)
        await asyncio.sleep(every.total_seconds() * random.uniform(0.9, 1.1))  # noqa: S311


async def _work(outage: asyncio.Lock, only_short: bool, also_later: bool) -> None:
    while True:
        try:
            busy = await run_one(only_short, also_later)
        except Exception as exc:
            await _failed("worker could not take a job", exc, outage)
            busy = False
        if not busy:
            await asyncio.sleep(IDLE_SECONDS * random.uniform(0.8, 1.2))  # noqa: S311


async def has_no_worker(db: AsyncSession) -> bool:
    """Return whether no worker is there: a job is due for a minute, and none is running.

    A worker with room takes a job within seconds, and one without is running some.
    """
    now = func.now()
    waits = exists().where(Job.state == JobState.QUEUED, Job.run_at < now - timedelta(minutes=1))
    runs = exists().where(Job.state == JobState.RUNNING, Job.locked_until > now)
    return bool(await db.scalar(select(waits & ~runs)))


async def health(db: AsyncSession) -> dict[str, Any]:
    """Return how the jobs are doing: "stuck" when one has waited so long that no worker is left."""
    now = func.now()
    # Maps that nobody asked for wait for each other, and nothing is wrong then.
    since = func.min(Job.run_at).filter(Job.priority > LATER)
    waited = func.extract("epoch", now - since)
    due = select(func.count(), waited).where(Job.state == JobState.QUEUED, Job.run_at <= now)
    waiting, seconds = (await db.execute(due)).one()
    yesterday = datetime.now(UTC) - timedelta(days=1)
    failed = select(func.count()).where(
        Job.id >= id_at(yesterday), Job.state == JobState.FAILED, Job.finished_at >= yesterday
    )
    return {
        "status": "stuck" if (seconds or 0) > STUCK.total_seconds() else "ok",
        "waiting": waiting,
        "longest_wait_seconds": round(seconds or 0),
        "failed_in_a_day": await db.scalar(failed),
    }


async def run_worker(concurrency: int) -> None:
    """Run jobs and upkeep until cancelled. Unfinished jobs return to the queue."""
    outage = asyncio.Lock()
    async with asyncio.TaskGroup() as group:
        for place in range(concurrency):
            only_short, also_later = place == 0 and concurrency > 1, place == concurrency - 1
            group.create_task(_work(outage, only_short, also_later))
        for name, every, fn in _periodic:
            group.create_task(_repeat(name, every, fn, outage))
