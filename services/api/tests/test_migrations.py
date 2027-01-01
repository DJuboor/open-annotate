"""Migrations build exactly the tables the code expects, and keep what is in them."""

import json
import os
import uuid
from collections.abc import AsyncIterator

import asyncpg
import pytest
from alembic import command
from alembic.autogenerate import compare_metadata
from alembic.migration import MigrationContext
from sqlalchemy import make_url, text
from sqlalchemy.ext.asyncio import AsyncEngine, create_async_engine

from openannotate_server import migrate
from openannotate_server.models import Base


@pytest.fixture
async def fresh(server_url: str, monkeypatch) -> AsyncIterator[AsyncEngine]:
    """An empty database, which is the one that migrate brings up to date."""
    name = f"oa_migrations_{os.getpid()}"
    admin = await asyncpg.connect(server_url)
    await admin.execute(f'DROP DATABASE IF EXISTS "{name}"')
    await admin.execute(f'CREATE DATABASE "{name}"')
    head, _, query = server_url.partition("?")
    url = f"{head.rsplit('/', 1)[0]}/{name}" + (f"?{query}" if query else "")
    engine = create_async_engine(url.replace("://", "+asyncpg://", 1))
    monkeypatch.setattr(migrate, "engine", lambda: engine)
    yield engine
    await engine.dispose()
    await admin.execute(f'DROP DATABASE IF EXISTS "{name}" WITH (FORCE)')
    await admin.close()


async def test_migrations_match_the_models(fresh: AsyncEngine):
    """Given an empty database, migrating it leaves nothing for Alembic to generate."""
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


async def test_what_was_compared_in_one_way_stays_of_use(fresh: AsyncEngine):
    """Given vectors and maps of 1.1, they say afterwards in which way they compare items.

    Of a video, 1.1 saw only the thumbnail, so its vector gets another name and is made again. That
    of a model server stays what it is. Going back leaves what 1.1 knows.
    """
    kinds = {"photo": "image", "film": "video", "tweet": "text", "clip": "video", "scan": "volume"}
    by = dict.fromkeys(kinds, "built-in-1") | {"clip": "a server's model"}
    sets = {name: uuid.uuid4() for name in kinds}

    async def go(where: str) -> None:
        async with fresh.begin() as connection:
            to = command.downgrade if where == "0001" else command.upgrade
            await connection.run_sync(lambda c: to(migrate.alembic_config(c), where))

    async with fresh.begin() as connection:
        await connection.run_sync(lambda c: command.upgrade(migrate.alembic_config(c), "0001"))
        await connection.execute(text("SET LOCAL session_replication_role = replica"))
        for name, kind in kinds.items():
            about = {"id": sets[name], "kind": kind, "model": by[name]}
            about |= {"kinds": json.dumps({kind: 1}), "vector": str([0.5] * 768)}
            for statement in (
                "INSERT INTO datasets (id, org_id, name, modalities)"
                " VALUES (:id, :id, 'D', CAST(:kinds AS jsonb))",
                "INSERT INTO items (id, org_id, dataset_id, key, modality, media_type, uri)"
                " VALUES (:id, :id, :id, 'k', :kind, 'x/y', 'u')",
                "INSERT INTO item_embeddings (item_id, dataset_id, model, embedding)"
                " VALUES (:id, :id, :model, CAST(:vector AS halfvec))",
                "INSERT INTO dataset_maps (id, org_id, dataset_id, model, count, aspect, regions,"
                " places, region_of, oddness, near)"
                " VALUES (:id, :id, :id, :model, 1, 1, '[]', '', '', '', '')",
            ):
                await connection.execute(text(statement), about)

    async def known(table: str) -> dict[str, tuple[str, ...]]:
        async with fresh.connect() as connection:
            rows = (await connection.execute(text(f"SELECT * FROM {table}"))).mappings().all()
        names = {i: name for name, i in sets.items()}
        return {names[r["dataset_id"]]: (r.get("way"), r["model"]) for r in rows}

    await go("head")
    expected = {
        "photo": ("look", "built-in-1"),
        "film": ("look", "built-in-1-thumbnail"),
        "tweet": ("words", "built-in-1"),
        "clip": ("look", "a server's model"),
        "scan": ("look", "built-in-1-thumbnail"),
    }
    assert await known("item_embeddings") == expected
    assert await known("dataset_maps") == expected

    voice = text("""
        INSERT INTO item_embeddings (item_id, dataset_id, way, model)
        VALUES (:id, :id, 'voice', 'built-in-voice-1')
    """)
    async with fresh.begin() as connection:
        await connection.execute(voice, {"id": sets["film"]})
    await go("0001")
    assert await known("item_embeddings") == {name: (None, model) for name, model in by.items()}
    assert await known("dataset_maps") == {name: (None, model) for name, model in by.items()}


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
