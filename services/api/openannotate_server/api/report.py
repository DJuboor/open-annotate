"""What everybody did in an organization in a period: for invoices, payroll and planning."""

import uuid
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from pydantic import Field
from sqlalchemy import ColumnElement, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import stats
from openannotate_server.access import Grant, P, allow
from openannotate_server.api.quality import DayStats, Since, Until
from openannotate_server.db import get_db
from openannotate_server.events import record
from openannotate_server.models import DailyStat, Membership, Organization, Project, User
from openannotate_server.progress import progress_of
from openannotate_server.quality import agreement_in
from openannotate_server.schemas import Out, UserRef
from openannotate_server.stats import Period

router = APIRouter(tags=["quality"])
Db = Annotated[AsyncSession, Depends(get_db)]
_CSV = "text/csv; charset=utf-8"
OnlyProject = Annotated[uuid.UUID | None, Query(description="Only work on this project")]
OnlyUser = Annotated[uuid.UUID | None, Query(description="Only work of this person")]
OnlyTeam = Annotated[
    str | None,
    Query(
        description="Only work that somebody did while they were in this team. What they did in "
        "none counts for the team they are in now. Empty: what counts for no team"
    ),
]


class Work(Out):
    """What was done in a period. The lists have a number for every day of it."""

    submitted: int = Field(description="Tasks labeled")
    reviewed: int
    skipped: int
    annotations: int
    completed: int = Field(description="Tasks whose labels became final")
    active_ms: int
    submitted_by_day: list[int]
    reviewed_by_day: list[int]
    active_ms_by_day: list[int]


class ProjectWork(Work):
    """What was done on a project."""

    id: uuid.UUID
    name: str
    is_deleted: bool = Field(description="In the trash; the hours on it still happened")
    people: int
    done: int = Field(description="Tasks that are finished now, whenever that was")
    total: int = Field(description="All of its tasks")
    agreement: float | None = Field(
        description="How much people agree in the whole project, from 0 to 1; null while nobody "
        "labeled the same item as somebody else"
    )


class PeopleWork(Work):
    """What a person or a team did, and how fast and well."""

    projects: int
    task_ms: float | None = Field(description="Active time for each task they labeled")
    usual_task_ms: float | None = Field(
        description="What everybody needed for each of as many tasks in the same projects"
    )
    accepted_first_time: float | None = Field(
        description="Share of reviewed work that was not sent back, and got no other labels"
    )
    decided_count: int = Field(description="Work that a reviewer decided about")


class PersonWork(PeopleWork):
    """What a person did."""

    user: UserRef
    team: str | None = Field(description="The one they are in now")


class TeamWork(PeopleWork):
    """What people did while they were in a team."""

    team: str | None = Field(description="Null for what counts for no team")
    people: int


class WorkReport(Out):
    """All work of an organization in a period."""

    days: list[DayStats]
    projects: list[ProjectWork]
    people: list[PersonWork]
    teams: list[TeamWork] = Field(description="Empty when nobody was in a team")


def _scope(
    org_id: uuid.UUID, project_id: uuid.UUID | None, user_id: uuid.UUID | None, team: str | None
) -> ColumnElement[bool]:
    found = DailyStat.project_id.in_(select(Project.id).where(Project.org_id == org_id))
    if project_id:
        found &= DailyStat.project_id == project_id
    if user_id:
        found &= DailyStat.user_id == user_id
    if team is not None:
        now = select(Membership.user_id).where(Membership.org_id == org_id)
        in_none = DailyStat.team.is_(None)
        found &= (
            (DailyStat.team == team)
            | (in_none & DailyStat.user_id.in_(now.where(Membership.team == team)))
            if team
            else in_none & DailyStat.user_id.not_in(now.where(Membership.team.is_not(None)))
        )
    return found


async def _teams(
    db: AsyncSession,
    org_id: uuid.UUID,
    scope: ColumnElement[bool],
    everybody: ColumnElement[bool],
    period: Period,
) -> list[TeamWork]:
    """Return what each team did, with a row for what counts for none, so that the rows add up."""
    in_team = (Membership.user_id == User.id) & (Membership.org_id == org_id)
    member = select(User.id, Membership.team).outerjoin(Membership, in_team).subquery()
    team = func.coalesce(DailyStat.team, member.c.team)
    theirs = member.c.id == DailyStat.user_id
    found = await stats.totals(db, scope & theirs, period, team)
    if not any(r.key for r in found):
        return []
    team_days = await stats.by_day(db, scope & theirs, period, team)
    times = await stats.task_times(db, everybody & theirs, period, team)
    return [
        TeamWork(
            team=r.key,
            **{k: v for k, v in r._mapping.items() if k in TeamWork.model_fields},
            **team_days[r.key],
            **stats.accepted(r),
            task_ms=own,
            usual_task_ms=usual,
        )
        for r in found
        for own, usual in [times.get(r.key, (None, None))]
    ]


@router.get("/orgs/{org_id}/report")
async def get_report(
    grant: Annotated[Grant[Organization], allow(Organization, P.ANALYTICS_READ)],
    db: Db,
    since: Since = None,
    until: Until = None,
    project_id: OnlyProject = None,
    user_id: OnlyUser = None,
    team: OnlyTeam = None,
) -> WorkReport:
    """Return the work of a period by day, project, person and team."""
    period = Period.of(since, until, grant.user)
    scope = _scope(grant.org_id, project_id, user_id, team)
    by_project = await stats.totals(db, scope, period, DailyStat.project_id)
    by_person = await stats.totals(db, scope, period, DailyStat.user_id)
    project_days = await stats.by_day(db, scope, period, DailyStat.project_id)
    person_days = await stats.by_day(db, scope, period, DailyStat.user_id)
    ids = [r.key for r in by_project]
    projects = {p.id: p for p in await db.scalars(select(Project).where(Project.id.in_(ids)))}
    agreement = await agreement_in(db, ids)
    users = {
        u.id: UserRef.model_validate(u)
        for u in await db.scalars(select(User).where(User.id.in_([r.key for r in by_person])))
    }
    in_teams = select(Membership.user_id, Membership.team).where(
        Membership.org_id == grant.org_id, Membership.team.is_not(None)
    )
    team_of = dict((await db.execute(in_teams)).all())
    everybody = _scope(grant.org_id, project_id, None, None)
    times = await stats.task_times(db, everybody, period, DailyStat.user_id)
    days = await stats.days(db, scope, period)
    progress = await progress_of(db, list(projects.values()))
    return WorkReport(
        days=[DayStats(**d) for d in days],
        projects=[
            ProjectWork(
                id=r.key,
                name=projects[r.key].name,
                is_deleted=projects[r.key].deleted_at is not None,
                done=progress[r.key].done,
                total=progress[r.key].total,
                agreement=agreement.get(r.key),
                **{k: v for k, v in r._mapping.items() if k in Work.model_fields | {"people": 0}},
                **project_days[r.key],
            )
            for r in by_project
        ],
        people=[
            PersonWork(
                user=users[r.key],
                team=team_of.get(r.key),
                **{k: v for k, v in r._mapping.items() if k in Work.model_fields | {"projects": 0}},
                **person_days[r.key],
                **stats.accepted(r),
                task_ms=own,
                usual_task_ms=usual,
            )
            for r in by_person
            for own, usual in [times.get(r.key, (None, None))]
        ],
        teams=await _teams(db, grant.org_id, scope, everybody, period),
    )


@router.get("/orgs/{org_id}/report.csv", response_class=StreamingResponse)
async def download_report(
    grant: Annotated[Grant[Organization], allow(Organization, P.ANALYTICS_READ)],
    db: Db,
    since: Since = None,
    until: Until = None,
    project_id: OnlyProject = None,
    user_id: OnlyUser = None,
    team: OnlyTeam = None,
    rows: Annotated[
        Literal["days", "people"],
        Query(
            description="days: one row for every person, day and project, with how far the project "
            "is now. people: one for every person, with the totals of the period"
        ),
    ] = "days",
) -> StreamingResponse:
    """Download the work of a period for a spreadsheet."""
    period = Period.of(since, until, grant.user)
    name = f"{'people' if rows == 'people' else 'work'}-{period.first}-{period.last}.csv"
    scope = _scope(grant.org_id, project_id, user_id, team)
    record(
        db,
        grant.org_id,
        grant.caller,
        "report.downloaded",
        grant.row,
        since=str(period.first),
        until=str(period.last),
        project=project_id
        and await db.scalar(
            select(Project.name).where(Project.id == project_id, Project.org_id == grant.org_id)
        ),
        user_id=user_id and str(user_id),
        team=team,
    )
    await db.commit()
    headers = {"Content-Disposition": f'attachment; filename="{name}"'}
    if rows == "people":
        totals = stats.totals_csv(scope, period, grant.org_id)
        return StreamingResponse(totals, media_type=_CSV, headers=headers)
    worked_on = select(DailyStat.project_id).where(scope, period.rows)
    projects = (await db.scalars(select(Project).where(Project.id.in_(worked_on)))).all()
    agreement = await agreement_in(db, [p.id for p in projects])
    progress = await progress_of(db, projects)
    states = {
        i: (p.done / p.total if p.total else None, agreement.get(i)) for i, p in progress.items()
    }
    return StreamingResponse(
        stats.people_csv(scope, period, states),
        media_type=_CSV,
        headers=headers,
    )
