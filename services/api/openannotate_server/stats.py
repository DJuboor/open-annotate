"""What happened on which day, read from daily_stats, which is written together with the work."""

import csv
import io
import uuid
from collections import defaultdict
from collections.abc import AsyncIterator, Mapping, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta, timezone
from typing import Any, NamedTuple

from sqlalchemy import (
    ARRAY,
    ColumnElement,
    Date,
    Row,
    Select,
    Uuid,
    cast,
    func,
    literal,
    or_,
    select,
    text,
    true,
)
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.models import (
    DailyStat,
    Membership,
    Project,
    Stage,
    Task,
    TaskState,
    User,
    id_at,
)

_LONGEST = timedelta(days=731)
_PACE_DAYS = 7
_HOUR = 3_600_000


@dataclass(frozen=True)
class Period:
    """The days from first to last, both included.

    Attributes:
        until_now: Whether the last day is not over for the reader. What somebody did then where the
            next day has begun already counts for it. Otherwise a lead in New York would not see in
            the evening what people in Manila do.
    """

    first: date
    last: date
    until_now: bool

    @classmethod
    def of(cls, since: date | None, until: date | None, user: User) -> "Period":
        """Return the period that a person asked for, the last 30 days when they did not say.

        Raises:
            Problem: 422 when it ends before it starts or is longer than two years.
        """
        today = now_at(user.utc_offset).date()
        last = until or today
        first = since or last - timedelta(days=30)
        if first > last:
            raise Problem(422, "invalid", "The first day is after the last day")
        if last - first > _LONGEST:
            raise Problem(422, "invalid", "Choose a period of at most two years")
        return cls(first, last, until_now=last >= today)

    @property
    def rows(self) -> ColumnElement[bool]:
        """Which rows of daily_stats are in this period."""
        begun = DailyStat.day >= self.first
        return begun if self.until_now else begun & (DailyStat.day <= self.last)

    def ids(self, utc_offset: int) -> tuple[uuid.UUID, uuid.UUID]:
        """Return the lowest id made in this period, and the lowest one after it.

        Args:
            utc_offset: Where it is these days, see User.utc_offset. Ids begin with the time.
        """
        zone = timezone(timedelta(minutes=utc_offset))
        first, after = (
            id_at(datetime(day.year, day.month, day.day, tzinfo=zone))
            for day in (self.first, self.last + timedelta(days=3 if self.until_now else 1))
        )
        return first, after

    def __iter__(self) -> Any:
        """Go through the days."""
        return (self.first + timedelta(days=i) for i in range((self.last - self.first).days + 1))


def now_at(utc_offset: int) -> datetime:
    """Return what the clock of somebody shows, see User.utc_offset."""
    return datetime.now(timezone(timedelta(minutes=utc_offset)))


def today() -> date:
    """Return the current day in UTC, which is that of whoever has never opened the app."""
    return datetime.now(UTC).date()


def _total(column: Any, *stages: Stage) -> ColumnElement[int]:
    """Return the sum of a column, for some stages of the work or all."""
    total = func.sum(column)
    chosen = total.filter(DailyStat.stage.in_(stages)) if stages else total
    return func.coalesce(chosen, 0)


_TOTALS = (
    _total(DailyStat.submitted, Stage.ANNOTATE).label("submitted"),
    _total(DailyStat.submitted, Stage.REVIEW).label("reviewed"),
    _total(DailyStat.accepted).label("accepted"),
    _total(DailyStat.corrected).label("corrected"),
    _total(DailyStat.returned).label("returned"),
    _total(DailyStat.skipped).label("skipped"),
    _total(DailyStat.completed).label("completed"),
    _total(DailyStat.annotations).label("annotations"),
    _total(DailyStat.active_ms).label("active_ms"),
    _total(DailyStat.gold_sum).label("gold_sum"),
    _total(DailyStat.gold_count).label("gold_count"),
)
# What a reviewer decides counts for whoever made the labels, on that day, and is no work of theirs.
_WORKED = or_(
    DailyStat.active_ms > 0,
    DailyStat.submitted > 0,
    DailyStat.skipped > 0,
    DailyStat.completed > 0,
)
_BY_DAY = ("submitted", "reviewed", "active_ms")
_DECIDED = ("accepted", "corrected", "returned")
_COUNTS = ("submitted", *_DECIDED, "skipped", "completed", "active_ms")


async def days(db: AsyncSession, scope: ColumnElement[bool], period: Period) -> list[dict]:
    """Return the totals of every day of a period, also of days on which nothing happened."""
    query = select(DailyStat.day, *_TOTALS).where(scope, period.rows).group_by(DailyStat.day)
    found = {day: dict.fromkeys(_COUNTS, 0) for day in period}
    for row in await db.execute(query):
        counts = found[min(row.day, period.last)]
        for name in _COUNTS:
            counts[name] += getattr(row, name)
    return [{"day": day} | counts for day, counts in found.items()]


async def finished_by_day(
    db: AsyncSession, project_id: uuid.UUID, since: date, utc_offset: int
) -> dict[date, int]:
    """Return how many of the tasks that are done now were finished on each day.

    This counts the tasks, because daily_stats is only about what people did here. An import and a
    model finish tasks too, and a task that is open again was counted but is not done.

    Args:
        db: The session of the request.
        project_id: The project.
        since: The first day.
        utc_offset: Where it is these days, see User.utc_offset.
    """
    zone = timezone(timedelta(minutes=utc_offset))
    # Not a timedelta: Python makes a day and 19 hours of -5 hours, and Postgres takes no days here.
    ahead = func.make_interval(0, 0, 0, 0, 0, utc_offset)
    day = cast(func.timezone(ahead, Task.completed_at), Date)
    query = select(day, func.count()).where(
        Task.project_id == project_id,
        Task.state == TaskState.DONE,
        Task.gold.is_(None),
        Task.completed_at >= datetime(since.year, since.month, since.day, tzinfo=zone),
    )
    return dict((await db.execute(query.group_by(day))).all())


def done_by_day(done: int, finished: Mapping[date, int], period: Period) -> list[int]:
    """Return how many tasks were done at the end of each day, counted back from now."""
    done -= sum(n for day, n in finished.items() if day > period.last)
    found = []
    for day in reversed(list(period)):
        found.append(max(done, 0))
        done -= finished.get(day, 0)
    return found[::-1]


async def by_day(
    db: AsyncSession, scope: ColumnElement[bool], period: Period, group: Any
) -> dict[uuid.UUID, dict[str, list[int]]]:
    """Return what each person, project or team did on every day of a period.

    Args:
        db: The session of the request.
        scope: Which rows of daily_stats count.
        period: The days.
        group: DailyStat.user_id, DailyStat.project_id, or a column of what scope joins to them.
    """
    place = {day: i for i, day in enumerate(period)}
    found: dict[uuid.UUID, dict[str, list[int]]] = defaultdict(
        lambda: {f"{name}_by_day": [0] * len(place) for name in _BY_DAY}
    )
    query = (
        select(group.label("key"), DailyStat.day, *_TOTALS)
        .where(scope, period.rows)
        .group_by(group, DailyStat.day)
    )
    for row in await db.execute(query):
        for name in _BY_DAY:
            day = place[min(row.day, period.last)]
            found[row.key][f"{name}_by_day"][day] += getattr(row, name)
    return found


async def totals(
    db: AsyncSession, scope: ColumnElement[bool], period: Period, group: Any
) -> list[Row[Any]]:
    """Return the totals of each person or team who worked or project worked on, most hours first.

    Each row has the key, how many people worked there, and in how many projects.
    """
    query = (
        select(
            group.label("key"),
            func.count(DailyStat.user_id.distinct()).filter(_WORKED).label("people"),
            func.count(DailyStat.project_id.distinct()).filter(_WORKED).label("projects"),
            *_TOTALS,
        )
        .where(scope, period.rows)
        .group_by(group)
        .having(func.bool_or(_WORKED))
        .order_by(_total(DailyStat.active_ms).desc(), group)
    )
    return list((await db.execute(query)).all())


async def task_times(
    db: AsyncSession, scope: ColumnElement[bool], period: Period, group: Any
) -> dict[Any, tuple[float, float]]:
    """Return how long a task takes each person or team, and how long such tasks take everybody.

    Such tasks are as many from the same projects: somebody with long videos is not slow. Only
    labeling counts, not reviews.
    """
    tasks = _total(DailyStat.submitted, Stage.ANNOTATE)
    spent = _total(DailyStat.active_ms, Stage.ANNOTATE)
    did = (
        select(
            group.label("key"),
            tasks.label("tasks"),
            spent.label("spent"),
            (func.sum(spent).over(partition_by=DailyStat.project_id)).label("all_spent"),
            (func.sum(tasks).over(partition_by=DailyStat.project_id)).label("all_tasks"),
        )
        .where(scope, period.rows)
        .group_by(group, DailyStat.project_id)
        .subquery()
    )
    # Tasks that somebody took back can leave fewer than none.
    usual = did.c.tasks * did.c.all_spent / func.nullif(func.greatest(did.c.all_tasks, 0), 0)
    total = func.sum(did.c.tasks)
    query = (
        select(did.c.key, func.sum(did.c.spent) / total, func.sum(usual) / total)
        .group_by(did.c.key)
        .having(total > 0)
    )
    return {key: (float(own), float(others or 0)) for key, own, others in await db.execute(query)}


async def people(
    db: AsyncSession, project_id: uuid.UUID, period: Period
) -> list[tuple[User, dict[str, Any]]]:
    """Return what each person did in a period, those who submitted most first."""
    query = (
        select(User, *_TOTALS)
        .join(DailyStat, DailyStat.user_id == User.id)
        .where(DailyStat.project_id == project_id, period.rows)
        .group_by(User.id)
    )
    rows = (await db.execute(query)).all()
    # Somebody who only accepted many tasks at once did not work on any of them.
    worked = (*_DECIDED, "submitted", "reviewed", "skipped")
    rows = [r for r in rows if any(getattr(r, name) for name in worked)]
    medians = await _median_times(db, project_id, [r.User for r in rows if r.submitted], period)
    found = [(r.User, _person(r) | {"median_task_ms": medians.get(r.User.id)}) for r in rows]
    return sorted(found, key=lambda x: (-x[1]["submitted"], -x[1]["reviewed"], x[0].name))


def accepted(row: Row[Any]) -> dict[str, Any]:
    """Return which share of somebody's work a reviewer took as it was, and of how much."""
    decided = sum(getattr(row, name) for name in _DECIDED)
    return {
        "accepted_first_time": row.accepted / decided if decided else None,
        "decided_count": decided,
    }


def _person(row: Row[Any]) -> dict[str, Any]:
    return {
        "submitted": row.submitted,
        "reviewed": row.reviewed,
        "skipped": row.skipped,
        "annotations": row.annotations,
        "active_ms": row.active_ms,
        "tasks_per_hour": (row.submitted + row.reviewed) * _HOUR / row.active_ms
        if row.active_ms
        else None,
        **accepted(row),
        "gold_score": row.gold_sum / row.gold_count if row.gold_count else None,
        "gold_count": row.gold_count,
    }


async def _median_times(
    db: AsyncSession, project_id: uuid.UUID, users: Sequence[User], period: Period
) -> dict[uuid.UUID, int]:
    """Return the median time of each person's last 200 submitted tasks in a period."""
    ids = [period.ids(user.utc_offset) for user in users]
    rows = await db.execute(
        text("""
            SELECT person.id, (
                SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY latest.active_ms) FROM (
                    SELECT active_ms FROM submissions
                    WHERE project_id = :project_id AND user_id = person.id
                        AND submissions.id >= person.first AND submissions.id < person.after
                        AND action = 'submit' AND active_ms > 0
                    ORDER BY id DESC LIMIT 200
                ) latest
            ) AS median
            FROM unnest(
                CAST(:user_ids AS uuid[]), CAST(:first AS uuid[]), CAST(:after AS uuid[])
            ) AS person (id, first, after)
        """),
        {
            "project_id": project_id,
            "user_ids": [user.id for user in users],
            "first": [first for first, _ in ids],
            "after": [after for _, after in ids],
        },
    )
    return {row.id: round(row.median) for row in rows if row.median is not None}


class Forecast(NamedTuple):
    """When everything is done if work goes on like on the last active days."""

    per_day: float
    done_on: date | None


async def forecasts(
    db: AsyncSession, remaining: Mapping[uuid.UUID, int]
) -> dict[uuid.UUID, Forecast]:
    """Return when projects will be done, from how many tasks each has left.

    The pace is that of the last seven active days of each. Today only counts when there is no other
    day, because it is not over. Without a pace, or when it would take more than ten years, there
    is no date.
    """
    ids = literal(list(remaining), ARRAY(Uuid))
    projects = func.unnest(ids).table_valued("id").render_derived("p")
    last = (
        select(DailyStat.day, _total(DailyStat.completed).label("completed"))
        .where(DailyStat.project_id == projects.c.id)
        .group_by(DailyStat.day)
        .order_by(DailyStat.day.desc())
        .limit(_PACE_DAYS + 1)
        .lateral()
    )
    query = select(projects.c.id, last.c.day, last.c.completed).join(last, true())
    worked: dict[uuid.UUID, list[tuple[date, int]]] = {i: [] for i in remaining}
    for project_id, day, completed in await db.execute(query.order_by(last.c.day.desc())):
        worked[project_id].append((day, completed))
    found = {}
    for project_id, active in worked.items():
        if len(active) > 1 and active[0][0] >= today():  # in Manila it can be tomorrow already
            active = active[1:]
        active = active[:_PACE_DAYS]
        # Work that somebody took back is subtracted, on some days more than was finished.
        per_day = max(sum(n for _, n in active) / len(active), 0.0) if active else 0.0
        needed = remaining[project_id] / per_day if per_day else None
        done_on = None
        if needed and needed < 3650:
            done_on = today() + timedelta(days=-int(-needed // 1))
        found[project_id] = Forecast(per_day, done_on)
    return found


async def gold_scores(db: AsyncSession, project_id: uuid.UUID) -> list[tuple[User, float, int]]:
    """Return the mean score of each person on tasks with known answers, the best first."""
    count = _total(DailyStat.gold_count)
    score = (_total(DailyStat.gold_sum) / count).label("score")
    query = (
        select(User, score, count)
        .join(DailyStat, DailyStat.user_id == User.id)
        .where(DailyStat.project_id == project_id, DailyStat.gold_count > 0)
        .group_by(User.id)
        .order_by(score.desc(), User.id)
    )
    return [(user, value, n) for user, value, n in await db.execute(query)]


# --- Spreadsheet -------------------------------------------------------------------------

_AMOUNTS = ("submitted", "reviewed", *_DECIDED, "skipped", "annotations")
_DID = (*_AMOUNTS, "active_hours", "gold_score")
_WHO = ("name", "email", "team")
_PROJECT_COLUMNS = ("completed", "project_done", "project_agreement")
# The team that somebody was in on that day, or the one they are in now when they were in none.
team_then = func.coalesce(DailyStat.team, Membership.team)


def _daily_rows(scope: ColumnElement[bool], period: Period) -> Select[Any]:
    return (
        select(
            DailyStat.day,
            User.name,
            User.email,
            team_then.label("team"),
            DailyStat.project_id,
            Project.name.label("project"),
            *_TOTALS,
        )
        .join(User, User.id == DailyStat.user_id)
        .join(Project, Project.id == DailyStat.project_id)
        .outerjoin(
            Membership, (Membership.user_id == User.id) & (Membership.org_id == Project.org_id)
        )
        .where(scope, period.rows)
        .group_by(DailyStat.day, User.id, team_then, DailyStat.project_id, Project.id)
        .order_by(DailyStat.day, User.name, User.id, Project.name, Project.id)
    )


def safe_cell(value: str) -> str:
    """Keep spreadsheets from running a name as a formula."""
    return f"'{value}" if value.startswith(("=", "+", "-", "@", "\t", "\r")) else value


def _share(value: float | None) -> str:
    return "" if value is None else f"{value:.4f}"


def _who(row: Row[Any]) -> list[str]:
    return [safe_cell(row.name), safe_cell(row.email), safe_cell(row.team or "")]


def _did(row: Row[Any]) -> list[Any]:
    gold = _share(row.gold_sum / row.gold_count if row.gold_count else None)
    return [*(getattr(row, name) for name in _AMOUNTS), f"{row.active_ms / _HOUR:.4f}", gold]


async def totals_csv(
    scope: ColumnElement[bool], period: Period, org_id: uuid.UUID
) -> AsyncIterator[str]:
    """Return one line per person who worked, and per team they were in, with their totals."""
    query = (
        select(User.name, User.email, team_then.label("team"), *_TOTALS)
        .join(User, User.id == DailyStat.user_id)
        .outerjoin(Membership, (Membership.user_id == User.id) & (Membership.org_id == org_id))
        .where(scope, period.rows)
        .group_by(User.id, team_then)
        .having(func.bool_or(_WORKED))
        .order_by(User.name, User.id, team_then)
    )
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(["first_day", "last_day", *_WHO, *_DID, "completed"])
    async with session() as db:
        for r in await db.execute(query):
            writer.writerow([period.first, period.last, *_who(r), *_did(r), r.completed])
    yield buffer.getvalue()


async def people_csv(
    scope: ColumnElement[bool],
    period: Period,
    projects: Mapping[uuid.UUID, tuple[float | None, float | None]] | None = None,
) -> AsyncIterator[str]:
    """Return one line per person, day and project, read a few at a time.

    Args:
        scope: Which rows of daily_stats count.
        period: The days.
        projects: For a file about several projects, the share of each that is done now and how
            much people agree in it.
    """
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(
        ["day", *_WHO, *_DID]
        if projects is None
        else ["day", *_WHO, "project", *_DID, *_PROJECT_COLUMNS]
    )
    async with session() as db:
        async for r in await db.stream(_daily_rows(scope, period)):
            if projects is None:
                writer.writerow([r.day, *_who(r), *_did(r)])
            else:
                state = [_share(value) for value in projects[r.project_id]]
                row = [r.day, *_who(r), safe_cell(r.project), *_did(r), r.completed, *state]
                writer.writerow(row)
            if buffer.tell() > 32_768:
                yield buffer.getvalue()
                buffer.seek(0)
                buffer.truncate()
    yield buffer.getvalue()
