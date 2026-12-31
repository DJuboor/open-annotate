"""Brings the database up to date."""

import logging

from alembic import command
from alembic.config import Config
from alembic.script.revision import ResolutionError
from alembic.util import CommandError
from sqlalchemy import Connection, text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.ext.asyncio import AsyncConnection

from openannotate_server.db import engine
from openannotate_server.items import HAS_TEXT, ITEM_TEXT

log = logging.getLogger(__name__)

_LOCK = 0x0A11CE  # any number, as long as nothing else in the database uses it
_NOT_ALLOWED = "42501"


def alembic_config(connection: Connection) -> Config:
    """Return the Alembic settings, bound to an open connection."""
    config = Config()
    config.set_main_option("script_location", "openannotate_server:migrations")
    config.attributes["connection"] = connection
    return config


# These find items by part of their key or text. They need the pg_trgm extension, which the
# embedded Postgres lacks. Without them the same searches work, but read every item.
SEARCH_INDEXES = {
    "ix_items_key_search": "(key gin_trgm_ops)",
    "ix_items_content_search": f"(({ITEM_TEXT}) gin_trgm_ops) WHERE {HAS_TEXT}",
}


async def _add_search_indexes(connection: AsyncConnection) -> None:
    """Add the indexes for searching inside words, where Postgres has the extension for them."""
    available = "SELECT 1 FROM pg_available_extensions WHERE name = 'pg_trgm'"
    if not await connection.scalar(text(available)):
        return
    try:
        await connection.exec_driver_sql("CREATE EXTENSION IF NOT EXISTS pg_trgm")
        for name, what in SEARCH_INDEXES.items():
            sql = f"CREATE INDEX IF NOT EXISTS {name} ON items USING gin {what}"
            await connection.exec_driver_sql(sql)
        await connection.commit()
    except DBAPIError as exc:
        await connection.rollback()
        log.warning(
            "searching items will be slow with very many of them: the pg_trgm extension could "
            "not be set up (%s). Run CREATE EXTENSION pg_trgm as an administrator and restart",
            exc.orig,
        )


class Unusable(RuntimeError):
    """The database cannot be used like this. The message says what to do about it."""


def _upgrade(connection: Connection) -> None:
    try:
        command.upgrade(alembic_config(connection), "head")
    except CommandError as exc:
        if not isinstance(exc.__cause__, ResolutionError):
            raise
        raise Unusable(
            "A newer version of OpenAnnotate has changed this database, so this one cannot use it. "
            "Start the newer version again, or restore the backup from before the upgrade."
        ) from exc
    except DBAPIError as exc:
        if exc.statement != "CREATE EXTENSION IF NOT EXISTS vector":
            raise
        if getattr(exc.orig, "sqlstate", None) == _NOT_ALLOWED:
            raise Unusable(
                "The database needs the extension pgvector, and this account may not add it. Run "
                f"CREATE EXTENSION vector in the database {connection.engine.url.database!r} as an "
                "administrator, and start again."
            ) from exc
        raise Unusable(
            "The Postgres server does not have the extension pgvector. Install it there, see "
            "https://github.com/pgvector/pgvector, and start again."
        ) from exc


async def migrate() -> None:
    """Apply missing migrations. Servers that start together wait for the first one.

    Raises:
        Unusable: If a newer version has changed the database, or pgvector is missing.
    """
    async with engine().connect() as lock, engine().connect() as connection:
        # For one transaction, not for the connection: PgBouncer passes those on in between.
        await lock.execute(text("SELECT pg_advisory_xact_lock(:key)"), {"key": _LOCK})
        await connection.run_sync(_upgrade)
        await connection.commit()
        await _add_search_indexes(connection)
