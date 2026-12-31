"""Migrations build exactly the tables the code expects."""

import os

import asyncpg
import pytest
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import make_url
from sqlalchemy.ext.asyncio import create_async_engine

from openannotate_server import migrate
from openannotate_server.models import Base


async def test_migrations_match_the_models(server_url: str, monkeypatch):
    """Given an empty database, migrating it leaves nothing for Alembic to generate."""
    name = f"oa_migrations_{os.getpid()}"
    admin = await asyncpg.connect(server_url)
    await admin.execute(f'DROP DATABASE IF EXISTS "{name}"')
    await admin.execute(f'CREATE DATABASE "{name}"')
    head, _, query = server_url.partition("?")
    url = f"{head.rsplit('/', 1)[0]}/{name}" + (f"?{query}" if query else "")
    fresh = create_async_engine(url.replace("://", "+asyncpg://", 1))
    monkeypatch.setattr(migrate, "engine", lambda: fresh)
    try:
        await migrate.migrate()
        await migrate.migrate()  # running again changes nothing

        def is_ours(_, name, *__):
            return name not in migrate.SEARCH_INDEXES  # made only where Postgres has pg_trgm

        def differences(connection):
            options = {"compare_type": True, "include_object": is_ours}
            context = MigrationContext.configure(connection, opts=options)
            return compare_metadata(context, Base.metadata)

        async with fresh.connect() as connection:
            missing = await connection.run_sync(differences)
            assert missing == [], 'Run just migration "What changes", which writes the next one'
    finally:
        await fresh.dispose()
        await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
        await admin.close()


async def test_says_who_has_to_add_pgvector(server_url: str, monkeypatch):
    """Given a database whose owner is no administrator, migrating names the missing command."""
    name = f"oa_owner_{os.getpid()}"
    admin = await asyncpg.connect(server_url)
    await admin.execute(f'CREATE ROLE "{name}" LOGIN')
    await admin.execute(f'CREATE DATABASE "{name}" OWNER "{name}"')
    url = make_url(server_url).set(drivername="postgresql+asyncpg", database=name, username=name)
    theirs = create_async_engine(url)
    monkeypatch.setattr(migrate, "engine", lambda: theirs)
    try:
        with pytest.raises(migrate.Unusable, match=f"CREATE EXTENSION vector in .* '{name}'"):
            await migrate.migrate()
    finally:
        await theirs.dispose()
        await admin.execute(f'DROP DATABASE "{name}" WITH (FORCE)')
        await admin.execute(f'DROP ROLE "{name}"')
        await admin.close()
