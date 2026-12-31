"""Teams: the offices, shifts or suppliers that the people of an organization belong to.

A member is in one team or in none, and a team exists while somebody is in it. Each row of
daily_stats has the team that the person was in on that day, so what was reported or paid stays
where it is when they move or leave. A row without a team is from a time when they were in none. It
counts for the team they are in now.
"""

import uuid
from collections.abc import Collection

from sqlalchemy import ColumnElement, exists, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server.models import DailyStat, Membership, Project, User


def _done_in(org_id: uuid.UUID) -> ColumnElement[bool]:
    return DailyStat.project_id.in_(select(Project.id).where(Project.org_id == org_id))


async def put(
    db: AsyncSession, org_id: uuid.UUID, user_ids: Collection[uuid.UUID], team: str | None
) -> list[str]:
    """Put members into a team or, without one, take them out of theirs. The caller commits.

    A name that is new, for everybody who is in a team, is another name of that team. What was done
    in it gets the name too.

    Returns:
        The addresses of those who are in another team now.
    """
    in_one = (Membership.org_id == org_id, Membership.team.is_not(None))
    move = (Membership.user_id.in_(user_ids), Membership.team.is_distinct_from(team))
    former = set(await db.scalars(select(Membership.team).where(*in_one, *move)))
    is_known = await db.scalar(
        select(
            exists().where(*in_one, Membership.team == team)
            | exists().where(_done_in(org_id), DailyStat.team == team)
        )
    )
    # Whoever worked in the team they leave keeps there what they did before they were in one.
    worked = aliased(DailyStat)
    await db.execute(
        update(DailyStat)
        .where(
            _done_in(org_id),
            DailyStat.team.is_(None),
            DailyStat.user_id == Membership.user_id,
            *in_one,
            *move,
            exists().where(worked.user_id == Membership.user_id, worked.team == Membership.team),
        )
        .values(team=Membership.team)
        .execution_options(synchronize_session=False)
    )
    changed = await db.scalars(
        update(Membership)
        .where(Membership.org_id == org_id, *move, User.id == Membership.user_id)
        .values(team=team)
        .returning(User.email)
    )
    emails = sorted(changed)
    if team and not is_known:
        empty = DailyStat.team.in_(former) & DailyStat.team.not_in(
            select(Membership.team).where(*in_one)
        )
        await db.execute(
            update(DailyStat)
            .where(_done_in(org_id), empty)
            .values(team=team)
            .execution_options(synchronize_session=False)
        )
    return emails


async def leave(db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID) -> None:
    """Let what a member did stay with their team, before they leave the organization."""
    theirs = select(Membership.team).where(
        Membership.org_id == org_id, Membership.user_id == user_id
    )
    await db.execute(
        update(DailyStat)
        .where(_done_in(org_id), DailyStat.user_id == user_id, DailyStat.team.is_(None))
        .values(team=theirs.scalar_subquery())
        .execution_options(synchronize_session=False)
    )
