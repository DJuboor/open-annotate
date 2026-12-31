"""Signing in: sessions for browsers, API keys for programs."""

import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from typing import Annotated
from urllib.parse import urlsplit

from fastapi import Depends, Request, Response
from sqlalchemy import case, func, select, update
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from openannotate_server import spaces
from openannotate_server.config import cfg_get
from openannotate_server.db import get_db
from openannotate_server.errors import Problem
from openannotate_server.models import ApiKey, RateLimit, Session, User
from openannotate_server.security import hash_token, new_token

COOKIE = "oa_session"
KEY_PREFIX = "oa_"
_SAFE = {"GET", "HEAD", "OPTIONS"}
_TOUCH = timedelta(minutes=5)  # how stale last_seen_at may get, so reads do not write


@dataclass(frozen=True)
class Caller:
    """Who sent a request. Exactly one of session and api_key is set."""

    user: User
    session: Session | None = None
    api_key: ApiKey | None = None
    ip: str | None = None


def client_ip(request: Request) -> str | None:
    """Return the address of the client. uvicorn applies X-Forwarded-For from trusted proxies."""
    return request.client.host if request.client else None


def reject_other_origins(request: Request) -> None:
    """Refuse writes that another site makes with the visitor's cookie."""
    origin = request.headers.get("origin")
    if request.method in _SAFE or origin is None:
        return
    allowed = {request.headers.get("host"), urlsplit(cfg_get("server", "public_url")).netloc}
    if urlsplit(origin).netloc not in allowed:
        raise Problem(
            403,
            "wrong_origin",
            f"This request came from {origin}, which is not the address of this installation. If "
            "people open it there, set server.public_url to that address",
        )


async def start_session(
    db: AsyncSession,
    request: Request,
    response: Response,
    user: User,
    *,
    mfa_pending: bool = False,
    sso_connection_id: uuid.UUID | None = None,
) -> Session:
    """Sign a user in. The caller commits."""
    token, now = new_token(), datetime.now(UTC)
    lifetime = timedelta(days=cfg_get("auth", "session_days"))
    row = Session(
        user_id=user.id,
        token_hash=hash_token(token),
        mfa_pending=mfa_pending,
        sso_connection_id=sso_connection_id,
        ip=client_ip(request),
        user_agent=(request.headers.get("user-agent") or "")[:400],
        # A half-finished sign-in should not stay open for days.
        expires_at=now + (timedelta(minutes=10) if mfa_pending else lifetime),
    )
    db.add(row)
    if not mfa_pending:
        user.last_seen_at = now
    response.set_cookie(
        COOKIE,
        token,
        max_age=int(lifetime.total_seconds()),
        httponly=True,
        **spaces.cookie_scope(),
    )
    spaces.repeat_cookie_for_frames(response)
    return row


async def _by_api_key(db: AsyncSession, token: str, ip: str | None) -> Caller:
    now = datetime.now(UTC)
    found = (
        await db.execute(
            select(ApiKey, User)
            .join(User, User.id == ApiKey.user_id)
            .where(ApiKey.token_hash == hash_token(token), ApiKey.revoked_at.is_(None))
        )
    ).one_or_none()
    if found is None or (found.ApiKey.expires_at and found.ApiKey.expires_at < now):
        raise Problem(401, "bad_api_key", "This API key is not valid")
    key, user = found
    if user.disabled_at:
        raise Problem(401, "account_disabled", "The account behind this API key is disabled")
    if key.last_used_at is None or now - key.last_used_at > _TOUCH:
        await db.execute(update(ApiKey).where(ApiKey.id == key.id).values(last_used_at=now))
        await db.commit()
    return Caller(user, api_key=key, ip=ip)


async def any_session(request: Request, db: Annotated[AsyncSession, Depends(get_db)]) -> Caller:
    """Return the caller, even when they still owe a one-time code. Only sign-in uses this."""
    # The proxy of a private Space wants the other header for a token of Hugging Face.
    if key := request.headers.get("x-api-key"):
        return await _by_api_key(db, key.strip(), client_ip(request))
    header = request.headers.get("authorization", "")
    if header.lower().startswith("bearer "):
        return await _by_api_key(db, header[7:].strip(), client_ip(request))
    token = request.cookies.get(COOKIE)
    if not token:
        raise Problem(401, "not_signed_in", "Sign in to continue")
    reject_other_origins(request)
    now = datetime.now(UTC)
    found = (
        await db.execute(
            select(Session, User)
            .join(User, User.id == Session.user_id)
            .where(Session.token_hash == hash_token(token), Session.expires_at > now)
        )
    ).one_or_none()
    if found is None or found.User.disabled_at:
        raise Problem(401, "not_signed_in", "Your session has ended. Sign in again")
    current, user = found
    if now - current.last_seen_at > _TOUCH:
        await db.execute(update(Session).where(Session.id == current.id).values(last_seen_at=now))
        await db.execute(update(User).where(User.id == user.id).values(last_seen_at=now))
        await db.commit()
    return Caller(user, session=current, ip=client_ip(request))


async def current_caller(caller: Annotated[Caller, Depends(any_session)]) -> Caller:
    """Return the caller once they are fully signed in."""
    if caller.session and caller.session.mfa_pending:
        raise Problem(401, "mfa_required", "Enter the code from your authenticator app")
    return caller


async def signed_in_person(caller: Annotated[Caller, Depends(current_caller)]) -> Caller:
    """Return somebody who signed in with a password, for changes to the account itself.

    An account can belong to several organizations. A key or an identity provider speaks for one
    of them, so neither may touch what opens the others.
    """
    if caller.session is None:
        raise Problem(403, "needs_sign_in", "API keys cannot do this. Sign in to the app instead")
    if caller.session.sso_connection_id:
        raise Problem(
            403,
            "needs_password_session",
            "This concerns your whole account, so SSO is not enough. Sign out, then sign in with "
            "your password",
        )
    return caller


async def limit_attempts(db: AsyncSession, key: str, *, most: int, per: timedelta) -> None:
    """Count an attempt and refuse it when the window already holds too many.

    The count commits at once, so failed attempts count even though their request rolls back.
    """
    now = func.now()
    fresh = RateLimit.resets_at <= now
    count, resets_at = (
        await db.execute(
            insert(RateLimit)
            .values(key=key, count=1, resets_at=now + per)
            .on_conflict_do_update(
                index_elements=[RateLimit.key],
                set_={
                    "count": case((fresh, 1), else_=RateLimit.count + 1),
                    "resets_at": case((fresh, now + per), else_=RateLimit.resets_at),
                },
            )
            .returning(RateLimit.count, RateLimit.resets_at)
        )
    ).one()
    await db.commit()
    if count > most:
        wait = max(1, int((resets_at - datetime.now(UTC)).total_seconds()))
        raise Problem(
            429,
            "too_many_attempts",
            f"Too many attempts. Try again in {wait // 60 + 1} minutes",
            headers={"Retry-After": str(wait)},
        )


async def uncount_attempt(db: AsyncSession, key: str) -> None:
    """Take back a counted attempt that succeeded, so only failures use up the limit."""
    await db.execute(
        update(RateLimit)
        .where(RateLimit.key == key, RateLimit.count > 0)
        .values(count=RateLimit.count - 1)
    )
