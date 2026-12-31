"""Accounts and memberships: what the API, single sign-on and the command line share.

As everywhere, helpers do not commit. The ones for the command line, at the end, do.
"""

import asyncio
import base64
import re
import secrets
import uuid
from collections import defaultdict
from collections.abc import Sequence
from datetime import timedelta

from pydantic import TypeAdapter, ValidationError
from sqlalchemy import ColumnElement, and_, delete, exists, func, select, text, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import answers, leaving, mail, teams, work
from openannotate_server.access import (
    BUILT_IN_ROLES,
    Grant,
    P,
    all_roles,
    role_in_project,
    role_permissions,
)
from openannotate_server.auth import Caller
from openannotate_server.batches import NEEDED_FOR
from openannotate_server.config import cfg_get
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.leaving import LetGo
from openannotate_server.models import (
    ApiKey,
    Assignment,
    Membership,
    Organization,
    Project,
    ProjectMember,
    RateLimit,
    Role,
    Session,
    Stage,
    User,
    new_id,
)
from openannotate_server.queue import Running, handler, periodic
from openannotate_server.schemas import Email
from openannotate_server.security import (
    MIN_PASSWORD_LENGTH,
    decrypt,
    hash_password,
    hash_token,
    sign,
    verify_signature,
    verify_totp,
)

_FIRST_ACCOUNT_LOCK = 0x0A11CF  # next to the one in migrate.py
_RESET_LIFETIME = timedelta(hours=1)
_RECOVERY_CODES = 10


# --- Accounts ----------------------------------------------------------------------------


async def find_person(db: AsyncSession, email: str, *, lock: bool = False) -> User | None:
    """Return the account of a person. Service accounts and mere names have no way to sign in."""
    query = select(User).where(
        User.email == email.lower(), User.is_service.is_(False), User.named_in.is_(None)
    )
    if lock:
        query = query.with_for_update().execution_options(populate_existing=True)
    return await db.scalar(query)


async def add_person(
    db: AsyncSession, *, email: str, name: str, password_hash: str | None
) -> User | None:
    """Create an account, or return None when the address already has one."""
    values = {"id": new_id(), "email": email.lower(), "name": name, "password_hash": password_hash}
    added = await db.scalar(
        insert(User).values(**values).on_conflict_do_nothing().returning(User.id)
    )
    return await db.get_one(User, added) if added else None


async def record_for_account(db: AsyncSession, caller: Caller, action: str, **detail: str) -> None:
    """Record a change to somebody's account in every organization they belong to."""
    for org_id in await db.scalars(
        select(Membership.org_id).where(Membership.user_id == caller.user.id)
    ):
        record(db, org_id, caller, action, caller.user, **detail)


async def record_failed_sign_in(email: str, ip: str | None) -> None:
    """Record a wrong password, if there is such an account, whoever typed it. Commits."""
    async with session() as db:
        if user := await find_person(db, email):
            caller = Caller(user, ip=ip)
            await record_for_account(db, caller, "account.sign_in_failed", how="password")
            await db.commit()


async def no_accounts(db: AsyncSession) -> bool:
    """Return whether nobody has set up this installation yet."""
    return not await db.scalar(select(exists().where(User.is_service.is_(False))))


async def add_first_account(
    db: AsyncSession, *, name: str, email: str, password: str, organization: str
) -> tuple[User, Organization] | None:
    """Create the first account and its organization, or return None when there is an account.

    Requests that arrive together wait here for each other until the first one commits.
    """
    if not await no_accounts(db):
        return None
    await db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _FIRST_ACCOUNT_LOCK})
    if not await no_accounts(db):
        return None
    password_hash = await asyncio.to_thread(hash_password, password)
    user = await add_person(db, email=email, name=name, password_hash=password_hash)
    if user is None:
        return None
    return user, await add_organization(db, organization, user)


# --- Two-step sign-in --------------------------------------------------------------------


def new_recovery_codes() -> list[str]:
    """Return codes such as k3ph-9wqa-x2mn-c7td, with 80 bits each."""
    codes = [
        base64.b32encode(secrets.token_bytes(10)).decode().lower() for _ in range(_RECOVERY_CODES)
    ]
    return ["-".join(code[i : i + 4] for i in range(0, 16, 4)) for code in codes]


def hash_recovery_code(code: str) -> str:
    """Return what is stored for a recovery code. Case, spaces and dashes do not matter."""
    return hash_token(re.sub(r"[\s-]", "", code).lower())


async def use_code(db: AsyncSession, user_id: uuid.UUID, code: str) -> str | None:
    """Accept a code from an authenticator app or a recovery code, once.

    Returns which of the two it was, or None when it is wrong or was used before. The account
    stays locked until the caller commits, so two requests cannot both use one code.
    """
    query = select(User).where(User.id == user_id).with_for_update()
    user = await db.scalar(query.execution_options(populate_existing=True))
    if user is None or user.mfa_secret is None:
        return None
    step = verify_totp(base64.b64decode(decrypt(user.mfa_secret)), code)
    if step is not None:
        if user.mfa_last_step is not None and step <= user.mfa_last_step:
            return None
        user.mfa_last_step = step
        return "authenticator"
    hashed = hash_recovery_code(code)
    if hashed not in user.recovery_codes:
        return None
    user.recovery_codes = [c for c in user.recovery_codes if c != hashed]
    return "recovery code"


def forget_authenticator(user: User) -> None:
    """Turn off two-step sign-in."""
    user.mfa_enabled, user.mfa_secret, user.recovery_codes = False, None, []


# --- Forgotten passwords -----------------------------------------------------------------


def _reset_message(user: User, expires: int) -> str:
    # The old password is part of what is signed, so a link dies with the password it replaces.
    return f"{user.id}.{expires}.{user.password_hash}"


async def new_reset_link(db: AsyncSession, user: User) -> str:
    """Return an address where somebody can choose a new password within the hour."""
    now = await db.scalar(select(func.extract("epoch", func.now())))
    expires = int(now or 0) + int(_RESET_LIFETIME.total_seconds())
    signature = sign("password-reset", _reset_message(user, expires))
    return mail.link_to(f"/reset/{user.id.hex}.{expires}.{signature}")


async def user_of_reset_token(db: AsyncSession, token: str) -> User:
    """Return the account a reset link is for, locked.

    Raises:
        Problem: 410 when the link was used, is too old, or was never real.
    """
    gone = Problem(410, "reset_link_expired", "This link no longer works. Ask for a new one")
    found = re.fullmatch(r"([0-9a-f]{32})\.(\d{1,12})\.([0-9a-f]{64})", token)
    if found is None:
        raise gone
    user_id, expires, signature = uuid.UUID(found[1]), int(found[2]), found[3]
    user = await db.scalar(select(User).where(User.id == user_id).with_for_update())
    now = await db.scalar(select(func.extract("epoch", func.now())))
    if user is None or user.disabled_at or user.is_service or expires < (now or 0):
        raise gone
    if not verify_signature("password-reset", _reset_message(user, expires), signature):
        raise gone
    return user


@handler("account.reset_mail")
async def send_reset_mail(job: Running) -> None:
    """Send a reset link, if the address has an account.

    The request only queues this, so its answer and its duration do not tell which addresses do.
    """
    async with session() as db:
        user = await find_person(db, job.payload["email"])
        if user is None or user.disabled_at:
            return
        link = await new_reset_link(db, user)
    await mail.deliver(mail.password_reset(user.email, link), job.id)


# --- Another email address ---------------------------------------------------------------


def _address_message(user: User, expires: int, email: str) -> str:
    # The old address is part of what is signed, so a link dies once the account has a new one.
    return f"{user.id}.{expires}.{user.email}.{email}"


async def require_free_address(db: AsyncSession, email: str) -> None:
    """Refuse an address that has an account."""
    if await db.scalar(select(User.id).where(User.email == email)):
        raise _taken(email)


def _taken(email: str) -> Problem:
    return Problem(409, "email_taken", f"{email} has an account already. Enter another address")


async def new_address_link(db: AsyncSession, user: User, email: str) -> str:
    """Return a link that gives an account another address, for whoever reads mail there."""
    now = await db.scalar(select(func.extract("epoch", func.now())))
    expires = int(now or 0) + int(_RESET_LIFETIME.total_seconds())
    signature = sign("new-address", _address_message(user, expires, email))
    address = base64.urlsafe_b64encode(email.encode()).decode().rstrip("=")
    return mail.link_to(f"/email/{user.id.hex}.{expires}.{signature}.{address}")


async def user_of_address_token(db: AsyncSession, token: str) -> tuple[User, str]:
    """Return the account and the new address a link is for, with the account locked.

    Raises:
        Problem: 410 when the link was used, is too old, or was never real.
    """
    gone = Problem(
        410, "email_link_expired", "This link no longer works. Change the address again to get one"
    )
    found = re.fullmatch(r"([0-9a-f]{32})\.(\d{1,12})\.([0-9a-f]{64})\.([\w-]{1,500})", token)
    if found is None:
        raise gone
    try:
        email = base64.urlsafe_b64decode(found[4] + "=" * (-len(found[4]) % 4)).decode()
    except ValueError as exc:
        raise gone from exc
    expires = int(found[2])
    user = await db.scalar(select(User).where(User.id == uuid.UUID(found[1])).with_for_update())
    now = await db.scalar(select(func.extract("epoch", func.now())))
    if user is None or user.disabled_at or user.is_service or expires < (now or 0):
        raise gone
    if not verify_signature("new-address", _address_message(user, expires, email), found[3]):
        raise gone
    return user, email


async def change_address(db: AsyncSession, caller: Caller, email: str, **detail: str) -> None:
    """Give an account another address, and tell the old one."""
    was = caller.user.email
    try:
        async with db.begin_nested():
            caller.user.email = email
    except IntegrityError as exc:
        raise _taken(email) from exc
    mail.enqueue_mail(db, mail.address_changed(was, email))
    await record_for_account(db, caller, "account.email_changed", was=was, now=email, **detail)


# --- Organizations and memberships -------------------------------------------------------


def slugify(name: str, *, fallback: str) -> str:
    """Return a name as it can appear in an address: "Road Signs!" -> "road-signs"."""
    return re.sub(r"[^a-z0-9]+", "-", name.lower()).strip("-")[:48].strip("-") or fallback


async def add_organization(db: AsyncSession, name: str, owner: User) -> Organization:
    """Create an organization that belongs to a person."""
    slug = slugify(name, fallback="organization")
    for candidate in (slug, f"{slug}-{secrets.token_hex(6)}"):
        values = {"id": new_id(), "name": name, "slug": candidate}
        added = await db.scalar(
            insert(Organization)
            .values(**values)
            .on_conflict_do_nothing()
            .returning(Organization.id)
        )
        if added:
            break
    db.add(Membership(org_id=added, user_id=owner.id, role="owner"))
    await db.flush()
    return await db.get_one(Organization, added)


async def add_membership(
    db: AsyncSession,
    org_id: uuid.UUID,
    user_id: uuid.UUID,
    role: str,
    project_ids: Sequence[uuid.UUID] = (),
    team: str | None = None,
) -> bool:
    """Add somebody to an organization and to projects in it.

    Somebody who is a member already keeps their role and team. Returns whether they are new.
    Projects that were deleted in the meantime are left out. Labels that came with a file under
    their address become theirs.
    """
    added = await db.scalar(
        insert(Membership)
        .values(org_id=org_id, user_id=user_id, role=role, team=team)
        .on_conflict_do_nothing()
        .returning(Membership.user_id)
    )
    projects = await db.scalars(
        select(Project.id).where(
            Project.org_id == org_id, Project.id.in_(project_ids), Project.deleted_at.is_(None)
        )
    )
    if rows := [{"project_id": p, "user_id": user_id} for p in projects]:
        await db.execute(insert(ProjectMember).values(rows).on_conflict_do_nothing())
    if added:
        await answers.greet(db, org_id, user_id)
    return added is not None


async def lock_organization(db: AsyncSession, org_id: uuid.UUID) -> Organization:
    """Make changes to the people, roles and SSO of an organization happen one after the other.

    Returns its current state. People can go on joining, which only refers to the organization.
    """
    query = select(Organization).where(Organization.id == org_id)
    query = query.with_for_update(key_share=True).execution_options(populate_existing=True)
    return (await db.scalars(query)).one()


def require_held(grant: Grant, permissions: frozenset[P], doing: str) -> None:
    """Refuse to hand out, or take away, permissions the caller does not have."""
    if missing := sorted(p.value for p in permissions - grant.permissions):
        listed = ", ".join(missing)
        raise Problem(
            403, "exceeds_own_role", f"You cannot {doing} with permissions you lack: {listed}"
        )


async def require_grantable(db: AsyncSession, grant: Grant, role: str) -> None:
    """Refuse a role that does not exist or allows more than the caller may do.

    Everything that gives somebody a role calls this: invitations, projects, SSO and API keys.
    """
    known = role in BUILT_IN_ROLES or await db.scalar(
        select(exists().where(Role.org_id == grant.org_id, Role.key == role))
    )
    if not known:
        raise Problem(422, "unknown_role", f"There is no role {role!r} in this organization")
    if role == "owner" and grant.role != "owner":
        raise Problem(403, "exceeds_own_role", "Only owners can appoint owners")
    require_held(grant, await role_permissions(db, grant.org_id, role), "give somebody a role")


async def keep_an_owner(db: AsyncSession, org_id: uuid.UUID, leaving: User) -> None:
    """Refuse to let the last owner go. Call lock_organization first."""
    if leaving.is_service:
        return
    others = exists().where(
        Membership.org_id == org_id,
        Membership.role == "owner",
        Membership.user_id == User.id,
        User.id != leaving.id,
        User.is_service.is_(False),
        User.disabled_at.is_(None),
    )
    if not await db.scalar(select(others)):
        raise Problem(
            409,
            "last_owner",
            f"{leaving.name} is the only owner. Make somebody else an owner first",
        )


async def return_lost_work(db: AsyncSession, org_id: uuid.UUID, who: ColumnElement[bool]) -> None:
    """Return the open tasks that people can no longer do, after a role has changed.

    Args:
        db: The new role is already in this transaction. The caller commits.
        org_id: The organization.
        who: Whose tasks to look at, as a condition on Membership and ProjectMember.
    """
    roles = await all_roles(db, org_id)
    held = await db.execute(
        select(
            Assignment.user_id,
            Assignment.project_id,
            Assignment.stage,
            Membership.role,
            ProjectMember.user_id.is_not(None).label("is_member"),
            ProjectMember.role.label("project_role"),
        )
        .distinct()
        .join(Membership, Membership.user_id == Assignment.user_id)
        .join(
            Project,
            and_(Project.id == Assignment.project_id, Project.org_id == Membership.org_id),
        )
        .outerjoin(
            ProjectMember,
            and_(
                ProjectMember.project_id == Assignment.project_id,
                ProjectMember.user_id == Assignment.user_id,
            ),
        )
        .where(Membership.org_id == org_id, Assignment.state.in_(work.OPEN), who)
    )
    lost: defaultdict[tuple[uuid.UUID, Stage], list[uuid.UUID]] = defaultdict(list)
    for user_id, project_id, stage, org_role, is_member, project_role in held:
        role = role_in_project(roles, org_role, is_member=is_member, project_role=project_role)
        if role is None or NEEDED_FOR[Stage(stage)] not in roles.get(role, ()):
            lost[user_id, Stage(stage)].append(project_id)
    for (user_id, stage), project_ids in lost.items():
        await work.unassign_person(db, user_id, project_ids, [stage])


async def end_membership(
    db: AsyncSession,
    org_id: uuid.UUID,
    user_id: uuid.UUID,
    *,
    give_to: uuid.UUID | None = None,
    by: uuid.UUID | None = None,
) -> LetGo:
    """Take somebody out of an organization. Returns what became of their open tasks.

    Their labels stay, and their hours stay with their team. Their API keys for this organization
    stop working.
    """
    projects = (await db.scalars(select(Project.id).where(Project.org_id == org_id))).all()
    await teams.leave(db, org_id, user_id)
    let_go = await leaving.let_go(db, user_id, projects, give_to=give_to, by=by)
    await db.execute(
        delete(ProjectMember).where(
            ProjectMember.user_id == user_id, ProjectMember.project_id.in_(projects)
        )
    )
    await db.execute(
        update(ApiKey)
        .where(ApiKey.org_id == org_id, ApiKey.user_id == user_id, ApiKey.revoked_at.is_(None))
        .values(revoked_at=func.now())
        .execution_options(synchronize_session=False)
    )
    await db.execute(
        delete(Membership).where(Membership.org_id == org_id, Membership.user_id == user_id)
    )
    return let_go


async def revoke_key(db: AsyncSession, caller: Caller, key: ApiKey) -> None:
    """Revoke a key, with the account that is only for it. The caller commits."""
    revoked = await db.scalar(
        update(ApiKey)
        .where(ApiKey.id == key.id, ApiKey.revoked_at.is_(None))
        .values(revoked_at=func.now())
        .returning(ApiKey.id)
    )
    if revoked is None:
        return
    acts_as = await db.get_one(User, key.user_id)
    if acts_as.is_service:
        await end_membership(db, key.org_id, acts_as.id)
    about = {"name": key.name, "prefix": key.prefix, "acts_as": acts_as.email}
    record(db, key.org_id, caller, "api_key.revoked", key, **about)


# --- Upkeep ------------------------------------------------------------------------------


@periodic(timedelta(hours=1))
async def forget_expired() -> None:
    """Remove sessions and counted attempts that no longer mean anything."""
    async with session() as db:
        await db.execute(delete(Session).where(Session.expires_at < func.now()))
        await db.execute(delete(RateLimit).where(RateLimit.resets_at < func.now()))
        await db.commit()


# --- For the command line ----------------------------------------------------------------


class Refused(Exception):
    """A command cannot do what was asked. The message says why."""


async def add_admin_from_settings() -> None:
    """Create the first account from OA_ADMIN_EMAIL and OA_ADMIN_PASSWORD.

    Raises:
        Refused: If there is no account yet and the settings cannot make one.
    """
    email = str(cfg_get("auth", "admin_email", default="")).strip()
    # The API strips passwords, so one with a stray space would never match.
    password = str(cfg_get("auth", "admin_password", default="")).strip()
    async with session() as db:
        if not (email or password) or not await no_accounts(db):
            return
        try:
            email = TypeAdapter(Email).validate_python(email)
        except ValidationError as exc:
            reason = exc.errors()[0]["msg"]
            raise Refused(f"OA_ADMIN_EMAIL is not an address people can use: {reason}") from exc
        if len(password) < MIN_PASSWORD_LENGTH:
            raise Refused(f"OA_ADMIN_PASSWORD needs at least {MIN_PASSWORD_LENGTH} characters")
        name = email.partition("@")[0]
        made = await add_first_account(
            db, name=name, email=email, password=password, organization="My organization"
        )
        if made:
            user, organization = made
            record(db, organization.id, Caller(user), "organization.created", organization)
        await db.commit()


async def _known_person(db: AsyncSession, email: str) -> User:
    user = await find_person(db, email.strip())
    if user is None:
        raise Refused(f"There is no account for {email}")
    return user


async def reset_link(email: str) -> str:
    """Return a link with which somebody chooses a new password, for sites without mail."""
    async with session() as db:
        user = await _known_person(db, email)
        link = await new_reset_link(db, user)
        await record_for_account(db, Caller(user), "account.reset_link", by="command line")
        await db.commit()
    return link


async def turn_off_mfa(email: str) -> None:
    """Let somebody who lost their authenticator and recovery codes sign in with a password."""
    async with session() as db:
        user = await _known_person(db, email)
        forget_authenticator(user)
        await record_for_account(db, Caller(user), "account.mfa_disabled", by="command line")
        await db.commit()


async def set_disabled(email: str, disabled: bool) -> None:
    """Shut an account out everywhere, or let it in again. What it did and belongs to stays."""
    async with session() as db:
        user = await _known_person(db, email)
        user.disabled_at = func.now() if disabled else None
        if disabled:
            await db.execute(delete(Session).where(Session.user_id == user.id))
        action = "account.disabled" if disabled else "account.enabled"
        await record_for_account(db, Caller(user), action, by="command line")
        await db.commit()


async def change_email(email: str, new: str) -> None:
    """Give an account another address, for sites without mail."""
    async with session() as db:
        user = await _known_person(db, email)
        try:
            new = TypeAdapter(Email).validate_python(new)
            await change_address(db, Caller(user), new, by="command line")
        except ValidationError as exc:
            raise Refused(f"{new} is not an address people can use") from exc
        except Problem as exc:
            raise Refused(exc.detail) from exc
        await db.commit()


async def send_test_mail(email: str) -> None:
    """Send an email now, so an administrator sees what the mail server answers.

    Raises:
        Refused: If no mail server is configured, or it does not accept the email.
    """
    if not mail.is_configured():
        raise Refused("Set OA_SMTP_URL first, for example smtp://user:password@host:587")
    try:
        await mail.deliver(mail.test_message(email), new_id())
    except Exception as exc:
        raise Refused(f"The email was not sent: {exc}") from exc
