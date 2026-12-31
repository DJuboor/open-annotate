"""What a caller may do.

Every route that touches tenant data takes a grant:

    @router.patch("/projects/{project_id}")
    async def update(grant: Annotated[Grant[Project], allow(Project, P.PROJECT_MANAGE)], ...):
        project = grant.row

`allow` loads the row named in the path, finds the caller's membership in the organization that
owns the row, and checks the permission. There is one id in the path and the organization comes
from the row, so a request cannot pair its own organization with somebody else's object. Rows
the caller cannot see answer 404, never 403, so ids do not leak.

tests/test_access.py walks every route of the app and fails if one has no grant, and calls each
of them as an outsider. A new endpoint is covered the moment it is registered.
"""

import uuid
from collections.abc import Collection
from dataclasses import dataclass
from enum import StrEnum
from typing import Annotated, Any

from fastapi import Depends, Path
from sqlalchemy import ColumnElement, Select, and_, case, exists, false, not_, or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server.auth import Caller, current_caller
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.models import (
    Base,
    Comment,
    Item,
    Membership,
    Organization,
    Project,
    ProjectMember,
    Role,
    SsoConnection,
    Task,
    User,
)


class P(StrEnum):
    """Permissions. Roles are sets of these; code checks permissions, never role names.

    A new one also needs its words in services/web/src/pages/settings/rights.tsx, where people make
    roles of their own, and in docs/administration.md.
    """

    ORG_MANAGE = "org.manage"
    MEMBERS_MANAGE = "members.manage"
    KEYS_MANAGE = "keys.manage"
    INTEGRATIONS_MANAGE = "integrations.manage"
    AUDIT_READ = "audit.read"
    DATA_READ = "data.read"
    DATA_WRITE = "data.write"
    ONTOLOGY_WRITE = "ontology.write"
    PROJECTS_ALL = "projects.all"  # every project, without being added to it
    PROJECT_CREATE = "project.create"
    PROJECT_READ = "project.read"
    PROJECT_MANAGE = "project.manage"
    TASK_ANNOTATE = "task.annotate"
    TASK_REVIEW = "task.review"
    LABELS_EXPORT = "labels.export"
    ANALYTICS_READ = "analytics.read"
    MEMBER = "member"  # held by everyone in the organization


_ANNOTATOR = {P.MEMBER, P.TASK_ANNOTATE}
_REVIEWER = _ANNOTATOR | {P.TASK_REVIEW, P.PROJECT_READ}
_VIEWER = {P.MEMBER, P.PROJECTS_ALL, P.PROJECT_READ, P.DATA_READ, P.ANALYTICS_READ}
_MANAGER = (
    _REVIEWER
    | _VIEWER
    | {P.PROJECT_CREATE, P.PROJECT_MANAGE, P.DATA_WRITE, P.ONTOLOGY_WRITE, P.LABELS_EXPORT}
)
_ADMIN = _MANAGER | {P.MEMBERS_MANAGE, P.KEYS_MANAGE, P.INTEGRATIONS_MANAGE, P.AUDIT_READ}

BUILT_IN_ROLES: dict[str, frozenset[P]] = {
    "owner": frozenset(P),
    "admin": frozenset(_ADMIN),
    "manager": frozenset(_MANAGER),
    "reviewer": frozenset(_REVIEWER),
    "annotator": frozenset(_ANNOTATOR),
    "viewer": frozenset(_VIEWER),
    "guest": frozenset({P.MEMBER, P.PROJECT_READ}),  # such as a customer, in a project of theirs
}


@dataclass(frozen=True)
class Grant[T: Base]:
    """Proof that the caller may use a row."""

    row: T
    caller: Caller
    org_id: uuid.UUID
    role: str
    permissions: frozenset[P]
    project: Project | None = None

    @property
    def user(self) -> User:
        """Return the account behind the request."""
        return self.caller.user

    def can(self, permission: P) -> bool:
        """Return whether the caller also holds another permission here."""
        return permission in self.permissions

    def hides_names(self, project: Project) -> bool:
        """Return whether the caller is not to know who made the labels of a project."""
        return hides_names(project, self.permissions)

    @property
    def knows_models(self) -> bool:
        """Return whether the caller may see which model gave an answer that people compare.

        Whoever still judges the answers may not.
        """
        judges = self.can(P.TASK_REVIEW) or not self.can(P.ANALYTICS_READ)
        return self.can(P.PROJECT_MANAGE) or not judges


def hides_names(project: Project, permissions: Collection[P]) -> bool:
    """Return whether somebody with these permissions is not to know who made the labels."""
    judges = P.TASK_REVIEW in permissions and P.PROJECT_MANAGE not in permissions
    is_blind = judges and bool(project.workflow.get("blind_review"))
    return is_blind or only_looks(permissions)


def only_looks(permissions: Collection[P]) -> bool:
    """Return whether somebody has no part in a project and is not told who has, as a customer."""
    return not {P.TASK_ANNOTATE, P.TASK_REVIEW, P.PROJECT_MANAGE, P.ANALYTICS_READ} & {*permissions}


async def role_permissions(db: AsyncSession, org_id: uuid.UUID, role: str) -> frozenset[P]:
    """Return the permissions of a built-in or custom role; an unknown role has none."""
    if role in BUILT_IN_ROLES:
        return BUILT_IN_ROLES[role]
    names = await db.scalar(select(Role.permissions).where(Role.org_id == org_id, Role.key == role))
    known = {p.value for p in P}
    return frozenset({P.MEMBER} | {P(n) for n in names or [] if n in known})


# What a password alone does not open. Owners have to get in when the identity provider is broken.
_NEEDS_SSO = or_(
    Membership.needs_sso,
    and_(Membership.role != "owner", Organization.settings.contains({"sso_required": True})),
)
_NEEDS_TWO_STEP = Organization.settings.contains({"two_step_required": True})


def _all_memberships(caller: Caller) -> Select[tuple[uuid.UUID, str]]:
    return (
        select(Membership.org_id, Membership.role)
        .join(Organization, Organization.id == Membership.org_id)
        .where(Membership.user_id == caller.user.id, Organization.deleted_at.is_(None))
    )


def memberships_of(caller: Caller) -> Select[tuple[uuid.UUID, str]]:
    """Return a query for the organizations this request may open, and the caller's role in each.

    That can be fewer than the person belongs to:
        - An API key opens the organization it was created in.
        - A session started through SSO opens the organization of that identity provider. Its
          administrators decide whom the provider vouches for, so they could name anybody; what
          they say must count nowhere else.
        - A password opens no organization that requires SSO, except for its owners, and none that
          requires two-step sign-in unless the account has it. An identity provider asks for a
          second step itself, where its administrators want that.
        - A password that was there before somebody joined through SSO does not open that
          organization, see Membership.needs_sso.
    """
    query = _all_memberships(caller)
    if caller.api_key:
        return query.where(Membership.org_id == caller.api_key.org_id)
    if caller.session and (connection_id := caller.session.sso_connection_id):
        vouches = exists().where(
            SsoConnection.id == connection_id,
            SsoConnection.org_id == Membership.org_id,
            SsoConnection.enabled,
        )
        return query.where(vouches)
    return query.where(not_(_locked(caller)))


def _locked(caller: Caller) -> ColumnElement[bool]:
    """Match organizations that a session started with a password cannot open."""
    return _NEEDS_SSO if caller.user.mfa_enabled else or_(_NEEDS_SSO, _NEEDS_TWO_STEP)


def locked_memberships_of(caller: Caller) -> Select[tuple[uuid.UUID, str]]:
    """Return a query for the organizations that would open after something else than a password.

    With each comes what that is: "sso", or "two_step" to set up for the account.
    """
    needs = case((_NEEDS_SSO, "sso"), else_="two_step").label("needs")
    query = _all_memberships(caller).with_only_columns(Membership.org_id, needs)
    if caller.session is None or caller.session.sso_connection_id:
        return query.where(false())
    return query.where(_locked(caller))


async def permissions_in(
    db: AsyncSession, caller: Caller, org_id: uuid.UUID, project_id: uuid.UUID | None = None
) -> tuple[str, frozenset[P]] | None:
    """Return the caller's role and permissions, or None when they cannot see this at all."""
    here = Membership.org_id == org_id
    role = await db.scalar(memberships_of(caller).with_only_columns(Membership.role).where(here))
    if role is None:
        locked = (await db.execute(locked_memberships_of(caller).where(here))).one_or_none()
        if locked is None:
            return None
        if locked.needs == "sso":
            raise Problem(
                403, "sso_required", "This organization requires single sign-on. Sign in with SSO"
            )
        raise Problem(
            403,
            "two_step_required",
            "This organization requires two-step sign-in. Turn it on for your account",
        )
    permissions = await role_permissions(db, org_id, role)
    if project_id is None or P.PROJECTS_ALL in permissions:
        return role, permissions
    member = await db.get(ProjectMember, (project_id, caller.user.id))
    if member is None:
        return None
    if member.role is None:
        return role, permissions
    # A project role replaces what the person can do in the project and nothing else.
    return member.role, await role_permissions(db, org_id, member.role)


async def all_roles(db: AsyncSession, org_id: uuid.UUID) -> dict[str, frozenset[P]]:
    """Return every role of an organization with its permissions, for looking at many people."""
    rows = await db.execute(select(Role.key, Role.permissions).where(Role.org_id == org_id))
    known = {p.value for p in P}
    custom = {k: frozenset({P.MEMBER} | {P(n) for n in names if n in known}) for k, names in rows}
    return custom | BUILT_IN_ROLES


def role_in_project(
    roles: dict[str, frozenset[P]], org_role: str, *, is_member: bool, project_role: str | None
) -> str | None:
    """Return the role that counts in a project, or None when somebody cannot open it.

    The same rule as permissions_in, for many people or projects at once.
    """
    if P.PROJECTS_ALL in roles.get(org_role, ()):
        return org_role
    return (project_role or org_role) if is_member else None


async def who_can(
    db: AsyncSession, project: Project, user_ids: Collection[uuid.UUID], permission: P
) -> set[uuid.UUID]:
    """Return which of these people hold a permission in a project now."""
    roles = await all_roles(db, project.org_id)
    rows = await db.execute(
        select(Membership.user_id, Membership.role, ProjectMember)
        .join(User, User.id == Membership.user_id)
        .outerjoin(
            ProjectMember,
            and_(
                ProjectMember.project_id == project.id,
                ProjectMember.user_id == Membership.user_id,
            ),
        )
        .where(
            Membership.org_id == project.org_id,
            Membership.user_id.in_(user_ids),
            User.disabled_at.is_(None),
        )
    )
    found = set()
    for user_id, org_role, member in rows:
        role = role_in_project(
            roles,
            org_role,
            is_member=member is not None,
            project_role=member.role if member else None,
        )
        if role and permission in roles.get(role, ()):
            found.add(user_id)
    return found


async def _owner_of(db: AsyncSession, row: Base) -> tuple[uuid.UUID, Project | None] | None:
    """Return the organization that owns a row, and its project when it belongs to one."""
    if getattr(row, "deleted_at", None):
        return None
    if isinstance(row, Organization):
        return row.id, None
    if isinstance(row, Project):
        return row.org_id, row
    if project_id := getattr(row, "project_id", None):
        project = await db.get(Project, project_id)
        return (project.org_id, project) if project and not project.deleted_at else None
    if org_id := getattr(row, "org_id", None):
        return org_id, None
    raise TypeError(f"{type(row).__name__} has no owner, so access to it cannot be decided")


def param_name(model: type[Base]) -> str:
    """Return the path parameter that names a model: StorageConnection -> storage_connection_id."""
    if model is Organization:
        return "org_id"
    name = "".join(f"_{c.lower()}" if c.isupper() else c for c in model.__name__).lstrip("_")
    return f"{name}_id"


def allow(model: type[Base], permission: P) -> Any:
    """Return a dependency that loads the row in the path and requires a permission on it."""
    label = param_name(model).removesuffix("_id").replace("_", " ").capitalize()

    async def check(
        row_id: Annotated[uuid.UUID, Path(alias=param_name(model))],
        caller: Annotated[Caller, Depends(current_caller)],
        db: Annotated[AsyncSession, Depends(get_db)],
    ) -> Grant:
        missing = Problem(404, "not_found", f"{label} not found")
        row = await db.get(model, row_id)
        owner = await _owner_of(db, row) if row is not None else None
        if row is None or owner is None:
            raise missing
        org_id, project = owner
        found = await permissions_in(db, caller, org_id, project.id if project else None)
        if found is None:
            raise missing
        role, permissions = found
        if permission not in permissions:
            # Annotators open only the tasks they were given and must not learn about others.
            if isinstance(row, Task | Item | Comment):
                raise missing
            raise Problem(403, "forbidden", f"This needs the {permission.value} permission")
        return Grant(row, caller, org_id, role, permissions, project)

    check.grants = (model, permission)  # type: ignore[attr-defined]  # read by tests/test_access.py
    return Depends(check)
