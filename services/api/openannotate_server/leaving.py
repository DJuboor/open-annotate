"""The open work of somebody who leaves a project or the organization, and who can go on with it.

It goes back to the queue, or to a person who was chosen for it. Each project's tasks go only to
people who can do them there.
"""

import uuid
from collections import Counter, defaultdict
from collections.abc import Collection, Sequence
from dataclasses import dataclass
from typing import NamedTuple

from pydantic import Field
from sqlalchemy import and_, func, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import work
from openannotate_server.access import all_roles, role_in_project
from openannotate_server.batches import NEEDED_FOR, TasksEdit, edit_tasks
from openannotate_server.errors import Problem
from openannotate_server.models import (
    Assignment,
    Membership,
    Project,
    ProjectMember,
    Stage,
    User,
)
from openannotate_server.schemas import Out, UserRef
from openannotate_server.tasklist import TaskFilter


class OpenIn(Out):
    """Open tasks in one project."""

    project_id: uuid.UUID
    tasks: int


class Successor(Out):
    """Somebody who can go on with open tasks."""

    user: UserRef
    projects: list[OpenIn] = Field(description="How many of the tasks they can do, by project")


class OpenWork(Out):
    """What somebody has open, and who can go on with it."""

    projects: list[OpenIn]
    people: list[Successor] = Field(description="Those who can do most of it first")


class LetGo(NamedTuple):
    """What became of the open tasks of somebody who left."""

    returned: int  # to the queue
    given: int  # to the person chosen for it, some of them in a job


@dataclass(frozen=True)
class _Held:
    project: Project
    by_stage: dict[Stage, int]


async def _held_by(
    db: AsyncSession, user_id: uuid.UUID, project_ids: Collection[uuid.UUID]
) -> list[_Held]:
    """Return the projects in which somebody has tasks open, with how many wait for what."""
    rows = await db.execute(
        select(Project, Assignment.stage, func.count())
        .join(Assignment, Assignment.project_id == Project.id)
        .where(
            Assignment.user_id == user_id,
            Assignment.state.in_(work.OPEN),
            Project.id.in_(project_ids),
            Project.deleted_at.is_(None),
        )
        .group_by(Project.id, Assignment.stage)
        .order_by(func.lower(Project.name), Project.id)
    )
    found: dict[uuid.UUID, _Held] = {}
    for project, stage, n in rows:
        found.setdefault(project.id, _Held(project, {})).by_stage[Stage(stage)] = n
    return list(found.values())


async def open_work(
    db: AsyncSession, org_id: uuid.UUID, user_id: uuid.UUID, project_ids: Collection[uuid.UUID]
) -> OpenWork:
    """Return what somebody has open in these projects, and everybody who can do some of it."""
    held = await _held_by(db, user_id, project_ids)
    roles = await all_roles(db, org_id)
    rows = await db.execute(
        select(User, Membership.role, ProjectMember.project_id, ProjectMember.role)
        .join(Membership, and_(Membership.user_id == User.id, Membership.org_id == org_id))
        .outerjoin(
            ProjectMember,
            and_(
                ProjectMember.user_id == User.id,
                ProjectMember.project_id.in_([h.project.id for h in held]),
            ),
        )
        .where(User.id != user_id, User.is_service.is_(False), User.disabled_at.is_(None))
        .order_by(func.lower(User.name), User.id)
    )
    people: dict[uuid.UUID, tuple[User, str]] = {}
    joined: dict[uuid.UUID, dict[uuid.UUID, str | None]] = defaultdict(dict)
    for user, org_role, project_id, project_role in rows:
        people[user.id] = (user, org_role)
        if project_id:
            joined[user.id][project_id] = project_role
    found = []
    for user, org_role in people.values():
        can: Counter[uuid.UUID] = Counter()
        mine = joined[user.id]
        for h in held:
            at = h.project.id
            role = role_in_project(roles, org_role, is_member=at in mine, project_role=mine.get(at))
            allowed = roles.get(role or "", frozenset())
            if h.project.archived_at is None:
                can[at] = sum(n for s, n in h.by_stage.items() if NEEDED_FOR[s] in allowed)
        if can.total():
            projects = [OpenIn(project_id=i, tasks=n) for i, n in can.items() if n]
            found.append(Successor(user=UserRef.model_validate(user), projects=projects))
    return OpenWork(
        projects=[OpenIn(project_id=h.project.id, tasks=sum(h.by_stage.values())) for h in held],
        people=sorted(found, key=lambda s: -sum(p.tasks for p in s.projects)),
    )


async def let_go(
    db: AsyncSession,
    user_id: uuid.UUID,
    project_ids: Sequence[uuid.UUID],
    *,
    give_to: uuid.UUID | None = None,
    by: uuid.UUID | None = None,
) -> LetGo:
    """Take somebody's open tasks in these projects from them. The caller commits.

    Args:
        db: The session of the request.
        user_id: Whose tasks.
        project_ids: Where.
        give_to: Who goes on with those that they can do. More than a few of them change hands in
            a job. The others go back to the queue.
        by: Who decided that.
    """
    returned, given, later = 0, 0, set[uuid.UUID]()
    for held in await _held_by(db, user_id, project_ids) if give_to else []:
        if not await db.get(Membership, (held.project.org_id, give_to)):
            raise Problem(404, "not_found", "Whoever should get the tasks is not a member")
        if held.project.archived_at:
            continue
        edit = TasksEdit(
            action="give",
            filter=TaskFilter(user_id=user_id, in_hands=True),
            user_ids=[give_to],
            from_user_ids=[user_id],
        )
        done = await edit_tasks(db, held.project, edit, by)
        given += done.matched - done.left.total()
        returned += done.left.total()
        if done.job:
            later.add(held.project.id)
    now = [i for i in project_ids if i not in later]
    return LetGo(returned + await work.unassign_person(db, user_id, now), given)
