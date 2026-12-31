"""Forgetting a person: what tells who somebody was goes, and what they did stays.

Their account becomes "Former member" with a number. The labels, the reports and the audit log refer
to it, so they stay complete and say that name.
"""

import json
import re
from dataclasses import dataclass

from sqlalchemy import ColumnElement, cast, delete, func, or_, select, text, true, update
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import InstrumentedAttribute
from sqlalchemy.types import Text

from openannotate_server import accounts
from openannotate_server.accounts import Refused
from openannotate_server.auth import Caller
from openannotate_server.db import session
from openannotate_server.errors import Problem
from openannotate_server.events import record
from openannotate_server.models import (
    ApiKey,
    AuditEvent,
    Base,
    ExternalIdentity,
    Invitation,
    Job,
    Membership,
    Organization,
    RateLimit,
    Report,
    Session,
    User,
    WebhookDelivery,
)
from openannotate_server.security import decrypt

NAME = "Former member"
_LOCK = 0x0A11D0  # next to the one in accounts.py, so that two people never get one number


@dataclass
class _Plan:
    user: User
    organizations: list[Organization]
    keys: list[ApiKey]  # that work and that they made, or that act as them


async def _plan(db: AsyncSession, email: str) -> _Plan:
    """Return what there is of somebody. Holds their organizations until the caller is done.

    Raises:
        Refused: If there is no such account, or an organization would have no owner.
    """
    user = await accounts.find_person(db, email.strip(), lock=True)
    if user is None:
        raise Refused(f"There is no account for {email}")
    belongs = select(Membership).where(Membership.user_id == user.id).order_by(Membership.org_id)
    organizations = []
    for membership in (await db.scalars(belongs)).all():
        organization = await accounts.lock_organization(db, membership.org_id)
        organizations.append(organization)
        if membership.role == "owner" and organization.deleted_at is None:
            try:
                await accounts.keep_an_owner(db, organization.id, user)
            except Problem as exc:
                raise Refused(
                    f"{user.name} is the only owner of {organization.name}. Make somebody else an "
                    "owner first, or delete that organization"
                ) from exc
    keys = select(ApiKey).where(
        or_(ApiKey.user_id == user.id, ApiKey.created_by == user.id), ApiKey.revoked_at.is_(None)
    )
    return _Plan(user, organizations, list(await db.scalars(keys.order_by(ApiKey.id))))


async def what_goes(email: str) -> str:
    """Return what forget_person would do, for whoever has to decide. Changes nothing."""
    async with session() as db:
        plan = await _plan(db, email)
    places = ", ".join(o.name for o in plan.organizations) or "no organization"
    keys = ", ".join(k.name for k in plan.keys) or "none"
    return f"""\
This forgets {plan.user.name} ({plan.user.email}), and cannot be undone.

Goes:
  name and address, which become "{NAME}" with a number, in the audit log too
  password, two-step sign-in, sessions, connected sign-ins and open invitations
  membership of: {places}
  API keys, which stop working at once: {keys}
  work they have open, which returns to the queue
Stays:
  their labels, comments and times, and the numbers in reports
  what people wrote into comments, instructions and names, and what is in labeled data
  files that were downloaded or exported before, and your backups"""


def _without(
    column: ColumnElement[str] | InstrumentedAttribute, words: list[str], label: str
) -> ColumnElement[str]:
    """Return a text in which these words are replaced, but not where they are part of others."""
    any_of = "|".join(re.escape(word) for word in words)
    # In JSON, a letter after a backslash is a line break or a tab and not part of a word.
    pattern = rf"(?:(?<![\w.+-])|(?<=\\[nrt]))(?:{any_of})(?![\w-]|\.\w)"
    return func.regexp_replace(column, pattern, label, "gi")


def _has(column: ColumnElement[str], words: list[str]) -> ColumnElement[bool]:
    return or_(*(func.strpos(func.lower(column), word.lower()) > 0 for word in words))


async def _former(db: AsyncSession, user: User) -> tuple[list[str], list[str], list[str]]:
    """Return their addresses, those of them that nobody else has now, and their names.

    What labels made elsewhere call them is a name too.
    """
    changes = await db.execute(
        select(AuditEvent.action, AuditEvent.detail).where(
            AuditEvent.actor_id == user.id,
            AuditEvent.action.in_(["account.email_changed", "account.renamed"]),
        )
    )
    called = await db.scalars(select(User.name).where(User.member_id == user.id))
    addresses, names = {user.email}, {user.name, *called}
    for action, detail in changes:
        words = addresses if action == "account.email_changed" else names
        words |= {detail[key] for key in ("was", "now") if detail.get(key)}
    others = await db.scalars(
        select(User.email).where(User.email.in_(addresses), User.id != user.id)
    )
    return sorted(addresses), sorted(addresses - set(others)), sorted(names)


async def _replace(
    db: AsyncSession,
    model: type[Base],
    column: InstrumentedAttribute,
    words: list[str],
    label: str,
    where: ColumnElement[bool] | None = None,
) -> None:
    """Replace words in a column of text or JSON."""
    is_json = isinstance(column.type, JSONB)
    said = cast(column, Text) if is_json else column
    words = [json.dumps(w, ensure_ascii=False)[1:-1] for w in words] if is_json else words
    new = _without(said, words, label)
    await db.execute(
        update(model)
        .where(_has(said, words), true() if where is None else where)
        .values({column: cast(new, JSONB) if is_json else new})
        .execution_options(synchronize_session=False)
    )


async def _forget_mail(db: AsyncSession, addresses: list[str]) -> None:
    """Delete what was sent to them. The queue keeps it encrypted, so it has to be opened."""
    sent = await db.execute(select(Job.id, Job.payload).where(Job.kind == "mail.send"))
    theirs = [
        id_
        for id_, payload in sent
        if json.loads(decrypt(payload["sealed"].encode()))["to"].lower() in addresses
    ]
    await db.execute(delete(Job).where(Job.id.in_(theirs)))


async def forget_person(email: str) -> str:
    """Forget somebody everywhere on this server. Returns what they are called from then on.

    Raises:
        Refused: If there is no such account, or an organization would have no owner.
    """
    async with session() as db:
        await db.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _LOCK})
        plan = await _plan(db, email)
        user = plan.user
        for key in plan.keys:
            await accounts.revoke_key(db, Caller(user), key)
        returned = {
            o.id: (await accounts.end_membership(db, o.id, user.id)).returned
            for o in plan.organizations
        }
        # Also where they are no longer, because the entries about them change there as well.
        logs = select(AuditEvent.org_id).where(
            or_(AuditEvent.actor_id == user.id, AuditEvent.target_id == user.id)
        )
        for org_id in returned.keys() | set(await db.scalars(logs.distinct())):
            detail = {"returned_tasks": returned.get(org_id, 0), "by": "command line"}
            record(db, org_id, Caller(user), "account.forgotten", user, **detail)
        await db.flush()

        addresses, only_theirs, names = await _former(db, user)
        number = await db.scalar(select(func.count()).where(User.email.like(f"{NAME.lower()} %")))
        label = f"{NAME} {(number or 0) + 1}"
        await _forget_mail(db, only_theirs)

        # Own events tell by the id who it was; the others only by the address.
        own = AuditEvent.actor_id == user.id
        personal = select(ApiKey.id).where(ApiKey.user_id == user.id)
        about = or_(
            AuditEvent.target_id == user.id,
            AuditEvent.target_id.in_(personal),
            AuditEvent.detail["user_id"].astext == str(user.id),
        )
        await _replace(db, AuditEvent, AuditEvent.detail, addresses, label, own)
        await _replace(db, AuditEvent, AuditEvent.detail, only_theirs, label)
        await _replace(db, AuditEvent, AuditEvent.detail, names, label, about)
        await _replace(db, AuditEvent, AuditEvent.actor, only_theirs, label)
        await db.execute(update(AuditEvent).where(own).values(actor=label, ip=None))

        for column in (Job.payload, Job.result, Job.message, Job.error):
            await _replace(db, Job, column, only_theirs, label)
        # The people of an import are in the job with their ids, and errors say names.
        for column in (Job.payload, Job.result):
            with_id = func.strpos(cast(column, Text), str(user.id)) > 0
            await _replace(db, Job, column, names, label, with_id)
        await _replace(db, Job, Job.error, names, label, Job.created_by == user.id)
        await _replace(db, Report, Report.result, only_theirs, label)
        sent_by = WebhookDelivery.payload["sent_by"].astext.in_(names)
        await _replace(db, WebhookDelivery, WebhookDelivery.payload, names, label, sent_by)
        # What they were called in labels made elsewhere.
        is_theirs = or_(func.lower(User.name).in_(only_theirs), User.member_id == user.id)
        named = User.named_in.is_not(None) & is_theirs
        await db.execute(update(User).where(named).values(name=label))

        await db.execute(delete(Invitation).where(func.lower(Invitation.email).in_(only_theirs)))
        for model in (Session, ExternalIdentity, ApiKey):
            await db.execute(delete(model).where(model.user_id == user.id))
        counted = [f"{what}:{a}" for what in ("login", "reset") for a in addresses]
        counted += [f"mfa:{user.id}"]
        await db.execute(delete(RateLimit).where(RateLimit.key.in_(counted)))

        accounts.forget_authenticator(user)
        # Nobody can sign in or be invited with an address that has spaces.
        user.name, user.email = label, label.lower()
        user.password_hash = user.mfa_last_step = user.last_seen_at = None
        user.disabled_at = func.now()
        await db.commit()
    return label
