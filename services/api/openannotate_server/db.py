"""Database engine and sessions."""

import re
from collections.abc import AsyncIterator
from functools import cache
from uuid import uuid4

from sqlalchemy.exc import DBAPIError
from sqlalchemy.exc import TimeoutError as NoneFree
from sqlalchemy.ext.asyncio import (
    AsyncEngine,
    AsyncSession,
    async_sessionmaker,
    create_async_engine,
)
from sqlalchemy.pool import NullPool

from openannotate_server.config import cfg_get


def database_url() -> str:
    """Return the configured database URL with the asyncpg driver.

    Raises:
        RuntimeError: If DATABASE_URL is empty and no embedded database was started, or if it is
            not written as such an address has to be.
    """
    url = cfg_get("database", "url")
    if not url:
        raise RuntimeError("DATABASE_URL is not set; `openannotate-server up` starts a database")
    scheme, rest = str(url).split("://", 1)
    if scheme.split("+")[0] not in ("postgresql", "postgres"):
        raise RuntimeError(f"DATABASE_URL must be a postgresql:// URL, not {scheme}://")
    # The first @ ends the password. What is left of it would be taken for the host, and be logged.
    if re.match(r"[^?]*@[^?]*@", rest):
        raise RuntimeError("The password in DATABASE_URL has an @. Write it as %40 there")
    # Hosted databases hand out libpq's name for this option; asyncpg calls it ssl.
    rest = re.sub(r"([?&])sslmode=", r"\1ssl=", rest)
    return f"postgresql+asyncpg://{rest}"


@cache
def engine() -> AsyncEngine:
    """Return the engine of this process, created on first use."""
    if cfg_get("database", "pgbouncer"):
        # In transaction mode a prepared statement may meet a different server connection. And
        # PgBouncer refuses settings that it does not know.
        return create_async_engine(
            database_url(),
            poolclass=NullPool,
            connect_args={
                "server_settings": {"application_name": "openannotate"},
                "statement_cache_size": 0,
                "prepared_statement_name_func": lambda: f"oa_{uuid4()}",
            },
        )
    settings = {
        "application_name": "openannotate",
        "jit": "off",  # it only slows short queries
        # After a few runs Postgres would use one plan for all values, but projects have ten tasks
        # or a million, and a rare tag needs another index than a common one.
        "plan_cache_mode": "force_custom_plan",
    }
    size = cfg_get("database", "pool_size")
    return create_async_engine(
        database_url(),
        pool_size=size,
        max_overflow=size,
        pool_pre_ping=True,
        pool_recycle=1800,
        connect_args={"server_settings": settings},
    )


async def why_away() -> BaseException | None:
    """Return why the database cannot be reached, or None when it answers."""
    try:
        async with engine().connect():
            return None
    except TimeoutError:  # it has no words of its own
        return TimeoutError("it took too long")
    except NoneFree:
        return TimeoutError("every connection of this process is in use")
    except DBAPIError as exc:
        return (exc.orig and exc.orig.__cause__) or exc
    except OSError as exc:
        return exc


@cache
def _factory() -> async_sessionmaker[AsyncSession]:
    return async_sessionmaker(engine(), expire_on_commit=False)


def session() -> AsyncSession:
    """Open a session outside a request, to use with `async with`."""
    return _factory()()


async def get_db() -> AsyncIterator[AsyncSession]:
    """Provide the session of a request. Handlers commit; anything uncommitted rolls back."""
    async with session() as db:
        yield db
