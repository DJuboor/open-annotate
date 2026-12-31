"""Signing in, the signed-in account, and accepting invitations."""

import asyncio
import base64
import os
import uuid
from collections.abc import Collection
from datetime import UTC, datetime, timedelta
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request, Response
from pydantic import Field
from sqlalchemy import delete, exists, func, select, update
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.background import BackgroundTask

from openannotate_server import accounts, mail, spaces, visits
from openannotate_server.access import BUILT_IN_ROLES, P, locked_memberships_of, memberships_of
from openannotate_server.auth import (
    COOKIE,
    Caller,
    any_session,
    client_ip,
    current_caller,
    limit_attempts,
    reject_other_origins,
    signed_in_person,
    start_session,
    uncount_attempt,
)
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.models import (
    Invitation,
    Membership,
    Organization,
    RateLimit,
    Role,
    Session,
    SsoConnection,
    User,
)
from openannotate_server.queue import enqueue
from openannotate_server.schemas import Email, In, Out
from openannotate_server.security import (
    MIN_PASSWORD_LENGTH,
    encrypt,
    hash_password,
    hash_token,
    new_totp_secret,
    totp_uri,
    verify_password,
)
from openannotate_server.sso import address_of, sso_start_urls

router = APIRouter(tags=["auth"])
Db = Annotated[AsyncSession, Depends(get_db)]
Me_ = Annotated[Caller, Depends(current_caller)]
Person_ = Annotated[Caller, Depends(signed_in_person)]  # for what concerns the whole account

Password = Annotated[str, Field(min_length=MIN_PASSWORD_LENGTH, max_length=1024)]
Name = Annotated[str, Field(min_length=1, max_length=200)]


class SpaceOut(Out):
    """The Space of Hugging Face that this installation runs in."""

    sign_in_url: str | None = Field(description="Where people sign in with Hugging Face")
    keeps_data: bool = Field(description="Without a storage bucket, a restart deletes everything")
    settings_url: str = Field(description="Where the owner of the Space adds a storage bucket")


class AuthStatus(Out):
    """What the sign-in page needs before anybody is signed in."""

    needs_setup: bool = Field(description="No account exists yet: show the setup page")
    sso: bool = Field(description="At least one organization signs in with SSO")
    mail: bool = Field(description="This installation sends email, such as password links")
    public_url: str = Field(description="What every link that it gives out begins with")
    version: str
    space: SpaceOut | None = Field(None, description="Only in a Space of Hugging Face")
    demo: bool = Field(
        False, description="Nobody signs in to a public demo: /auth/visit opens a copy of it"
    )


class SetupIn(In):
    """The first account, which owns the first organization."""

    name: Name
    email: Email
    password: Password
    organization: Name


class LoginIn(In):
    """Email and password."""

    email: Email
    password: str = Field(max_length=1024)


class LoginOut(Out):
    """Whether signing in is complete."""

    mfa_required: bool = Field(description="Send the authenticator code to /auth/mfa to finish")


class ResetRequest(In):
    """The address of an account whose password was forgotten."""

    email: Email


class ResetIn(In):
    """The new password."""

    password: Password


class ResetPreview(Out):
    """The account a password link is for."""

    email: str


class CodeIn(In):
    """A code from an authenticator app, or a recovery code."""

    code: str = Field(min_length=6, max_length=32)


class OrgAccess(Out):
    """An organization the caller belongs to, and what they may do in it."""

    id: uuid.UUID
    name: str
    slug: str
    role: str
    role_name: str = Field(description="The name of the role, to show")
    permissions: list[P]
    two_step_required: bool = Field(
        description="A password opens it only while the account has two-step sign-in"
    )


class LockedOrg(Out):
    """An organization that a password alone does not open."""

    id: uuid.UUID
    name: str
    needs: Literal["sso", "two_step"] = Field(
        description="What opens it: signing in with SSO, or turning on two-step sign-in"
    )
    sign_in_url: str | None = Field(description="Where to sign in with its identity provider")


class ToTry(Out):
    """What a visitor may begin with."""

    title: str = Field(description="What somebody does there")
    project_id: uuid.UUID
    page: str = Field(description="A page of the project in the web app, such as label")


class Visit(Out):
    """The copy of the public demo that a visitor has."""

    until: datetime = Field(description="When it is deleted")
    to_try: list[ToTry]


class Me(Out):
    """The signed-in account."""

    id: uuid.UUID
    name: str
    email: str
    has_password: bool
    mfa_enabled: bool
    recovery_codes_left: int
    utc_offset: int = Field(
        description="Minutes that their clock is ahead of UTC. Decides on which day work counts"
    )
    organizations: list[OrgAccess] = Field(description="Only those that this session may open")
    locked_organizations: list[LockedOrg] = Field(
        [], description="The caller belongs to these, but they ask for more than a password"
    )
    account_locked: bool = Field(
        False,
        description="Signed in with SSO: password, two-step sign-in and sessions of the account "
        "cannot be seen or changed here",
    )
    visit: Visit | None = Field(None, description="Only in the public demo")


class MePatch(In):
    """Changes to the caller's own account."""

    name: Name | None = None


class Clock(In):
    """What the clock of the caller shows."""

    utc_offset: int = Field(ge=-12 * 60, le=14 * 60, description="Minutes that it is ahead of UTC")


class EmailChange(In):
    """Another address to sign in with. The password shows that it is the owner who asks."""

    email: Email
    password: str = Field(max_length=1024)


class NewAddress(Out):
    """An account and the address it gets with a link."""

    email: str
    was: str


class PasswordChange(In):
    """A new password. current is required when the account already has one."""

    current: str | None = Field(None, max_length=1024)
    new: Password


class MfaSetup(Out):
    """A new authenticator secret. It takes effect once a code confirms it."""

    secret: str
    uri: str = Field(description="otpauth:// address to show as a QR code")


class RecoveryCodes(Out):
    """Single-use codes for when the authenticator is lost. Shown only once."""

    codes: list[str]


class SessionOut(Out):
    """A browser that is signed in."""

    id: uuid.UUID
    ip: str | None
    user_agent: str | None
    created_at: datetime
    last_seen_at: datetime
    current: bool


class InvitationPreview(Out):
    """What an invitation link leads to."""

    organization: str
    organization_id: uuid.UUID
    email: str
    role: str = Field(description="The name of the role, to show")
    invited_by: str | None
    has_account: bool = Field(description="Sign in to accept, instead of creating an account")
    sign_in_url: str | None = Field(
        None,
        description="Where to accept by signing in, when the organization requires single sign-on",
    )


class AcceptIn(In):
    """A new account for an invited person. Omit both when already signed in."""

    name: Name | None = None
    password: Password | None = None


_WINDOW = timedelta(minutes=15)


async def _me(db: AsyncSession, caller: Caller) -> Me:
    """Describe the caller, with the organizations that this session or API key may open."""
    opened = memberships_of(caller).subquery()
    query = (
        select(Organization, opened.c.role, Role.permissions, Role.name)
        .join(opened, opened.c.org_id == Organization.id)
        .outerjoin(Role, (Role.org_id == Organization.id) & (Role.key == opened.c.role))
        .order_by(Organization.name, Organization.id)
    )
    organizations = (await db.execute(query)).all()
    copy = next((org for org, *_ in organizations if "demo" in org.settings), None)
    locked = locked_memberships_of(caller).add_columns(Organization.id, Organization.name)
    locked = (await db.execute(locked.order_by(Organization.name, Organization.id))).all()
    sign_in_urls = await sso_start_urls(db, [org.id for org in locked if org.needs == "sso"])
    return Me(
        id=caller.user.id,
        name=caller.user.name,
        email=caller.user.email,
        has_password=caller.user.password_hash is not None,
        mfa_enabled=caller.user.mfa_enabled,
        utc_offset=caller.user.utc_offset,
        recovery_codes_left=len(caller.user.recovery_codes),
        organizations=[
            OrgAccess(
                id=org.id,
                name=org.name,
                slug=org.slug,
                role=role,
                role_name=name or role.capitalize(),
                permissions=in_order(BUILT_IN_ROLES.get(role) or {P.MEMBER, *(custom or [])}),
                two_step_required=bool(org.settings.get("two_step_required")),
            )
            for org, role, custom, name in organizations
        ],
        locked_organizations=[
            LockedOrg(
                id=org.id, name=org.name, needs=org.needs, sign_in_url=sign_in_urls.get(org.id)
            )
            for org in locked
        ],
        account_locked=bool(caller.session and caller.session.sso_connection_id),
        visit=Visit(until=caller.session.expires_at, to_try=copy.settings["demo"])
        if copy and caller.session
        else None,
    )


def in_order(permissions: Collection[str]) -> list[P]:
    """Return permissions in the order they are declared, without ones that no longer exist."""
    return [p for p in P if p.value in permissions]


async def _sign_in(
    db: AsyncSession, request: Request, response: Response, user: User, how: str
) -> Caller:
    """Start a full session and record it. The caller commits."""
    row = await start_session(db, request, response, user)
    caller = Caller(user, session=row, ip=client_ip(request))
    await accounts.record_for_account(db, caller, "account.signed_in", how=how)
    return caller


@router.get("/auth/status")
async def auth_status(db: Db) -> AuthStatus:
    """Return how people sign in here."""
    from openannotate_server.app import VERSION

    sso = exists().where(
        SsoConnection.enabled,
        SsoConnection.org_id == Organization.id,
        Organization.deleted_at.is_(None),
    )
    space, connection = None, await spaces.connection_of(db)
    if spaces.is_here():
        is_open = connection is not None and connection.enabled
        space = SpaceOut(
            sign_in_url=address_of(connection.id, "start") if is_open else None,
            keeps_data=spaces.keeps_data(),
            settings_url=f"{spaces.HUB}/spaces/{os.environ['SPACE_ID']}/settings",
        )
    return AuthStatus(
        needs_setup=not (visits.places() or connection) and await accounts.no_accounts(db),
        sso=bool(await db.scalar(select(sso))),
        mail=mail.is_configured(),
        public_url=cfg_get("server", "public_url"),
        version=VERSION,
        space=space,
        demo=visits.places() > 0,
    )


@router.post("/auth/setup", status_code=201)
async def set_up(body: SetupIn, request: Request, response: Response, db: Db) -> Me:
    """Create the first account and organization, and sign in. Works only once."""
    reject_other_origins(request)
    if await spaces.connection_of(db):
        raise Problem(409, "already_set_up", "Sign in with Hugging Face instead")
    made = await accounts.add_first_account(
        db,
        name=body.name,
        email=body.email,
        password=body.password,
        organization=body.organization,
    )
    if made is None:
        raise Problem(409, "already_set_up", "OpenAnnotate is set up already. Sign in instead")
    user, organization = made
    caller = await _sign_in(db, request, response, user, "setup")
    record(db, organization.id, caller, "organization.created", organization)
    await db.commit()
    return await _me(db, caller)


@router.post("/auth/visit", status_code=201)
async def visit_demo(request: Request, response: Response, db: Db) -> Me:
    """Open a copy of the public demo. It is deleted when the visitor signs out, or hours later."""
    reject_other_origins(request)
    if not visits.places():
        raise Problem(404, "no_demo", "This is not a public demo. Sign in instead")
    await limit_attempts(db, f"visit:{client_ip(request)}", most=20, per=timedelta(hours=1))
    user = await visits.begin(db)
    row = await start_session(db, request, response, user)
    row.expires_at = datetime.now(UTC) + visits.LASTS
    await db.commit()
    return await _me(db, Caller(user, session=row))


@router.post("/auth/login")
async def log_in(body: LoginIn, request: Request, response: Response, db: Db) -> LoginOut:
    """Sign in with a password. Attempts are limited per account and per address."""
    reject_other_origins(request)
    by_address, by_account = f"login-from:{client_ip(request)}", f"login:{body.email}"
    await limit_attempts(db, by_address, most=100, per=_WINDOW)
    await limit_attempts(db, by_account, most=10, per=_WINDOW)
    user = await accounts.find_person(db, body.email)
    await db.commit()  # gives the connection back while the password is checked
    stored = user.password_hash if user else None
    matches = await asyncio.to_thread(verify_password, body.password, stored)
    if user is None or not matches or user.disabled_at:
        after = BackgroundTask(accounts.record_failed_sign_in, body.email, client_ip(request))
        text = "The email address or the password is wrong"
        raise Problem(401, "wrong_login", text, after=after)
    await uncount_attempt(db, by_address)
    await uncount_attempt(db, by_account)
    if user.mfa_enabled:
        await start_session(db, request, response, user, mfa_pending=True)
    else:
        await _sign_in(db, request, response, user, "password")
    await db.commit()
    return LoginOut(mfa_required=user.mfa_enabled)


async def _require_code(db: AsyncSession, user: User, code: str) -> str:
    """Use up a one-time code, or answer that it is wrong. Guesses are limited per account."""
    key = f"mfa:{user.id}"
    # Three of a million codes are valid at any time, so ten guesses an hour lead nowhere.
    await limit_attempts(db, key, most=10, per=timedelta(hours=1))
    how = await accounts.use_code(db, user.id, code)
    if how is None:
        text = "This code is wrong or was used before. Wait for the next one"
        if not code.strip().isdigit():
            text = "This recovery code is wrong or was used before. Try another one of yours"
        raise Problem(422, "wrong_code", text)
    await uncount_attempt(db, key)
    return how


@router.post("/auth/mfa", status_code=204)
async def confirm_mfa(
    body: CodeIn, caller: Annotated[Caller, Depends(any_session)], db: Db
) -> None:
    """Finish signing in with an authenticator code or a recovery code."""
    if caller.session is None or not caller.session.mfa_pending:
        return
    try:
        how = await _require_code(db, caller.user, body.code)
    except Problem as problem:
        if problem.code == "wrong_code":
            await accounts.record_for_account(db, caller, "account.sign_in_failed", how="code")
            await db.commit()
        raise
    lifetime = timedelta(days=cfg_get("auth", "session_days"))
    caller.session.mfa_pending = False
    caller.session.expires_at = datetime.now(UTC) + lifetime
    await accounts.record_for_account(db, caller, "account.signed_in", how=how)
    await db.commit()


@router.post("/auth/logout", status_code=204)
async def log_out(
    caller: Annotated[Caller, Depends(any_session)], response: Response, db: Db
) -> None:
    """End this session."""
    if caller.session:
        await db.execute(delete(Session).where(Session.id == caller.session.id))
        await db.commit()
    response.delete_cookie(COOKIE, httponly=True, **spaces.cookie_scope())
    spaces.repeat_cookie_for_frames(response)


@router.post("/auth/reset", status_code=204)
async def request_reset(body: ResetRequest, request: Request, db: Db) -> None:
    """Email a link for choosing a new password. The answer is the same without an account."""
    await limit_attempts(db, f"reset-from:{client_ip(request)}", most=30, per=timedelta(hours=1))
    await limit_attempts(db, f"reset:{body.email}", most=5, per=timedelta(hours=1))
    if mail.is_configured():
        payload = {"email": body.email}
        enqueue(db, "account.reset_mail", payload, priority=10, max_attempts=mail.ATTEMPTS)
        await db.commit()


@router.get("/auth/reset/{token}")
async def preview_reset(token: str, db: Db) -> ResetPreview:
    """Return whose password a link changes, or say that the link no longer works."""
    return ResetPreview(email=(await accounts.user_of_reset_token(db, token)).email)


@router.post("/auth/reset/{token}", status_code=204)
async def reset_password(token: str, body: ResetIn, request: Request, db: Db) -> None:
    """Choose a new password with the link from an email. Ends every session of the account."""
    user = await accounts.user_of_reset_token(db, token)
    user.password_hash = await asyncio.to_thread(hash_password, body.password)
    await db.execute(delete(Session).where(Session.user_id == user.id))
    # The link reached the address, so its owner knows the password now, and nobody else does.
    mine = update(Membership).where(Membership.user_id == user.id, Membership.needs_sso)
    await db.execute(mine.values(needs_sso=False))
    # Whoever was locked out for guessing their old password can use the new one.
    await db.execute(delete(RateLimit).where(RateLimit.key == f"login:{user.email}"))
    caller = Caller(user, ip=client_ip(request))
    await accounts.record_for_account(db, caller, "account.password_reset")
    await db.commit()


@router.get("/me")
async def get_me(caller: Me_, db: Db) -> Me:
    """Return the caller, their organizations and their permissions in each."""
    return await _me(db, caller)


@router.patch("/me")
async def update_me(body: MePatch, caller: Person_, db: Db) -> Me:
    """Change the caller's own account."""
    if body.name and body.name != caller.user.name:
        was, caller.user.name = caller.user.name, body.name
        await accounts.record_for_account(db, caller, "account.renamed", was=was, now=body.name)
        await db.commit()
    return await _me(db, caller)


@router.put("/me/clock", status_code=204)
async def set_clock(body: Clock, caller: Me_, db: Db) -> None:
    """Say what time it is for the caller. Their work counts on the day that it is there."""
    caller.user.utc_offset = body.utc_offset
    await db.commit()


async def _require_password(db: AsyncSession, user: User, password: str | None) -> None:
    """Refuse a change to the account without its password. Guesses are limited."""
    key = f"password:{user.id}"
    await limit_attempts(db, key, most=10, per=_WINDOW)
    if not await asyncio.to_thread(verify_password, password or "", user.password_hash):
        raise Problem(422, "wrong_password", "The current password is wrong")
    await uncount_attempt(db, key)


@router.post("/me/email", status_code=204)
async def change_email(body: EmailChange, caller: Person_, db: Db) -> None:
    """Send a link to another address. Opening it makes that the address of the account."""
    if body.email == caller.user.email:
        raise Problem(422, "same_email", "This is the address you have already")
    if caller.user.password_hash is None:
        raise Problem(409, "no_password", "Choose a password first. You sign in with both")
    unproven = (Membership.user_id == caller.user.id, Membership.needs_sso)
    if await db.scalar(select(exists().where(*unproven))):
        raise Problem(
            409,
            "address_not_shown",
            f"Choose a new password with “Forgot your password?” first. The link shows that "
            f"{caller.user.email} is yours",
        )
    await _require_password(db, caller.user, body.password)
    await limit_attempts(db, f"new-email:{caller.user.id}", most=10, per=timedelta(hours=1))
    await accounts.require_free_address(db, body.email)
    if not mail.is_configured():
        raise Problem(
            409,
            "no_mail",
            "This server sends no email, so it cannot check that the address is yours. Whoever "
            "runs it can change it: openannotate-server change-email "
            f"{caller.user.email} {body.email}",
        )
    link = await accounts.new_address_link(db, caller.user, body.email)
    mail.enqueue_mail(db, mail.new_address(body.email, link, name=caller.user.name))
    await db.commit()


@router.get("/auth/email/{token}")
async def preview_new_email(token: str, db: Db) -> NewAddress:
    """Return which address a link gives to which account, or say that it no longer works."""
    user, email = await accounts.user_of_address_token(db, token)
    return NewAddress(email=email, was=user.email)


@router.post("/auth/email/{token}", status_code=204)
async def confirm_new_email(token: str, request: Request, db: Db) -> None:
    """Use the new address from now on. The link reached it, so it belongs to the person."""
    user, email = await accounts.user_of_address_token(db, token)
    await accounts.change_address(db, Caller(user, ip=client_ip(request)), email)
    await db.commit()


async def _end_other_sessions(db: AsyncSession, caller: Caller) -> None:
    others = (Session.user_id == caller.user.id, Session.id != caller.session.id)
    await db.execute(delete(Session).where(*others))


@router.post("/me/password", status_code=204)
async def change_password(body: PasswordChange, caller: Person_, db: Db) -> None:
    """Set a new password and sign out every other session."""
    user = caller.user
    if user.password_hash is not None:
        await _require_password(db, user, body.current)
    user.password_hash = await asyncio.to_thread(hash_password, body.new)
    await _end_other_sessions(db, caller)
    await accounts.record_for_account(db, caller, "account.password_changed")
    await db.commit()


@router.post("/me/mfa")
async def start_mfa(caller: Person_, db: Db) -> MfaSetup:
    """Create an authenticator secret."""
    if caller.user.mfa_enabled:
        raise Problem(
            409, "mfa_on", "Two-step sign-in is on. Turn it off before you set up another device"
        )
    secret = new_totp_secret()
    caller.user.mfa_secret = encrypt(base64.b64encode(secret).decode())
    await db.commit()
    shown = base64.b32encode(secret).decode()
    return MfaSetup(secret=shown, uri=totp_uri(secret, caller.user.email))


@router.post("/me/mfa/enable")
async def enable_mfa(body: CodeIn, caller: Person_, db: Db) -> RecoveryCodes:
    """Turn on two-step sign-in, once a code proves the authenticator works.

    Signs out every other session, because no code was asked for there.
    """
    if caller.user.mfa_enabled:
        raise Problem(409, "mfa_on", "Two-step sign-in is on already")
    if caller.user.mfa_secret is None:
        raise Problem(409, "mfa_not_started", "Scan a new QR code first")
    await _require_code(db, caller.user, body.code)
    codes = accounts.new_recovery_codes()
    caller.user.mfa_enabled = True
    caller.user.recovery_codes = [accounts.hash_recovery_code(c) for c in codes]
    await _end_other_sessions(db, caller)
    await accounts.record_for_account(db, caller, "account.mfa_enabled")
    await db.commit()
    return RecoveryCodes(codes=codes)


@router.post("/me/mfa/disable", status_code=204)
async def disable_mfa(body: CodeIn, caller: Person_, db: Db) -> None:
    """Turn off two-step sign-in."""
    if not caller.user.mfa_enabled:
        return
    await _require_code(db, caller.user, body.code)
    accounts.forget_authenticator(caller.user)
    await accounts.record_for_account(db, caller, "account.mfa_disabled")
    await db.commit()


@router.get("/me/sessions")
async def list_sessions(caller: Person_, db: Db) -> list[SessionOut]:
    """List where the caller is signed in."""
    rows = await db.scalars(
        select(Session)
        .where(
            Session.user_id == caller.user.id,
            Session.expires_at > func.now(),
            Session.mfa_pending.is_(False),
        )
        .order_by(Session.last_seen_at.desc(), Session.id.desc())
    )
    return [
        SessionOut(
            id=row.id,
            ip=row.ip,
            user_agent=row.user_agent,
            created_at=row.created_at,
            last_seen_at=row.last_seen_at,
            current=row.id == caller.session.id,
        )
        for row in rows
    ]


@router.delete("/me/sessions/{session_id}", status_code=204)
async def end_session(session_id: uuid.UUID, caller: Person_, db: Db) -> None:
    """Sign out one of the caller's sessions."""
    row = await db.get(Session, session_id)
    if row is None or row.user_id != caller.user.id:
        raise Problem(404, "not_found", "Session not found")
    await db.delete(row)
    await accounts.record_for_account(db, caller, "account.session_ended")
    await db.commit()


async def _open_invitation(
    db: AsyncSession, token: str, *, lock: bool = False
) -> tuple[Invitation, Organization]:
    """Return the invitation behind a link, or say why the link no longer works."""
    query = select(Invitation).where(Invitation.token_hash == hash_token(token))
    invitation = await db.scalar(query.with_for_update() if lock else query)
    organization = await db.get(Organization, invitation.org_id) if invitation else None
    if invitation is None or organization is None or organization.deleted_at:
        raise Problem(
            404, "invitation_not_found", "This invitation was withdrawn or replaced by a newer one"
        )
    if invitation.accepted_at:
        raise Problem(410, "invitation_used", "This invitation was accepted already. Sign in")
    if invitation.expires_at < datetime.now(UTC):
        raise Problem(410, "invitation_expired", "This invitation has expired. Ask for a new one")
    return invitation, organization


@router.get("/invitations/{token}")
async def preview_invitation(token: str, db: Db) -> InvitationPreview:
    """Return what an invitation is for. The token in the link is the permission."""
    invitation, organization = await _open_invitation(db, token)
    inviter = await db.get(User, invitation.invited_by) if invitation.invited_by else None
    custom = select(Role.name).where(Role.org_id == organization.id, Role.key == invitation.role)
    needs_sso = invitation.role != "owner" and organization.settings.get("sso_required")
    urls = await sso_start_urls(db, [organization.id]) if needs_sso else {}
    return InvitationPreview(
        organization=organization.name,
        organization_id=organization.id,
        email=invitation.email,
        role=await db.scalar(custom) or invitation.role.capitalize(),
        invited_by=inviter.name if inviter else None,
        has_account=await accounts.find_person(db, invitation.email) is not None,
        sign_in_url=urls.get(organization.id),
    )


async def _signed_in(request: Request, db: AsyncSession) -> Caller | None:
    """Return who is signed in on a page that also works for people who are not."""
    try:
        return await signed_in_person(await current_caller(await any_session(request, db)))
    except Problem as problem:
        if problem.status_code == 401:
            return None
        raise


@router.post("/invitations/{token}/accept")
async def accept_invitation(
    token: str, body: AcceptIn, request: Request, response: Response, db: Db
) -> Me:
    """Join the organization, creating an account and signing in when needed."""
    reject_other_origins(request)
    caller = await _signed_in(request, db)
    invitation, organization = await _open_invitation(db, token, lock=True)
    if caller and caller.user.email != invitation.email:
        raise Problem(
            403,
            "wrong_account",
            f"This invitation is for {invitation.email}, and you are signed in as "
            f"{caller.user.email}. Sign out, then open the link again",
        )
    if caller is None:
        caller = await _join_as_new_person(db, request, response, invitation.email, body)
    projects = [uuid.UUID(p) for p in invitation.project_ids]
    await accounts.add_membership(
        db, organization.id, caller.user.id, invitation.role, projects, invitation.team
    )
    invitation.accepted_at = datetime.now(UTC)
    record(db, organization.id, caller, "member.joined", caller.user, role=invitation.role)
    await db.commit()
    return await _me(db, caller)


async def _join_as_new_person(
    db: AsyncSession, request: Request, response: Response, email: str, body: AcceptIn
) -> Caller:
    """Create the account of an invited person and sign them in."""
    has_account = Problem(409, "sign_in_first", f"{email} has an account. Sign in to accept")
    if await accounts.find_person(db, email):
        raise has_account
    if body.name is None or body.password is None:
        raise Problem(422, "invalid", "Enter your name and choose a password")
    password_hash = await asyncio.to_thread(hash_password, body.password)
    user = await accounts.add_person(db, email=email, name=body.name, password_hash=password_hash)
    if user is None:
        raise has_account
    return await _sign_in(db, request, response, user, "invitation")
