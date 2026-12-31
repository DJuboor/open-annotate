"""Single sign-on: whom a provider may let in, and as which account.

oidc.py and saml.py check what a provider says. This module decides what it means here:

    - A provider vouches for people in its own organization only. Whoever runs one can make it
      say anything, including the email address of somebody in another organization. So a session
      it starts opens its organization and no other (access.memberships_of), and cannot change
      the account (auth.signed_in_person).
    - A person is (connection, subject), where the subject is the provider's permanent id. The
      email address only finds the account the first time. Later it may change, or be given to
      somebody else.
"""

import base64
import json
import time
import uuid
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from enum import StrEnum
from typing import Any

from pydantic import TypeAdapter, ValidationError
from sqlalchemy import delete, func, select, update
from sqlalchemy.dialects.postgresql import array, insert
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import accounts, spaces
from openannotate_server.auth import Caller, limit_attempts
from openannotate_server.config import cfg_get
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.models import (
    AuditEvent,
    ExternalIdentity,
    Invitation,
    Membership,
    Organization,
    SsoConnection,
    User,
)
from openannotate_server.schemas import Email
from openannotate_server.security import sign, verify_signature

_LONGEST_SUBJECT = ExternalIdentity.subject.type.length


class Refusal(StrEnum):
    """Why signing in failed. The sign-in page explains these, the audit log has the details."""

    UNAVAILABLE = "unavailable"  # the provider was removed or turned off here
    UNREACHABLE = "unreachable"  # the provider does not answer
    MISCONFIGURED = "misconfigured"  # the provider does not accept this app, or sends too little
    DENIED = "denied"  # the provider refused, or the person cancelled there
    EXPIRED = "expired"  # took too long, was used before, or began in another browser
    INVALID = "invalid"  # the answer failed a security check
    EMAIL_MISSING = "email_missing"  # the provider sent no email address
    EMAIL_UNVERIFIED = "email_unverified"  # the provider has not verified the address
    EMAIL_NOT_ALLOWED = "email_not_allowed"  # the address is outside the allowed domains
    NOT_INVITED = "not_invited"  # only people with an invitation may join
    ACCOUNT_DISABLED = "account_disabled"  # the account is disabled here
    ACCOUNT_CONFLICT = "account_conflict"  # the address belongs to another person's account
    TOO_MANY_ATTEMPTS = "too_many_attempts"


class Refused(Exception):
    """Signing in failed. The browser gets the refusal, administrators also the detail."""

    def __init__(self, refusal: Refusal, detail: str, *, email: str | None = None) -> None:
        super().__init__(detail)
        self.refusal = refusal
        self.email = email  # whose sign-in it was, once the provider has said


@dataclass(frozen=True)
class Person:
    """Somebody as an identity provider describes them, after its answer was checked."""

    subject: str
    email: str
    name: str | None = None


# --- Signed values that travel through the browser ---------------------------------------


def seal(purpose: str, data: dict[str, Any], *, seconds: int) -> str:
    """Return data that a browser can carry and not change. It can read it, though."""
    text = json.dumps(data | {"expires": int(time.time()) + seconds}, separators=(",", ":"))
    body = base64.urlsafe_b64encode(text.encode()).decode()
    return f"{body}.{sign(f'sso-{purpose}', body)}"


def unseal(purpose: str, sealed: str) -> dict[str, Any] | None:
    """Return the data of `seal`, or None when it expired or somebody changed it."""
    body, _, signature = sealed.partition(".")
    # A signature is ASCII; comparing anything else in constant time raises.
    if not signature.isascii() or not verify_signature(f"sso-{purpose}", body, signature):
        return None
    data = json.loads(base64.urlsafe_b64decode(body))
    return data if data["expires"] > time.time() else None


# --- Email addresses ---------------------------------------------------------------------


def clean_email(email: str) -> str | None:
    """Return an address the way accounts store it, or None when it is not one."""
    try:
        return TypeAdapter(Email).validate_python(email)
    except ValidationError:
        return None


def domain_of(email: str) -> str:
    """Return what follows the @ of a clean address."""
    return email.rpartition("@")[2]


# --- From a person at the provider to an account here -------------------------------------


async def admit(
    db: AsyncSession, connection: SsoConnection, person: Person, ip: str | None
) -> User:
    """Return the account of somebody the provider vouched for, creating it when needed.

    They become a member of the organization if they are not one yet. The caller commits.

    Raises:
        Refused: If they may not enter.
    """
    if not 0 < len(person.subject) <= _LONGEST_SUBJECT or not person.subject.isprintable():
        raise Refused(Refusal.INVALID, f"{person.subject[:80]!r} cannot be used as a subject")
    email = clean_email(person.email)
    if email is None:
        raise Refused(Refusal.EMAIL_MISSING, f"{person.email!r} is not an email address")
    if connection.domains and domain_of(email) not in connection.domains:
        allowed = ", ".join(connection.domains)
        detail = f"{email} is outside the allowed domains: {allowed}"
        raise Refused(Refusal.EMAIL_NOT_ALLOWED, detail, email=email)
    user = await db.scalar(
        select(User)
        .join(ExternalIdentity, ExternalIdentity.user_id == User.id)
        .where(
            ExternalIdentity.connection_id == connection.id,
            ExternalIdentity.subject == person.subject,
        )
    )
    if user is None:
        user = await _first_sign_in(db, connection, person, email)
    _refuse_disabled(user)
    caller = Caller(user, ip=ip)
    await _join(db, connection, caller, email, is_maker=spaces.is_maker(connection, person.subject))
    record(db, connection.org_id, caller, "sso.signed_in", connection, email=email)
    return user


def _refuse_disabled(user: User) -> None:
    if user.disabled_at:
        raise Refused(Refusal.ACCOUNT_DISABLED, f"{user.email} is disabled", email=user.email)


async def _first_sign_in(
    db: AsyncSession, connection: SsoConnection, person: Person, email: str
) -> User:
    """Find or create the account of an address and link it to the provider's subject."""
    name = "".join(c for c in person.name or "" if c.isprintable()).strip()[:200]
    name = name or email.partition("@")[0]
    await accounts.add_person(db, email=email, name=name, password_hash=None)
    # The lock makes two sign-ins with the same address wait for each other.
    user = await accounts.find_person(db, email, lock=True)
    if user is None:
        raise Refused(Refusal.ACCOUNT_CONFLICT, f"{email} is a service account", email=email)
    _refuse_disabled(user)
    await _refuse_second_subject(db, connection, person, user)
    await db.execute(
        insert(ExternalIdentity)
        .values(connection_id=connection.id, subject=person.subject, user_id=user.id)
        .on_conflict_do_nothing()
    )
    return user


async def _refuse_second_subject(
    db: AsyncSession, connection: SsoConnection, person: Person, user: User
) -> None:
    """Refuse an address that somebody else at the same provider already signs in with.

    Companies give the address of a person who left to somebody new, and some providers let
    people edit their own. Either way the new person must not get the account of the other one.
    An administrator settles it by removing the member, which unlinks the old subject here.
    """
    others = (
        ExternalIdentity.connection_id == connection.id,
        ExternalIdentity.user_id == user.id,
        ExternalIdentity.subject != person.subject,
    )
    if not await db.scalar(select(select(ExternalIdentity).where(*others).exists())):
        return
    if await db.get(Membership, (connection.org_id, user.id)):
        raise Refused(
            Refusal.ACCOUNT_CONFLICT,
            f"{user.email} already signs in as another subject than {person.subject!r}. If it is "
            "the same person, remove the member, then have them sign in again",
            email=user.email,
        )
    await db.execute(delete(ExternalIdentity).where(*others))


async def _join(
    db: AsyncSession, connection: SsoConnection, caller: Caller, email: str, *, is_maker: bool
) -> None:
    """Make somebody a member, with the role and projects they were invited to, if they were.

    Whoever made the Space that this runs in is an owner of its organization.
    """
    org_id = connection.org_id
    pending = await db.scalars(
        update(Invitation)
        .where(
            Invitation.org_id == org_id,
            func.lower(Invitation.email) == email,
            Invitation.accepted_at.is_(None),
            Invitation.expires_at > func.now(),
        )
        .values(accepted_at=func.now())
        .returning(Invitation)
    )
    invitations = sorted(pending, key=lambda i: i.id)
    role = invitations[-1].role if invitations else connection.default_role
    role = "owner" if is_maker else role
    if not role and not await db.get(Membership, (org_id, caller.user.id)):
        raise Refused(Refusal.NOT_INVITED, f"{email} was not invited", email=email)
    projects = [uuid.UUID(p) for i in invitations for p in i.project_ids]
    team = invitations[-1].team if invitations else None
    if await accounts.add_membership(db, org_id, caller.user.id, role, projects, team):
        membership = await db.get_one(Membership, (org_id, caller.user.id))
        membership.needs_sso = caller.user.password_hash is not None
        record(db, org_id, caller, "member.joined", caller.user, role=role, via=connection.name)


_REFUSALS_PER_HOUR = 100  # of one provider in the audit log, because anybody can cause them
# These say something about one attempt and nothing about the settings or the person.
_NOT_RECORDED = (Refusal.EXPIRED, Refusal.TOO_MANY_ATTEMPTS)


async def record_refused(
    connection_id: uuid.UUID, refused: Refused, detail: str, ip: str | None
) -> None:
    """Put a sign-in that failed into the audit log, with what an administrator can fix. Commits."""
    if refused.refusal in _NOT_RECORDED:
        return
    async with session() as db:
        connection = await db.get(SsoConnection, connection_id)
        if connection is None:
            return
        try:
            key, hour = f"sso-refused:{connection_id}", timedelta(hours=1)
            await limit_attempts(db, key, most=_REFUSALS_PER_HOUR, per=hour)
        except Problem:
            return
        # Who it was is only a claim until they are let in, so no account is named.
        event = AuditEvent(
            org_id=connection.org_id,
            actor=refused.email or "Somebody",
            action="sso.sign_in_failed",
            target_type=SsoConnection.__tablename__,
            target_id=connection.id,
            detail={"reason": refused.refusal.value, "detail": detail[:1500]},
            ip=ip,
        )
        db.add(event)
        await db.commit()


# --- Finding the provider of an address ----------------------------------------------------


def address_of(connection_id: uuid.UUID, step: str) -> str:
    """Return the public address of a step. Providers know these, so they must not vary."""
    public_url = str(cfg_get("server", "public_url")).rstrip("/")
    return f"{public_url}/api/v1/auth/sso/{connection_id}/{step}"


async def sso_start_urls(db: AsyncSession, org_ids: Iterable[uuid.UUID]) -> dict[uuid.UUID, str]:
    """Return where the people of each organization sign in, for those that have a provider."""
    rows = await db.execute(
        select(SsoConnection.org_id, SsoConnection.id)
        .where(SsoConnection.org_id.in_(list(org_ids)), SsoConnection.enabled)
        .order_by(SsoConnection.id.desc())  # so the oldest one is what remains
    )
    return {org_id: address_of(id_, "start") for org_id, id_ in rows}


def claim_domains(domains: list[str], before: dict[str, Any]) -> dict[str, Any]:
    """Return the domains of a connection with the time each was first listed."""
    now = datetime.now(UTC).isoformat()
    return {domain: before.get(domain, now) for domain in domains}


async def first_claims(db: AsyncSession, domains: Iterable[str]) -> dict[str, uuid.UUID]:
    """Return which provider people are sent to for each of these domains.

    Nobody proves that they own a domain, and two organizations may both list it: a company with
    two teams, or somebody who wants its people to type passwords into a page of their own. The
    provider that listed the domain first keeps it, so adding a domain never redirects people who
    already sign in somewhere else. The later one still works through its own link (start_url),
    and its settings say so. Even a wrong answer here only sends somebody to the wrong page: it
    cannot open another organization, as the top of this module explains.
    """
    wanted = list(domains)
    if not wanted:
        return {}
    rows = await db.execute(
        select(SsoConnection.id, SsoConnection.domains)
        .join(Organization, Organization.id == SsoConnection.org_id)
        .where(
            SsoConnection.enabled,
            SsoConnection.domains.has_any(array(wanted)),
            Organization.deleted_at.is_(None),
        )
    )
    claims = [(listed[d], id_, d) for id_, listed in rows for d in wanted if d in listed]
    return {domain: id_ for _, id_, domain in sorted(claims, reverse=True)}
