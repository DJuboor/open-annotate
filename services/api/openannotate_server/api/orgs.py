"""Organizations: people, roles, invitations, API keys and the audit log."""

import csv
import io
import json
import secrets
import uuid
from collections.abc import AsyncIterator, Callable, Sequence
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query
from fastapi.responses import StreamingResponse
from pydantic import Field
from pydantic_core import to_jsonable_python
from sqlalchemy import (
    ColumnElement,
    Select,
    delete,
    exists,
    func,
    or_,
    select,
    text,
    true,
)
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import aliased

from openannotate_server import accounts, mail, purge, stats, teams
from openannotate_server.access import (
    BUILT_IN_ROLES,
    Grant,
    P,
    all_roles,
    allow,
    only_looks,
)
from openannotate_server.api.auth import Name, Person_, in_order
from openannotate_server.auth import KEY_PREFIX
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db, session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.items import Look, looks
from openannotate_server.leaving import OpenWork, open_work
from openannotate_server.models import (
    ApiKey,
    Assignment,
    AuditEvent,
    Batch,
    DailyStat,
    Dataset,
    Export,
    Invitation,
    Job,
    JobState,
    Membership,
    ModelConnection,
    Ontology,
    Organization,
    Project,
    ProjectMember,
    RateLimit,
    Role,
    SsoConnection,
    Stage,
    StorageConnection,
    User,
    Webhook,
    id_at,
    new_id,
)
from openannotate_server.pages import Page, Paging, page_of
from openannotate_server.schemas import Email, In, Moment, Out, UserRef
from openannotate_server.security import hash_token, new_token
from openannotate_server.sso import domain_of
from openannotate_server.stats import safe_cell
from openannotate_server.work import OPEN

router = APIRouter(tags=["organizations"])
Db = Annotated[AsyncSession, Depends(get_db)]
RoleKey = Annotated[str, Field(min_length=1, max_length=64)]
Team = Annotated[str, Field(min_length=1, max_length=60)]


class OrgIn(In):
    """A new organization, or a new name for one."""

    name: Name


class OrgOut(Out):
    """An organization."""

    id: uuid.UUID
    name: str
    slug: str
    created_at: datetime


class MemberOut(Out):
    """A person or service account in an organization."""

    user: UserRef
    role: str
    team: str | None = Field(description="Such as their office, shift or supplier")
    is_service: bool
    mfa_enabled: bool | None = Field(
        description="Shown to people who manage members, about members who have a password"
    )
    project_count: int
    last_seen_at: datetime | None
    created_at: datetime


class MemberListed(MemberOut):
    """A member in the list of them all, with where they work and how much."""

    project_ids: list[uuid.UUID] = Field(
        description="Projects they were added to, of those the caller can see"
    )
    recent: list[int] | None = Field(
        description="Tasks finished on each of the last 28 days, today last. Shown to people who "
        "manage members or see the work of everybody"
    )


class MemberProject(Out):
    """A project somebody was added to. role is null when they keep their organization role."""

    id: uuid.UUID
    name: str
    role: str | None
    open_tasks: int = Field(description="Tasks they hold or were given and have not finished")


class MemberDay(Out):
    """What somebody finished on one day."""

    day: date
    submitted: int
    reviewed: int


class MemberTask(Out):
    """A task somebody finished."""

    task_id: uuid.UUID
    project_id: uuid.UUID
    stage: Stage
    finished_at: datetime
    look: Look


class MemberDetail(MemberOut):
    """A member with their projects and recent work."""

    projects: list[MemberProject] = Field(description="Those the caller can see as well")
    open_tasks: int = Field(description="In all projects. They return to the queue on removal")
    let_in_by: str | None = Field(
        description="The identity provider that makes them a member again when they sign in there "
        "after they were removed"
    )
    days: list[MemberDay] = Field(description="The last 28 days, without days off")
    latest: list[MemberTask] = Field(
        description="What they finished last in these days, at most eight, in projects whose tasks "
        "the caller can see"
    )


class MemberPatch(In):
    """Changes to a member. What is left out stays."""

    role: RoleKey | None = None
    team: Team | None = Field(None, description="Null takes them out of their team")


class MembersPatch(In):
    """The team that several members are in from now on."""

    user_ids: list[uuid.UUID] = Field(min_length=1, max_length=10_000)
    team: Team | None = Field(description="Null takes them out of their teams")


class PasswordLink(Out):
    """Where a member chooses a new password. It works once, within an hour, and is not kept."""

    link: str


class InvitationIn(In):
    """People to invite, all with the same role."""

    emails: list[Email] = Field(min_length=1, max_length=200)
    role: RoleKey
    project_ids: list[uuid.UUID] = Field([], description="Projects they join when they accept")
    team: Team | None = Field(None, description="The team they are in when they accept")
    replace: bool = Field(
        False,
        description="Make a new link for people who are invited already. The one they have stops "
        "working, and this role, team and these projects take the place of the earlier ones",
    )


class InvitationOut(Out):
    """A pending invitation. link is returned only when it is created."""

    id: uuid.UUID
    email: str
    role: str
    expires_at: datetime
    created_at: datetime
    project_ids: list[uuid.UUID] = Field(description="Projects they join when they accept")
    team: str | None
    link: str | None = None
    emailed: bool = Field(False, description="The link is on its way by email; if not, copy it")
    mail_problem: str | None = Field(
        None, description="Why the email did not arrive, as far as the mail server says"
    )


class RoleIn(In):
    """A custom role."""

    name: Name
    permissions: list[P]


class RoleOut(Out):
    """A role and what it allows. Built-in roles have no id and cannot change."""

    id: uuid.UUID | None
    key: str
    name: str
    permissions: list[P]
    built_in: bool
    member_count: int = Field(description="People who have it")
    key_count: int = Field(description="API keys that have it")


class ApiKeyIn(In):
    """A new API key.

    Without a role it acts as the caller, and ends when they leave. With one it acts as its own
    service account. That keeps working after the person who created it leaves, unless it is
    revoked with them.
    """

    name: Name
    role: RoleKey | None = None
    project_ids: list[uuid.UUID] = Field(
        [], description="Projects it is added to, for a role that does not open all of them"
    )
    expires_at: Moment | None = None


class ApiKeyPatch(In):
    """Changes to what a key with a role of its own may do. What is left out stays."""

    role: RoleKey | None = None
    project_ids: list[uuid.UUID] | None = Field(
        None, description="All projects it is in from now on, not only those to add"
    )


class ApiKeyOut(Out):
    """An API key. key holds the secret and is returned only when it is created."""

    id: uuid.UUID
    name: str
    prefix: str
    acts_as: UserRef
    role: str
    project_ids: list[uuid.UUID] = Field(description="Projects its account was added to")
    created_by: UserRef | None = Field(description="Who made it, also after they left")
    last_used_at: datetime | None
    expires_at: datetime | None
    created_at: datetime
    key: str | None = None


class AuditEventOut(Out):
    """One entry of the audit log."""

    id: uuid.UUID
    created_at: datetime
    actor: str = Field(description="The email address, or the name of the API key, at that time")
    actor_id: uuid.UUID | None
    actor_name: str | None = Field(None, description="Their name now")
    action: str
    target_type: str | None
    target_id: uuid.UUID | None
    target_name: str | None = Field(None, description="Its name now, if it still exists")
    detail: dict[str, Any]
    ip: str | None


INVITATION_LIFETIME = timedelta(days=7)
_AUDIT_CHUNK = 5000


# --- Organizations -----------------------------------------------------------------------


@router.post("/orgs", status_code=201)
async def create_org(body: OrgIn, caller: Person_, db: Db) -> OrgOut:
    """Create an organization owned by the caller. API keys and SSO sessions cannot do this."""
    organization = await accounts.add_organization(db, body.name, caller.user)
    record(db, organization.id, caller, "organization.created", organization)
    await db.commit()
    return OrgOut.model_validate(organization)


@router.patch("/orgs/{org_id}")
async def update_org(
    body: OrgIn, grant: Annotated[Grant[Organization], allow(Organization, P.ORG_MANAGE)], db: Db
) -> OrgOut:
    """Rename an organization."""
    was, grant.row.name = grant.row.name, body.name
    if was != body.name:
        record(
            db,
            grant.org_id,
            grant.caller,
            "organization.renamed",
            grant.row,
            was=was,
            now=body.name,
        )
        await db.commit()
    return OrgOut.model_validate(grant.row)


@router.delete("/orgs/{org_id}", status_code=204)
async def delete_org(
    grant: Annotated[Grant[Organization], allow(Organization, P.ORG_MANAGE)],
    db: Db,
    confirm: Annotated[str, Query(description="The name of the organization")],
) -> None:
    """Delete an organization with everything in it."""
    if confirm != grant.row.name:
        raise Problem(422, "wrong_name", f"Enter {grant.row.name!r} exactly to delete it")
    purge.remove(db, grant.row, grant.caller)
    await db.commit()


# --- Members -----------------------------------------------------------------------------


def _members_of(org_id: uuid.UUID) -> Select[Any]:
    """Return a query for the people of an organization with how they use it."""
    projects = (
        select(func.count())
        .select_from(ProjectMember)
        .join(Project, Project.id == ProjectMember.project_id)
        .where(
            Project.org_id == org_id,
            Project.deleted_at.is_(None),
            ProjectMember.user_id == User.id,
        )
        .scalar_subquery()
    )
    # A service account never opens the app, so its key says when it was last here.
    key_used = (
        select(func.max(ApiKey.last_used_at))
        .where(ApiKey.org_id == org_id, ApiKey.user_id == User.id, User.is_service)
        .scalar_subquery()
    )
    return (
        select(
            User,
            Membership.role,
            Membership.team,
            Membership.created_at,
            projects.label("project_count"),
            func.coalesce(key_used, User.last_seen_at).label("last_seen_at"),
        )
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.org_id == org_id)
    )


def _member(row: Any, grant: Grant) -> MemberOut:
    shows_mfa = grant.can(P.MEMBERS_MANAGE) and row.User.password_hash is not None
    return MemberOut(
        user=UserRef.model_validate(row.User),
        role=row.role,
        team=row.team,
        is_service=row.User.is_service,
        mfa_enabled=row.User.mfa_enabled if shows_mfa else None,
        project_count=row.project_count,
        last_seen_at=row.last_seen_at,
        created_at=row.created_at,
    )


async def _find_member(
    db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID
) -> tuple[User, Membership]:
    """Return a member, once nobody else is changing the members of the organization."""
    await accounts.lock_organization(db, org_id)
    found = (
        await db.execute(
            select(User, Membership)
            .join(Membership, Membership.user_id == User.id)
            .where(Membership.org_id == org_id, User.id == user_id)
            .execution_options(populate_existing=True)
        )
    ).one_or_none()
    if found is None:
        raise Problem(404, "not_found", "Member not found")
    return found.User, found.Membership


async def _require_not_above(db: AsyncSession, grant: Grant, role: str, doing: str) -> None:
    """Refuse to touch members who may do more than the caller."""
    if role == "owner" and grant.role != "owner":
        raise Problem(403, "exceeds_own_role", f"Only owners can {doing} owners")
    held = await accounts.role_permissions(db, grant.org_id, role)
    accounts.require_held(grant, held, f"{doing} somebody")


async def _require_only_here(
    db: AsyncSession, grant: Grant[Organization], user: User, command: str
) -> None:
    """Refuse to touch an account that opens another organization as well."""
    elsewhere = select(Membership.org_id).where(
        Membership.user_id == user.id, Membership.org_id != grant.org_id
    )
    if await db.scalar(elsewhere.limit(1)):
        raise Problem(
            409,
            "in_other_organizations",
            f"{user.name} is in another organization as well, so only whoever runs this server "
            f"can do this: openannotate-server {command} {user.email}",
        )


_DAYS = 28  # what "lately" means for the work of somebody


def _sees_work(grant: Grant) -> bool:
    """Whether the caller may see how much other people did."""
    sees_all = grant.can(P.ANALYTICS_READ) and grant.can(P.PROJECTS_ALL)
    return sees_all or grant.can(P.MEMBERS_MANAGE)


def _visible(grant: Grant) -> list[ColumnElement[bool]]:
    """Return the conditions for the projects of the organization that the caller can open."""
    found = [Project.org_id == grant.org_id, Project.deleted_at.is_(None)]
    if not grant.can(P.PROJECTS_ALL):
        mine = select(ProjectMember.project_id).where(ProjectMember.user_id == grant.user.id)
        found.append(Project.id.in_(mine))
    return found


async def _known_to(db: AsyncSession, grant: Grant[Organization]) -> ColumnElement[bool]:
    """Return the condition for the people of the organization that the caller may know of.

    Whoever runs a project can add anybody to it, so they see everybody. Others see who shares
    their projects and who is in all of them. A customer, who only looks, sees just the latter.
    """
    runs = {P.PROJECTS_ALL, P.MEMBERS_MANAGE, P.PROJECT_CREATE, P.PROJECT_MANAGE}
    roles = await all_roles(db, grant.org_id)
    mine = await db.execute(
        select(ProjectMember.project_id, ProjectMember.role)
        .join(Project, Project.id == ProjectMember.project_id)
        .where(ProjectMember.user_id == grant.user.id, *_visible(grant))
    )
    can = {id_: roles.get(role or grant.role, frozenset()) for id_, role in mine}
    if runs & grant.permissions or any(P.PROJECT_MANAGE in some for some in can.values()):
        return true()
    works_in = [id_ for id_, some in can.items() if not only_looks(some)]
    beside = select(ProjectMember.user_id).where(ProjectMember.project_id.in_(works_in))
    everywhere = [role for role, some in roles.items() if P.PROJECTS_ALL in some]
    return or_(User.id == grant.user.id, User.id.in_(beside), Membership.role.in_(everywhere))


@router.get("/orgs/{org_id}/members")
async def list_members(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> list[MemberListed]:
    """List the people and service accounts of an organization that the caller may know of."""
    query = _members_of(grant.org_id).order_by(User.is_service, func.lower(User.name), User.id)
    rows = (await db.execute(query.where(await _known_to(db, grant)))).all()
    added = await db.execute(
        select(ProjectMember.user_id, func.array_agg(Project.id))
        .join(Project, Project.id == ProjectMember.project_id)
        .where(*_visible(grant))
        .group_by(ProjectMember.user_id)
    )
    project_ids = {user_id: ids for user_id, ids in added}
    recent: dict[uuid.UUID, list[int]] = {}
    if sees_work := _sees_work(grant):
        today = stats.now_at(grant.user.utc_offset).date()
        first = today - timedelta(days=_DAYS - 1)
        days = await db.execute(
            select(DailyStat.user_id, DailyStat.day, func.sum(DailyStat.submitted))
            .join(Project, Project.id == DailyStat.project_id)
            .where(
                DailyStat.day >= first,
                Project.org_id == grant.org_id,
                Project.deleted_at.is_(None),
            )
            .group_by(DailyStat.user_id, DailyStat.day)
        )
        for user_id, day, submitted in days:
            # Where the next day has begun already, see stats.Period.
            recent.setdefault(user_id, [0] * _DAYS)[(min(day, today) - first).days] += submitted
    return [
        MemberListed(
            **_member(row, grant).model_dump(),
            project_ids=project_ids.get(row.User.id, []),
            recent=recent.get(row.User.id, [0] * _DAYS) if sees_work else None,
        )
        for row in rows
    ]


_LATEST = 8


async def _latest(
    db: AsyncSession, user_id: uuid.UUID, project_ids: list[uuid.UUID]
) -> list[MemberTask]:
    """Return the last tasks somebody finished in these projects, the newest first."""
    rows = await db.execute(
        text("""
            SELECT * FROM (
                SELECT DISTINCT ON (done.task_id) done.*, tasks.item_id
                FROM unnest(CAST(:project_ids AS uuid[])) AS project (id)
                CROSS JOIN LATERAL (
                    SELECT task_id, project_id, action, created_at FROM submissions
                    WHERE project_id = project.id AND user_id = :user_id
                        AND action IN ('submit', 'accept')
                    ORDER BY id DESC LIMIT 2 * :most
                ) AS done
                JOIN tasks ON tasks.id = done.task_id
                ORDER BY done.task_id, done.created_at DESC
            ) AS once
            ORDER BY created_at DESC, task_id LIMIT :most
        """),
        {"project_ids": project_ids, "user_id": user_id, "most": _LATEST},
    )
    done = rows.all()
    seen = await looks(db, {row.item_id: [row.item_id] for row in done})
    return [
        MemberTask(
            task_id=row.task_id,
            project_id=row.project_id,
            stage=Stage.REVIEW if row.action == "accept" else Stage.ANNOTATE,
            finished_at=row.created_at,
            look=seen[row.item_id][0],
        )
        for row in done
        if seen[row.item_id]
    ]


@router.get("/orgs/{org_id}/members/{user_id}")
async def get_member(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)],
    db: Db,
) -> MemberDetail:
    """Return a member with their projects and recent work: oneself, or anybody for managers."""
    if user_id != grant.user.id and not _sees_work(grant):
        raise Problem(403, "forbidden", "Your role does not show the work of other people")
    row = (await db.execute(_members_of(grant.org_id).where(User.id == user_id))).one_or_none()
    if row is None:
        raise Problem(404, "not_found", "Member not found")
    live = (Project.org_id == grant.org_id, Project.deleted_at.is_(None))
    held = await db.execute(
        select(Assignment.project_id, func.count(Assignment.task_id.distinct()))
        .join(Project, Project.id == Assignment.project_id)
        .where(Assignment.user_id == user_id, Assignment.state.in_(OPEN), *live)
        .group_by(Assignment.project_id)
    )
    open_tasks = {project_id: n for project_id, n in held}
    projects = (
        select(Project.id, Project.name, ProjectMember.role)
        .join(ProjectMember, ProjectMember.project_id == Project.id)
        .where(ProjectMember.user_id == user_id, *_visible(grant))
        .order_by(func.lower(Project.name))
    )
    today = stats.now_at(grant.user.utc_offset).date()
    since = today - timedelta(days=_DAYS)
    worked_in = await db.scalars(
        select(Project.id).where(
            *_visible(grant),
            exists().where(
                DailyStat.project_id == Project.id,
                DailyStat.user_id == user_id,
                DailyStat.day > since,
            ),
        )
    )
    labeled = func.sum(DailyStat.submitted).filter(DailyStat.stage == Stage.ANNOTATE)
    reviewed = func.sum(DailyStat.submitted).filter(DailyStat.stage == Stage.REVIEW)
    rows = await db.execute(
        select(DailyStat.day, func.coalesce(labeled, 0), func.coalesce(reviewed, 0))
        .join(Project, Project.id == DailyStat.project_id)
        .where(
            DailyStat.user_id == user_id,
            DailyStat.day > since,
            *live,
        )
        .group_by(DailyStat.day)
        .order_by(DailyStat.day)
    )
    days: dict[date, list[int]] = {}
    for day, submitted, checked in rows:
        counts = days.setdefault(min(day, today), [0, 0])  # see stats.Period
        counts[0] += submitted
        counts[1] += checked
    providers = await db.scalars(
        select(SsoConnection)
        .where(SsoConnection.org_id == grant.org_id, SsoConnection.enabled)
        .order_by(SsoConnection.id)
    )
    domain = domain_of(row.User.email)
    return MemberDetail(
        **_member(row, grant).model_dump(),
        let_in_by=next((p.name for p in providers if not p.domains or domain in p.domains), None),
        projects=[
            MemberProject(id=id_, name=name, role=role, open_tasks=open_tasks.get(id_, 0))
            for id_, name, role in await db.execute(projects)
        ],
        open_tasks=sum(open_tasks.values()),
        days=[MemberDay(day=d, submitted=s, reviewed=r) for d, (s, r) in days.items()],
        latest=await _latest(db, user_id, list(worked_in)),
    )


async def _set_team(
    db: AsyncSession, grant: Grant[Organization], user_ids: list[uuid.UUID], team: str | None
) -> None:
    """Put members into a team or, without one, take them out of theirs. The caller commits."""
    if emails := await teams.put(db, grant.org_id, user_ids, team):
        detail = {"emails": emails, "team": team}
        record(db, grant.org_id, grant.caller, "member.team_changed", grant.row, **detail)


@router.patch("/orgs/{org_id}/members", status_code=204)
async def update_members(
    body: MembersPatch,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> None:
    """Put members into a team at once, or take them out of theirs."""
    asked = set(body.user_ids)
    known = select(func.count()).where(
        Membership.org_id == grant.org_id, Membership.user_id.in_(asked)
    )
    if await db.scalar(known) != len(asked):
        raise Problem(404, "not_found", "One of these people is not in the organization any more")
    await _set_team(db, grant, body.user_ids, body.team)
    await db.commit()


@router.patch("/orgs/{org_id}/members/{user_id}")
async def update_member(
    user_id: uuid.UUID,
    body: MemberPatch,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> MemberOut:
    """Change a member's role or team.

    Only owners appoint owners, and the last one cannot step down.

    Open tasks that the new role cannot do return to the queue. That includes those in projects
    that only the old role opened, because somebody who saw every project was not added to them.
    """
    user, membership = await _find_member(db, grant.org_id, user_id)
    if body.role and body.role != membership.role:
        await _require_not_above(db, grant, membership.role, "change")
        await accounts.require_grantable(db, grant, body.role)
        if membership.role == "owner":
            await accounts.keep_an_owner(db, grant.org_id, user)
        was, membership.role = membership.role, body.role
        await accounts.return_lost_work(db, grant.org_id, Membership.user_id == user_id)
        record(
            db,
            grant.org_id,
            grant.caller,
            "member.role_changed",
            user,
            member=user.email,
            was=was,
            now=body.role,
        )
    if "team" in body.model_fields_set:
        await _set_team(db, grant, [user_id], body.team)
    await db.commit()
    row = (await db.execute(_members_of(grant.org_id).where(User.id == user_id))).one()
    return _member(row, grant)


@router.delete("/orgs/{org_id}/members/{user_id}/two-step", status_code=204)
async def turn_off_two_step(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> None:
    """Let a member who lost their authenticator sign in with a password only.

    Only for people of this organization alone: what protects an account in another one is not
    for the administrators here to take away.
    """
    user, membership = await _find_member(db, grant.org_id, user_id)
    if user_id == grant.user.id:
        raise Problem(409, "own_account", "Turn it off in your own account, with a code")
    await _require_not_above(db, grant, membership.role, "turn off two-step sign-in of")
    await _require_only_here(db, grant, user, "turn-off-mfa")
    if user.mfa_enabled:
        accounts.forget_authenticator(user)
        # Codes that were guessed wrong do not count for the next authenticator.
        await db.execute(delete(RateLimit).where(RateLimit.key == f"mfa:{user_id}"))
        record(db, grant.org_id, grant.caller, "member.two_step_off", user, member=user.email)
        await db.commit()


@router.post("/orgs/{org_id}/members/{user_id}/password-link")
async def make_password_link(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> PasswordLink:
    """Make a link with which a member who forgot their password chooses a new one.

    Whoever has the link has the account. So it is only for people of this organization alone, who
    may do nothing here that the caller may not. Two-step sign-in stays on.
    """
    if grant.caller.session is None:
        raise Problem(403, "needs_sign_in", "API keys cannot do this. Sign in to the app instead")
    user, membership = await _find_member(db, grant.org_id, user_id)
    if user_id == grant.user.id:
        raise Problem(409, "own_account", "Change it in your own account, with the old one")
    if user.is_service:
        raise Problem(409, "service_account", f"{user.name} has an API key and no password")
    in_projects = select(ProjectMember.role).join(Project, Project.id == ProjectMember.project_id)
    in_projects = in_projects.where(
        Project.org_id == grant.org_id,
        ProjectMember.user_id == user_id,
        ProjectMember.role.is_not(None),
    )
    for role in [membership.role, *(await db.scalars(in_projects.distinct()))]:
        await _require_not_above(db, grant, role or "", "make a link for a new password of")
    await _require_only_here(db, grant, user, "reset-link")
    if user.email == str(cfg_get("auth", "admin_email", default="")).strip().lower():
        raise Problem(
            409,
            "runs_installation",
            f"This is the account of whoever runs this server, who can do this there: "
            f"openannotate-server reset-link {user.email}",
        )
    needs_sso = membership.needs_sso or (
        membership.role != "owner" and grant.row.settings.get("sso_required")
    )
    if user.password_hash is None or needs_sso:
        raise Problem(409, "only_sso", f"{user.name} signs in through single sign-on")
    if user.disabled_at:
        raise Problem(409, "account_disabled", f"The account of {user.name} is turned off")
    link = await accounts.new_reset_link(db, user)
    record(db, grant.org_id, grant.caller, "member.password_link", user, member=user.email)
    await db.commit()
    return PasswordLink(link=link)


@router.get("/orgs/{org_id}/members/{user_id}/open-work")
async def get_open_work_of_member(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> OpenWork:
    """Return what a member has open, and who can go on with it when they leave."""
    projects = (await db.scalars(select(Project.id).where(Project.org_id == grant.org_id))).all()
    return await open_work(db, grant.org_id, user_id, projects)


@router.delete("/orgs/{org_id}/members/{user_id}", status_code=204)
async def remove_member(
    user_id: uuid.UUID,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)],
    db: Db,
    revoke_keys: Annotated[
        bool,
        Query(description="Also revoke keys with a role that they made. Needs keys.manage"),
    ] = False,
    give_to: Annotated[
        uuid.UUID | None,
        Query(description="Who gets their open tasks, in projects where this person can do them"),
    ] = None,
) -> None:
    """Remove a member, or leave. Their labels stay and their open tasks return to the queue.

    With give_to, a colleague gets the tasks instead. Those that this person cannot do return.
    Keys that act as them stop working. Keys with a role of their own go on, unless revoke_keys.
    """
    leaving = user_id == grant.user.id
    if (not leaving or give_to) and not grant.can(P.MEMBERS_MANAGE):
        raise Problem(403, "forbidden", "This needs the members.manage permission")
    if revoke_keys and not grant.can(P.KEYS_MANAGE):
        raise Problem(
            403,
            "forbidden",
            "Revoking keys that act for programs needs the keys.manage permission",
        )
    user, membership = await _find_member(db, grant.org_id, user_id)
    if not leaving:
        await _require_not_above(db, grant, membership.role, "remove")
    if membership.role == "owner":
        await accounts.keep_an_owner(db, grant.org_id, user)
    let_go = await accounts.end_membership(
        db, grant.org_id, user_id, give_to=give_to, by=grant.user.id
    )
    record(
        db,
        grant.org_id,
        grant.caller,
        "member.left" if leaving else "member.removed",
        user,
        member=user.email,
        role=membership.role,
        returned_tasks=let_go.returned,
        **({"given_tasks": let_go.given, "given_to": str(give_to)} if give_to else {}),
    )
    if revoke_keys:
        made = select(ApiKey).where(ApiKey.org_id == grant.org_id, ApiKey.created_by == user_id)
        for key in (await db.scalars(made.where(ApiKey.revoked_at.is_(None)))).all():
            await accounts.revoke_key(db, grant.caller, key)
    await db.commit()


# --- Invitations -------------------------------------------------------------------------


@router.get("/orgs/{org_id}/invitations")
async def list_invitations(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)], db: Db
) -> list[InvitationOut]:
    """List invitations nobody has accepted yet."""
    query = (
        select(Invitation, Job.error)
        .outerjoin(Job, (Job.id == Invitation.mail_job_id) & (Job.state != JobState.SUCCEEDED))
        .where(Invitation.org_id == grant.org_id, Invitation.accepted_at.is_(None))
        .order_by(Invitation.id.desc())
    )
    projects = select(Project.id).where(
        Project.org_id == grant.org_id, Project.deleted_at.is_(None)
    )
    kept = set(await db.scalars(projects))
    listed = []
    for row, problem in await db.execute(query):
        out = InvitationOut.model_validate(row)
        out.project_ids = [p for p in out.project_ids if p in kept]
        out.emailed, out.mail_problem = row.mail_job_id is not None, problem
        listed.append(out)
    return listed


async def _require_projects(db: AsyncSession, grant: Grant, wanted: set[uuid.UUID]) -> None:
    """Refuse projects the caller could not add somebody to directly."""
    if not wanted:
        return
    if not grant.can(P.PROJECT_MANAGE):
        raise Problem(403, "forbidden", "Adding people to projects needs project.manage")
    query = select(func.count(Project.id)).where(
        Project.org_id == grant.org_id, Project.id.in_(wanted), Project.deleted_at.is_(None)
    )
    if not grant.can(P.PROJECTS_ALL):
        query = query.join(ProjectMember, ProjectMember.project_id == Project.id).where(
            ProjectMember.user_id == grant.user.id
        )
    if await db.scalar(query) != len(wanted):
        raise Problem(422, "unknown_project", "One of these projects does not exist any more")


@router.post("/orgs/{org_id}/invitations", status_code=201)
async def invite(
    body: InvitationIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> list[InvitationOut]:
    """Invite people by email. Each gets a link, which is also returned here to copy.

    The link that somebody has already goes on working: such an address is refused, unless replace.
    """
    emails = list(dict.fromkeys(body.emails))
    await accounts.lock_organization(db, grant.org_id)  # one pending invitation per address
    await accounts.require_grantable(db, grant, body.role)
    await _require_projects(db, grant, set(body.project_ids))
    members = await db.scalars(
        select(User.email)
        .join(Membership, Membership.user_id == User.id)
        .where(Membership.org_id == grant.org_id, User.email.in_(emails))
        .order_by(User.email)
    )
    if already := ", ".join(members):
        raise Problem(
            409, "already_member", f"Already in this organization: {already}. Nobody was invited"
        )
    if not body.replace:
        invited_before = await db.scalars(
            select(Invitation.email)
            .where(
                Invitation.org_id == grant.org_id,
                Invitation.email.in_(emails),
                Invitation.accepted_at.is_(None),
                Invitation.expires_at > func.now(),
            )
            .order_by(Invitation.email)
        )
        if already := ", ".join(invited_before):
            raise Problem(
                409,
                "already_invited",
                f"Invited already: {already}. Their links go on working. Nobody was invited",
            )
    await db.execute(
        delete(Invitation).where(
            Invitation.org_id == grant.org_id,
            Invitation.email.in_(emails),
            Invitation.accepted_at.is_(None),
        )
    )
    made: list[tuple[Invitation, str]] = []
    for email in emails:
        token = new_token()
        invitation = Invitation(
            id=new_id(),
            created_at=datetime.now(UTC),
            org_id=grant.org_id,
            email=email,
            role=body.role,
            project_ids=[str(p) for p in body.project_ids],
            team=body.team,
            token_hash=hash_token(token),
            invited_by=grant.user.id,
            expires_at=datetime.now(UTC) + INVITATION_LIFETIME,
        )
        link = mail.link_to(f"/invite/{token}")
        message = mail.invitation(
            email, link, organization=grant.row.name, invited_by=grant.user.name
        )
        if job := mail.enqueue_mail(db, message):
            job.id = invitation.mail_job_id = new_id()
        made.append((invitation, link))
        record(
            db,
            grant.org_id,
            grant.caller,
            "invitation.created",
            invitation,
            email=email,
            role=body.role,
        )
    await db.flush()  # the emails first, because the invitations refer to them
    db.add_all(invitation for invitation, _ in made)
    await db.commit()
    invited = []
    for invitation, link in made:
        out = InvitationOut.model_validate(invitation)
        out.link, out.emailed = link, invitation.mail_job_id is not None
        invited.append(out)
    return invited


@router.delete("/orgs/invitations/{invitation_id}", status_code=204)
async def withdraw_invitation(
    grant: Annotated[Grant[Invitation], allow(Invitation, P.MEMBERS_MANAGE)], db: Db
) -> None:
    """Withdraw an invitation, so its link stops working."""
    withdrawn = await db.scalar(
        delete(Invitation)
        .where(Invitation.id == grant.row.id, Invitation.accepted_at.is_(None))
        .returning(Invitation.id)
    )
    if withdrawn is None:
        raise Problem(
            409, "invitation_used", f"{grant.row.email} has accepted. Remove the member instead"
        )
    record(
        db,
        grant.org_id,
        grant.caller,
        "invitation.withdrawn",
        grant.row,
        email=grant.row.email,
        role=grant.row.role,
    )
    await db.commit()


# --- Roles -------------------------------------------------------------------------------


# How many have a role, by its key. Service accounts are counted apart from people.
type Holders = dict[tuple[str, bool], int]


async def _holders(db: AsyncSession, org_id: uuid.UUID) -> Holders:
    query = (
        select(Membership.role, User.is_service, func.count())
        .join(User, User.id == Membership.user_id)
        .where(Membership.org_id == org_id)
        .group_by(Membership.role, User.is_service)
    )
    return {(role, is_service): n for role, is_service, n in await db.execute(query)}


def _custom_role(role: Role, held: Holders) -> RoleOut:
    return RoleOut(
        id=role.id,
        key=role.key,
        name=role.name,
        permissions=in_order(role.permissions),
        built_in=False,
        member_count=held.get((role.key, False), 0),
        key_count=held.get((role.key, True), 0),
    )


async def _require_free_name(
    db: AsyncSession, org_id: uuid.UUID, name: str, role_id: uuid.UUID | None = None
) -> None:
    taken = select(Role.id).where(
        Role.org_id == org_id,
        func.lower(Role.name) == name.lower(),
        Role.id.is_distinct_from(role_id),
    )
    if name.lower() in BUILT_IN_ROLES or await db.scalar(taken):
        raise Problem(409, "role_exists", f"There is a role called {name} already")


@router.get("/orgs/{org_id}/roles")
async def list_roles(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> list[RoleOut]:
    """List built-in and custom roles."""
    held = await _holders(db, grant.org_id)
    built_in = [
        RoleOut(
            id=None,
            key=key,
            name=key.capitalize(),
            permissions=in_order(permissions),
            built_in=True,
            member_count=held.get((key, False), 0),
            key_count=held.get((key, True), 0),
        )
        for key, permissions in BUILT_IN_ROLES.items()
    ]
    query = select(Role).where(Role.org_id == grant.org_id).order_by(func.lower(Role.name))
    return built_in + [_custom_role(r, held) for r in await db.scalars(query)]


@router.post("/orgs/{org_id}/roles", status_code=201)
async def create_role(
    body: RoleIn,
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBERS_MANAGE)],
    db: Db,
) -> RoleOut:
    """Create a custom role. Nobody can grant a permission they do not hold."""
    permissions = {*body.permissions, P.MEMBER}
    accounts.require_held(grant, frozenset(permissions), "create a role")
    await accounts.lock_organization(db, grant.org_id)
    await _require_free_name(db, grant.org_id, body.name)
    role = Role(
        id=new_id(),
        org_id=grant.org_id,
        # The ending keeps keys apart: names can differ in characters that a key leaves out.
        key=f"{accounts.slugify(body.name, fallback='role')}-{secrets.token_hex(3)}",
        name=body.name,
        permissions=in_order(permissions),
    )
    db.add(role)
    record(
        db,
        grant.org_id,
        grant.caller,
        "role.created",
        role,
        name=role.name,
        permissions=role.permissions,
    )
    await db.commit()
    return _custom_role(role, {})


@router.put("/roles/{role_id}")
async def update_role(
    body: RoleIn, grant: Annotated[Grant[Role], allow(Role, P.MEMBERS_MANAGE)], db: Db
) -> RoleOut:
    """Change a custom role, for everybody who has it.

    Their open tasks that the role can no longer do return to the queue.
    """
    await accounts.lock_organization(db, grant.org_id)
    role = grant.row
    await db.refresh(role)
    accounts.require_held(grant, frozenset(in_order(role.permissions)), "change a role")
    permissions = {*body.permissions, P.MEMBER}
    accounts.require_held(grant, frozenset(permissions), "change a role")
    await _require_free_name(db, grant.org_id, body.name, role.id)
    was = {"name": role.name, "permissions": role.permissions}
    role.name, role.permissions = body.name, in_order(permissions)
    now = {"name": role.name, "permissions": role.permissions}
    if was != now:
        has_it = or_(Membership.role == role.key, ProjectMember.role == role.key)
        await accounts.return_lost_work(db, grant.org_id, has_it)
        record(db, grant.org_id, grant.caller, "role.changed", role, was=was, now=now)
    await db.commit()
    return _custom_role(role, await _holders(db, grant.org_id))


async def _uses_of_role(db: AsyncSession, role: Role) -> list[str]:
    """Say where a role is used, such as "members (2)"."""
    in_org = Project.org_id == role.org_id
    held = await _holders(db, role.org_id)
    uses = {
        "members": held.get((role.key, False), 0),
        "API keys": held.get((role.key, True), 0),
    }
    counts = {
        "pending invitations": select(func.count())
        .select_from(Invitation)
        .where(
            Invitation.org_id == role.org_id,
            Invitation.role == role.key,
            Invitation.accepted_at.is_(None),
            Invitation.expires_at > func.now(),
        ),
        "project members": select(func.count())
        .select_from(ProjectMember)
        .join(Project, Project.id == ProjectMember.project_id)
        .where(in_org, Project.deleted_at.is_(None), ProjectMember.role == role.key),
        "identity providers": select(func.count())
        .select_from(SsoConnection)
        .where(SsoConnection.org_id == role.org_id, SsoConnection.default_role == role.key),
    }
    uses |= {what: await db.scalar(query) or 0 for what, query in counts.items()}
    return [f"{what} ({n})" for what, n in uses.items() if n]


@router.delete("/roles/{role_id}", status_code=204)
async def delete_role(grant: Annotated[Grant[Role], allow(Role, P.MEMBERS_MANAGE)], db: Db) -> None:
    """Delete a custom role that nobody has."""
    role = grant.row
    accounts.require_held(grant, frozenset(in_order(role.permissions)), "delete a role")
    await accounts.lock_organization(db, grant.org_id)
    if uses := await _uses_of_role(db, role):
        raise Problem(
            409,
            "role_in_use",
            f"{role.name} is still in use: {', '.join(uses)}. Change those first",
        )
    record(db, grant.org_id, grant.caller, "role.deleted", role, name=role.name)
    await db.delete(role)
    await db.commit()


# --- API keys ----------------------------------------------------------------------------


@router.get("/orgs/{org_id}/api-keys")
async def list_api_keys(
    grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> list[ApiKeyOut]:
    """List the caller's keys, or every key for people who manage keys."""
    maker = aliased(User)
    query = (
        select(ApiKey, User, Membership.role, maker)
        .join(User, User.id == ApiKey.user_id)
        .outerjoin(maker, maker.id == ApiKey.created_by)
        .join(Membership, (Membership.user_id == User.id) & (Membership.org_id == ApiKey.org_id))
        .where(ApiKey.org_id == grant.org_id, ApiKey.revoked_at.is_(None))
        .order_by(ApiKey.id.desc())
    )
    if not grant.can(P.KEYS_MANAGE):
        query = query.where(ApiKey.user_id == grant.user.id)
    rows = (await db.execute(query)).all()
    projects: dict[uuid.UUID, list[uuid.UUID]] = {}
    added = await db.execute(
        select(ProjectMember.user_id, Project.id)
        .join(Project, Project.id == ProjectMember.project_id)
        .where(
            Project.org_id == grant.org_id,
            Project.deleted_at.is_(None),
            ProjectMember.user_id.in_({row.User.id for row in rows}),
        )
        .order_by(Project.name)
    )
    for user_id, project_id in added:
        projects.setdefault(user_id, []).append(project_id)
    return [
        _api_key(key, user, role, projects.get(user.id, []), made_by)
        for key, user, role, made_by in rows
    ]


def _api_key(
    row: ApiKey,
    user: User,
    role: str,
    project_ids: list[uuid.UUID],
    made_by: User | None,
    key: str | None = None,
) -> ApiKeyOut:
    return ApiKeyOut(
        id=row.id,
        name=row.name,
        prefix=row.prefix,
        acts_as=UserRef.model_validate(user),
        role=role,
        project_ids=project_ids,
        created_by=UserRef.model_validate(made_by) if made_by else None,
        last_used_at=row.last_used_at,
        expires_at=row.expires_at,
        created_at=row.created_at,
        key=key,
    )


@router.post("/orgs/{org_id}/api-keys", status_code=201)
async def create_api_key(
    body: ApiKeyIn, grant: Annotated[Grant[Organization], allow(Organization, P.MEMBER)], db: Db
) -> ApiKeyOut:
    """Create an API key. Service account keys need the keys.manage permission."""
    if grant.caller.api_key:
        # Otherwise revoking a leaked key would leave the keys it made.
        raise Problem(403, "needs_sign_in", "API keys cannot create API keys. Sign in to the app")
    if body.expires_at and body.expires_at <= datetime.now(UTC):
        raise Problem(422, "invalid", "expires_at: choose a time in the future")
    acts_as, role = grant.user, grant.role
    if body.role is None and body.project_ids:
        raise Problem(422, "invalid", "project_ids: choose a role as well")
    if body.role is not None:
        if not grant.can(P.KEYS_MANAGE):
            raise Problem(403, "forbidden", "Service accounts need the keys.manage permission")
        await accounts.lock_organization(db, grant.org_id)
        await accounts.require_grantable(db, grant, body.role)
        await _require_projects(db, grant, set(body.project_ids))
        acts_as, role = await _add_service_account(db, grant, body.name, body.role), body.role
        db.add_all(
            ProjectMember(project_id=project_id, user_id=acts_as.id)
            for project_id in set(body.project_ids)
        )
    secret = new_token(KEY_PREFIX)
    row = ApiKey(
        id=new_id(),
        org_id=grant.org_id,
        name=body.name,
        prefix=secret[:10],
        token_hash=hash_token(secret),
        user_id=acts_as.id,
        created_by=grant.user.id,
        expires_at=body.expires_at,
    )
    db.add(row)
    record(
        db,
        grant.org_id,
        grant.caller,
        "api_key.created",
        row,
        name=row.name,
        prefix=row.prefix,
        acts_as=acts_as.email,
        role=role,
    )
    await db.commit()
    return _api_key(row, acts_as, role, body.project_ids, grant.user, secret)


async def _add_service_account(db: AsyncSession, grant: Grant, name: str, role: str) -> User:
    # Nobody can own an address under .invalid, so this can never be a person's account.
    address = f"{accounts.slugify(name, fallback='key')}-{secrets.token_hex(4)}@service.invalid"
    account = User(id=new_id(), email=address, name=name, is_service=True)
    db.add(account)
    await db.flush()
    db.add(Membership(org_id=grant.org_id, user_id=account.id, role=role))
    return account


@router.patch("/api-keys/{api_key_id}")
async def update_api_key(
    body: ApiKeyPatch, grant: Annotated[Grant[ApiKey], allow(ApiKey, P.KEYS_MANAGE)], db: Db
) -> ApiKeyOut:
    """Change the role and the projects of a key that has a role of its own.

    It holds from the next request on. Open tasks that it can no longer do return to the queue.
    """
    if grant.caller.api_key:
        raise Problem(403, "needs_sign_in", "API keys cannot change API keys. Sign in to the app")
    row = grant.row
    await accounts.lock_organization(db, grant.org_id)
    await db.refresh(row)
    if row.revoked_at:
        raise Problem(404, "not_found", "This key was revoked. Create a new one")
    acts_as = await db.get_one(User, row.user_id)
    if not acts_as.is_service:
        raise Problem(
            409,
            "personal_key",
            f"This key acts as {acts_as.name} and may do what they may do. Change the role of "
            "this member instead, or create a key with a role of its own",
        )
    membership = await db.get_one(Membership, (grant.org_id, acts_as.id), populate_existing=True)
    had = dict(
        (
            await db.execute(
                select(Project.id, Project.name)
                .join(ProjectMember, ProjectMember.project_id == Project.id)
                .where(
                    ProjectMember.user_id == acts_as.id,
                    Project.org_id == grant.org_id,
                    Project.deleted_at.is_(None),
                )
            )
        ).all()
    )
    was, role = membership.role, body.role or membership.role
    wanted = set(had if body.project_ids is None else body.project_ids)
    added, removed = wanted - set(had), set(had) - wanted
    # Whoever could make the key as it is, and as it is to be, may change it.
    await accounts.require_grantable(db, grant, was)
    await accounts.require_grantable(db, grant, role)
    await _require_projects(db, grant, added | removed)
    if role != was or added or removed:
        membership.role = role
        db.add_all(ProjectMember(project_id=p, user_id=acts_as.id) for p in added)
        await db.execute(
            delete(ProjectMember).where(
                ProjectMember.user_id == acts_as.id, ProjectMember.project_id.in_(removed)
            )
        )
        await accounts.return_lost_work(db, grant.org_id, Membership.user_id == acts_as.id)
        new = await db.scalars(select(Project.name).where(Project.id.in_(added)))
        record(
            db,
            grant.org_id,
            grant.caller,
            "api_key.changed",
            row,
            name=row.name,
            prefix=row.prefix,
            was=was,
            now=role,
            added_to=sorted(new),
            removed_from=sorted(had[p] for p in removed),
        )
        await db.commit()
    made_by = await db.get(User, row.created_by) if row.created_by else None
    return _api_key(row, acts_as, role, list(wanted), made_by)


@router.delete("/api-keys/{api_key_id}", status_code=204)
async def revoke_api_key(grant: Annotated[Grant[ApiKey], allow(ApiKey, P.MEMBER)], db: Db) -> None:
    """Revoke an API key: one's own, or any for people who manage keys.

    The service account of a key has no other way in, so it leaves the organization with it.
    """
    row = grant.row
    if row.user_id != grant.user.id and not grant.can(P.KEYS_MANAGE):
        raise Problem(404, "not_found", "Api key not found")
    await accounts.revoke_key(db, grant.caller, row)
    await db.commit()


# --- Audit log ---------------------------------------------------------------------------


@dataclass(frozen=True)
class AuditFilter:
    """Which events of the audit log to show."""

    action: Annotated[
        list[str] | None, Query(description="Any of these, such as member.removed")
    ] = None
    actor: Annotated[str | None, Query(description="Part of an email or a key name")] = None
    actor_id: Annotated[uuid.UUID | None, Query(description="All that this account did")] = None
    project_id: Annotated[
        uuid.UUID | None,
        Query(description="All that changed this project, or its tasks, batches and exports"),
    ] = None
    since: Moment | None = None
    until: Moment | None = None


AuditFilters = Annotated[AuditFilter, Depends()]


def _events(org_id: uuid.UUID, wanted: AuditFilter) -> Select[tuple[AuditEvent]]:
    """Return a query for some of the events, which reads only that period of the index."""
    # An id is made a moment after or before the time in the row, on another machine's clock.
    slack = timedelta(hours=1)
    query = select(AuditEvent).where(AuditEvent.org_id == org_id)
    if since := wanted.since:
        query = query.where(AuditEvent.id >= id_at(since - slack), AuditEvent.created_at >= since)
    if until := wanted.until:
        query = query.where(AuditEvent.id < id_at(until + slack), AuditEvent.created_at < until)
    if wanted.action:
        query = query.where(AuditEvent.action.in_(wanted.action))
    if wanted.actor:
        query = query.where(AuditEvent.actor.icontains(wanted.actor, autoescape=True))
    if wanted.actor_id:
        query = query.where(AuditEvent.actor_id == wanted.actor_id)
    if wanted.project_id:
        query = query.where(AuditEvent.project_id == wanted.project_id)
    return query


# What people call the things that events are about.
_NAMES = {
    column.class_.__tablename__: column
    for column in (
        ApiKey.name,
        Batch.name,
        Dataset.name,
        Export.name,
        Invitation.email,
        ModelConnection.name,
        Ontology.name,
        Organization.name,
        Project.name,
        Role.name,
        SsoConnection.name,
        StorageConnection.name,
        User.name,
        Webhook.url,
    )
}


async def _named(db: AsyncSession, rows: Sequence[Any]) -> list[AuditEventOut]:
    """Return events with the names of who did them and of what they changed."""
    wanted: dict[str, set[uuid.UUID]] = {"users": {r.actor_id for r in rows if r.actor_id}}
    for r in rows:
        if r.target_type in _NAMES and r.target_id:
            wanted.setdefault(r.target_type, set()).add(r.target_id)
    names: dict[tuple[str | None, uuid.UUID | None], str] = {}
    for table, ids in wanted.items():
        column = _NAMES[table]
        found = await db.execute(select(column.class_.id, column).where(column.class_.id.in_(ids)))
        names |= {(table, id_): name for id_, name in found}
    events = []
    for r in rows:
        event = AuditEventOut.model_validate(r)
        event.actor_name = names.get(("users", r.actor_id))
        event.target_name = names.get((r.target_type, r.target_id))
        events.append(event)
    return events


@router.get("/orgs/{org_id}/audit")
async def list_audit_events(
    grant: Annotated[Grant[Organization], allow(Organization, P.AUDIT_READ)],
    page: Paging,
    wanted: AuditFilters,
    db: Db,
) -> Page[AuditEventOut]:
    """List what happened in an organization, newest first."""
    query = _events(grant.org_id, wanted)
    rows, following = await page_of(db, query, AuditEvent.id, page, newest_first=True)
    return Page(items=await _named(db, rows), next=following)


async def _audit_chunks(query: Select[tuple[AuditEvent]]) -> AsyncIterator[list[AuditEventOut]]:
    """Yield events a few thousand at a time, without holding a connection while they are sent."""
    last = uuid.UUID(int=0)
    chunk = query.order_by(AuditEvent.id).limit(_AUDIT_CHUNK)
    while True:
        async with session() as db:
            rows = (await db.scalars(chunk.where(AuditEvent.id > last))).all()
            events = await _named(db, rows)
        if events:
            yield events
        if len(events) < _AUDIT_CHUNK:
            return
        last = events[-1].id


def _as_json_lines(events: list[AuditEventOut]) -> str:
    return "".join(f"{event.model_dump_json()}\n" for event in events)


_AUDIT_COLUMNS = ["created_at", "actor", "actor_name", "action", "target_type", "target_name"]


def _as_csv(events: list[AuditEventOut]) -> str:
    text = io.StringIO()
    writer = csv.writer(text)
    for event in events:
        row = event.model_dump(mode="json")
        cells = [safe_cell(row[name] or "") for name in _AUDIT_COLUMNS]
        writer.writerow([*cells, json.dumps(row["detail"], ensure_ascii=False), row["ip"] or ""])
    return text.getvalue()


async def _download(
    db: AsyncSession,
    grant: Grant[Organization],
    wanted: AuditFilter,
    extension: str,
    media_type: str,
    write: Callable[[list[AuditEventOut]], str],
    head: str = "",
) -> StreamingResponse:
    filters = {name: value for name, value in vars(wanted).items() if value is not None}
    record(
        db,
        grant.org_id,
        grant.caller,
        "audit.downloaded",
        grant.row,
        format=extension,
        filters=to_jsonable_python(filters),
    )
    await db.commit()

    async def lines() -> AsyncIterator[str]:
        yield head
        async for events in _audit_chunks(_events(grant.org_id, wanted)):
            yield write(events)

    name = f"{grant.row.slug}-audit.{extension}"
    headers = {"Content-Disposition": f'attachment; filename="{name}"'}
    return StreamingResponse(lines(), media_type=media_type, headers=headers)


@router.get("/orgs/{org_id}/audit.jsonl", response_class=StreamingResponse)
async def download_audit_events(
    grant: Annotated[Grant[Organization], allow(Organization, P.AUDIT_READ)],
    wanted: AuditFilters,
    db: Db,
) -> StreamingResponse:
    """Download the audit log as JSON lines, oldest first, for a SIEM. This is an entry as well."""
    return await _download(db, grant, wanted, "jsonl", "application/jsonl", _as_json_lines)


@router.get("/orgs/{org_id}/audit.csv", response_class=StreamingResponse)
async def download_audit_csv(
    grant: Annotated[Grant[Organization], allow(Organization, P.AUDIT_READ)],
    wanted: AuditFilters,
    db: Db,
) -> StreamingResponse:
    """Download the audit log for a spreadsheet, oldest first. This is an entry as well."""
    head = ",".join([*_AUDIT_COLUMNS, "detail", "ip"]) + "\r\n"
    return await _download(db, grant, wanted, "csv", "text/csv", _as_csv, head)
